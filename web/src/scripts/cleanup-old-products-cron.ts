#!/usr/bin/env tsx
/**
 * Scheduled cleanup of products older than 3 months (configurable).
 *
 * Deletes:
 * 1. Product images & videos from Yandex Object Storage (S3)
 * 2. Product rows from Postgres (cascading ProductImage, ProductVideo, Review)
 *
 * Safety:
 * - Products referenced by OrderItem or PurchaseItem are NOT deleted
 *   (to preserve order/purchase history); they are deactivated if still active.
 * - If all such orders/purchases are also older than the cutoff, the product's
 *   images, videos and screenshot are removed from S3 and the DB (row is kept).
 * - A product row is deleted only after all its S3 objects were deleted,
 *   so failed S3 deletes never leave billable orphan files.
 *
 * Usage:
 *   npx tsx src/scripts/cleanup-old-products-cron.ts
 *   npx tsx src/scripts/cleanup-old-products-cron.ts --dry-run
 *   npx tsx src/scripts/cleanup-old-products-cron.ts --months 3
 *   npx tsx src/scripts/cleanup-old-products-cron.ts --limit 50
 */

import './load-env';
import { PrismaClient } from '@prisma/client';
import { deleteObjects } from '../lib/storage';

const prisma = new PrismaClient();
const envBatchSize = Number(process.env.CLEANUP_BATCH_SIZE);
const BATCH_SIZE =
  Number.isFinite(envBatchSize) && envBatchSize >= 1
    ? Math.floor(envBatchSize)
    : 100;
const WA_BATCH_SIZE = Math.min(1000, Math.max(BATCH_SIZE, 500));

function extractS3KeyFromUrl(url: string): string | null {
  const cdnBase = (process.env.CDN_BASE_URL || '').replace(/\/+$/, '');
  if (cdnBase && url.startsWith(`${cdnBase}/`)) {
    return decodeURIComponent(url.slice(cdnBase.length + 1));
  }
  try {
    const pathname = new URL(url).pathname.replace(/^\/+/, '');
    const bucket = process.env.S3_BUCKET;
    if (bucket && pathname.startsWith(`${bucket}/`)) {
      return decodeURIComponent(pathname.slice(bucket.length + 1));
    }
    return pathname ? decodeURIComponent(pathname) : null;
  } catch {
    return null;
  }
}

function parseArgs(): { dryRun: boolean; months: number; limit: number | null } {
  const args = process.argv.slice(2);
  let dryRun = false;
  let months = Number(process.env.PRODUCT_RETENTION_MONTHS || 3);
  let limit: number | null = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') {
      dryRun = true;
    } else if (args[i] === '--months' && args[i + 1]) {
      months = Number(args[i + 1]);
      i++;
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = Math.floor(Number(args[i + 1]));
      i++;
    }
  }

  if (!Number.isFinite(months) || months < 1) {
    throw new Error(`Invalid retention months: ${months}`);
  }
  if (limit !== null && (!Number.isFinite(limit) || limit < 1)) {
    throw new Error(`Invalid limit: ${limit}`);
  }

  return { dryRun, months, limit };
}

