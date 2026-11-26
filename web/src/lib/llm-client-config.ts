import Groq from 'groq-sdk';
import { isProxyAvailable } from '@/lib/groq-proxy-config';
import {
  isLlmCompatConfigured,
  isOpenRouterConfigured,
} from '@/lib/llm-models';
import { logWarn, logger } from '@/lib/server/logger';

export type LlmClientConfig = {
  apiKey: string;
  baseURL: string;
  timeout: number;
  maxRetries: number;
  defaultHeaders?: Record<string, string>;
  fetch?: typeof fetch;
  provider: 'immers' | 'openai_compat' | 'openrouter' | 'groq';
};

function proxyPort(): number {
  const parsed = Number(process.env.GROQ_PROXY_PORT || 8787);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8787;
}

function rewriteFetch(
  rewrite: (url: string) => string
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    if (typeof input === 'string') {
      return fetch(rewrite(input), init);
    }
    if (input instanceof URL) {
      return fetch(rewrite(input.toString()), init);
    }
    const req = input as Request;
    return fetch(new Request(rewrite(req.url), req), init);
  };
}

/**
 * Groq SDK always posts /openai/v1/...
 * Immers OpenAI base expects .../chat/completions (no openai/v1 segment).
 */
const immersFetch = rewriteFetch(url => url.replace(/\/openai\/v1\//g, '/'));

/**
 * OpenRouter / Yandex-style: /openai/v1/... → /v1/...
 */
const openAiV1Fetch = rewriteFetch(url =>
  url.replace(/\/openai\/v1\//g, '/v1/')
);

function detectCompatStyle(baseURL: string): 'immers' | 'openai_compat' {
  const explicit = process.env.LLM_URL_STYLE?.trim().toLowerCase();
  if (explicit === 'immers') return 'immers';
  if (explicit === 'openai' || explicit === 'openrouter')
    return 'openai_compat';
  if (baseURL.includes('immers.cloud')) return 'immers';
  return 'openai_compat';
}

async function getLlmCompatConfig(): Promise<LlmClientConfig> {
  const apiKey = process.env.LLM_API_KEY!.trim();
  const baseURL = process.env.LLM_BASE_URL!.trim().replace(/\/$/, '');
  const style = detectCompatStyle(baseURL);
  logger.debug(`🔄 Using OpenAI-compatible LLM (${style}): ${baseURL}`);
  return {
    apiKey,
    baseURL,
    timeout: 120000,
    maxRetries: 3,
    fetch: style === 'immers' ? immersFetch : openAiV1Fetch,
    provider: style === 'immers' ? 'immers' : 'openai_compat',
  };
}

async function getOpenRouterConfig(): Promise<LlmClientConfig> {
  const apiKey = process.env.OPENROUTER_API_KEY!.trim();
  logger.debug('🔄 Using OpenRouter (OpenAI-compatible)');
  return {
    apiKey,
    // Groq SDK appends /openai/v1/...; fetch rewrites to /v1/...
    baseURL: (
      process.env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api'
    ).replace(/\/$/, ''),
    timeout: 120000,
    maxRetries: 3,
    defaultHeaders: {
      'HTTP-Referer':
        process.env.NEXT_PUBLIC_SITE_URL || 'https://marina-obuv.ru',
      'X-Title': 'MarinaObuv',
    },
    fetch: openAiV1Fetch,
    provider: 'openrouter',
  };
}

async function getGroqProxyConfig(): Promise<LlmClientConfig> {
  const host = process.env.GROQ_PROXY_HOST || '81.85.93.209';
  const port = proxyPort();
  const useProxy = await isProxyAvailable();
  if (!useProxy) {
    throw new Error(
      '❌ Groq proxy server is unavailable. Cannot proceed without proxy connection.'
    );
  }
  if (!process.env.GROQ_API_KEY?.trim()) {
    throw new Error(
      'GROQ_API_KEY is required when LLM_API_KEY / OPENROUTER_API_KEY are not set'
    );
  }
  logger.debug('🔄 Using Groq proxy server');
  return {
    apiKey: process.env.GROQ_API_KEY,
    baseURL: `http://${host}:${port}`,
    timeout: 30000,
    maxRetries: 3,
    provider: 'groq',
  };
}

/**
 * Prefer LLM_API_KEY+LLM_BASE_URL (immers), then OpenRouter, else Groq proxy.
 */
export async function getLlmClientConfig(): Promise<LlmClientConfig> {
  if (isLlmCompatConfigured()) {
    return getLlmCompatConfig();
  }
  if (isOpenRouterConfigured()) {
    return getOpenRouterConfig();
  }
  logWarn(
    'LLM_API_KEY/LLM_BASE_URL and OPENROUTER_API_KEY unset; falling back to Groq proxy (legacy)'
  );
  return getGroqProxyConfig();
}

export async function createLlmClient(): Promise<Groq> {
  const config = await getLlmClientConfig();
  const { provider: _provider, ...clientOpts } = config;
  return new Groq(clientOpts);
}
