import path from 'node:path';

import {
  CRON_MAX_INCREMENTAL_LOOKBACK_DAYS,
  DEFAULT_OLD_PORTAL_XML_BATCH_SIZE,
  exportProducts,
  exportProductsXmlBatches,
  getLastExportDate,
  saveLastExportDate,
} from '../lib/services/product-export-service';
import { queueOldPortalXmlImport } from '../lib/services/old-portal-xml-import-service';
import { isAmbiguousMoAjaxError } from '../lib/services/old-portal-mo-ajax-response';
import fs from 'node:fs';

import { prisma } from '../lib/server/db';

/**
 * Setup file logging for product export
 * Logs to web/logs/product-export.log
 */
function setupFileLogging(): {
  logStream: fs.WriteStream;
  originalLog: typeof console.log;
  originalError: typeof console.error;
} {
  const logsDir = path.join(process.cwd(), 'logs');
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
  }

  const logFile = path.join(logsDir, 'product-export.log');
  const logStream = fs.createWriteStream(logFile, { flags: 'a' }); // 'a' flag appends

  const timestamp = () => new Date().toISOString();

  // Save original console methods
  const originalLog = console.log;
  const originalError = console.error;

  // Override console.log
  console.log = (...args: any[]) => {
    const message = args
      .map(arg =>
        typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
      )
      .join(' ');
    const logMessage = `[${timestamp()}] ${message}\n`;
    logStream.write(logMessage);
    originalLog(...args);
  };

  // Override console.error
  console.error = (...args: any[]) => {
    const message = args
      .map(arg =>
        typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
      )
      .join(' ');
    const logMessage = `[${timestamp()}] ERROR: ${message}\n`;
    logStream.write(logMessage);
    originalError(...args);
  };

  console.log(`📝 Logging to: ${logFile}`);

  return { logStream, originalLog, originalError };
}

/**
 * Restore original console methods
 */
function restoreConsole(
  logStream: fs.WriteStream,
  originalLog: typeof console.log,
  originalError: typeof console.error
) {
  console.log = originalLog;
  console.error = originalError;
  logStream.end();
}

/**
 * Daily Product Export Cron Job
 * Exports only new/updated products since last export to CSV and XML formats
 * On first run (no lastExportDate), exports all products to create initial export
 * Subsequent runs export only products created/updated since last export
 * Designed for integration with Bitrix or other external systems
 *
 * This cron job is automatically installed during deployment via scripts/install-crons.sh
 * Configuration: scripts/cron-jobs.conf (runs daily at 02:00)
 */
