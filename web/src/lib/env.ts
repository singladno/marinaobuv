import { z } from 'zod';

// Check if we're in a build context (GitHub Actions or build process)
const isBuildContext =
  process.env.NODE_ENV === 'production' &&
  (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    NEXT_PUBLIC_SITE_URL: isBuildContext
      ? z.string().url('NEXT_PUBLIC_SITE_URL must be a valid URL').optional()
      : z
          .string()
          .url('NEXT_PUBLIC_SITE_URL must be a valid URL')
          .refine(
            val =>
              process.env.NODE_ENV !== 'production' ||
              val.startsWith('https://'),
            'In production, NEXT_PUBLIC_SITE_URL must start with https://'
          ),
    NEXT_PUBLIC_BRAND_NAME: z.string().min(1).default('MarinaObuv'),

    // Whapi.cloud API - removed (no longer used)

    // Green API
    GREEN_API_INSTANCE_ID: z.string().optional(),
    GREEN_API_TOKEN: z.string().optional(),
    GREEN_API_BASE_URL: z.string().url().optional(),
    /** Host for SendFileByUpload (default https://media.green-api.com). */
    GREEN_API_MEDIA_URL: z.string().url().optional(),
    GREEN_API_DASHBOARD_URL: z.string().url().optional(),
    /** Second WhatsApp instance for admin panel chat only (optional). */
    GREEN_API_ADMIN_INSTANCE_ID: z.string().optional(),
    GREEN_API_ADMIN_TOKEN: z.string().optional(),
    /** API host for admin instance (e.g. https://1103.api.green-api.com). Falls back to GREEN_API_BASE_URL. */
    GREEN_API_ADMIN_BASE_URL: z.string().url().optional(),
    GREEN_API_ADMIN_MEDIA_URL: z.string().url().optional(),
    // Admin phone that gets ADMIN role on login
    ADMIN_PHONE: z.string().optional(),
    // Admin email that gets ADMIN role
    ADMIN_EMAIL: z.string().email().optional(),

    // Google OAuth
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),

    // S3 Configuration - make optional during build
    S3_ENDPOINT: isBuildContext
      ? z.string().url('S3_ENDPOINT must be a valid URL').optional()
      : z.string().url('S3_ENDPOINT must be a valid URL'),
    S3_REGION: isBuildContext
      ? z.string().min(1, 'S3_REGION is required').optional()
      : z.string().min(1, 'S3_REGION is required'),
    S3_BUCKET: isBuildContext
      ? z.string().min(1, 'S3_BUCKET is required').optional()
      : z.string().min(1, 'S3_BUCKET is required'),
    S3_ACCESS_KEY: isBuildContext
      ? z.string().min(1, 'S3_ACCESS_KEY is required').optional()
      : z.string().min(1, 'S3_ACCESS_KEY is required'),
    S3_SECRET_KEY: isBuildContext
      ? z.string().min(1, 'S3_SECRET_KEY is required').optional()
      : z.string().min(1, 'S3_SECRET_KEY is required'),
    CDN_BASE_URL: isBuildContext
      ? z.string().url('CDN_BASE_URL must be a valid URL').optional()
      : z.string().url('CDN_BASE_URL must be a valid URL'),

    // Yandex Cloud - make optional during build
    YC_FOLDER_ID: isBuildContext
      ? z.string().min(1, 'YC_FOLDER_ID is required').optional()
      : z.string().min(1, 'YC_FOLDER_ID is required'),
    YC_IAM_TOKEN: z.string().optional(),
    YC_API_KEY: z.string().optional(),

    // OpenAI Vision
    // We always use Groq as the OpenAI-compatible backend.
    // This value is derived from GROQ_API_KEY in the raw object below.
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_REQUEST_DELAY_MS: z.string().optional(),
    OPENAI_VISION_MODEL: z.string().optional(),
    OPENAI_BASE_URL: z.string().url().optional(),
    OPENAI_PROXY: z.string().optional(),

    // Preferred: immers / any OpenAI-compatible (LLM_API_KEY + LLM_BASE_URL)
    LLM_API_KEY: z.string().optional(),
    LLM_BASE_URL: z.string().url().optional(),
    // immers | openai — path rewrite for Groq SDK (/openai/v1/...)
    LLM_URL_STYLE: z.string().optional(),
    // Model overrides (also accept legacy GROQ_* names)
    LLM_TEXT_MODEL: z.string().optional(),
    LLM_VISION_MODEL: z.string().optional(),

    // OpenRouter (optional)
    OPENROUTER_API_KEY: z.string().optional(),
    OPENROUTER_BASE_URL: z.string().url().optional(),

    // Groq API (legacy fallback)
    GROQ_API_KEY: z.string().optional(),
    GROQ_VISION_MODEL: z.string().optional(),
    GROQ_TEXT_MODEL: z.string().optional(),
    GROQ_PROXY_HOST: z.string().optional(),
    GROQ_PROXY_PORT: z.string().optional(),

    // Concurrency tuning (optional)
    MEDIA_REFRESH_CONCURRENCY: z
      .string()
      .optional()
      .transform(val => {
        if (!val) return 5;
        const parsed = parseInt(val, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 20) return 5;
        return parsed;
      }),
    IMAGE_DOWNLOAD_CONCURRENCY: z
      .string()
      .optional()
      .transform(val => {
        if (!val) return 4;
        const parsed = parseInt(val, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 20) return 4;
        return parsed;
      }),

    // Grouping batch size (max messages per grouping request)
    GROUPING_MAX_MESSAGES_PER_CALL: z
      .string()
      .optional()
      .transform(val => {
        if (!val) return 40; // Reduced from 100 to 40 to stay under 8K tokens
        const parsed = parseInt(val, 10);
        if (isNaN(parsed) || parsed < 10) return 40;
        return parsed;
      }),

    // Target Group Chat ID for Processing (legacy single group)
    TARGET_GROUP_ID: z.string().optional(),
    // WhatsApp chat IDs to save messages from and process (comma-separated). If set, overrides TARGET_GROUP_ID for multi-chat support.
    WA_CHAT_IDS: z
      .string()
      .optional()
      .transform(val => {
        if (!val || typeof val !== 'string') return undefined;
        return val
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
      }),

    // Message Fetch Configuration - REMOVED: Messages now saved via webhooks

    // Processing Configuration
    PROCESSING_BATCH_SIZE: z
      .string()
      .optional()
      .transform(val => {
        if (!val) return 300; // Default to 300 messages
        const parsed = parseInt(val, 10);
        if (isNaN(parsed) || parsed <= 0) {
          throw new Error('PROCESSING_BATCH_SIZE must be a positive integer');
        }
        return parsed;
      }),

    // Message Processing Time Range (in hours)
    MESSAGE_PROCESSING_HOURS: z
      .string()
      .optional()
      .transform(val => {
        if (!val) return 24; // Default to 24 hours
        const parsed = parseInt(val, 10);
        if (isNaN(parsed) || parsed <= 0) {
          throw new Error(
            'MESSAGE_PROCESSING_HOURS must be a positive integer'
          );
        }
        return parsed;
      }),

    // SMS Configuration (SMS.ru)
    SMS_API_KEY: z.string().optional(),
    SMS_USE_CONSOLE: z.string().optional(),

    // Email Configuration (SMTP)
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.string().optional(),
    SMTP_SECURE: z.string().optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),

    // Webhook Status Monitoring
    WEBHOOK_NOTIFICATIONS_ENABLED: z.string().optional(),
    WEBHOOK_NOTIFICATION_NUMBERS: z.string().optional(),
    WEBHOOK_NOTIFICATION_MESSAGE: z.string().optional(),
    /** Telegram alert headline for admin WhatsApp instance (optional; default text names "Admin chat"). */
    WEBHOOK_NOTIFICATION_MESSAGE_ADMIN: z.string().optional(),

    // Telegram Notifications (Green API webhook alerts; comma-separated list of chat IDs)
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_ALERT_CHAT_IDS: z.string().optional(), // e.g. "123456789" or "123456789,987654321"
    TELEGRAM_NOTIFICATIONS_ENABLED: z.string().optional(),
    // Telegram Parser (legacy single channel; used if TELEGRAM_CHANNELS unset)
    TELEGRAM_CHANNEL_ID: z.string().optional(), // Channel username (e.g., @channelname) or ID
    // Market (AI product cards) channel id, appended to TELEGRAM_CHANNELS with profile "market"
    TELEGRAM_MARKET_CHANNEL_ID: z.string().optional(),
    // Multi-channel: @ch1:flowers,@dilshod_cosmetica:cosmetics or @ch:cosmetics:Label
    TELEGRAM_CHANNELS: z
      .string()
      .optional()
      .transform(val => {
        if (!val || typeof val !== 'string') return undefined;
        return val
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
      }),
    // Telegram User Account (for MTProto - direct channel access)
    TELEGRAM_API_ID: z.string().optional(), // Get from https://my.telegram.org/apps
    TELEGRAM_API_HASH: z.string().optional(), // Get from https://my.telegram.org/apps
    TELEGRAM_PHONE: z.string().optional(), // Your phone number (e.g., +1234567890)
    TELEGRAM_SESSION_STRING: z.string().optional(), // Session string (auto-generated after first auth)

    /// Forward target for /api/webhooks/green-api/relay (defaults to SITE_URL + /api/webhooks/green-api)
    GREEN_API_WEBHOOK_PRIMARY_URL: z.string().url().optional(),
    /// Full URL Green API should call (setSettings / dashboard). Defaults to SITE_URL + /api/webhooks/green-api/relay
    GREEN_API_INCOMING_WEBHOOK_URL: z.string().url().optional(),

    /** When `true`, after XML export POST the XML URL to legacy `mo_ajax.php`. */
    OLD_PORTAL_XML_IMPORT_ENABLED: z.string().optional(),
  })
  .refine(
    data => isBuildContext || data.YC_IAM_TOKEN || data.YC_API_KEY,
    'Either YC_IAM_TOKEN or YC_API_KEY must be provided'
  );

