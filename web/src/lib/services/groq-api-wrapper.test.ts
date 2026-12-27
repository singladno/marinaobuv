import assert from 'node:assert';

import {
  getRetryAfterSeconds,
  isGroqRetryableError,
  isLlmQuotaExhausted,
  isLlmRateLimitError,
  llmQuotaExceededMessage,
} from './groq-api-wrapper';

const quotaError = {
  status: 429,
  message: '429 {"error":{"message":"Rate limit exceeded."}}',
  headers: { 'retry-after': '4829' },
  error: { message: 'Rate limit exceeded.', code: 'rate_limit_exceeded' },
};

const rpmError = {
  status: 429,
  message: '429 {"error":{"message":"Rate limit exceeded."}}',
  headers: { 'retry-after': '3' },
  error: { message: 'Rate limit exceeded.', code: 'rate_limit_exceeded' },
};

assert.strictEqual(getRetryAfterSeconds(quotaError), 4829);
assert.strictEqual(isLlmRateLimitError(quotaError), true);
assert.strictEqual(isLlmQuotaExhausted(quotaError), true);
assert.strictEqual(isGroqRetryableError(quotaError), false);
assert.strictEqual(
  llmQuotaExceededMessage(quotaError),
  'LLM quota exceeded; retry after ~81 min'
);

assert.strictEqual(isLlmRateLimitError(rpmError), true);
assert.strictEqual(isLlmQuotaExhausted(rpmError), false);
assert.strictEqual(isGroqRetryableError(rpmError), true);

assert.strictEqual(isLlmRateLimitError(new Error('network timeout')), false);
assert.strictEqual(isLlmQuotaExhausted(new Error('network timeout')), false);

console.log('groq-api-wrapper quota helpers: ok');