async function main() {
  const { dryRun, months, limit } = parseArgs();
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);

  console.log(
    `[${new Date().toISOString()}] 🧹 Old products cleanup started (retention=${months}m, cutoff=${cutoff.toISOString()}, dryRun=${dryRun}, limit=${limit ?? 'none'})`
  );

  const deletableWhere = {
    createdAt: { lt: cutoff },
    orderItems: { none: {} },
    purchaseItems: { none: {} },
  };

  const referencedWhere = {
    createdAt: { lt: cutoff },
    OR: [{ orderItems: { some: {} } }, { purchaseItems: { some: {} } }],
  };

  // Kept for old order/purchase history only: rows stay (FK targets), media is stripped.
  const mediaStripWhere = {
    createdAt: { lt: cutoff },
    orderItems: { none: { order: { createdAt: { gte: cutoff } } } },
    purchaseItems: { none: { purchase: { createdAt: { gte: cutoff } } } },
    AND: [
      { OR: [{ orderItems: { some: {} } }, { purchaseItems: { some: {} } }] },
      {
        OR: [
          { images: { some: {} } },
          { videos: { some: {} } },
          { sourceScreenshotKey: { not: null } },
        ],
      },
    ],
  };

  const totalDeletable = await prisma.product.count({ where: deletableWhere });
  const totalReferenced = await prisma.product.count({
    where: referencedWhere,
  });

  console.log(
    `Found ${totalDeletable} deletable products and ${totalReferenced} order/purchase-referenced products older than ${cutoff.toISOString()}`
  );

  const totalMediaStrip = await prisma.product.count({
    where: mediaStripWhere,
  });
  console.log(
    `Found ${totalMediaStrip} products referenced only by orders/purchases older than cutoff with media to strip`
  );

  const waMediaWhere = {
    createdAt: { lt: cutoff },
    mediaS3Url: { not: null },
  };
  const totalWaMedia = await prisma.waAdminMessage.count({
    where: waMediaWhere,
  });
  console.log(
    `Found ${totalWaMedia} WhatsApp admin messages older than cutoff with S3 media to strip`
  );

  let productsDeleted = 0;
  let productsStripped = 0;
  let waMediaStripped = 0;
  let productsSkipped = 0;
  let s3KeysTotal = 0;
  let s3Deleted = 0;
  let s3Errors = 0;

  if (dryRun) {
    const images = await prisma.productImage.count({
      where: { product: deletableWhere },
    });
    const videos = await prisma.productVideo.count({
      where: { product: deletableWhere },
    });
    const screenshots = await prisma.product.count({
      where: { ...deletableWhere, sourceScreenshotKey: { not: null } },
    });
    console.log(
      `[DRY RUN] Would delete ${totalDeletable} products, ${images} images, ${videos} videos, ${screenshots} screenshots from S3`
    );
    const stripImages = await prisma.productImage.count({
      where: { product: mediaStripWhere },
    });
    const stripVideos = await prisma.productVideo.count({
      where: { product: mediaStripWhere },
    });
    console.log(
      `[DRY RUN] Would strip media from ${totalMediaStrip} old-order products: ${stripImages} images, ${stripVideos} videos`
    );
    console.log(
      `[DRY RUN] Would strip S3 media from ${totalWaMedia} old WhatsApp admin messages`
    );
  } else {
    let cursorId: string | undefined;
    let processed = 0;

    while (limit === null || processed < limit) {
      const take =
        limit === null ? BATCH_SIZE : Math.min(BATCH_SIZE, limit - processed);
      // Keyset pagination: a Prisma cursor would point at a row we just deleted.
      const batch = await prisma.product.findMany({
        where: cursorId
          ? { ...deletableWhere, id: { gt: cursorId } }
          : deletableWhere,
        take,
        orderBy: { id: 'asc' },
        select: {
          id: true,
          sourceScreenshotKey: true,
          images: { select: { key: true } },
          videos: { select: { key: true } },
        },
      });

      if (batch.length === 0) break;
      cursorId = batch[batch.length - 1]!.id;
      processed += batch.length;

      const productKeys = (p: (typeof batch)[number]): string[] =>
        [
          p.sourceScreenshotKey,
          ...p.images.map(i => i.key),
          ...p.videos.map(v => v.key),
        ].filter((k): k is string => !!k);

      const keys = batch.flatMap(productKeys);

      s3KeysTotal += keys.length;
      const failed = new Set<string>();
      if (keys.length > 0) {
        const res = await deleteObjects(keys);
        s3Deleted += res.deleted;
        s3Errors += res.errors;
        for (const k of res.failedKeys) failed.add(k);
      }

      const ids = batch
        .filter(p => !productKeys(p).some(k => failed.has(k)))
        .map(p => p.id);
      productsSkipped += batch.length - ids.length;

      const deleted =
        ids.length > 0
          ? await prisma.product.deleteMany({ where: { id: { in: ids } } })
          : { count: 0 };
      productsDeleted += deleted.count;

      console.log(
        `  batch: deleted ${deleted.count} products, ${keys.length} S3 keys, skipped ${batch.length - ids.length} (total products=${productsDeleted}/${totalDeletable})`
      );
    }

    // Deactivate old products that are still referenced by orders/purchases (full runs only)
    const deactivated =
      limit === null
        ? await prisma.product.updateMany({
            where: { ...referencedWhere, isActive: true },
            data: { isActive: false },
          })
        : { count: 0 };
    if (deactivated.count > 0) {
      console.log(
        `Deactivated ${deactivated.count} old products kept for order/purchase history`
      );
    }

    // Strip media from products referenced only by old orders/purchases
    let stripCursor: string | undefined;
    let stripProcessed = 0;
    while (limit === null || stripProcessed < limit) {
      const take =
        limit === null
          ? BATCH_SIZE
          : Math.min(BATCH_SIZE, limit - stripProcessed);
      const batch = await prisma.product.findMany({
        where: stripCursor
          ? { ...mediaStripWhere, id: { gt: stripCursor } }
          : mediaStripWhere,
        take,
        orderBy: { id: 'asc' },
        select: {
          id: true,
          sourceScreenshotKey: true,
          images: { select: { id: true, key: true } },
          videos: { select: { id: true, key: true } },
        },
      });

      if (batch.length === 0) break;
      stripCursor = batch[batch.length - 1]!.id;
      stripProcessed += batch.length;

      const keys = batch.flatMap(p =>
        [
          p.sourceScreenshotKey,
          ...p.images.map(i => i.key),
          ...p.videos.map(v => v.key),
        ].filter((k): k is string => !!k)
      );

      s3KeysTotal += keys.length;
      const failed = new Set<string>();
      if (keys.length > 0) {
        const res = await deleteObjects(keys);
        s3Deleted += res.deleted;
        s3Errors += res.errors;
        for (const k of res.failedKeys) failed.add(k);
      }

      const imageIds = batch.flatMap(p =>
        p.images.filter(i => !i.key || !failed.has(i.key)).map(i => i.id)
      );
      const videoIds = batch.flatMap(p =>
        p.videos.filter(v => !v.key || !failed.has(v.key)).map(v => v.id)
      );
      const screenshotIds = batch
        .filter(
          p => p.sourceScreenshotKey && !failed.has(p.sourceScreenshotKey)
        )
        .map(p => p.id);

      await prisma.$transaction([
        prisma.productImage.deleteMany({ where: { id: { in: imageIds } } }),
        prisma.productVideo.deleteMany({ where: { id: { in: videoIds } } }),
        prisma.product.updateMany({
          where: { id: { in: screenshotIds } },
          data: { sourceScreenshotKey: null, sourceScreenshotUrl: null },
        }),
      ]);
      productsStripped += batch.length;

      console.log(
        `  strip batch: ${batch.length} products, ${keys.length} S3 keys, ${failed.size} failed (total stripped=${productsStripped}/${totalMediaStrip})`
      );
    }

    // Strip S3 media from old WhatsApp admin messages (text & chat history stay intact)
    let waCursor: string | undefined;
    let waProcessed = 0;
    while (limit === null || waProcessed < limit) {
      const take =
        limit === null
          ? WA_BATCH_SIZE
          : Math.min(WA_BATCH_SIZE, limit - waProcessed);
      const batch = await prisma.waAdminMessage.findMany({
        where: waCursor
          ? { ...waMediaWhere, id: { gt: waCursor } }
          : waMediaWhere,
        take,
        orderBy: { id: 'asc' },
        select: { id: true, mediaS3Url: true },
      });

      if (batch.length === 0) break;
      waCursor = batch[batch.length - 1]!.id;
      waProcessed += batch.length;

      const entries = batch.map(m => ({
        id: m.id,
        key: m.mediaS3Url ? extractS3KeyFromUrl(m.mediaS3Url) : null,
      }));
      const keys = entries
        .map(e => e.key)
        .filter((k): k is string => !!k);

      s3KeysTotal += keys.length;
      const failed = new Set<string>();
      if (keys.length > 0) {
        const res = await deleteObjects(keys);
        s3Deleted += res.deleted;
        s3Errors += res.errors;
        for (const k of res.failedKeys) failed.add(k);
      }

      const okIds = entries
        .filter(e => e.key && !failed.has(e.key))
        .map(e => e.id);

      const updated =
        okIds.length > 0
          ? await prisma.waAdminMessage.updateMany({
              where: { id: { in: okIds } },
              data: { mediaS3Url: null },
            })
          : { count: 0 };
      waMediaStripped += updated.count;

      console.log(
        `  wa-media batch: ${updated.count}/${batch.length} messages, ${keys.length} S3 keys, ${failed.size} failed (total waStripped=${waMediaStripped}/${totalWaMedia})`
      );
    }
  }

  console.log(
    `[${new Date().toISOString()}] ✅ Cleanup finished: productsDeleted=${productsDeleted}, productsStripped=${productsStripped}, waMediaStripped=${waMediaStripped}, productsSkipped=${productsSkipped}, s3Keys=${s3KeysTotal}, s3Deleted=${s3Deleted}, s3Errors=${s3Errors}, referencedKept=${totalReferenced}`
  );

  if (s3Errors > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch(err => {
    console.error('❌ Old products cleanup failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
