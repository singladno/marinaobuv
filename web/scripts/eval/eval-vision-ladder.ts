#!/usr/bin/env tsx

/**
 * Vision model ladder eval for product image analysis.
 *
 * Runs IMAGE_ANALYSIS prompts against golden-set images for each model,
 * compares to baseline (qwen/qwen3.6-27b) and soft expected fields.
 *
 * Requires OPENROUTER_API_KEY (OpenRouter hosts both ladder + baseline).
 *
 *   npx tsx scripts/eval/eval-vision-ladder.ts
 *   npx tsx scripts/eval/eval-vision-ladder.ts --model qwen/qwen3.7-flash
 *   npx tsx scripts/eval/eval-vision-ladder.ts --ladder
 *   npx tsx scripts/eval/eval-vision-ladder.ts --id name-autumn-not-winter
 *   npx tsx scripts/eval/eval-vision-ladder.ts --max-images 1
 */

import '../../src/scripts/load-env';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Groq from 'groq-sdk';
import { getGroqConfig } from '../../src/lib/groq-proxy-config';
import { groqChatCompletion } from '../../src/lib/services/groq-api-wrapper';
import {
  IMAGE_ANALYSIS_SYSTEM_PROMPT,
  IMAGE_ANALYSIS_USER_PROMPT,
} from '../../src/lib/prompts/image-analysis-prompts';
import {
  VISION_BASELINE_MODEL,
  VISION_EVAL_LADDER,
  getVisionModel,
  isOpenRouterConfigured,
} from '../../src/lib/llm-models';

const GOLDEN_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'parser-golden-set.json'
);

const RETRY = {
  maxRetries: 4,
  baseDelayMs: 1500,
  maxDelayMs: 30000,
  timeoutMs: 120000,
} as const;

const BANNED_WORDS = [
  'натуральн',
  'люкс',
  'премиум',
  'элитн',
  'высококачествен',
];

type GoldenCase = {
  id: string;
  active: boolean;
  input: { text?: string; imageUrls?: string[] };
  expected: Record<string, unknown>;
};

type VisionResult = {
  name?: string;
  description?: string;
  color?: string;
  gender?: string;
  season?: string;
  material?: string;
  raw?: string;
  error?: string;
};

function parseArgs(argv: string[]) {
  let ladder = false;
  let onlyId: string | undefined;
  let model: string | undefined;
  let maxImages = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ladder') ladder = true;
    else if (argv[i] === '--id' && argv[i + 1]) onlyId = argv[++i];
    else if (argv[i] === '--model' && argv[i + 1]) model = argv[++i];
    else if (argv[i] === '--max-images' && argv[i + 1]) {
      maxImages = Math.max(1, parseInt(argv[++i], 10) || 1);
    }
  }
  return { ladder, onlyId, model, maxImages };
}

function loadCases(onlyId?: string): GoldenCase[] {
  const file = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8')) as {
    cases: GoldenCase[];
  };
  let cases = file.cases.filter(
    c => c.active && (c.input.imageUrls?.length ?? 0) > 0
  );
  if (onlyId) {
    cases = cases.filter(c => c.id === onlyId);
    if (!cases.length)
      throw new Error(`Case not found or no images: ${onlyId}`);
  }
  return cases;
}

