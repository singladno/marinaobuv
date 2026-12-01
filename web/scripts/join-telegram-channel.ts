#!/usr/bin/env tsx

/**
 * Join / resolve a Telegram channel with the configured MTProto session.
 *
 * Usage:
 *   npx tsx scripts/join-telegram-channel.ts --channel @gegemoonofficialopt
 */

import '../src/scripts/load-env';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { Api } from 'telegram';
import { env } from '../src/lib/env';

function parseArgs(argv: string[]) {
  let channel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--channel' && argv[i + 1]) channel = argv[++i];
  }
  return { channel };
}

async function main() {
  const { channel } = parseArgs(process.argv.slice(2));
  if (!channel) {
    console.error(
      'Usage: npx tsx scripts/join-telegram-channel.ts --channel @username'
    );
    process.exit(1);
  }

  if (!env.TELEGRAM_API_ID || !env.TELEGRAM_API_HASH) {
    console.error('❌ TELEGRAM_API_ID and TELEGRAM_API_HASH must be set');
    process.exit(1);
  }
  if (!env.TELEGRAM_SESSION_STRING) {
    console.error('❌ TELEGRAM_SESSION_STRING must be set');
    process.exit(1);
  }

  const username = channel.replace(/^@/, '');
  const client = new TelegramClient(
    new StringSession(env.TELEGRAM_SESSION_STRING),
    parseInt(env.TELEGRAM_API_ID, 10),
    env.TELEGRAM_API_HASH,
    { connectionRetries: 5 }
  );

  await client.connect();
  if (!(await client.checkAuthorization())) {
    console.error('❌ Not authorized');
    await client.disconnect();
    process.exit(1);
  }

  console.log(`🔎 Resolving @${username}…`);
  const entity = await client.getEntity(username);
  console.log('Entity:', {
    id: String((entity as any).id),
    title: (entity as any).title || (entity as any).username,
    username: (entity as any).username,
  });

  try {
    await client.invoke(
      new Api.channels.JoinChannel({
        channel: entity as any,
      })
    );
    console.log('✅ Joined channel (or already a member)');
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (/USER_ALREADY_PARTICIPANT|already/i.test(msg)) {
      console.log('✅ Already a participant');
    } else {
      // Public channels often work via getEntity alone; JoinChannel may N/A for users
      console.log('ℹ️ JoinChannel result:', msg);
    }
  }

  // Peek at a few recent messages (text only) to verify access / format
  const messages = await client.getMessages(entity, { limit: 5 });
  console.log(`\nLatest ${messages.length} messages:`);
  for (const m of messages) {
    const text = (m.message || '').replace(/\s+/g, ' ').slice(0, 160);
    console.log(`  #${m.id}: ${text || '(media/no text)'}`);
  }

  await client.disconnect();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
