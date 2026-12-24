/**
 * Local test script for the "market" AI product card pipeline.
 * Usage:
 *   npx tsx scripts/test-market-pipeline.ts <image_path> [caption]
 */

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

// Load repo root .env and web/.env
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

import { createLlmClient } from '@/lib/llm-client-config';
import { getVisionModel } from '@/lib/llm-models';
import {
  TELEGRAM_MARKET_ANALYSIS_SYSTEM_PROMPT,
  TELEGRAM_MARKET_ANALYSIS_USER_PROMPT,
} from '@/lib/prompts/telegram-market-analysis-prompts';
import {
  generateMarketCardImage,
  type MarketCardCopy,
} from '@/lib/services/market-card-image-service';

async function main() {
  const imagePath = process.argv[2];
  const caption =
    process.argv[3] ||
    '250р, 12 шт в коробке, поставщик Али +79991234567, линия 14 пав 25';

  if (!imagePath || !fs.existsSync(imagePath)) {
    console.error(
      'Usage: npx tsx scripts/test-market-pipeline.ts <image_path> [caption]'
    );
    process.exit(1);
  }

  const imageBuffer = fs.readFileSync(imagePath);
  const dataUrl = `data:image/jpeg;base64,${imageBuffer.toString('base64')}`;

  console.log(`\n=== STEP 1: Vision LLM (${getVisionModel()}) ===`);
  const client = await createLlmClient();
  const completion = await client.chat.completions.create({
    model: getVisionModel(),
    messages: [
      { role: 'system', content: TELEGRAM_MARKET_ANALYSIS_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: TELEGRAM_MARKET_ANALYSIS_USER_PROMPT(caption) },
          { type: 'image_url', image_url: { url: dataUrl } },
        ] as any,
      },
    ],
    temperature: 0.2,
    max_tokens: 4000,
  });

  const msg = completion.choices[0]?.message as any;
  const raw = msg?.content || '';
  if (!raw) {
    console.log(
      'Raw message object:',
      JSON.stringify(msg, null, 2).slice(0, 800)
    );
    throw new Error('Empty content from Vision LLM');
  }
  const cleaned = raw
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);

  const buyPrice = Number(parsed.unitPrice) || 0;
  const sellPrice =
    typeof parsed.sellPrice === 'number' && parsed.sellPrice > 0
      ? parsed.sellPrice
      : Math.round(buyPrice * 1.3);

  console.log(
    JSON.stringify({ ...parsed, computedSellPrice: sellPrice }, null, 2)
  );

  console.log('\n=== STEP 2: AI Card Image Generation ===');
  const cardCopy: MarketCardCopy = {
    name: parsed.name || 'Товар',
    cardHeadline: parsed.cardHeadline || parsed.name || 'Товар',
    cardSubheadline: parsed.cardSubheadline || 'Отличное качество',
    cardBullets: Array.isArray(parsed.cardBullets) ? parsed.cardBullets : [],
    cardScene: parsed.cardScene || 'светлый современный интерьер',
  };

  const generated = await generateMarketCardImage(
    imageBuffer,
    'image/jpeg',
    cardCopy
  );

  if (!generated) {
    console.log(
      '⚠️ Skipped or failed (set IMAGE_GEN_API_KEY in .env to run image generation).'
    );
    return;
  }

  const outPath = path.resolve(
    process.cwd(),
    `tmp-market-card-${Date.now()}.png`
  );
  fs.writeFileSync(outPath, generated.buffer);
  console.log(
    `✅ Generated AI card saved to: ${outPath} (${generated.buffer.length} bytes)`
  );
}

main().catch(err => {
  console.error('❌ Error:', err);
  process.exit(1);
});
