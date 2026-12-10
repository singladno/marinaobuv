/**
 * One-shot: export specific product articles to XML, upload to S3,
 * and push to the legacy portal via mo_ajax.php.
 *
 * Usage:
 *   npx tsx src/scripts/export-articles-to-old-portal.ts --articles-file /path/to/articles.txt
 *
 * articles file: one article per line (or article\\tname TSV — article is column 0).
 */
import fs from 'node:fs';
import path from 'node:path';

import { exportProducts } from '../lib/services/product-export-service';
import { queueOldPortalXmlImport } from '../lib/services/old-portal-xml-import-service';
import { prisma } from '../lib/server/db';

function parseArgs(argv: string[]): { articlesFile: string } {
  const idx = argv.indexOf('--articles-file');
  if (idx < 0 || !argv[idx + 1]) {
    throw new Error(
      'Required: --articles-file /path/to/articles.txt (one article per line)'
    );
  }
  return { articlesFile: argv[idx + 1]! };
}

function loadArticles(filePath: string): string[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const articles = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.split(/\t/, 1)[0]!.trim())
    .filter(Boolean);
  return [...new Set(articles)];
}

async function main() {
  const { articlesFile } = parseArgs(process.argv.slice(2));
  const articles = loadArticles(articlesFile);
  if (articles.length === 0) {
    throw new Error(`No articles found in ${articlesFile}`);
  }

  console.log(`📦 Articles to export: ${articles.length}`);

  const now = new Date();
  const dateStr = now.toISOString().split('T')[0];
  const timeStr = now
    .toISOString()
    .split('T')[1]!
    .split('.')[0]!
    .replace(/:/g, '-');
  const sharedTimestamp = `${dateStr}-${timeStr}`;

  const xmlResult = await exportProducts({
    format: 'xml',
    articles,
    sharedTimestamp,
    uploadToS3: true,
  });

  console.log(`✅ XML: ${xmlResult.productCount} products`);
  console.log(`📁 ${xmlResult.filePath}`);
  if (!xmlResult.s3Url) {
    throw new Error('XML was not uploaded to S3 — cannot import to old portal');
  }
  console.log(`☁️  ${xmlResult.s3Url}`);

  const found = await prisma.product.findMany({
    where: {
      isActive: true,
      article: { in: articles },
      OR: [
        { batchProcessingStatus: 'completed' },
        { source: 'MANUAL' },
        { source: 'AG' },
      ],
    },
    select: { article: true },
  });
  const foundSet = new Set(
    found.map(p => p.article).filter((a): a is string => !!a)
  );
  const missing = articles.filter(a => !foundSet.has(a));
  if (missing.length) {
    console.warn(
      `⚠️  ${missing.length} articles from the file were not in the exportable set:`
    );
    for (const a of missing.slice(0, 30)) console.warn(`   - ${a}`);
    if (missing.length > 30) console.warn(`   … and ${missing.length - 30} more`);
  }

  const portalResult = await queueOldPortalXmlImport({
    xmlFilename: path.basename(xmlResult.filePath),
    s3Url: xmlResult.s3Url,
    triggeredBy: 'manual:export-articles-to-old-portal',
    mode: 'await',
  });

  if (!portalResult.ok) {
    if (portalResult.reason === 'disabled') {
      throw new Error(
        'OLD_PORTAL_XML_IMPORT_ENABLED is not true — enable it and retry'
      );
    }
    throw new Error(
      `Old portal import busy: ${JSON.stringify(portalResult.running ?? {})}`
    );
  }

  if (portalResult.importSucceeded === false) {
    throw new Error(
      'Old portal import finished with an error — see OldPortalXmlImport / logs'
    );
  }

  console.log(
    `✅ Old portal import OK (runId=${portalResult.runId}, products=${xmlResult.productCount})`
  );
}

main()
  .catch(err => {
    console.error('❌', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
