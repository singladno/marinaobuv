#!/usr/bin/env tsx

/**
 * Create a private broadcast channel owned by the configured MTProto session
 * (the parser account) and promote the given users to admins so they can post.
 *
 * Usage:
 *   npx tsx scripts/create-telegram-channel.ts --title "Рынок — AI-карточки" \
 *     --about "…" --admin @username [--admin @other]
 *
 * Prints the -100… channel id (for TELEGRAM_MARKET_CHANNEL_ID) and an invite link.
 */

import '../src/scripts/load-env';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { env } from '../src/lib/env';

function parseArgs(argv: string[]) {
  let title: string | undefined;
  let about = '';
  const admins: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--title' && argv[i + 1]) title = argv[++i];
    else if (argv[i] === '--about' && argv[i + 1]) about = argv[++i];
    else if (argv[i] === '--admin' && argv[i + 1]) admins.push(argv[++i]);
  }
  return { title, about, admins };
}

function buildClientOptions(): Record<string, unknown> {
  const proxyUrl = process.env.TELEGRAM_PROXY?.trim();
  const options: Record<string, unknown> = {
    connectionRetries: 5,
    useWSS: !proxyUrl,
  };
  if (proxyUrl) {
    const parsed = new URL(proxyUrl);
    options.proxy = {
      ip: parsed.hostname,
      port: parseInt(parsed.port || '1080', 10),
      socksType: parsed.protocol.includes('socks4') ? 4 : 5,
      username: parsed.username
        ? decodeURIComponent(parsed.username)
        : undefined,
      password: parsed.password
        ? decodeURIComponent(parsed.password)
        : undefined,
    };
  }
  return options;
}

async function main() {
  const { title, about, admins } = parseArgs(process.argv.slice(2));
  if (!title) {
    console.error(
      'Usage: npx tsx scripts/create-telegram-channel.ts --title "Name" [--about "..."] [--admin @user]'
    );
    process.exit(1);
  }
  if (
    !env.TELEGRAM_API_ID ||
    !env.TELEGRAM_API_HASH ||
    !env.TELEGRAM_SESSION_STRING
  ) {
    console.error(
      '❌ TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION_STRING must be set'
    );
    process.exit(1);
  }

  const client = new TelegramClient(
    new StringSession(env.TELEGRAM_SESSION_STRING),
    parseInt(env.TELEGRAM_API_ID, 10),
    env.TELEGRAM_API_HASH,
    buildClientOptions() as any
  );

  await client.connect();
  if (!(await client.checkAuthorization())) {
    console.error('❌ Not authorized');
    await client.disconnect();
    process.exit(1);
  }

  const updates = (await client.invoke(
    new Api.channels.CreateChannel({ title, about, broadcast: true })
  )) as Api.Updates;
  const channel = updates.chats.find(
    (c): c is Api.Channel => c instanceof Api.Channel
  );
  if (!channel) throw new Error('CreateChannel returned no channel');

  const channelId = `-100${channel.id.toString()}`;
  console.log(`✅ Created channel "${title}" id=${channelId}`);

  for (const admin of admins) {
    try {
      const user = await client.getInputEntity(admin.replace(/^@/, ''));
      await client.invoke(
        new Api.channels.InviteToChannel({ channel, users: [user] })
      );
      await client.invoke(
        new Api.channels.EditAdmin({
          channel,
          userId: user,
          adminRights: new Api.ChatAdminRights({
            changeInfo: true,
            postMessages: true,
            editMessages: true,
            deleteMessages: true,
            inviteUsers: true,
            addAdmins: true,
          }),
          rank: 'Менеджер',
        })
      );
      console.log(`✅ ${admin} invited and promoted to admin`);
    } catch (err: any) {
      console.error(`⚠️ Could not add ${admin}: ${err?.message || err}`);
    }
  }

  const invite = (await client.invoke(
    new Api.messages.ExportChatInvite({ peer: channel })
  )) as Api.ChatInviteExported;
  console.log(`🔗 Invite link: ${invite.link}`);
  console.log(`\nTELEGRAM_MARKET_CHANNEL_ID=${channelId}`);

  await client.disconnect();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
