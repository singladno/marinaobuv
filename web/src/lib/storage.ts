import {
  S3Client,
  PutObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { config } from 'dotenv';
import { logger, logServerError } from '@/lib/server/logger';

// Load environment variables
config();

// Yandex Cloud Object Storage implementation using S3-compatible API
const requiredEnv = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`Missing env ${key}`);
  return v;
};

// Initialize S3 client for Yandex Cloud
const s3Client = new S3Client({
  endpoint: process.env.S3_ENDPOINT || 'https://storage.yandexcloud.net',
  region: process.env.S3_REGION || 'ru-central1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY!,
    secretAccessKey: process.env.S3_SECRET_KEY!,
  },
});

// Real S3 upload implementation for Yandex Cloud
async function uploadToYandex(
  key: string,
  imageBuffer: Buffer,
  contentType: string
): Promise<boolean> {
  try {
    const bucket = requiredEnv('S3_BUCKET');

    logger.debug(
      `📤 Uploading to S3: https://storage.yandexcloud.net/${bucket}/${key}`
    );
    logger.debug(
      { bytes: imageBuffer.length, contentType },
      'S3 upload metadata'
    );

    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: imageBuffer,
      ContentType: contentType,
      ACL: 'public-read', // Make the object publicly readable
    });

    await s3Client.send(command);
    logger.debug('✅ Upload completed successfully');
    return true;
  } catch (error) {
    logServerError('❌ Upload error:', error);
    return false;
  }
}

export function getObjectKey(opts: { productId: string; ext: string }): string {
  const { productId, ext } = opts;
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const rand = Math.random().toString(36).slice(2);
  return `products/${productId}/${Date.now()}-${rand}.${safeExt}`;
}

export function getPublicUrl(key: string): string {
  const cdn = process.env.CDN_BASE_URL;
  if (cdn && cdn.trim().length > 0) {
    // CDN_BASE_URL already includes the full URL, just append the key
    return `${cdn}/${key}`;
  }
  const bucket = requiredEnv('S3_BUCKET');
  return `https://storage.yandexcloud.net/${bucket}/${key}`;
}

// For Yandex Cloud, we'll use direct upload instead of presigned URLs
export async function presignPut(
  key: string,
  contentType: string,
  expiresSec = 600
): Promise<string> {
  // Return a placeholder URL - the actual upload will be handled by the uploadImage function
  const bucket = requiredEnv('S3_BUCKET');
  return `https://storage.yandexcloud.net/${bucket}/${key}`;
}

// Direct upload function for Yandex Cloud
export async function uploadImage(
  key: string,
  imageBuffer: Buffer,
  contentType: string
): Promise<boolean> {
  return await uploadToYandex(key, imageBuffer, contentType);
}

/**
 * Batch-delete objects from Yandex Cloud Object Storage (up to 1000 keys per request).
 */
export async function deleteObjects(
  keys: string[]
): Promise<{ deleted: number; errors: number; failedKeys: string[] }> {
  const uniqueKeys = Array.from(
    new Set(keys.map(k => k.trim()).filter(Boolean))
  );
  if (uniqueKeys.length === 0) {
    return { deleted: 0, errors: 0, failedKeys: [] };
  }

  const bucket = requiredEnv('S3_BUCKET');
  let deleted = 0;
  let errors = 0;
  const failedKeys: string[] = [];

  for (let i = 0; i < uniqueKeys.length; i += 1000) {
    const chunk = uniqueKeys.slice(i, i + 1000);
    try {
      const res = await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: chunk.map(Key => ({ Key })),
            Quiet: false,
          },
        })
      );
      deleted += res.Deleted?.length ?? 0;
      if (res.Errors && res.Errors.length > 0) {
        errors += res.Errors.length;
        for (const e of res.Errors) {
          if (e.Key) failedKeys.push(e.Key);
        }
        logServerError(
          `❌ S3 DeleteObjects partial errors (${res.Errors.length}):`,
          res.Errors.slice(0, 5)
        );
      }
    } catch (error) {
      errors += chunk.length;
      failedKeys.push(...chunk);
      logServerError('❌ S3 DeleteObjects batch failed:', error);
    }
  }

  return { deleted, errors, failedKeys };
}
