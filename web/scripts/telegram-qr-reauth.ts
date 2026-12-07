#!/usr/bin/env tsx
/**
 * Fresh MTProto re-auth via QR (prod host + TELEGRAM_PROXY).
 *
 * Usage (on the host that owns TELEGRAM_SESSION_STRING):
 *   npx tsx scripts/telegram-qr-reauth.ts
 *
 * Scan the printed tg://login URL with an already-logged-in Telegram app
 * (Settings → Devices → Link Desktop Device / scan QR).
 * Writes the new session to stdout and optionally patches web/.env when
 * --write-env is passed.
 */

import '../src/scripts/load-env';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { env } from '../src/lib/env';
import * as fs from 'fs';
import * as path from 'path';

function buildProxyOptions(proxyUrl: string) {
  const parsed = new URL(proxyUrl);
  const socksType = parsed.protocol.includes('socks4') ? 4 : 5;
  return {
    socksType: socksType as 4 | 5,
    ip: parsed.hostname,
    port: Number(parsed.port) || 1080,
    username: parsed.username
      ? decodeURIComponent(parsed.username)
      : undefined,
    password: parsed.password
      ? decodeURIComponent(parsed.password)
      : undefined,
  };
}

function tokenToLoginUrl(token: Buffer): string {
  const b64 = token
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `tg://login?token=${b64}`;
}

async function main() {
  if (!env.TELEGRAM_API_ID || !env.TELEGRAM_API_HASH) {
    console.error('TELEGRAM_API_ID / TELEGRAM_API_HASH required');
    process.exit(1);
  }

  const apiId = parseInt(env.TELEGRAM_API_ID, 10);
  const apiHash = env.TELEGRAM_API_HASH;
  const proxyUrl = process.env.TELEGRAM_PROXY?.trim();
  const writeEnv = process.argv.includes('--write-env');
  const twoFa =
    process.env.TELEGRAM_2FA_PASSWORD?.trim() ||
    process.env.TELEGRAM_PASSWORD?.trim() ||
    '';

  console.log('♻️  Fresh QR re-auth (ignoring existing TELEGRAM_SESSION_STRING)');
  if (proxyUrl) {
    const p = new URL(proxyUrl);
    console.log(`🌐 SOCKS proxy ${p.hostname}:${p.port || 1080}`);
  } else {
    console.log('⚠️  No TELEGRAM_PROXY — connecting direct/WSS');
  }

  const clientOptions: ConstructorParameters<typeof TelegramClient>[3] = {
    connectionRetries: 5,
    useWSS: !proxyUrl,
    autoReconnect: false,
    timeout: 30,
  };
  if (proxyUrl) {
    clientOptions.proxy = buildProxyOptions(proxyUrl);
  }

  const client = new TelegramClient(
    new StringSession(''),
    apiId,
    apiHash,
    clientOptions
  );

  await client.connect();
  console.log('✅ Connected — waiting for QR scan (up to 10 minutes)\n');

  const deadline = Date.now() + 10 * 60_000;
  let lastUrl = '';

  await client.signInUserWithQrCode(
    { apiId, apiHash },
    {
      onError: async err => {
        console.error('QR auth error:', err);
        return Date.now() < deadline;
      },
      qrCode: async qr => {
        const url = tokenToLoginUrl(qr.token as Buffer);
        if (url !== lastUrl) {
          lastUrl = url;
          console.log('─'.repeat(72));
          console.log('SCAN THIS WITH TELEGRAM (already logged-in device):');
          console.log(url);
          console.log('─'.repeat(72));
          try {
            fs.writeFileSync('/tmp/tg-qr-login.url', url + '\n', 'utf8');
          } catch {
            /* ignore */
          }
        }
      },
      password: async hint => {
        if (!twoFa) {
          throw new Error(
            `2FA enabled (hint=${hint || 'none'}). Set TELEGRAM_2FA_PASSWORD and retry.`
          );
        }
        return twoFa;
      },
    }
  );

  const session = client.session.save() as unknown as string;
  console.log('\n✅ Authenticated');
  console.log('SESSION_START');
  console.log(session);
  console.log('SESSION_END');

  if (writeEnv) {
    const envPath = path.resolve(process.cwd(), '.env');
    const raw = fs.readFileSync(envPath, 'utf8');
    const next = raw.includes('TELEGRAM_SESSION_STRING=')
      ? raw.replace(
          /^TELEGRAM_SESSION_STRING=.*$/m,
          `TELEGRAM_SESSION_STRING=${session}`
        )
      : `${raw.trimEnd()}\nTELEGRAM_SESSION_STRING=${session}\n`;
    fs.writeFileSync(envPath, next, 'utf8');
    console.log(`\n💾 Updated ${envPath}`);
  }

  await client.disconnect();
  process.exit(0);
}

main().catch(err => {
  console.error('Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
