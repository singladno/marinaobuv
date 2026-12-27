/**
 * Telegram Parser Service
 * Parses Telegram channel messages and creates products
 */

import { PrismaClient, ProductSource } from '@prisma/client';
import { telegramFetcher } from '../telegram-fetcher';
import {
  isAuthKeyDuplicated,
  telegramMTProtoFetcher,
} from '../telegram-mtproto-fetcher';
import { createSlug, generateArticleNumber } from './product-creation-mappers';
import { env } from '../env';
import { uploadImage, getObjectKey, getPublicUrl } from '../storage';
import { logger, logServerError } from '@/lib/server/logger';
import {
  getTelegramChannels,
  normalizeChannelId,
  type TelegramChannelConfig,
  type TelegramParserProfile,
} from '../telegram-channels';
import { getTextModel, getVisionModel } from '../llm-models';
import {
  generateMarketCardImage,
  type MarketCardCopy,
} from './market-card-image-service';
import {
  groqChatCompletion,
  isLlmQuotaExhausted,
  isLlmRateLimitError,
  llmQuotaExceededMessage,
} from './groq-api-wrapper';

interface TelegramMessageGroup {
  messageIds: string[];
  text: string;
  images: Array<{
    url: string;
    fileId?: string;
    buffer?: Buffer;
    tgMessageId?: bigint;
  }>;
  authorId: number | null;
  authorUsername: string | null;
  authorName: string | null;
  timestamp: number;
}

interface ParsedProductData {
  location: string | null;
  description: string;
}

export interface ParseChannelOptions {
  hoursBack?: number;
  /** Backfill window in months (default used by backfill script: 6). */
  monthsBack?: number;
  /** @deprecated Use monthsBack. Treated as monthsBack=6. */
  fetchAll?: boolean;
  /** Stop taking new posts after this epoch ms; the rest stays for the next run. */
  deadline?: number;
  /** Called after each created product so callers can record partial progress. */
  onProgress?: (messagesRead: number, productsCreated: number) => void;
}

export class TelegramParser {
  constructor(private prisma: PrismaClient) {}

  /**
   * Extract location from message text (profile-aware).
   */
  private extractLocation(
    text: string,
    profile: TelegramParserProfile
  ): string | null {
    if (profile === 'cosmetics') {
      const parts: string[] = [];
      const sadovod = text.match(/(?:ТК\s*)?САДОВОД|Садовод/i);
      if (sadovod) parts.push('ТК Садовод');
      const corpus = text.match(/Корпус\s*([^\n✅]+)/i);
      if (corpus) parts.push(`Корпус ${corpus[1].trim()}`);
      const line = text.match(
        /(\d+\s*Линя[^\n✅]*|Линия\s*[^\n✅]+|линия\s*[^\n✅]+)/i
      );
      if (line) parts.push(line[1].trim());
      const place = text.match(/место\s*([^\n✅]+)/i);
      if (place && !line?.[0]?.toLowerCase().includes('место')) {
        parts.push(`место ${place[1].trim()}`);
      }
      return parts.length > 0 ? parts.join(', ') : null;
    }

    if (profile === 'household' || profile === 'market') {
      const parts: string[] = [];
      const place = text.match(/Место\s*:\s*([^\n]+)/i);
      if (place) parts.push(place[1].trim());
      const pav = text.match(/Пав\.?\s*[^\n]+/i);
      if (pav) parts.push(pav[0].trim());
      return parts.length > 0 ? parts.join(', ') : null;
    }

    // Flowers / default: "Линия 32-61/63 павильон"
    const locationPattern =
      /(?:Линия|линия|Павильон|павильон|Ряд|ряд)\s*([^\n]+)/i;
    const match = text.match(locationPattern);
    if (match) {
      return match[1].trim();
    }
    return null;
  }

  /** Extract phone from caption, e.g. "Тел: +79057763066". */
  private extractPhone(text: string): string | null {
    const match = text.match(/Тел\s*:\s*(\+?\d[\d\s\-()]+)/i);
    if (!match) return null;
    const digits = match[1].replace(/[^\d+]/g, '');
    return digits.length >= 10 ? digits : null;
  }

  /**
   * Group Telegram messages by author and sequence
   * Groups images + text messages from the same author into one product
   * Rules:
   * - Images should come first, then text messages
   * - If text appears first, look backwards for images from the same author
   */
  /**
   * One Telegram post = one product.
   * - Album (same groupedId): merge only those media parts
   * - Single message with media + caption: one product
   * Never glue neighboring posts by time/author.
   */
  private groupMessages(
    messages: Array<{
      id: string;
      tgMessageId: number | bigint;
      fromId: number | null;
      fromUsername: string | null;
      fromFirstName: string | null;
      text: string | null;
      caption: string | null;
      mediaUrl: string | null;
      type: string | null;
      date: number;
      tgMessageIdBigInt?: bigint;
      groupedId?: string | null;
    }>
  ): TelegramMessageGroup[] {
    type Msg = (typeof messages)[0];
    const sorted = [...messages].sort((a, b) => {
      if (a.date !== b.date) return a.date - b.date;
      return Number(a.tgMessageId) - Number(b.tgMessageId);
    });

    const hasText = (msg: Msg) => !!(msg.text || msg.caption);
    const hasImage = (msg: Msg) =>
      (msg.type === 'photo' || msg.type === 'document') && !!msg.mediaUrl;

    const toImage = (msg: Msg) => {
      const tgMessageId = msg.tgMessageIdBigInt || (msg as any).tgMessageId;
      return {
        url: msg.mediaUrl || `telegram_photo_${msg.id}`,
        fileId: msg.mediaUrl || undefined,
        buffer: (msg as any).mediaBuffer as Buffer | undefined,
        tgMessageId: tgMessageId ? BigInt(tgMessageId.toString()) : undefined,
      };
    };

    const buildGroup = (parts: Msg[]): TelegramMessageGroup | null => {
      const images = parts.filter(hasImage).map(toImage);
      const textParts = parts
        .map(m => m.text || m.caption || '')
        .filter(Boolean);
      // Prefer the longest caption (album caption is usually on one part)
      const text = textParts.sort((a, b) => b.length - a.length)[0] || '';
      if (images.length === 0 || !text) return null;

      const head = parts[0];
      return {
        messageIds: parts.map(m => m.id),
        text,
        images,
        authorId: head.fromId,
        authorUsername: head.fromUsername,
        authorName: head.fromFirstName || head.fromUsername || 'Unknown',
        timestamp: head.date,
      };
    };

    const used = new Set<string>();
    const groups: TelegramMessageGroup[] = [];

    // 1) Albums: only messages that share Telegram groupedId
    const albums = new Map<string, Msg[]>();
    for (const msg of sorted) {
      if (!msg.groupedId) continue;
      const list = albums.get(msg.groupedId) || [];
      list.push(msg);
      albums.set(msg.groupedId, list);
    }

    for (const albumMsgs of albums.values()) {
      albumMsgs.forEach(m => used.add(m.id));
      const group = buildGroup(albumMsgs);
      if (group) groups.push(group);
    }

    // 2) Standalone posts: media + text in the SAME message only
    for (const msg of sorted) {
      if (used.has(msg.id)) continue;
      if (!hasImage(msg) || !hasText(msg)) continue;
      const group = buildGroup([msg]);
      if (group) {
        groups.push(group);
        used.add(msg.id);
      }
    }

    return groups;
  }

