#!/usr/bin/env tsx

/**
 * One-shot: cosmetics TG products → sell +30% and sizes qty 24.
 *
 * Usage:
 *   npx tsx scripts/fix-cosmetics-markup-qty.ts
 *   npx tsx scripts/fix-cosmetics-markup-qty.ts --dry-run
 */

import '../src/scripts/load-env';
import { scriptPrisma as prisma } from '../src/lib/script-db';

const COSMETICS_SIZES = [{ size: 'шт', count: 24 }];

function parseArgs(argv: string[]) {
  return { dryRun: argv.includes('--dry-run') };
}

async function main() {
  const { dryRun } = parseArgs(process.argv.slice(2));
  console.log(
    dryRun
      ? '🔎 Dry-run: cosmetics TG markup + sizes (no writes)\n'
      : '🛠  Fixing cosmetics TG markup + sizes…\n'
  );

  // Match dedicated cosmetics category and nested Садовод paths (prod slug varies)
  const products = await prisma.product.findMany({
    where: {
      source: 'TG',
      measurementUnit: 'PIECES',
      category: {
        AND: [
          {
            OR: [
              { slug: 'cosmetics' },
              { slug: 'kosmetika' },
              { slug: { contains: 'kosmet', mode: 'insensitive' } },
              { slug: { contains: 'cosmet', mode: 'insensitive' } },
              { name: { contains: 'космет', mode: 'insensitive' } },
              { path: { contains: 'kosmet', mode: 'insensitive' } },
            ],
          },
          {
            NOT: {
              OR: [
                { name: { contains: 'авто', mode: 'insensitive' } },
                { slug: { contains: 'avto', mode: 'insensitive' } },
                { slug: { contains: 'auto', mode: 'insensitive' } },
              ],
            },
          },
        ],
      },
    },
    select: {
      id: true,
      article: true,
      name: true,
      buyPrice: true,
      pricePair: true,
      sizes: true,
    },
  });

  console.log(`Found ${products.length} cosmetics TG products`);

  let priceUpdated = 0;
  let sizesUpdated = 0;
  let skipped = 0;

  for (const p of products) {
    const buy = p.buyPrice != null ? Number(p.buyPrice) : null;
    const sell = p.pricePair != null ? Number(p.pricePair) : null;
    const data: { pricePair?: number; sizes?: typeof COSMETICS_SIZES } = {};

    // Apply +30% only when sell still equals buy (legacy cosmetics no-markup)
    if (buy != null && buy > 0 && sell != null && Math.abs(sell - buy) < 0.01) {
      data.pricePair = Math.round(buy * 1.3);
    }

    const sizesJson = JSON.stringify(p.sizes ?? null);
    const expectedJson = JSON.stringify(COSMETICS_SIZES);
    if (sizesJson !== expectedJson) {
      data.sizes = COSMETICS_SIZES;
    }

    if (Object.keys(data).length === 0) {
      skipped += 1;
      continue;
    }

    console.log(
      `  ${p.article} ${p.name?.slice(0, 40) ?? ''} | buy=${buy} sell=${sell}` +
        (data.pricePair != null ? ` → sell=${data.pricePair}` : '') +
        (data.sizes ? ' → sizes=24шт' : '')
    );

    if (!dryRun) {
      await prisma.product.update({ where: { id: p.id }, data });
    }

    if (data.pricePair != null) priceUpdated += 1;
    if (data.sizes) sizesUpdated += 1;
  }

  console.log(
    `\nDone. priceUpdated=${priceUpdated} sizesUpdated=${sizesUpdated} skipped=${skipped}` +
      (dryRun ? ' (dry-run)' : '')
  );
}

main()
  .catch(err => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
