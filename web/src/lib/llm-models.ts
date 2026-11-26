/**
 * Central model IDs for chat/vision parsing.
 * Prefer LLM_* env; fall back to legacy GROQ_* / OpenRouter for compatibility.
 */

/** Cheap text on immers public API. */
export const DEFAULT_TEXT_MODEL_IMMERS = 'gpt-oss-20b';

/** Cheap multimodal vision on immers (~7/40 ₽ per 1M). */
export const DEFAULT_VISION_MODEL_IMMERS = 'qwen3.6-35b-a3b';

export const DEFAULT_TEXT_MODEL = 'openai/gpt-oss-20b';

/** Cheap OpenRouter vision default (ladder step A). */
export const DEFAULT_VISION_MODEL_OPENROUTER = 'qwen/qwen3.7-flash';

/** Legacy Groq vision default (baseline for eval). */
export const DEFAULT_VISION_MODEL_GROQ = 'qwen/qwen3.6-27b';

/** Eval ladder cheapest → stronger (OpenRouter IDs). */
export const VISION_EVAL_LADDER = [
  'qwen/qwen3.7-flash',
  'tencent/hy4-flash',
  'qwen/qwen3.5-flash-02-23',
  'google/gemini-3.5-flash-lite',
] as const;

export const VISION_BASELINE_MODEL = 'qwen/qwen3.6-27b';

export function isLlmCompatConfigured(): boolean {
  return Boolean(
    process.env.LLM_API_KEY?.trim() && process.env.LLM_BASE_URL?.trim()
  );
}

export function isOpenRouterConfigured(): boolean {
  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}

export function isAnyLlmConfigured(): boolean {
  return (
    isLlmCompatConfigured() ||
    isOpenRouterConfigured() ||
    Boolean(process.env.GROQ_API_KEY?.trim())
  );
}

export function getTextModel(): string {
  const override =
    process.env.LLM_TEXT_MODEL?.trim() || process.env.GROQ_TEXT_MODEL?.trim();
  if (override) return override;
  if (isLlmCompatConfigured()) return DEFAULT_TEXT_MODEL_IMMERS;
  return DEFAULT_TEXT_MODEL;
}

export function getVisionModel(): string {
  const override =
    process.env.LLM_VISION_MODEL?.trim() ||
    process.env.GROQ_VISION_MODEL?.trim();
  if (override) return override;
  if (isLlmCompatConfigured()) return DEFAULT_VISION_MODEL_IMMERS;
  if (isOpenRouterConfigured()) return DEFAULT_VISION_MODEL_OPENROUTER;
  return DEFAULT_VISION_MODEL_GROQ;
}