  /**
   * Get or create provider from Telegram user data
   */
  private async getOrCreateProvider(
    telegramId: number | null,
    telegramUsername: string | null,
    location: string | null,
    phone: string | null = null
  ): Promise<string> {
    const patchMissing = async (
      id: string,
      current: {
        location: string | null;
        phone: string | null;
        telegramId: bigint | null;
        telegramUsername: string | null;
      }
    ) => {
      const data: {
        location?: string;
        phone?: string;
        telegramId?: number;
        telegramUsername?: string;
      } = {};
      if (location && !current.location) data.location = location;
      if (phone && !current.phone) data.phone = phone;
      if (telegramId && !current.telegramId) data.telegramId = telegramId;
      if (telegramUsername && !current.telegramUsername) {
        data.telegramUsername = telegramUsername;
      }
      if (Object.keys(data).length > 0) {
        await this.prisma.provider.update({ where: { id }, data });
      }
    };

    if (phone) {
      const byPhone = await this.prisma.provider.findFirst({
        where: { phone },
      });
      if (byPhone) {
        await patchMissing(byPhone.id, byPhone);
        return byPhone.id;
      }
    }

    // Try to find by telegramId first
    if (telegramId) {
      const byTelegramId = await this.prisma.provider.findFirst({
        where: { telegramId: telegramId },
      });
      if (byTelegramId) {
        await patchMissing(byTelegramId.id, byTelegramId);
        return byTelegramId.id;
      }
    }

    // Try by telegramUsername
    if (telegramUsername) {
      const byUsername = await this.prisma.provider.findFirst({
        where: { telegramUsername: telegramUsername },
      });
      if (byUsername) {
        await patchMissing(byUsername.id, byUsername);
        return byUsername.id;
      }
    }

    // Create new provider
    const providerName =
      phone || telegramUsername || `Telegram User ${telegramId || 'Unknown'}`;
    const created = await this.prisma.provider.create({
      data: {
        name: providerName,
        phone: phone || null,
        telegramId: telegramId || null,
        telegramUsername: telegramUsername || null,
        location: location || null,
      },
    });

    return created.id;
  }

  /**
   * Download image from Telegram by message ID
   */
  private async downloadTelegramImageByMessageId(
    tgMessageId: bigint,
    channelId: string
  ): Promise<Buffer | null> {
    try {
      if (!channelId) {
        logger.error(
          `❌ No channel ID available for downloading message ${tgMessageId}`
        );
        return null;
      }

      return await telegramMTProtoFetcher.downloadMediaByMessageId(
        channelId,
        Number(tgMessageId)
      );
    } catch (error) {
      logServerError(
        `❌ Error downloading image for message ${tgMessageId}:`,
        error
      );
      return null;
    }
  }

  private isTelegramPlaceholderUrl(url: string | null | undefined): boolean {
    if (!url) return false;
    return (
      url.startsWith('telegram_photo_') || url.startsWith('telegram_document_')
    );
  }

  /** Download media buffers for one product group right before create. */
  private async downloadGroupMedia(
    group: TelegramMessageGroup,
    chatId: string
  ): Promise<void> {
    for (let i = 0; i < group.images.length; i++) {
      const image = group.images[i];
      if (image.buffer && Buffer.isBuffer(image.buffer)) continue;

      const tgMessageId = image.tgMessageId;
      if (!tgMessageId) {
        console.log(
          `  ⚠️ Image ${i + 1}/${group.images.length}: no tgMessageId, skip download`
        );
        continue;
      }

      console.log(
        `  📥 Image ${i + 1}/${group.images.length}: downloading message ${tgMessageId}...`
      );
      const buffer = await this.downloadTelegramImageByMessageId(
        tgMessageId,
        chatId
      );
      if (buffer) {
        image.buffer = buffer;
        console.log(
          `  ✅ Image ${i + 1}/${group.images.length}: ${buffer.length} bytes`
        );
      } else {
        console.log(
          `  ⚠️ Image ${i + 1}/${group.images.length}: download failed`
        );
      }
    }
  }

