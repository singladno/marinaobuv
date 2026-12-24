#!/usr/bin/env tsx
/**
 * Report Yandex Object Storage usage (object count and size) per top-level prefix.
 *
 *   npx tsx src/scripts/s3-bucket-usage.ts
 */

import './load-env';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT || 'https://storage.yandexcloud.net',
  region: process.env.S3_REGION || 'ru-central1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY!,
    secretAccessKey: process.env.S3_SECRET_KEY!,
  },
});

async function main() {
  const Bucket = process.env.S3_BUCKET!;
  const byPrefix = new Map<string, { count: number; bytes: number }>();
  let token: string | undefined;
  let total = 0;
  let totalBytes = 0;

  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket, ContinuationToken: token, MaxKeys: 1000 })
    );
    for (const o of res.Contents ?? []) {
      const prefix = (o.Key ?? '').split('/')[0] || '(root)';
      const entry = byPrefix.get(prefix) ?? { count: 0, bytes: 0 };
      entry.count++;
      entry.bytes += o.Size ?? 0;
      byPrefix.set(prefix, entry);
      total++;
      totalBytes += o.Size ?? 0;
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const gb = (b: number) => (b / 1024 ** 3).toFixed(2);
  console.log(`Bucket ${Bucket}: ${total} objects, ${gb(totalBytes)} GB`);
  for (const [prefix, { count, bytes }] of [...byPrefix].sort(
    (a, b) => b[1].bytes - a[1].bytes
  )) {
    console.log(`  ${prefix}/: ${count} objects, ${gb(bytes)} GB`);
  }
}

main().catch(err => {
  console.error('❌ Bucket usage failed:', err);
  process.exitCode = 1;
});