async function analyzeImage(
  client: Groq,
  model: string,
  imageUrl: string,
  text: string
): Promise<VisionResult> {
  try {
    const response = await groqChatCompletion(
      client,
      {
        model,
        messages: [
          { role: 'system', content: IMAGE_ANALYSIS_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: IMAGE_ANALYSIS_USER_PROMPT(imageUrl, text || undefined),
              },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: 700,
      },
      `eval-vision-${model}`,
      RETRY
    );
    if (!('choices' in response)) {
      return { error: 'unexpected response type' };
    }
    const raw = response.choices[0].message.content || '{}';
    const parsed = JSON.parse(raw) as VisionResult;
    return { ...parsed, raw };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function structuralOk(r: VisionResult): string[] {
  const issues: string[] = [];
  if (r.error) {
    issues.push(`error: ${r.error}`);
    return issues;
  }
  for (const key of [
    'name',
    'description',
    'color',
    'gender',
    'season',
  ] as const) {
    const v = r[key];
    if (typeof v !== 'string' || !v.trim()) {
      issues.push(`missing ${key}`);
    }
  }
  if (r.gender && r.gender !== 'MALE' && r.gender !== 'FEMALE') {
    issues.push(`bad gender: ${r.gender}`);
  }
  if (
    r.season &&
    !['SPRING', 'SUMMER', 'AUTUMN', 'WINTER'].includes(r.season)
  ) {
    issues.push(`bad season: ${r.season}`);
  }
  const blob =
    `${r.name || ''} ${r.description || ''} ${r.material || ''}`.toLowerCase();
  for (const w of BANNED_WORDS) {
    if (blob.includes(w)) issues.push(`banned word: ${w}`);
  }
  return issues;
}

function expectedOk(c: GoldenCase, r: VisionResult): string[] {
  const issues: string[] = [];
  if ('season' in c.expected && c.expected.season != null) {
    if (r.season !== c.expected.season) {
      issues.push(
        `season expected ${String(c.expected.season)} got ${r.season}`
      );
    }
  }
  return issues;
}

function fieldMatch(
  a: VisionResult,
  b: VisionResult
): {
  matched: string[];
  differed: string[];
} {
  const matched: string[] = [];
  const differed: string[] = [];
  for (const key of ['gender', 'season', 'color'] as const) {
    const av = (a[key] || '').toString().trim().toLowerCase();
    const bv = (b[key] || '').toString().trim().toLowerCase();
    if (!av || !bv) {
      differed.push(key);
      continue;
    }
    if (av === bv) matched.push(key);
    else differed.push(`${key}:${av}≠${bv}`);
  }
  return { matched, differed };
}

async function runModelOnCases(
  client: Groq,
  model: string,
  cases: GoldenCase[],
  maxImages: number,
  baselines?: Map<string, VisionResult>
) {
  let fail = 0;
  let compared = 0;
  let agree = 0;

  for (const c of cases) {
    const urls = (c.input.imageUrls || []).slice(0, maxImages);
    const text = c.input.text || '';
    for (let i = 0; i < urls.length; i++) {
      const label = `${c.id}#${i}`;
      process.stdout.write(`→ [${model}] ${label}... `);
      const result = await analyzeImage(client, model, urls[i], text);
      const struct = structuralOk(result);
      const exp = expectedOk(c, result);
      const issues = [...struct, ...exp];

      let baselineNote = '';
      if (baselines) {
        const base = baselines.get(label);
        if (base && !base.error && !result.error) {
          compared += 1;
          const { matched, differed } = fieldMatch(base, result);
          if (differed.length === 0) agree += 1;
          baselineNote = ` | vs baseline: ok[${matched.join(',')}] diff[${differed.join(',')}]`;
        }
      }

      if (issues.length) {
        fail += 1;
        console.log(`FAIL${baselineNote}`);
        console.log('  ' + issues.join('; '));
        if (result.name) console.log(`  name: ${result.name}`);
      } else {
        console.log(`PASS${baselineNote}`);
        console.log(
          `  ${result.gender}/${result.season}/${result.color} — ${result.name}`
        );
      }
    }
  }

  return { fail, compared, agree };
}

async function main() {
  if (!isOpenRouterConfigured()) {
    console.error(
      'OPENROUTER_API_KEY is required. Set it in web/.env then re-run.'
    );
    process.exit(1);
  }

  const { ladder, onlyId, model, maxImages } = parseArgs(process.argv.slice(2));
  const cases = loadCases(onlyId);
  console.log(
    `Vision eval: ${cases.length} case(s), maxImages=${maxImages}, provider=OpenRouter`
  );

  const client = new Groq(await getGroqConfig());

  const models = ladder ? [...VISION_EVAL_LADDER] : [model || getVisionModel()];

  console.log(`Baseline: ${VISION_BASELINE_MODEL}`);
  const baselines = new Map<string, VisionResult>();
  for (const c of cases) {
    const urls = (c.input.imageUrls || []).slice(0, maxImages);
    const text = c.input.text || '';
    for (let i = 0; i < urls.length; i++) {
      const label = `${c.id}#${i}`;
      process.stdout.write(
        `→ [baseline ${VISION_BASELINE_MODEL}] ${label}... `
      );
      const result = await analyzeImage(
        client,
        VISION_BASELINE_MODEL,
        urls[i],
        text
      );
      baselines.set(label, result);
      if (result.error) console.log(`ERROR ${result.error}`);
      else
        console.log(
          `OK ${result.gender}/${result.season}/${result.color} — ${result.name}`
        );
    }
  }

  let totalFail = 0;
  for (const m of models) {
    console.log(`\n=== Model ${m} ===`);
    const { fail, compared, agree } = await runModelOnCases(
      client,
      m,
      cases,
      maxImages,
      baselines
    );
    totalFail += fail;
    if (compared) {
      console.log(
        `Agreement with baseline on gender/season/color: ${agree}/${compared}`
      );
    }
    console.log(fail === 0 ? `Structural+expected: PASS` : `Failures: ${fail}`);
  }

  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