  /**
   * Upload Telegram images to S3
   */
  private async uploadTelegramImagesToS3(
    productId: string,
    images: Array<{
      url: string;
      fileId?: string;
      buffer?: Buffer;
      tgMessageId?: bigint;
    }>,
    chatId?: string
  ): Promise<Array<{ url: string; key: string }>> {
    const uploadedImages: Array<{ url: string; key: string }> = [];

    for (let i = 0; i < images.length; i++) {
      const image = images[i];

      try {
        let imageBuffer: Buffer | null = null;
        let contentType = 'image/jpeg';

        if (image.buffer && Buffer.isBuffer(image.buffer)) {
          imageBuffer = image.buffer;
        } else if (image.url && !this.isTelegramPlaceholderUrl(image.url)) {
          const response = await fetch(image.url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; MarinaObuvBot/1.0)',
            },
          });
          if (!response.ok) {
            logger.debug(
              `⚠️ Failed to download image ${i + 1}: ${response.statusText}`
            );
            continue;
          }
          imageBuffer = Buffer.from(await response.arrayBuffer());
          contentType = response.headers.get('content-type') || 'image/jpeg';
        } else if (
          this.isTelegramPlaceholderUrl(image.url) &&
          image.tgMessageId &&
          chatId
        ) {
          imageBuffer = await this.downloadTelegramImageByMessageId(
            image.tgMessageId,
            chatId
          );
          if (!imageBuffer) {
            logger.debug(
              `⚠️ Failed to re-download image ${i + 1} from Telegram`
            );
            continue;
          }
        } else {
          logger.debug(
            `⚠️ Skipping image ${i + 1}: no buffer, valid URL, or message ID`
          );
          continue;
        }

        if (!imageBuffer) {
          continue;
        }

        // Upload to S3
        const ext = contentType.split('/')[1] || 'jpg';
        const s3Key = getObjectKey({ productId, ext });
        const uploadSuccess = await uploadImage(
          s3Key,
          imageBuffer,
          contentType
        );

