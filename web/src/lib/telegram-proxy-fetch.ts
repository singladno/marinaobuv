/**
 * fetch() routed through TELEGRAM_PROXY when set (Yandex Cloud blocks Telegram).
 */

import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import nodeFetch from 'node-fetch';

function getAgent(): unknown {
  const proxyUrl = process.env.TELEGRAM_PROXY?.trim();
  if (!proxyUrl) return undefined;
  if (/^socks/i.test(proxyUrl)) return new SocksProxyAgent(proxyUrl);
  return new HttpsProxyAgent(proxyUrl);
}

export async function telegramFetch(
  input: string | URL,
  init?: RequestInit
): Promise<Response> {
  const agent = getAgent();
  if (!agent) {
    return fetch(input, init);
  }
  const res = await nodeFetch(input.toString(), {
    method: init?.method,
    headers: init?.headers as Record<string, string> | undefined,
    body: init?.body as string | undefined,
    agent,
    timeout: 60_000,
  } as Parameters<typeof nodeFetch>[1]);
  return res as unknown as Response;
}
