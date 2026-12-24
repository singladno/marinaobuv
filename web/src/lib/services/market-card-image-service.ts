/**
 * Market Card Image Generation Service
 * Takes a raw supplier/market product photo + structured copy from Vision LLM
 * and generates a marketplace-ready infographic product card via OpenAI-compatible
 * POST /v1/images/edits (multipart/form-data).
 *
 * Works out of the box with RU ruble aggregators (provod.ai, ProxyAPI) and OpenAI:
 *   IMAGE_GEN_API_KEY=...
 *   IMAGE_GEN_BASE_URL=https://api.provod.ai/v1   (default)
 *   IMAGE_GEN_MODEL=openai/gpt-image-2.5-flare    (default, ~1.11 ₽/img at medium)
 *   IMAGE_GEN_QUALITY=medium                      (default: low | medium | high)
 */

import { logger, logWarn } from '@/lib/server/logger';

export interface MarketCardCopy {
  name: string;
  cardHeadline: string;
  cardSubheadline: string;
  cardBullets: string[];
  cardScene: string;
}

export interface GeneratedCardImage {
  buffer: Buffer;
  mimeType: string;
}

const DEFAULT_IMAGE_GEN_BASE_URL = 'https://api.provod.ai/v1';
const DEFAULT_IMAGE_GEN_MODEL = 'openai/gpt-image-2.5-flare';
const DEFAULT_IMAGE_GEN_QUALITY = 'medium';

function getImageGenConfig(): {
  apiKey: string;
  endpoint: string;
  model: string;
  quality: string;
} | null {
  const apiKey =
    process.env.IMAGE_GEN_API_KEY?.trim() ||
    process.env.PROVOD_API_KEY?.trim() ||
    process.env.PROXYAPI_KEY?.trim();

  if (!apiKey) {
    return null;
  }

  const baseUrl = (
    process.env.IMAGE_GEN_BASE_URL?.trim() || DEFAULT_IMAGE_GEN_BASE_URL
  ).replace(/\/$/, '');

  const endpoint = baseUrl.endsWith('/images/edits')
    ? baseUrl
    : `${baseUrl}/images/edits`;

  const model =
    process.env.IMAGE_GEN_MODEL?.trim() || DEFAULT_IMAGE_GEN_MODEL;
  const quality =
    process.env.IMAGE_GEN_QUALITY?.trim() || DEFAULT_IMAGE_GEN_QUALITY;

  return { apiKey, endpoint, model, quality };
}

function buildInfographicPrompt(copy: MarketCardCopy): string {
  const bullets =
    copy.cardBullets.length > 0
      ? copy.cardBullets
          .slice(0, 3)
          .map((b, i) => `${i + 1}. ${b}`)
          .join('\n')
      : '1. Высокое качество\n2. Удобно в использовании\n3. Выгодная покупка';

  return `Сделай профессиональную продающую карточку товара (инфографику) для интернет-магазина и маркетплейса (Wildberries / Ozon) на основе прикреплённого фото товара.

КРИТИЧЕСКИ ВАЖНО — СОХРАНИТЬ ТОВАР:
- Сохрани исходный товар с фотографии максимально точно: его форму, цвет, бренд, логотип и текст на этикетке/упаковке. Не искажай и не перерисовывай этикетку до неузнаваемости.
- Убери витрину, ценники, лишние предметы с рынка и блики. Сделай студийный свет, чистые тени и аккуратные отражения на поверхности.

КОМПОЗИЦИЯ И ФОН:
- Фон/сцена: ${copy.cardScene || 'светлый чистый современный интерьер, мягкий дневной свет, лёгкое боке на заднем плане'}.
- Товар расположен крупно на переднем плане, ЦЕЛИКОМ в кадре (не обрезай верх, крышку/распылитель и низ товара).
- Обязательно оставляй безопасные поля (отступы минимум 6-8% от всех краёв кадра), чтобы ни заголовок, ни текст, ни сам товар не упирались в границы картинки и не обрезались.

ИНФОГРАФИКА НА РУССКОМ ЯЗЫКЕ (чёткая, читаемая кириллица БЕЗ единой опечатки):
- Крупный заголовок сверху: "${copy.cardHeadline || copy.name}"
- Подзаголовок под ним (на контрастной плашке): "${copy.cardSubheadline || 'Отличное качество для дома'}"
- Слева или справа — 3 аккуратных иконки-бейджа с короткими подписями:
${bullets}

Стиль: современный, чистый, коммерческий дизайн, гармоничная цветовая палитра под цвета упаковки товара.`;
}

/**
 * Generates a marketplace-ready product card image from a raw photo buffer via POST /v1/images/edits.
 * Returns null if image generation is not configured or fails (caller falls back to original photo).
 */
export async function generateMarketCardImage(
  sourceImageBuffer: Buffer,
  sourceMimeType: string,
  copy: MarketCardCopy
): Promise<GeneratedCardImage | null> {
  const config = getImageGenConfig();
  if (!config) {
    logWarn(
      'Image generation API key not configured (IMAGE_GEN_API_KEY / PROVOD_API_KEY); skipping AI card generation'
    );
    return null;
  }

  const prompt = buildInfographicPrompt(copy);
  const mime = sourceMimeType || 'image/jpeg';
  const ext = mime.includes('png')
    ? 'png'
    : mime.includes('webp')
      ? 'webp'
      : 'jpg';

  logger.debug(
    `🎨 Generating AI product card via ${config.model} (${config.quality}) at ${config.endpoint}...`
  );

  try {
    const form = new FormData();
    form.append('model', config.model);
    form.append('prompt', prompt);
    form.append('quality', config.quality);
    form.append('response_format', 'b64_json');
    form.append(
      'image',
      new Blob([new Uint8Array(sourceImageBuffer)], { type: mime }),
      `source.${ext}`
    );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 150000);

    const response = await fetch(config.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: form,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      logWarn(
        `AI card image generation failed (${response.status}): ${errText.slice(0, 400)}`
      );
      return null;
    }

    const payload = (await response.json()) as any;
    const item = payload?.data?.[0];

    if (typeof item?.b64_json === 'string' && item.b64_json.length > 0) {
      return {
        buffer: Buffer.from(item.b64_json, 'base64'),
        mimeType: 'image/png',
      };
    }

    if (typeof item?.url === 'string' && item.url.startsWith('http')) {
      const imgRes = await fetch(item.url);
      if (imgRes.ok) {
        const arrBuf = await imgRes.arrayBuffer();
        return {
          buffer: Buffer.from(arrBuf),
          mimeType: imgRes.headers.get('content-type') || 'image/png',
        };
      }
    }

    logWarn('AI card image generation returned no b64_json or url in data[0]');
    return null;
  } catch (error) {
    logWarn(
      `AI card image generation error: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}
