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

  const totalDeletable = await prisma.product.count({ where: deletableWhere });
  const totalReferenced = await prisma.product.count({
    where: referencedWhere,
  });

  console.log(
    `Found ${totalDeletable} deletable products and ${totalReferenced} order/purchase-referenced products older than ${cutoff.toISOString()}`
  );

  let productsDeleted = 0;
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
  }

  console.log(
    `[${new Date().toISOString()}] ✅ Cleanup finished: productsDeleted=${productsDeleted}, productsSkipped=${productsSkipped}, s3Keys=${s3KeysTotal}, s3Deleted=${s3Deleted}, s3Errors=${s3Errors}, referencedKept=${totalReferenced}`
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
