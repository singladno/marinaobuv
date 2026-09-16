import { HttpsProxyAgent } from 'https-proxy-agent';
import 'dotenv/config';
import { logDebug, logWarn, logger } from '@/lib/server/logger';

/**
 * Groq Proxy Configuration
 * Routes Groq API requests through the proxy server only - no fallback
 */

function proxyPort(): number {
  const parsed = Number(process.env.GROQ_PROXY_PORT || 8787);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8787;
}

// Dubai Serverspace VM (NL Amsterdam DC is down). Override via GROQ_PROXY_HOST.
const PROXY_CONFIG = {
  host: process.env.GROQ_PROXY_HOST || '81.85.93.209',
  port: proxyPort(),
  protocol: 'http',
  path: '',
};

// Check if proxy server is available
export const isProxyAvailable = async (): Promise<boolean> => {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

    const proxyUrl = `${PROXY_CONFIG.protocol}://${PROXY_CONFIG.host}:${PROXY_CONFIG.port}${PROXY_CONFIG.path}/healthz`;

    const response = await fetch(proxyUrl, {
      method: 'GET',
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    return response.ok;
  } catch (error) {
    logWarn('Proxy server not available', error);
    return false;
  }
};

// Create proxy agent for Groq requests
export const createGroqProxyAgent = () => {
  const proxyUrl = `${PROXY_CONFIG.protocol}://${PROXY_CONFIG.host}:${PROXY_CONFIG.port}${PROXY_CONFIG.path}`;
  return new HttpsProxyAgent(proxyUrl);
};

// Groq configuration - proxy only, no fallback
export const getGroqConfig = async () => {
  const useProxy = await isProxyAvailable();

  if (!useProxy) {
    throw new Error(
      '❌ Groq proxy server is unavailable. Cannot proceed without proxy connection.'
    );
  }

  logger.debug('🔄 Using Groq proxy server');
  // Groq SDK appends /openai/v1 automatically, so baseURL should be just the proxy server
  const baseURL = `${PROXY_CONFIG.protocol}://${PROXY_CONFIG.host}:${PROXY_CONFIG.port}${PROXY_CONFIG.path}`;

  return {
    apiKey: process.env.GROQ_API_KEY!,
    baseURL: baseURL,
    timeout: 30000,
    maxRetries: 3,
  };
};

// Test Groq connection through proxy only
export const testGroqConnection = async () => {
  try {
    logger.debug('🧪 Testing Groq connection through proxy...');

    const proxyAvailable = await isProxyAvailable();

    if (!proxyAvailable) {
      throw new Error(
        '❌ Groq proxy server is unavailable. Cannot test connection.'
      );
    }

    logger.debug('🔄 Testing through proxy server...');
    const proxyUrl = `${PROXY_CONFIG.protocol}://${PROXY_CONFIG.host}:${PROXY_CONFIG.port}${PROXY_CONFIG.path}`;

    const response = await fetch(`${proxyUrl}/openai/v1/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
        Host: 'api.groq.com', // Override host header for Groq
      },
    });

    if (response.ok) {
      logger.debug('✅ Groq API accessible through proxy!');
      const models = await response.json();
      logger.debug(`📊 Available models: ${models.data?.length || 0}`);
      return true;
    } else {
      logDebug('❌ Groq API not accessible through proxy', response.status);
      const errorText = await response.text();
      logDebug('Error details', errorText);
      throw new Error(
        `Groq API not accessible through proxy: ${response.status}`
      );
    }
  } catch (error) {
    logDebug('❌ Connection failed', error);
    throw error;
  }
};