        if (uploadSuccess) {
          const publicUrl = getPublicUrl(s3Key);
          uploadedImages.push({
            url: publicUrl,
            key: s3Key,
          });
          logger.debug(`✅ Uploaded image ${i + 1} to S3: ${publicUrl}`);
        } else {
          logger.error(`❌ Failed to upload image ${i + 1} to S3`);
        }
      } catch (error) {
        logServerError(`❌ Error uploading image ${i + 1}:`, error);
        continue;
      }
    }

    return uploadedImages;
  }

  /**
   * Analyze Telegram product with GROQ
   */
  private async analyzeTelegramProductWithGroq(
    textContent: string,
    imageCount: number,
    profile: TelegramParserProfile
  ): Promise<{
    name: string;
    description: string;
    buyPrice: number;
    pricePair: number;
    sizes?: Array<{ size: string; count: number }>;
  }> {
    if (!textContent || imageCount === 0) {
      throw new Error(
        `No valid content for LLM analysis: text=${!!textContent}, images=${imageCount}`
      );
    }

    const { Groq } = await import('groq-sdk');
    const { getGroqConfig } = await import('../groq-proxy-config');
    const { groqChatCompletion } = await import('./groq-api-wrapper');

    let systemPrompt: string;
    let userPrompt: string;
    let defaultName: string;

    if (profile === 'cosmetics') {
      const {
        TELEGRAM_COSMETICS_ANALYSIS_SYSTEM_PROMPT,
        TELEGRAM_COSMETICS_ANALYSIS_USER_PROMPT,
      } = await import('../prompts/telegram-cosmetics-analysis-prompts');
      systemPrompt = TELEGRAM_COSMETICS_ANALYSIS_SYSTEM_PROMPT;
      userPrompt = TELEGRAM_COSMETICS_ANALYSIS_USER_PROMPT(
        textContent,
        imageCount
      );
      defaultName = 'Косметика';
    } else if (profile === 'household') {
      const {
        TELEGRAM_HOUSEHOLD_ANALYSIS_SYSTEM_PROMPT,
        TELEGRAM_HOUSEHOLD_ANALYSIS_USER_PROMPT,
      } = await import('../prompts/telegram-household-analysis-prompts');
      systemPrompt = TELEGRAM_HOUSEHOLD_ANALYSIS_SYSTEM_PROMPT;
      userPrompt = TELEGRAM_HOUSEHOLD_ANALYSIS_USER_PROMPT(
        textContent,
        imageCount
      );
      defaultName = 'Хозтовары';
    } else {
      const {
        TELEGRAM_FLOWER_ANALYSIS_SYSTEM_PROMPT,
        TELEGRAM_FLOWER_ANALYSIS_USER_PROMPT,
      } = await import('../prompts/telegram-flower-analysis-prompts');
      systemPrompt = TELEGRAM_FLOWER_ANALYSIS_SYSTEM_PROMPT;
      userPrompt = TELEGRAM_FLOWER_ANALYSIS_USER_PROMPT(
        textContent,
        imageCount
      );
      defaultName = 'Искусственные цветы';
    }

    const groqConfig = await getGroqConfig();
    const groq = new Groq(groqConfig);

    const response = await groqChatCompletion(
      groq,
      {
        model: getTextModel(),
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: userPrompt,
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: 800,
      },
      `telegram-analysis-${Date.now()}`,
      {
        maxRetries: 5,
        baseDelayMs: 2000,
        maxDelayMs: 60000,
        timeoutMs: 120000,
      }
    );

    if (!('choices' in response)) {
      throw new Error('Unexpected response type from LLM API');
    }

    const rawContent = response.choices[0].message.content || '{}';
    const analysisResult = JSON.parse(rawContent);

    const buyPrice =
      typeof analysisResult.unitPrice === 'number'
        ? analysisResult.unitPrice
        : 0;
    const pricePair =
      typeof analysisResult.sellPrice === 'number'
        ? analysisResult.sellPrice
        : buyPrice * 1.3;

    let sizes: Array<{ size: string; count: number }> | undefined;
    // Cosmetics: always 24 pcs per position (channel "ряд N шт" is only for unitPrice)
    if (profile === 'cosmetics') {
      sizes = [{ size: 'шт', count: 24 }];
    } else if (profile === 'household') {
      const qty =
        typeof analysisResult.amount === 'number'
          ? analysisResult.amount
          : null;
      if (qty != null && qty > 0) {
        sizes = [{ size: 'шт', count: qty }];
      } else if (analysisResult.sizes && Array.isArray(analysisResult.sizes)) {
        sizes = analysisResult.sizes.map((s: any) => ({
          size: s.size,
          count: s.count || 1,
        }));
      }
    } else if (analysisResult.sizes && Array.isArray(analysisResult.sizes)) {
      sizes = analysisResult.sizes.map((s: any) => ({
        size: s.size,
        count: s.count || 1,
      }));
    }

    const name = analysisResult.name || defaultName;
    const description = analysisResult.description || '';

    logger.debug(
      `✅ LLM analysis completed: name="${name}", buy=${buyPrice}, sell=${pricePair}, sizes=${sizes?.length || 0}`
    );

    return { name, description, buyPrice, pricePair, sizes };
  }

  /**
   * Analyze market photo + manager caption with Vision LLM (e.g. Immers qwen3.6-35b-a3b)
   * and extract product card fields, supplier contacts, and infographic copy.
   */
  private async analyzeMarketProductWithVision(
    textContent: string,
    imageBuffer: Buffer
  ): Promise<{
    name: string;
    description: string;
    buyPrice: number;
    pricePair: number;
    sizes?: Array<{ size: string; count: number }>;
    supplierName: string | null;
    supplierPhone: string | null;
    supplierLocation: string | null;
    cardCopy: MarketCardCopy;
  }> {
    const {
      TELEGRAM_MARKET_ANALYSIS_SYSTEM_PROMPT,
      TELEGRAM_MARKET_ANALYSIS_USER_PROMPT,
    } = await import('../prompts/telegram-market-analysis-prompts');
    const { createLlmClient } = await import('../llm-client-config');

    const groq = await createLlmClient();
    const model = getVisionModel();
    const dataUrl = `data:image/jpeg;base64,${imageBuffer.toString('base64')}`;

    const completion = await groqChatCompletion(
      groq,
      {
        model,
        messages: [
          {
            role: 'system',
            content: TELEGRAM_MARKET_ANALYSIS_SYSTEM_PROMPT,
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: TELEGRAM_MARKET_ANALYSIS_USER_PROMPT(textContent),
              },
              {
                type: 'image_url',
                image_url: { url: dataUrl },
              },
            ] as any,
          },
        ],
        temperature: 0.2,
        max_tokens: 4000,
      },
      `telegram-market-vision-${Date.now()}`,
      {
        maxRetries: 5,
        baseDelayMs: 2000,
        maxDelayMs: 60000,
        timeoutMs: 120000,
        disableSdkRetries: true,
      }
    );

    if (!('choices' in completion)) {
      throw new Error('Unexpected response type from Vision LLM API');
    }

    const responseText = completion.choices[0]?.message?.content;
    if (!responseText) {
      throw new Error('Empty Vision LLM response for market profile');
    }

    const cleanedResponse = responseText
      .replace(/```json\n?/g, '')
      .replace(/```\n?/g, '')
      .trim();
    const jsonMatch = cleanedResponse.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleanedResponse);

    const buyPrice =
      typeof parsed.unitPrice === 'number' && parsed.unitPrice > 0
        ? parsed.unitPrice
        : 0;
    const pricePair =
      typeof parsed.sellPrice === 'number' && parsed.sellPrice > 0
        ? parsed.sellPrice
        : Math.round(buyPrice * 1.3);

    let sizes: Array<{ size: string; count: number }> | undefined;
    const qty = typeof parsed.amount === 'number' ? parsed.amount : null;
    if (qty != null && qty > 0) {
      sizes = [{ size: 'шт', count: qty }];
    } else if (Array.isArray(parsed.sizes) && parsed.sizes.length > 0) {
      sizes = parsed.sizes.map((s: any) => ({
        size: String(s.size || 'шт'),
        count: Number(s.count) || 1,
      }));
    }

    const name =
      typeof parsed.name === 'string' && parsed.name.trim()
        ? parsed.name.trim()
        : 'Товар с рынка';
    const description =
      typeof parsed.description === 'string' ? parsed.description.trim() : '';

    const supplierName =
      typeof parsed.supplierName === 'string' && parsed.supplierName.trim()
        ? parsed.supplierName.trim()
        : null;
    const supplierPhoneRaw =
      typeof parsed.supplierPhone === 'string' && parsed.supplierPhone.trim()
        ? parsed.supplierPhone.replace(/[^\d+]/g, '')
        : null;
    const supplierPhone =
      supplierPhoneRaw && supplierPhoneRaw.length >= 10
        ? supplierPhoneRaw
        : null;
    const supplierLocation =
      typeof parsed.supplierLocation === 'string' &&
      parsed.supplierLocation.trim()
        ? parsed.supplierLocation.trim()
        : null;

    const cardBullets = Array.isArray(parsed.cardBullets)
      ? parsed.cardBullets
          .filter(
            (b: unknown): b is string =>
              typeof b === 'string' && b.trim().length > 0
          )
          .slice(0, 3)
      : [];

    const cardCopy: MarketCardCopy = {
      name,
      cardHeadline:
        typeof parsed.cardHeadline === 'string' && parsed.cardHeadline.trim()
          ? parsed.cardHeadline.trim()
          : name,
      cardSubheadline:
        typeof parsed.cardSubheadline === 'string' &&
        parsed.cardSubheadline.trim()
          ? parsed.cardSubheadline.trim()
          : 'Отличное качество по выгодной цене',
      cardBullets,
      cardScene:
        typeof parsed.cardScene === 'string' && parsed.cardScene.trim()
          ? parsed.cardScene.trim()
          : 'светлый современный интерьер, студийный свет',
    };

    logger.debug(
      `✅ Market Vision analysis: name="${name}", buy=${buyPrice}, sell=${pricePair} (+30%), supplier=${supplierName || supplierPhone || 'none'}`
    );

    return {
      name,
      description,
      buyPrice,
      pricePair,
      sizes,
      supplierName,
      supplierPhone,
      supplierLocation,
      cardCopy,
    };
  }

  /**
   * Create product from message group with S3 upload and GROQ analysis
   */
  private async resolveCategory(profile: TelegramParserProfile) {
    if (profile === 'cosmetics') {
      // Prefer dedicated beauty category. Do NOT match «Автокосметика» via substring «космет».
      let category = await this.prisma.category.findFirst({
        where: {
          OR: [
            { slug: 'cosmetics' },
            { slug: 'kosmetika' },
            { name: { equals: 'Косметика', mode: 'insensitive' } },
          ],
        },
      });
      if (!category) {
        category = await this.prisma.category.findFirst({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'космет', mode: 'insensitive' } },
                  { slug: { contains: 'cosmet', mode: 'insensitive' } },
                  { slug: { contains: 'kosmet', mode: 'insensitive' } },
                ],
              },
              {
                NOT: {
                  OR: [
                    { name: { contains: 'авто', mode: 'insensitive' } },
                    { slug: { contains: 'avto', mode: 'insensitive' } },
                    { slug: { contains: 'auto', mode: 'insensitive' } },
                    { path: { contains: 'avto', mode: 'insensitive' } },
                    { path: { contains: 'auto', mode: 'insensitive' } },
                  ],
                },
              },
            ],
          },
        });
      }
      if (!category) {
        category = await this.prisma.category.create({
          data: {
            name: 'Косметика',
            slug: 'cosmetics',
            path: 'cosmetics',
            isActive: true,
            sort: 100,
          },
        });
      }
      return category;
    }

    if (profile === 'household' || profile === 'market') {
      let category = await this.prisma.category.findFirst({
        where: {
          OR: [
            { slug: 'household' },
            { slug: 'hoztovary' },
            { name: { equals: 'Хозтовары', mode: 'insensitive' } },
          ],
        },
      });
      if (!category) {
        category = await this.prisma.category.findFirst({
          where: {
            OR: [
              { name: { contains: 'хозтов', mode: 'insensitive' } },
              { name: { contains: 'кухн', mode: 'insensitive' } },
              { slug: { contains: 'household', mode: 'insensitive' } },
            ],
          },
        });
      }
      if (!category) {
        category = await this.prisma.category.create({
          data: {
            name: 'Хозтовары',
            slug: 'household',
            path: 'household',
            isActive: true,
            sort: 110,
          },
        });
      }
      return category;
    }

    let defaultCategory = await this.prisma.category.findFirst({
      where: { slug: 'flowers' },
    });

    if (!defaultCategory) {
      defaultCategory = await this.prisma.category.findFirst({
        where: {
          OR: [
            { name: { contains: 'цвет', mode: 'insensitive' } },
            { name: { contains: 'flower', mode: 'insensitive' } },
          ],
        },
      });
    }

    if (!defaultCategory) {
      defaultCategory = await this.prisma.category.findFirst({
        where: { isActive: true },
        orderBy: { sort: 'asc' },
      });
    }

    if (!defaultCategory) {
      throw new Error(
        'No category found. Please create at least one category.'
      );
    }

    return defaultCategory;
  }

  private async createProductFromGroup(
    group: TelegramMessageGroup,
    _parsedData: ParsedProductData,
    providerId: string,
    channel: TelegramChannelConfig
  ): Promise<string> {
    const defaultCategory = await this.resolveCategory(channel.profile);

    // Market profile: Vision LLM (photo + caption) -> AI infographic card -> S3 + Product
    if (channel.profile === 'market') {
      return this.createMarketProductFromGroup(
        group,
        providerId,
        channel,
        defaultCategory.id
      );
    }

    // Run LLM analysis FIRST — never create a product or mark messages processed if LLM fails
    logger.debug(`🤖 Analyzing Telegram group with LLM...`);
    const analysis = await this.analyzeTelegramProductWithGroq(
      group.text,
      group.images.length,
      channel.profile
    );

    const product = await this.prisma.product.create({
      data: {
        name: analysis.name,
        slug: createSlug(`telegram-product-${Date.now()}`),
        article: generateArticleNumber(),
        categoryId: defaultCategory.id,
        providerId,
        pricePair: analysis.pricePair,
        buyPrice: analysis.buyPrice,
        currency: 'RUB',
        description: analysis.description.substring(0, 2000),
        source: 'TG' as ProductSource,
        measurementUnit: 'PIECES',
        ...(analysis.sizes ? { sizes: analysis.sizes } : {}),
        sourceMessageIds: group.messageIds,
        isActive: true,
        batchProcessingStatus: 'completed',
      },
    });

    const channelId = channel.id;

    logger.debug(
      `📤 Uploading ${group.images.length} images to S3 for product ${product.id}...`
    );
    const uploadedImages = await this.uploadTelegramImagesToS3(
      product.id,
      group.images,
      channelId
    );

    if (uploadedImages.length === 0) {
      logger.debug(
        `⚠️ No images uploaded for product ${product.id}, deleting product`
      );
      await this.prisma.product.delete({ where: { id: product.id } });
      throw new Error('No images could be uploaded to S3');
    }

    // Create product images with S3 URLs
    for (let i = 0; i < uploadedImages.length; i++) {
      const uploaded = uploadedImages[i];
      await this.prisma.productImage.create({
        data: {
          productId: product.id,
          url: uploaded.url,
          key: uploaded.key,
          sort: i,
          isPrimary: i === 0,
          color: 'разноцветный',
          isActive: true,
        },
      });
    }

    // Mark messages as processed
    await this.prisma.telegramMessage.updateMany({
      where: { id: { in: group.messageIds } },
      data: { processed: true },
    });

    logger.debug(
      `✅ Created product ${product.id} from ${group.messageIds.length} messages`
    );
    return product.id;
  }

  /**
   * Market profile pipeline:
   * 1. Ensure first photo buffer is downloaded
   * 2. Vision LLM reads product from photo + parses price/qty/supplier from caption
   * 3. Resolve/upsert supplier Provider from caption (not manager's Telegram account)
   * 4. Save original market photo to S3 as sourceScreenshotUrl
   * 5. Generate marketplace-ready infographic card image (fallback to original if unavailable)
   * 6. Create active Product + ProductImages
   */
  private async createMarketProductFromGroup(
    group: TelegramMessageGroup,
    fallbackProviderId: string,
    channel: TelegramChannelConfig,
    categoryId: string
  ): Promise<string> {
    if (group.images.length === 0) {
      throw new Error('Market profile requires at least one product photo');
    }

    const firstImg = group.images[0];
    let firstBuffer: Buffer | null =
      firstImg.buffer && Buffer.isBuffer(firstImg.buffer)
        ? firstImg.buffer
        : null;

    if (!firstBuffer && firstImg.tgMessageId) {
      firstBuffer = await this.downloadTelegramImageByMessageId(
        firstImg.tgMessageId,
        channel.id
      );
      if (firstBuffer) firstImg.buffer = firstBuffer;
    }

    if (!firstBuffer) {
      throw new Error('Failed to download source photo for market product');
    }

    // 1. Vision + text analysis
    const analysis = await this.analyzeMarketProductWithVision(
      group.text,
      firstBuffer
    );

    // 2. Resolve supplier from caption if present
    let effectiveProviderId = fallbackProviderId;
    if (analysis.supplierPhone || analysis.supplierName) {
      const existingByPhone = analysis.supplierPhone
        ? await this.prisma.provider.findFirst({
            where: { phone: analysis.supplierPhone },
          })
        : null;

      if (existingByPhone) {
        effectiveProviderId = existingByPhone.id;
      } else {
        const providerName =
          analysis.supplierName && analysis.supplierPhone
            ? `${analysis.supplierName} (${analysis.supplierPhone})`
            : analysis.supplierName || analysis.supplierPhone!;
        const existingByName = await this.prisma.provider.findUnique({
          where: { name: providerName },
        });
        if (existingByName) {
          effectiveProviderId = existingByName.id;
        } else {
          const created = await this.prisma.provider.create({
            data: {
              name: providerName,
              phone: analysis.supplierPhone,
              location: analysis.supplierLocation,
            },
          });
          effectiveProviderId = created.id;
        }
      }
    }

    // 3. Create Product (active immediately)
    const product = await this.prisma.product.create({
      data: {
        name: analysis.name,
        slug: createSlug(`market-product-${Date.now()}`),
        article: generateArticleNumber(),
        categoryId,
        providerId: effectiveProviderId,
        pricePair: analysis.pricePair,
        buyPrice: analysis.buyPrice,
        currency: 'RUB',
        description: analysis.description.substring(0, 2000),
        source: 'TG' as ProductSource,
        measurementUnit: 'PIECES',
        ...(analysis.sizes ? { sizes: analysis.sizes } : {}),
        sourceMessageIds: group.messageIds,
        isActive: true,
        batchProcessingStatus: 'completed',
      },
    });

    // 4. Upload original market photo to S3 as sourceScreenshotUrl
    const origKey = getObjectKey({
      productId: product.id,
      ext: 'jpg',
    });
    await uploadImage(origKey, firstBuffer, 'image/jpeg');
    const origUrl = getPublicUrl(origKey);

    await this.prisma.product.update({
      where: { id: product.id },
      data: {
        sourceScreenshotUrl: origUrl,
        sourceScreenshotKey: origKey,
      },
    });

    // 5. Generate AI infographic product card (fallback to original photo if failed/unconfigured)
    const generatedCard = await generateMarketCardImage(
      firstBuffer,
      'image/jpeg',
      analysis.cardCopy
    );

    if (generatedCard) {
      const ext = generatedCard.mimeType.includes('png')
        ? 'png'
        : generatedCard.mimeType.includes('webp')
          ? 'webp'
          : 'jpg';
      const cardKey = getObjectKey({
        productId: product.id,
        ext,
      });
      await uploadImage(cardKey, generatedCard.buffer, generatedCard.mimeType);
      const cardUrl = getPublicUrl(cardKey);

      await this.prisma.productImage.create({
        data: {
          productId: product.id,
          url: cardUrl,
          key: cardKey,
          sort: 0,
          isPrimary: true,
          color: 'разноцветный',
          isActive: true,
        },
      });
    } else {
      await this.prisma.productImage.create({
        data: {
          productId: product.id,
          url: origUrl,
          key: origKey,
          sort: 0,
          isPrimary: true,
          color: 'разноцветный',
          isActive: true,
        },
      });
    }

    // 6. Upload any additional photos from the same post
    if (group.images.length > 1) {
      const extraUploaded = await this.uploadTelegramImagesToS3(
        product.id,
        group.images.slice(1),
        channel.id
      );
      for (let i = 0; i < extraUploaded.length; i++) {
        await this.prisma.productImage.create({
          data: {
            productId: product.id,
            url: extraUploaded[i].url,
            key: extraUploaded[i].key,
            sort: i + 1,
            isPrimary: false,
            color: 'разноцветный',
            isActive: true,
          },
        });
      }
    }

    // 7. Mark messages as processed
    await this.prisma.telegramMessage.updateMany({
      where: { id: { in: group.messageIds } },
      data: { processed: true },
    });

    logger.debug(
      `✅ Created market AI product ${product.id} (aiCard=${Boolean(generatedCard)})`
    );
    return product.id;
  }

  /**
   * Parse one configured Telegram channel (incremental or full history).
   */
  private extractGroupedId(msgOrPayload: any): string | null {
    if (!msgOrPayload) return null;
    const raw =
      msgOrPayload.groupedId ??
      msgOrPayload.grouped_id ??
      (msgOrPayload as any)?.rawPayload?.groupedId;
    if (raw == null || raw === '') return null;
    return String(raw);
  }

  private async upsertTelegramMessage(
    msg: any,
    channel: TelegramChannelConfig,
    chatId: string
  ): Promise<{
    id: string;
    tgMessageId: number | bigint;
    tgMessageIdBigInt?: bigint;
    fromId: number | null;
    fromUsername: string | null;
    fromFirstName: string | null;
    text: string | null;
    caption: string | null;
    mediaUrl: string | null;
    type: string | null;
    date: number;
    processed: boolean;
    groupedId: string | null;
  }> {
    const tgMessageId = BigInt(msg.message_id);
    const incomingGroupedId = this.extractGroupedId(msg);

    let existing = await this.prisma.telegramMessage.findUnique({
      where: {
        chatId_tgMessageId: { chatId, tgMessageId },
      },
    });

    if (!existing) {
      const numericChatId = msg.chat?.id != null ? String(msg.chat.id) : null;
      const legacyChatIds = [
        'legacy-tg',
        ...(numericChatId ? [numericChatId] : []),
      ];
      const legacy = await this.prisma.telegramMessage.findFirst({
        where: {
          tgMessageId,
          chatId: { in: legacyChatIds },
        },
      });
      if (legacy && legacy.chatId !== chatId) {
        existing = await this.prisma.telegramMessage.update({
          where: { id: legacy.id },
          data: { chatId },
        });
      } else if (legacy) {
        existing = legacy;
      }
    }

    if (existing) {
      const existingDate = existing.date
        ? Number(existing.date)
        : existing.createdAt.getTime() / 1000;
      const raw = existing.rawPayload as any;
      // Refresh groupedId in rawPayload if we now know it
      if (incomingGroupedId && !this.extractGroupedId(raw)) {
        await this.prisma.telegramMessage.update({
          where: { id: existing.id },
          data: {
            rawPayload: { ...(raw || {}), groupedId: incomingGroupedId },
          },
        });
      }
      return {
        id: existing.id,
        tgMessageId: existing.tgMessageId,
        fromId: existing.fromId ? Number(existing.fromId) : null,
        fromUsername: existing.fromUsername,
        fromFirstName: existing.fromFirstName,
        text: existing.text,
        caption: existing.caption,
        mediaUrl: existing.mediaUrl,
        type: existing.type,
        date: existingDate,
        tgMessageIdBigInt: existing.tgMessageId,
        processed: existing.processed,
        groupedId: incomingGroupedId || this.extractGroupedId(raw) || null,
      };
    }

    let messageType = (msg as any).type;
    if (!messageType) {
      if (msg.photo && msg.photo.length > 0) {
        messageType = 'photo';
      } else if (msg.document) {
        messageType = 'document';
      } else {
        messageType = 'text';
      }
    }

    let mediaUrl: string | null = null;
    if ((msg as any).mediaUrl) {
      mediaUrl = (msg as any).mediaUrl;
    } else if (msg.photo && msg.photo.length > 0) {
      const largestPhoto = msg.photo[msg.photo.length - 1];
      // Bot API file_id — only when it looks like a real file_id
      if (
        largestPhoto.file_id &&
        !String(largestPhoto.file_id).startsWith('photo_')
      ) {
        mediaUrl = await telegramFetcher.getFileUrl(largestPhoto.file_id);
      } else {
        mediaUrl = `telegram_photo_${msg.message_id}`;
      }
    } else if (messageType === 'photo') {
      mediaUrl = `telegram_photo_${msg.message_id}`;
    } else if (messageType === 'document') {
      mediaUrl = `telegram_document_${msg.message_id}`;
    }

    const messageDate =
      (msg as any).date || msg.date || Math.floor(Date.now() / 1000);

    const channelUsername = chatId.replace(/^@/, '');
    const fromUsername = msg.from?.username || channelUsername || null;
    const fromFirstName =
      msg.from?.first_name || channel.name || channelUsername || null;

    const saved = await this.prisma.telegramMessage.create({
      data: {
        tgMessageId,
        chatId,
        fromId: msg.from?.id ? BigInt(msg.from.id) : null,
        fromUsername,
        fromFirstName,
        fromLastName: msg.from?.last_name || null,
        type: messageType,
        text: msg.text || null,
        caption: msg.caption || null,
        mediaUrl: mediaUrl || null,
        mediaFileId: msg.photo?.[0]?.file_id || msg.document?.file_id || null,
        mediaWidth: msg.photo?.[0]?.width || null,
        mediaHeight: msg.photo?.[0]?.height || null,
        mediaMimeType: msg.document?.mime_type || null,
        mediaFileSize: msg.document?.file_size || null,
        rawPayload: msg as any,
        date: BigInt(Math.floor(messageDate)),
      },
    });

    return {
      id: saved.id,
      tgMessageId: saved.tgMessageId,
      fromId: saved.fromId ? Number(saved.fromId) : null,
      fromUsername: saved.fromUsername,
      fromFirstName: saved.fromFirstName,
      text: saved.text,
      caption: saved.caption,
      mediaUrl: saved.mediaUrl,
      type: saved.type,
      date: messageDate,
      tgMessageIdBigInt: saved.tgMessageId,
      processed: saved.processed,
      groupedId: incomingGroupedId,
    };
  }

  /**
   * Parse one configured Telegram channel.
   * Flow: list metadata → group posts → for each post: download media → create product → next.
   */
  async parseChannel(
    channel: TelegramChannelConfig,
    options: ParseChannelOptions = {}
  ): Promise<{
    messagesRead: number;
    productsCreated: number;
  }> {
    const hoursBack = options.hoursBack ?? 48;
    const monthsBack = options.monthsBack ?? (options.fetchAll ? 6 : undefined);
    const chatId = normalizeChannelId(channel.id);
    const useMtproto = !!(
      env.TELEGRAM_API_ID &&
      env.TELEGRAM_API_HASH &&
      env.TELEGRAM_PHONE
    );

    console.log(
      monthsBack != null
        ? `[Telegram Parser] Parse ${chatId} (${channel.profile}, last ${monthsBack} months) — one post = one product`
        : `[Telegram Parser] Parse ${chatId} (${channel.profile}, last ${hoursBack}h) — one post = one product`
    );

    type SavedMsg = Awaited<ReturnType<typeof this.upsertTelegramMessage>>;
    const savedMessages: SavedMsg[] = [];
    let mtprotoConnected = false;

    try {
      if (useMtproto) {
        try {
          await telegramMTProtoFetcher.connect();
          mtprotoConnected = true;

          const fetchBatches = async () => {
            for await (const batch of telegramMTProtoFetcher.iterateChannelMessageBatches(
              chatId,
              monthsBack != null ? { monthsBack } : hoursBack
            )) {
              for (const msg of batch) {
                const saved = await this.upsertTelegramMessage(
                  msg,
                  channel,
                  chatId
                );
                savedMessages.push(saved);
              }
            }
          };

          try {
            await fetchBatches();
          } catch (firstError) {
            if (!isAuthKeyDuplicated(firstError)) throw firstError;

            // Session conflict: drop client, wait, reconnect once (do not Bot-API-fallback).
            logServerError(
              '[Telegram Parser] AUTH_KEY_DUPLICATED — recreating MTProto client and retrying once:',
              firstError
            );
            await telegramMTProtoFetcher.forceDestroy();
            mtprotoConnected = false;
            await new Promise(r => setTimeout(r, 5000));
            await telegramMTProtoFetcher.connect({ forceNew: true });
            mtprotoConnected = true;
            savedMessages.length = 0;
            await fetchBatches();
          }
        } catch (error) {
          // Private / numeric channels are not reachable via Bot API — surface the real error.
          const isPublicUsername =
            chatId.startsWith('@') && !/^@-?\d+$/.test(chatId);
          if (
            monthsBack != null ||
            isAuthKeyDuplicated(error) ||
            !isPublicUsername
          ) {
            logServerError(
              '[Telegram Parser] MTProto fetch failed (no Bot API fallback):',
              error
            );
            throw error;
          }

          logServerError(
            '[Telegram Parser] MTProto fetch failed, falling back to Bot API:',
            error
          );

          const botMessages =
            await telegramFetcher.fetchChannelMessagesByUsername(
              chatId,
              hoursBack
            );
          for (const msg of botMessages) {
            savedMessages.push(
              await this.upsertTelegramMessage(msg, channel, chatId)
            );
          }
        }
      } else {
        if (monthsBack != null) {
          throw new Error(
            'Months-back backfill requires MTProto credentials (TELEGRAM_API_ID/HASH/PHONE)'
          );
        }
        const botMessages =
          await telegramFetcher.fetchChannelMessagesByUsername(
            chatId,
            hoursBack
          );
        for (const msg of botMessages) {
          savedMessages.push(
            await this.upsertTelegramMessage(msg, channel, chatId)
          );
        }
      }

      if (savedMessages.length === 0) {
        console.log(`[Telegram Parser] No messages found for ${chatId}`);
        return { messagesRead: 0, productsCreated: 0 };
      }

      const messagesToProcess = savedMessages.filter(msg => !msg.processed);
      console.log(
        `[Telegram Parser] ${savedMessages.length} messages listed, ${messagesToProcess.length} unprocessed`
      );

      if (messagesToProcess.length === 0) {
        return { messagesRead: savedMessages.length, productsCreated: 0 };
      }

      messagesToProcess.sort((a, b) => a.date - b.date);
      const groups = this.groupMessages(messagesToProcess);
      console.log(
        `[Telegram Parser] ${groups.length} product posts to process sequentially`
      );

      if (groups.length === 0 && messagesToProcess.length > 0) {
        console.log(
          `[Telegram Parser] ⚠️ No groups (need image+text within 60s, same author)`
        );
      }

      // Keep MTProto connected while we download media per post
      if (useMtproto && !mtprotoConnected) {
        await telegramMTProtoFetcher.connect();
        mtprotoConnected = true;
      }

      let productsCreated = 0;
      let consecutiveRateLimits = 0;
      options.onProgress?.(savedMessages.length, 0);
      for (let i = 0; i < groups.length; i++) {
        if (options.deadline != null && Date.now() >= options.deadline) {
          console.log(
            `\n[Telegram Parser] Time budget reached; ${groups.length - i} posts left for the next run`
          );
          break;
        }
        const group = groups[i];
        const preview = group.text.replace(/\s+/g, ' ').slice(0, 80);
        console.log(
          `\n[${i + 1}/${groups.length}] Post (${group.images.length} img): ${preview}...`
        );

        try {
          console.log(`  → downloading media...`);
          await this.downloadGroupMedia(group, chatId);

          const location = this.extractLocation(group.text, channel.profile);
          const phone = this.extractPhone(group.text);

          const providerUsername =
            group.authorUsername || chatId.replace(/^@/, '');
          const providerId = await this.getOrCreateProvider(
            group.authorId,
            providerUsername,
            location,
            phone
          );

          console.log(`  → analyzing & creating product via LLM...`);
          const productId = await this.createProductFromGroup(
            group,
            {
              location,
              description: group.text,
            },
            providerId,
            channel
          );

          productsCreated++;
          consecutiveRateLimits = 0;
          options.onProgress?.(savedMessages.length, productsCreated);
          console.log(`  ✅ [${i + 1}/${groups.length}] product ${productId}`);
        } catch (error) {
          console.error(
            `  ❌ [${i + 1}/${groups.length}] failed:`,
            error instanceof Error ? error.message : error
          );
          logServerError(`[Telegram Parser] Error processing group:`, error);

          if (isLlmRateLimitError(error)) {
            consecutiveRateLimits++;
          } else {
            consecutiveRateLimits = 0;
          }

          // Quota windows last hours; hammering the rest of the batch only
          // burns the channel timeout and leaves the run looking "stuck".
          // A single-post channel never reaches 3 failures, so treat the
          // last post's rate limit as fatal too.
          if (
            isLlmQuotaExhausted(error) ||
            consecutiveRateLimits >= 3 ||
            (consecutiveRateLimits > 0 && i === groups.length - 1)
          ) {
            throw new Error(llmQuotaExceededMessage(error));
          }
        } finally {
          // Drop decoded media so long runs do not grow memory per post.
          for (const image of group.images) image.buffer = undefined;
        }
      }

      console.log(
        `\n[Telegram Parser] Done ${chatId}: ${savedMessages.length} messages, ${productsCreated}/${groups.length} products created`
      );

      return {
        messagesRead: savedMessages.length,
        productsCreated,
      };
    } finally {
      if (mtprotoConnected) {
        await telegramMTProtoFetcher.disconnect();
      }
    }
  }

  /**
   * Parse all configured Telegram channels (last N hours each).
   * Backward-compatible entry used by cron / test scripts.
   */
  async parseChannelMessages(hoursBack: number = 48): Promise<{
    messagesRead: number;
    productsCreated: number;
  }> {
    const channels = getTelegramChannels();
    if (channels.length === 0) {
      throw new Error(
        'No Telegram channels configured. Set TELEGRAM_CHANNELS or TELEGRAM_CHANNEL_ID'
      );
    }

    let messagesRead = 0;
    let productsCreated = 0;
    for (const channel of channels) {
      const result = await this.parseChannel(channel, { hoursBack });
      messagesRead += result.messagesRead;
      productsCreated += result.productsCreated;
    }
    return { messagesRead, productsCreated };
  }
}
