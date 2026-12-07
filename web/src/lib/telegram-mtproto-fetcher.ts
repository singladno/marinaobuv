/**
 * Telegram MTProto Fetcher
 * Uses user account to fetch messages from Telegram channels via MTProto
 * This allows direct access to channels the user is subscribed to
 */

import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { Api } from 'telegram/tl';
import { env } from './env';
import { logger, logServerError } from '@/lib/server/logger';

export interface TelegramMessageData {
  message_id: number;
  date: number;
  type?: string;
  /** Telegram album id — messages with the same groupedId are one post. */
  groupedId?: string;
  chat: {
    id: number;
    title?: string;
    username?: string;
    type: string;
  };
  from?: {
    id: number;
    is_bot: boolean;
    first_name: string;
    last_name?: string;
    username?: string;
  };
  text?: string;
  caption?: string;
  mediaUrl?: string;
  mediaBuffer?: Buffer;
  photo?: Array<{
    file_id: string;
    file_unique_id: string;
    width: number;
    height: number;
    file_size?: number;
  }>;
}

export type FetchChannelOptions = {
  hoursBack?: number;
  /** Fetch last N months (e.g. backfill). Takes precedence over hoursBack. */
  monthsBack?: number;
  /** @deprecated Use monthsBack. Treated as monthsBack=6. */
  fetchAll?: boolean;
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Telegram rejects a second live connection with the same user session. */
export function isAuthKeyDuplicated(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /AUTH_KEY_DUPLICATED/i.test(msg);
}

function messageDateSeconds(msg: Api.Message): number {
  if (!msg.date) return 0;
  if (typeof msg.date === 'object' && 'getTime' in msg.date) {
    return (msg.date as Date).getTime() / 1000;
  }
  if (typeof msg.date === 'number') return msg.date;
  return 0;
}

export class TelegramMTProtoFetcher {
  private client: TelegramClient | null = null;
  private apiId: number;
  private apiHash: string;
  private phone: string;
  private sessionString: string | null;
  private channelEntityCache: Map<string, any> = new Map();

  constructor() {
    if (!env.TELEGRAM_API_ID || !env.TELEGRAM_API_HASH) {
      throw new Error(
        'TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured. Get them from https://my.telegram.org/apps'
      );
    }

    if (!env.TELEGRAM_PHONE) {
      throw new Error('TELEGRAM_PHONE must be configured (e.g., +1234567890)');
    }

    this.apiId = parseInt(env.TELEGRAM_API_ID, 10);
    this.apiHash = env.TELEGRAM_API_HASH;
    this.phone = env.TELEGRAM_PHONE;
    this.sessionString = env.TELEGRAM_SESSION_STRING || null;
  }

  /**
   * Hard-drop the GramJS client so the next connect() does not hit
   * AUTH_KEY_DUPLICATED from a half-dead update loop / SOCKS socket.
   */
  async forceDestroy(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.channelEntityCache.clear();
    if (!client) return;

    try {
      await Promise.race([
        (async () => {
          try {
            await client.disconnect();
          } catch {
            /* ignore */
          }
          try {
            await client.destroy();
          } catch {
            /* ignore */
          }
        })(),
        sleep(5_000),
      ]);
    } catch {
      /* ignore */
    }
  }

  async connect(options: { forceNew?: boolean } = {}): Promise<void> {
    if (this.client?.connected && !options.forceNew) {
      return;
    }

    // Always tear down before a new session — leftover clients cause AUTH_KEY_DUPLICATED.
    await this.forceDestroy();

    const attemptConnect = async (): Promise<void> => {
      const stringSession = new StringSession(this.sessionString || '');
      const proxyUrl = process.env.TELEGRAM_PROXY?.trim();
      // Yandex Cloud blocks Telegram DC TCP/80. Prefer WSS/443; SOCKS via TELEGRAM_PROXY if set.
      // autoReconnect must be off for cron: otherwise GramJS hangs for hours after ETIMEDOUT.
      const clientOptions: ConstructorParameters<typeof TelegramClient>[3] = {
        connectionRetries: 3,
        requestRetries: 3,
        downloadRetries: 3,
        timeout: 20,
        useWSS: !proxyUrl,
        autoReconnect: false,
      };
      if (proxyUrl) {
        const parsed = new URL(proxyUrl);
        const socksType = parsed.protocol.includes('socks4') ? 4 : 5;
        clientOptions.proxy = {
          ip: parsed.hostname,
          port: Number(parsed.port) || 1080,
          socksType,
          username: parsed.username
            ? decodeURIComponent(parsed.username)
            : undefined,
          password: parsed.password
            ? decodeURIComponent(parsed.password)
            : undefined,
        };
        logger.info(
          `[Telegram MTProto] Using SOCKS${socksType} proxy ${parsed.hostname}:${parsed.port || 1080}`
        );
      }

      this.client = new TelegramClient(
        stringSession,
        this.apiId,
        this.apiHash,
        clientOptions
      );

      const CONNECT_MS = 90_000;
      await Promise.race([
        this.client.connect(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `Telegram connect timed out after ${CONNECT_MS / 1000}s (WSS 443)`
                )
              ),
            CONNECT_MS
          )
        ),
      ]);

      if (!(await this.client.checkAuthorization())) {
        logger.debug(
          '[Telegram MTProto] Not authorized. Starting authentication...'
        );
        await this.client.sendCode(
          {
            apiId: this.apiId,
            apiHash: this.apiHash,
          },
          this.phone
        );

        const code = process.env.TELEGRAM_AUTH_CODE;
        if (!code) {
          throw new Error(
            'TELEGRAM_AUTH_CODE is required for first-time authentication. ' +
              'Run the script interactively or set TELEGRAM_AUTH_CODE in environment.'
          );
        }

        await this.client.invoke(
          new Api.auth.SignIn({
            phoneNumber: this.phone,
            phoneCodeHash: '',
            phoneCode: code,
          })
        );

        const newSessionString = this.client.session.save() as unknown as string;
        logger.debug(
          `[Telegram MTProto] Session string (save this to TELEGRAM_SESSION_STRING): ${newSessionString}`
        );
      } else {
        logger.debug('[Telegram MTProto] Already authorized');
      }
    };

    try {
      await attemptConnect();
    } catch (error) {
      if (!isAuthKeyDuplicated(error)) {
        await this.forceDestroy();
        throw error;
      }

      // Telegram may keep the previous DC socket alive for ~30s (esp. via SOCKS).
      // If retry still fails, the StringSession is usually burned and must be re-authed.
      logger.warn(
        '[Telegram MTProto] AUTH_KEY_DUPLICATED on connect — destroying and retrying once after 30s'
      );
      await this.forceDestroy();
      await sleep(30_000);
      try {
        await attemptConnect();
      } catch (retryError) {
        await this.forceDestroy();
        if (isAuthKeyDuplicated(retryError)) {
          throw new Error(
            'TELEGRAM_SESSION_STRING is invalidated (AUTH_KEY_DUPLICATED). ' +
              'Re-auth on the prod host only (npx tsx scripts/setup-telegram-auth.ts) ' +
              'and update TELEGRAM_SESSION_STRING. Do not use the same session from laptop + server.'
          );
        }
        throw retryError;
      }
    }
  }

  async disconnect(): Promise<void> {
    await this.forceDestroy();
  }

  private withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string
  ): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`${label} timed out after ${ms / 1000}s`)),
          ms
        )
      ),
    ]);
  }

  private async resolveChannelEntity(channelUsername: string): Promise<any> {
    if (!this.client) {
      throw new Error('Client not connected');
    }

    const normalizedUsername = channelUsername.replace('@', '');
    const cached = this.channelEntityCache.get(normalizedUsername);
    if (cached) return cached;

    const findInDialogs = async (match: (d: any) => boolean) => {
      // Full dialog sync often hangs on flaky SOCKS — keep a hard ceiling.
      const dialogs = await this.withTimeout(
        this.client!.getDialogs({ limit: 200 }),
        45_000,
        `getDialogs(${normalizedUsername})`
      );
      return dialogs.find(match)?.entity;
    };

    let entity;
    if (
      normalizedUsername.startsWith('-100') ||
      /^-?\d+$/.test(normalizedUsername)
    ) {
      const channelIdStr = normalizedUsername.replace(/^-100/, '');
      // Prefer direct getEntity — avoids scanning all dialogs (hang source).
      try {
        const peerId = Number(normalizedUsername);
        entity = await this.withTimeout(
          this.client.getEntity(
            Number.isSafeInteger(peerId) ? peerId : channelIdStr
          ),
          30_000,
          `getEntity(${normalizedUsername})`
        );
      } catch (err) {
        if (isAuthKeyDuplicated(err)) throw err;
        logger.warn(
          `[Telegram MTProto] getEntity(${normalizedUsername}) failed, falling back to dialogs: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        entity = await findInDialogs(d => {
          if (d.isChannel && d.entity) {
            const entityId = (d.entity as any).id;
            return entityId != null && entityId.toString() === channelIdStr;
          }
          return false;
        });
      }

      if (!entity) {
        throw new Error(
          `Channel with ID ${normalizedUsername} not found in your dialogs. Make sure you're subscribed to it.`
        );
      }
    } else {
      try {
        entity = await this.withTimeout(
          this.client.getEntity(normalizedUsername),
          30_000,
          `getEntity(@${normalizedUsername})`
        );
      } catch {
        entity = await findInDialogs(d => {
          if (d.isChannel) {
            const username = (d.entity as any).username;
            return (
              username === normalizedUsername || d.title === normalizedUsername
            );
          }
          return false;
        });
      }

      if (!entity) {
        throw new Error(
          `Channel @${normalizedUsername} not found. Make sure you're subscribed to it.`
        );
      }
    }

    this.channelEntityCache.set(normalizedUsername, entity);
    return entity;
  }

  private mapApiMessage(
    msg: Api.Message,
    entity: any,
    normalizedUsername: string
  ): TelegramMessageData {
    // Channel posts: author is the channel. Skip getEntity(fromId) — it floods API.
    const messageData: TelegramMessageData = {
      message_id: msg.id,
      date: messageDateSeconds(msg),
      groupedId:
        msg.groupedId != null && msg.groupedId !== undefined
          ? String(msg.groupedId)
          : undefined,
      chat: {
        id:
          entity.id instanceof Api.PeerChannel
            ? Number(entity.id.channelId)
            : entity instanceof Api.Channel || entity instanceof Api.Chat
              ? Number((entity as any).id)
              : 0,
        username: normalizedUsername,
        type: 'channel',
      },
      from: {
        id:
          entity instanceof Api.Channel || entity instanceof Api.Chat
            ? Number((entity as any).id)
            : 0,
        is_bot: false,
        first_name:
          (entity as any).title ||
          (entity as any).username ||
          normalizedUsername,
        username: (entity as any).username || normalizedUsername,
      },
      // Caption for media posts lives in msg.message
      text: msg.message || undefined,
      caption: msg.message || undefined,
    };

    // Metadata only — media bytes are downloaded later, per product.
    if (msg.media instanceof Api.MessageMediaPhoto) {
      messageData.type = 'photo';
      messageData.mediaUrl = `telegram_photo_${msg.id}`;
      const photo = msg.media.photo;
      if (photo instanceof Api.Photo) {
        const sizes = photo.sizes;
        if (sizes && sizes.length > 0) {
          const largestSize = sizes[sizes.length - 1];
          if (largestSize instanceof Api.PhotoSize) {
            messageData.photo = [
              {
                file_id: `photo_${msg.id}`,
                file_unique_id: photo.id.toString(),
                width: largestSize.w,
                height: largestSize.h,
                file_size: largestSize.size,
              },
            ];
          }
        }
      }
    } else if (msg.media instanceof Api.MessageMediaDocument) {
      messageData.type = 'document';
      messageData.mediaUrl = `telegram_document_${msg.id}`;
    } else if (!msg.media) {
      messageData.type = 'text';
    }

    return messageData;
  }

  /**
   * Yield channel messages page-by-page (metadata only, no media download).
   * Newest → oldest. Stops when time window ends or history is exhausted.
   */
  async *iterateChannelMessageBatches(
    channelUsername: string,
    hoursBackOrOptions: number | FetchChannelOptions = 24
  ): AsyncGenerator<TelegramMessageData[], void, unknown> {
    if (!this.client) {
      await this.connect();
    }
    if (!this.client) {
      throw new Error('Failed to connect to Telegram');
    }

    const options: FetchChannelOptions =
      typeof hoursBackOrOptions === 'number'
        ? { hoursBack: hoursBackOrOptions }
        : { ...hoursBackOrOptions };

    // Prefer monthsBack; deprecated fetchAll ⇒ 6 months
    let cutoffTime: number;
    let windowLabel: string;
    if (options.monthsBack != null || options.fetchAll) {
      const months = options.monthsBack ?? 6;
      const cutoff = new Date();
      cutoff.setMonth(cutoff.getMonth() - months);
      cutoffTime = Math.floor(cutoff.getTime() / 1000);
      windowLabel = `last ${months} months`;
    } else {
      const hours = options.hoursBack ?? 24;
      cutoffTime = Math.floor((Date.now() - hours * 60 * 60 * 1000) / 1000);
      windowLabel = `last ${hours}h`;
    }

    const normalizedUsername = channelUsername.replace('@', '');
    console.log(
      `[Telegram MTProto] Listing messages from @${normalizedUsername} (${windowLabel}, metadata only)...`
    );

    const entity = await this.resolveChannelEntity(normalizedUsername);
    let offsetId = 0;
    const limit = 100;
    let total = 0;

    while (true) {
      const messages = await this.client.getMessages(entity, {
        limit,
        offsetId,
      });

      if (messages.length === 0) break;

      const batch: TelegramMessageData[] = [];
      let hitCutoff = false;

      for (const msg of messages) {
        if (!(msg instanceof Api.Message)) continue;

        const date = messageDateSeconds(msg);
        if (date < cutoffTime) {
          hitCutoff = true;
          break;
        }

        batch.push(this.mapApiMessage(msg, entity, normalizedUsername));
        offsetId = msg.id;
      }

      if (batch.length > 0) {
        total += batch.length;
        console.log(
          `[Telegram MTProto] Listed ${total} messages (page ${batch.length})...`
        );
        yield batch;
      }

      if (hitCutoff || messages.length < limit) break;
    }

    console.log(
      `[Telegram MTProto] Done listing @${normalizedUsername}: ${total} messages`
    );
  }

  /**
   * Fetch all matching messages (metadata only). Prefer iterate + process for backfill.
   */
  async fetchChannelMessages(
    channelUsername: string,
    hoursBackOrOptions: number | FetchChannelOptions = 24
  ): Promise<TelegramMessageData[]> {
    const all: TelegramMessageData[] = [];
    for await (const batch of this.iterateChannelMessageBatches(
      channelUsername,
      hoursBackOrOptions
    )) {
      all.push(...batch);
    }
    return all;
  }

  /**
   * Download media for one message. Retries on TIMEOUT / transient errors.
   */
  async downloadMediaByMessageId(
    channelId: string,
    messageId: number,
    maxAttempts: number = 4
  ): Promise<Buffer | null> {
    if (!this.client) {
      await this.connect();
    }
    if (!this.client) {
      throw new Error('Failed to connect to Telegram');
    }

    const normalizedChannelId = channelId.replace('@', '');

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const entity = await this.resolveChannelEntity(normalizedChannelId);
        const messages = await this.client.getMessages(entity, {
          ids: [messageId],
        });

        if (!messages || messages.length === 0) {
          logger.debug(`⚠️ Could not find message ${messageId} in channel`);
          return null;
        }

        const message = messages[0];
        if (!message.media) {
          logger.debug(`⚠️ Message ${messageId} has no media`);
          return null;
        }

        const buffer = await this.client.downloadMedia(message, {});
        if (buffer && Buffer.isBuffer(buffer)) {
          return buffer;
        }
        return null;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const retryable =
          /TIMEOUT|FLOOD|CONNECTION|NETWORK|DISCONNECT/i.test(msg) ||
          msg === 'TIMEOUT';

        if (attempt < maxAttempts && retryable) {
          const delayMs = 1500 * attempt;
          console.log(
            `[Telegram MTProto] Download msg ${messageId} attempt ${attempt}/${maxAttempts} failed (${msg}), retry in ${delayMs}ms...`
          );
          await sleep(delayMs);
          continue;
        }

        logServerError(
          `[Telegram MTProto] Error downloading media for message ${messageId}:`,
          error
        );
        return null;
      }
    }

    return null;
  }
}

export const telegramMTProtoFetcher = new TelegramMTProtoFetcher();