const raw = {
  NODE_ENV: process.env.NODE_ENV as
    | 'development'
    | 'test'
    | 'production'
    | undefined,
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  NEXT_PUBLIC_BRAND_NAME: process.env.NEXT_PUBLIC_BRAND_NAME ?? 'MarinaObuv',

  // Whapi.cloud API - removed (no longer used)

  // Green API
  GREEN_API_INSTANCE_ID: process.env.GREEN_API_INSTANCE_ID,
  GREEN_API_TOKEN: process.env.GREEN_API_TOKEN,
  GREEN_API_BASE_URL: process.env.GREEN_API_BASE_URL,
  GREEN_API_MEDIA_URL: process.env.GREEN_API_MEDIA_URL,
  GREEN_API_DASHBOARD_URL: process.env.GREEN_API_DASHBOARD_URL,
  GREEN_API_ADMIN_INSTANCE_ID: process.env.GREEN_API_ADMIN_INSTANCE_ID,
  GREEN_API_ADMIN_TOKEN: process.env.GREEN_API_ADMIN_TOKEN,
  GREEN_API_ADMIN_BASE_URL: process.env.GREEN_API_ADMIN_BASE_URL,
  GREEN_API_ADMIN_MEDIA_URL: process.env.GREEN_API_ADMIN_MEDIA_URL,
  ADMIN_PHONE: process.env.ADMIN_PHONE,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,

  // Google OAuth
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,

  // S3 Configuration
  S3_ENDPOINT: process.env.S3_ENDPOINT,
  S3_REGION: process.env.S3_REGION,
  S3_BUCKET: process.env.S3_BUCKET,
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY,
  S3_SECRET_KEY: process.env.S3_SECRET_KEY,
  CDN_BASE_URL: process.env.CDN_BASE_URL,

  // Yandex Cloud
  YC_FOLDER_ID: process.env.YC_FOLDER_ID,
  YC_IAM_TOKEN: process.env.YC_IAM_TOKEN,
  YC_API_KEY: process.env.YC_API_KEY,

  // OpenAI-compatible: prefer LLM_*, then OpenRouter, else Groq
  OPENAI_API_KEY:
    process.env.LLM_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    process.env.GROQ_API_KEY,
  OPENAI_VISION_MODEL: process.env.OPENAI_VISION_MODEL,
  OPENAI_BASE_URL: process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL,
  OPENAI_PROXY: process.env.OPENAI_PROXY,

  LLM_API_KEY: process.env.LLM_API_KEY,
  LLM_BASE_URL: process.env.LLM_BASE_URL,
  LLM_URL_STYLE: process.env.LLM_URL_STYLE,
  LLM_TEXT_MODEL: process.env.LLM_TEXT_MODEL,
  LLM_VISION_MODEL: process.env.LLM_VISION_MODEL,

  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL,

  // Groq API (legacy)
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_VISION_MODEL: process.env.GROQ_VISION_MODEL,
  GROQ_TEXT_MODEL: process.env.GROQ_TEXT_MODEL,
  GROQ_PROXY_HOST: process.env.GROQ_PROXY_HOST,
  GROQ_PROXY_PORT: process.env.GROQ_PROXY_PORT,

  // Concurrency tuning (optional)
  MEDIA_REFRESH_CONCURRENCY: process.env.MEDIA_REFRESH_CONCURRENCY,
  IMAGE_DOWNLOAD_CONCURRENCY: process.env.IMAGE_DOWNLOAD_CONCURRENCY,
  GROUPING_MAX_MESSAGES_PER_CALL: process.env.GROUPING_MAX_MESSAGES_PER_CALL,

  // Target Group Chat ID for Processing (legacy)
  TARGET_GROUP_ID: process.env.TARGET_GROUP_ID,
  WA_CHAT_IDS: process.env.WA_CHAT_IDS,

  // Message Fetch Configuration

  // Processing Configuration
  PROCESSING_BATCH_SIZE: process.env.PROCESSING_BATCH_SIZE,
  MESSAGE_PROCESSING_HOURS: process.env.MESSAGE_PROCESSING_HOURS,

  // SMS Configuration
  SMS_API_KEY: process.env.SMS_API_KEY,
  SMS_USE_CONSOLE: process.env.SMS_USE_CONSOLE,

  // Email Configuration
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_SECURE: process.env.SMTP_SECURE,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
  SMTP_FROM: process.env.SMTP_FROM,

  // Webhook Status Monitoring
  WEBHOOK_NOTIFICATIONS_ENABLED: process.env.WEBHOOK_NOTIFICATIONS_ENABLED,
  WEBHOOK_NOTIFICATION_NUMBERS: process.env.WEBHOOK_NOTIFICATION_NUMBERS,
  WEBHOOK_NOTIFICATION_MESSAGE: process.env.WEBHOOK_NOTIFICATION_MESSAGE,
  WEBHOOK_NOTIFICATION_MESSAGE_ADMIN:
    process.env.WEBHOOK_NOTIFICATION_MESSAGE_ADMIN,

  // Telegram Notifications
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_ALERT_CHAT_IDS: process.env.TELEGRAM_ALERT_CHAT_IDS,
  TELEGRAM_NOTIFICATIONS_ENABLED: process.env.TELEGRAM_NOTIFICATIONS_ENABLED,
  // Telegram Parser
  TELEGRAM_CHANNEL_ID: process.env.TELEGRAM_CHANNEL_ID,
  TELEGRAM_CHANNELS: process.env.TELEGRAM_CHANNELS,
  TELEGRAM_MARKET_CHANNEL_ID: process.env.TELEGRAM_MARKET_CHANNEL_ID,
  // Telegram User Account (for MTProto)
  TELEGRAM_API_ID: process.env.TELEGRAM_API_ID,
  TELEGRAM_API_HASH: process.env.TELEGRAM_API_HASH,
  TELEGRAM_PHONE: process.env.TELEGRAM_PHONE,
  TELEGRAM_SESSION_STRING: process.env.TELEGRAM_SESSION_STRING,

  GREEN_API_WEBHOOK_PRIMARY_URL: process.env.GREEN_API_WEBHOOK_PRIMARY_URL,
  GREEN_API_INCOMING_WEBHOOK_URL: process.env.GREEN_API_INCOMING_WEBHOOK_URL,

  OLD_PORTAL_XML_IMPORT_ENABLED: process.env.OLD_PORTAL_XML_IMPORT_ENABLED,
};

const parsed = schema.safeParse(raw);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map(i => `${i.path.join('.')}: ${i.message}`)
    .join('\n');
  // Fail fast in all environments
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const env = parsed.data;

/** WhatsApp chat IDs to save/process: WA_CHAT_IDS if set, else [TARGET_GROUP_ID], else []. */
export function getWaChatIds(): string[] {
  if (env.WA_CHAT_IDS && env.WA_CHAT_IDS.length > 0) return env.WA_CHAT_IDS;
  if (env.TARGET_GROUP_ID) return [env.TARGET_GROUP_ID];
  return [];
}

/** Legacy Sfera XML upload via HTTP POST to `mo_ajax.php` (see `old-portal-xml-import-service`). */
export function isOldPortalXmlImportEnabled(): boolean {
  return env.OLD_PORTAL_XML_IMPORT_ENABLED === 'true';
}
