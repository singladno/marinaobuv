import Groq from 'groq-sdk';
import { withRetry, type RetryOptions } from '@/utils/retry';
import { logger } from '@/lib/server/logger';
import { llmRateLimiter } from '@/lib/llm-rate-limiter';
import { sleep } from '@/utils/retry';

/**
 * Groq API Error Types
 */
export interface GroqAPIError {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
  status?: number;
  statusCode?: number;
  headers?: Headers | Record<string, string>;
}

/** Parse Retry-After (seconds) from LLM/proxy error headers when present. */
export function getRetryAfterSeconds(error: unknown): number | null {
  const headers = (error as GroqAPIError)?.headers;
  if (!headers) return null;
  const raw =
    typeof (headers as Headers).get === 'function'
      ? (headers as Headers).get('retry-after')
      : (headers as Record<string, string>)['retry-after'] ||
        (headers as Record<string, string>)['Retry-After'];
  if (!raw) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function groqErrorStatus(error: unknown): number | undefined {
  const groqError = error as GroqAPIError;
  return groqError?.status || groqError?.statusCode;
}

function groqErrorMessage(error: unknown): string {
  const groqError = error as GroqAPIError;
  return (
    groqError?.error?.message?.toLowerCase() || String(error).toLowerCase()
  );
}

/** True for HTTP 429 / provider "rate limit exceeded" responses. */
export function isLlmRateLimitError(error: unknown): boolean {
  if (!error) return false;
  const status = groqErrorStatus(error);
  const message = groqErrorMessage(error);
  return (
    status === 429 ||
    message.includes('rate limit') ||
    message.includes('rate_limit')
  );
}

/**
 * Daily/window quota (Immers Retry-After of hours), as opposed to a short RPM bump.
 * Long Retry-After must abort the rest of the batch instead of spinning.
 */
export function isLlmQuotaExhausted(error: unknown): boolean {
  if (!isLlmRateLimitError(error)) return false;
  const retryAfter = getRetryAfterSeconds(error);
  return retryAfter != null && retryAfter > 120;
}

/**
 * The LLM provider itself is unavailable (quota, billing, auth, outage).
 * Such failures say nothing about the input, so the work should be retried later.
 */
export function isLlmUnavailableError(error: unknown): boolean {
  if (!error) return false;
  if (isLlmRateLimitError(error)) return true;
  const status = groqErrorStatus(error);
  if (status === 401 || status === 402 || status === 403 || status === 408) {
    return true;
  }
  if (status && status >= 500 && status < 600) return true;
  const name = (error as Error)?.name || '';
  if (name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') {
    return true;
  }
  const message = groqErrorMessage(error);
  return /groq api timeout|operation aborted|processing timeout exceeded|request timed out|connection error|fetch failed|econnreset|econnrefused|etimedout|enotfound|socket hang up|over capacity|deadline exceeded/.test(
    message
  );
}

/** Failures that will hit every following request, so the whole run should stop. */
export function isLlmBlockingError(error: unknown): boolean {
  if (isLlmRateLimitError(error)) return true;
  const status = groqErrorStatus(error);
  return status === 401 || status === 402 || status === 403;
}

export function llmQuotaExceededMessage(error: unknown): string {
  const retryAfter = getRetryAfterSeconds(error);
  if (retryAfter != null && retryAfter > 0) {
    const minutes = Math.max(1, Math.ceil(retryAfter / 60));
    return `LLM quota exceeded; retry after ~${minutes} min`;
  }
  return 'LLM quota exceeded; retry later';
}

/**
 * Check if error is a Groq API error that should be retried
 */
export function isGroqRetryableError(error: unknown): boolean {
  if (!error) return false;

  const groqError = error as GroqAPIError;
  const status = groqError.status || groqError.statusCode;
  const message =
    groqError.error?.message?.toLowerCase() || String(error).toLowerCase();

  // Retry on 503 (over capacity) - Groq explicitly says to back off exponentially
  if (status === 503) return true;

  // 429 with a long Retry-After (Immers/Groq quota window) must fail fast —
  // otherwise cron spins for hours on the same products.
  if (status === 429) {
    const retryAfter = getRetryAfterSeconds(error);
    if (retryAfter != null && retryAfter > 120) {
      return false;
    }
    return true;
  }

  // Retry on 5xx server errors
  if (status && status >= 500 && status < 600) return true;

  // Check for specific Groq error messages
  if (message.includes('over capacity')) return true;
  if (message.includes('rate limit')) return true;
  if (message.includes('back off')) return true;
  if (message.includes('internal_server_error')) return true;
  // "context deadline exceeded" is a transient server timeout - should retry
  if (message.includes('context deadline exceeded')) return true;
  if (message.includes('deadline exceeded')) return true;
  if (message.includes('timeout')) return true;

  // Retry on JSON validation errors - these are transient and may succeed on retry
  if (
    message.includes('json_validate_failed') ||
    message.includes('Failed to validate JSON') ||
    message.includes('Failed to generate JSON')
  ) {
    return true;
  }

  // Don't retry on client errors (4xx except 429 and timeout errors)
  if (status && status >= 400 && status < 500 && status !== 429) {
    // But allow retries for timeout-related 400 errors
    if (
      message.includes('context deadline exceeded') ||
      message.includes('deadline exceeded') ||
      message.includes('timeout')
    ) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Execute Groq API call with retry and circuit breaker
 */
export async function executeGroqCall<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  operationId: string = 'groq-api',
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<T> {
  const {
    maxRetries = 5, // More retries for Groq API
    baseDelayMs = 2000, // Start with 2 seconds for 503 errors
    maxDelayMs = 60000, // Max 60 seconds delay
    timeoutMs = 120000, // 2 minute timeout
  } = options;

  const retryOptions: RetryOptions = {
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    timeoutMs,
    shouldRetry: error => {
      // Check if it's a Groq-specific retryable error
      if (isGroqRetryableError(error)) {
        const groqError = error as GroqAPIError;
        const message =
          groqError.error?.message?.toLowerCase() ||
          String(error).toLowerCase();

        // Log specific error types
        if (message.includes('over capacity')) {
          logger.warn(
            `⚠️ Groq API over capacity - will retry with exponential backoff`
          );
        } else if (message.includes('rate limit')) {
          const retryAfter = getRetryAfterSeconds(error);
          if (retryAfter != null && retryAfter > 120) {
            logger.warn(
              `⚠️ LLM rate limit Retry-After=${retryAfter}s — failing fast (no multi-hour spin)`
            );
            return false;
          }
          logger.warn(`⚠️ Groq API rate limit - will retry with backoff`);
        } else if (
          message.includes('context deadline exceeded') ||
          message.includes('deadline exceeded')
        ) {
          logger.warn(
            `⚠️ Groq API context deadline exceeded (server timeout) - will retry with exponential backoff`
          );
        } else if (
          message.includes('json_validate_failed') ||
          message.includes('Failed to validate JSON') ||
          message.includes('Failed to generate JSON')
        ) {
          logger.warn(
            `⚠️ Groq API JSON validation failed - will retry (transient error, may succeed on retry)`
          );
        }

        return true;
      }

      // Also check for network errors
      if (error instanceof Error) {
        const errorName = error.name?.toLowerCase() || '';
        const errorMessage = error.message?.toLowerCase() || '';

        if (
          errorName === 'aborterror' ||
          errorMessage.includes('timeout') ||
          errorMessage.includes('network') ||
          errorMessage.includes('econnreset') ||
          errorMessage.includes('enotfound')
        ) {
          return true;
        }
      }

      return false;
    },
  };

  return withRetry(async signal => {
    // Check if aborted
    if (signal.aborted) {
      throw new Error('Operation aborted');
    }

    await llmRateLimiter.acquire();
    if (signal.aborted) {
      throw new Error('Operation aborted');
    }

    try {
      return await operation(signal);
    } catch (error) {
      // Brief pause for short Retry-After; long windows fail fast upstream.
      const retryAfter = getRetryAfterSeconds(error);
      if (
        retryAfter != null &&
        retryAfter > 0 &&
        retryAfter <= 120 &&
        isGroqRetryableError(error)
      ) {
        const waitMs = Math.min(retryAfter * 1000, maxDelayMs);
        logger.warn(
          `⚠️ LLM Retry-After=${retryAfter}s — sleeping ${waitMs}ms before retry`
        );
        await sleep(waitMs);
      }
      throw error;
    }
  }, retryOptions);
}

/**
 * Wrapper for Groq chat.completions.create with retry logic
 */
export async function groqChatCompletion(
  groq: Groq,
  params: Parameters<Groq['chat']['completions']['create']>[0],
  operationId: string = 'chat-completion',
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
    /** Disable the SDK's own retries so a long Retry-After fails fast here. */
    disableSdkRetries?: boolean;
  }
): Promise<Awaited<ReturnType<Groq['chat']['completions']['create']>>> {
  // Thinking models can emit empty JSON when reasoning eats max_tokens.
  const requestParams: any = { ...(params as any) };
  const model = String(requestParams.model || '').toLowerCase();
  if (
    requestParams.response_format &&
    requestParams.reasoning_effort === undefined
  ) {
    if (model.includes('qwen')) {
      requestParams.reasoning_effort = 'none';
    } else if (model.includes('gpt-oss')) {
      requestParams.reasoning_effort = 'low';
    }
  }

  return executeGroqCall(
    async signal => {
      // Create a timeout promise
      const timeoutPromise = new Promise<never>((_, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Groq API timeout')),
          options?.timeoutMs || 120000
        );
        signal.addEventListener('abort', () => {
          clearTimeout(timeout);
          reject(new Error('Operation aborted'));
        });
      });

      // Execute Groq API call
      const groqPromise = options?.disableSdkRetries
        ? groq.chat.completions.create(requestParams, { maxRetries: 0 })
        : groq.chat.completions.create(requestParams);

      // Race between Groq call and timeout
      return Promise.race([groqPromise, timeoutPromise]);
    },
    operationId,
    options
  );
}