async function main() {
  // Setup file logging
  const { logStream, originalLog, originalError } = setupFileLogging();

  try {
    console.log('🚀 Starting daily product export...');

    // Get last export date
    const lastExportDate = getLastExportDate();
    // Always export only new products (if lastExportDate exists)
    // If no last export date, this is the first run - export all products
    const onlyNew = !!lastExportDate;

    /** Incremental lower bound: never older than CRON_MAX_INCREMENTAL_LOOKBACK_DAYS from now. */
    let incrementalSince: Date | undefined;
    if (onlyNew && lastExportDate) {
      const capStart = new Date(
        Date.now() - CRON_MAX_INCREMENTAL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000
      );
      incrementalSince =
        lastExportDate.getTime() > capStart.getTime()
          ? lastExportDate
          : capStart;
      if (incrementalSince.getTime() !== lastExportDate.getTime()) {
        console.log(
          `⏱️  Cron was stale — capping lookback to last ${CRON_MAX_INCREMENTAL_LOOKBACK_DAYS} days (from ${incrementalSince.toISOString()})`
        );
      }
    }

    if (onlyNew) {
      console.log(
        `📅 Last cron export was at: ${lastExportDate!.toISOString()}`
      );
      console.log(
        `📦 Exporting products created/updated since ${incrementalSince!.toISOString()}`
      );
    } else {
      console.log('📦 First export - exporting all active products');
      console.log(
        '⚠️  Note: Subsequent exports will only include new/updated products'
      );
    }

    // Generate shared timestamp for both CSV and XML to ensure they group together
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const timeStr = now
      .toISOString()
      .split('T')[1]
      .split('.')[0]
      .replace(/:/g, '-'); // HH-MM-SS
    const sharedTimestamp = `${dateStr}-${timeStr}`;

    // Export to CSV (most common format for Bitrix)
    console.log('📄 Exporting to CSV format...');
    const csvResult = await exportProducts({
      format: 'csv',
      onlyNew,
      createdOnly: true,
      lastExportDate: incrementalSince,
      sharedTimestamp,
    });

    console.log(
      `✅ CSV export completed: ${csvResult.productCount} products exported`
    );
    console.log(`📁 File saved to: ${csvResult.filePath}`);
    if (csvResult.s3Url) {
      console.log(`☁️  File uploaded to S3: ${csvResult.s3Url}`);
    }

    // Export to XML in small batches so each mo_ajax.php request stays well under
    // the legacy portal's 5-minute gateway timeout and watermark advances per batch.
    const envBatchSize = Number(process.env.OLD_PORTAL_XML_BATCH_SIZE);
    const batchSize =
      Number.isFinite(envBatchSize) && envBatchSize >= 1
        ? Math.floor(envBatchSize)
        : DEFAULT_OLD_PORTAL_XML_BATCH_SIZE;

    console.log(`📄 Exporting to XML format in batches of ${batchSize}...`);
    const xmlBatches = await exportProductsXmlBatches({
      onlyNew,
      createdOnly: true,
      lastExportDate: incrementalSince,
      batchSize,
      sharedTimestamp,
    });

    console.log(
      `✅ XML export completed: ${xmlBatches.totalProducts} products in ${xmlBatches.batches.length} batch(es)`
    );

    let allBatchesFinished = true;
    let portalStepFailed = false;
    let batchesSucceeded = 0;

    if (xmlBatches.totalProducts === 0) {
      console.log(
        'ℹ️  No new products in this incremental window — skipping old portal import'
      );
    } else {
      for (const batch of xmlBatches.batches) {
        const label = `[${batch.batchIndex}/${batch.totalBatches}] (${batch.productCount} products)`;
        if (!batch.s3Url) {
          allBatchesFinished = false;
          portalStepFailed = true;
          console.warn(
            `⚠️  XML batch ${label} has no S3 URL — stopping so remaining batches retry tomorrow`
          );
          break;
        }

        console.log(`📤 Importing XML batch ${label} to old portal...`);
        const portalResult = await queueOldPortalXmlImport({
          xmlFilename: path.basename(batch.filePath),
          s3Url: batch.s3Url,
          triggeredBy: 'cron:product-export-daily',
          mode: 'await',
        });

        if (!portalResult.ok) {
          if (portalResult.reason === 'disabled') {
            console.log(
              'ℹ️  Old portal XML import skipped (set OLD_PORTAL_XML_IMPORT_ENABLED=true to enable)'
            );
            break;
          }
          if (portalResult.reason === 'busy') {
            allBatchesFinished = false;
            portalStepFailed = true;
            console.warn(
              `⚠️  Old portal XML import skipped on batch ${label} — another import was already running`
            );
            break;
          }
        } else if (portalResult.importSucceeded === false) {
          const errMsg = portalResult.errorMessage || '';
          if (isAmbiguousMoAjaxError(errMsg)) {
            // Gateway 504 / timeout / empty body: PHP on the legacy portal may
            // have already created these products. Advance watermark past this
            // batch so tomorrow's cron does NOT duplicate it.
            console.warn(
              `⚠️  Batch ${label} ended with ambiguous error (${errMsg.slice(0, 120)}). Advancing watermark past batch to avoid duplicates.`
            );
            saveLastExportDate(new Date(batch.maxCreatedAt.getTime() + 1));
            portalStepFailed = true;
          } else {
            // Unambiguous pre-execution error (502/503, 0 of N, XML error):
            // stop here so only this and later batches retry tomorrow.
            allBatchesFinished = false;
            portalStepFailed = true;
            console.error(
              `❌ Batch ${label} failed before write (${errMsg.slice(0, 160)}) — stopping without advancing past this batch.`
            );
            break;
          }
        } else {
          batchesSucceeded++;
          saveLastExportDate(new Date(batch.maxCreatedAt.getTime() + 1));
          console.log(
            `✅ Batch ${label} imported; watermark advanced to ${new Date(batch.maxCreatedAt.getTime() + 1).toISOString()}`
          );
        }
      }
    }

    if (allBatchesFinished) {
      saveLastExportDate(now);
      console.log('✅ Daily product export completed successfully!');
      console.log(
        `📊 Total products exported: ${xmlBatches.totalProducts} (${batchesSucceeded}/${xmlBatches.batches.length} batches ok)`
      );
      if (portalStepFailed) {
        process.exitCode = 1;
      }
    } else {
      console.error(
        '❌ Stopped early — remaining batches will be retried on the next run without duplicating completed batches'
      );
      if (portalStepFailed) {
        process.exitCode = 1;
      }
    }

    // Clean up old export files (keep last 7 days)
    const exportsDir = path.join(process.cwd(), 'exports');
    if (fs.existsSync(exportsDir)) {
      const files = fs.readdirSync(exportsDir);
      const now = Date.now();
      const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

      let deletedCount = 0;
      for (const file of files) {
        if (
          file.startsWith('products-export-') &&
          (file.endsWith('.csv') || file.endsWith('.xml'))
        ) {
          const filePath = path.join(exportsDir, file);
          const stats = fs.statSync(filePath);
          if (stats.mtime.getTime() < sevenDaysAgo) {
            fs.unlinkSync(filePath);
            deletedCount++;
          }
        }
      }

      if (deletedCount > 0) {
        console.log(`🧹 Cleaned up ${deletedCount} old export file(s)`);
      }
    }
  } catch (error) {
    console.error('❌ Error during product export:', error);
    if (error instanceof Error) {
      console.error('Error message:', error.message);
      console.error('Error stack:', error.stack);
    }
    process.exit(1);
  } finally {
    restoreConsole(logStream, originalLog, originalError);
    await prisma.$disconnect();
  }
}

// Run the export
main()
  .then(() => {
    process.exit(0);
  })
  .catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
