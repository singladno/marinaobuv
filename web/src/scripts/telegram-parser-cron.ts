/**
 * Telegram Parser Cron Job
 * Runs every 4 hours to parse messages from all configured Telegram channels.
 * Also serves as the detached worker for the admin "parse now" button:
 *   --manual-channel <id> --history-id <id>
 */

import './load-env';
import { scriptPrisma as prisma } from '../lib/script-db';
import { TelegramParser } from '../lib/services/telegram-parser';
import { ParsingCoordinator } from '../lib/services/parsing-coordinator';
import { ParsingProgressService } from '../lib/services/parsing-progress-service';
import {
  getTelegramChannelById,
  getTelegramChannels,
  type TelegramChannelConfig,
} from '../lib/telegram-channels';
import { telegramMTProtoFetcher } from '../lib/telegram-mtproto-fetcher';
import { alertLlmOutage } from '../lib/utils/llm-outage-alert';
import {
  releaseTelegramParserLock,
  TELEGRAM_HARD_TIMEOUT_GRACE_MS,
  telegramChannelTimeoutMs,
  tryAcquireTelegramParserLock,
} from '../lib/telegram-parser-lock';

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function runChannel(
  parser: TelegramParser,
  channel: TelegramChannelConfig,
  parsingHistoryId: string
): Promise<{
  messagesRead: number;
  productsCreated: number;
  llmUnavailable?: boolean;
}> {
  console.log(`\n📡 Parsing ${channel.id} (${channel.profile})...`);
  // Market posts need vision + card generation, so that profile gets a longer window.
  const budgetMs = telegramChannelTimeoutMs(channel.profile);
  const hardTimeoutMs = budgetMs + TELEGRAM_HARD_TIMEOUT_GRACE_MS;

  const progressService = new ParsingProgressService();
  progressService.setParsingHistoryId(parsingHistoryId);

  const progress = { messagesRead: 0, productsCreated: 0 };
  let timer: NodeJS.Timeout | undefined;

  try {
    const result = await Promise.race([
      parser.parseChannel(channel, {
        hoursBack: 48,
        deadline: Date.now() + budgetMs,
        onProgress: (messagesRead, productsCreated) => {
          progress.messagesRead = messagesRead;
          progress.productsCreated = productsCreated;
          if (productsCreated > 0 && productsCreated % 5 === 0) {
            void progressService.updateCounts(messagesRead, productsCreated);
          }
        },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Channel ${channel.id} timed out after ${hardTimeoutMs / 60000} min`
              )
            ),
          hardTimeoutMs
        );
      }),
    ]);

    await progressService.updateProgress({
      status: 'completed',
      messagesRead: result.messagesRead,
      productsCreated: result.productsCreated,
    });

    console.log(
      `✅ ${channel.id}: ${result.messagesRead} messages, ${result.productsCreated} products`
    );
    return result;
  } catch (error) {
    console.error(`❌ Error parsing ${channel.id}:`, error);
    // Drop hung GramJS session so the next channel can reconnect cleanly.
    try {
      await telegramMTProtoFetcher.forceDestroy();
    } catch {
      /* ignore */
    }
    await progressService.updateProgress({
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      messagesRead: progress.messagesRead,
      productsCreated: progress.productsCreated,
    });
    if (error instanceof Error && error.message.startsWith('LLM quota')) {
      await alertLlmOutage(error.message);
      return { ...progress, llmUnavailable: true };
    }
    return progress;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function main() {
  const manualChannelId = argValue('--manual-channel');
  const manualHistoryId = argValue('--history-id');
  const isManual = Boolean(manualChannelId && manualHistoryId);

  console.log(
    isManual
      ? `🚀 Starting manual Telegram Parser for ${manualChannelId}...`
      : '🚀 Starting Telegram Parser Cron Job...'
  );

  const failManual = async (errorMessage: string) => {
    if (!manualHistoryId) return;
    const progressService = new ParsingProgressService(manualHistoryId);
    await progressService.markFailed(errorMessage);
  };

  if (!tryAcquireTelegramParserLock()) {
    console.log(
      '⏸️ Another telegram-parser process holds the lock — skipping to avoid AUTH_KEY_DUPLICATED'
    );
    await failManual('Telegram parser is already running');
    return;
  }

  const channels = getTelegramChannels();
  if (channels.length === 0) {
    console.error(
      '❌ No Telegram channels configured. Set TELEGRAM_CHANNELS or TELEGRAM_CHANNEL_ID'
    );
    await failManual('No Telegram channels configured');
    releaseTelegramParserLock();
    process.exit(1);
  }

  console.log(
    `📋 Channels: ${channels.map(c => `${c.id}(${c.profile})`).join(', ')}`
  );

  try {
    if (isManual) {
      const channel = getTelegramChannelById(manualChannelId!);
      if (!channel) {
        await failManual('Telegram channel not configured');
        return;
      }
      await runChannel(new TelegramParser(prisma), channel, manualHistoryId!);
      return;
    }

    const canProceed = await ParsingCoordinator.canStartParsing({
      type: 'cron',
      reason: 'Telegram parser cron job',
    });

    if (!canProceed.canProceed) {
      console.log('⏸️ Parsing cannot proceed:', canProceed.reason);
      return;
    }

    const parser = new TelegramParser(prisma);
    let totalMessages = 0;
    let totalProducts = 0;

    for (const channel of channels) {
      const parsingHistoryId = await ParsingCoordinator.createParsingHistory(
        'cron',
        `Telegram parser cron — ${channel.name}`,
        channel.id
      );
      console.log(`📊 Created parsing history record: ${parsingHistoryId}`);

      const result = await runChannel(parser, channel, parsingHistoryId);
      totalMessages += result.messagesRead;
      totalProducts += result.productsCreated;
      if (result.llmUnavailable) break;
    }

    console.log('\n✅ Telegram Parser completed');
    console.log(`📊 Total messages read: ${totalMessages}`);
    console.log(`📊 Total products created: ${totalProducts}`);
  } catch (error) {
    console.error('❌ Error in Telegram Parser:', error);
    await failManual(error instanceof Error ? error.message : 'Unknown error');
    throw error;
  } finally {
    try {
      await telegramMTProtoFetcher.forceDestroy();
    } catch {
      /* ignore */
    }
    await prisma.$disconnect();
    releaseTelegramParserLock();
  }
}

// Run the script
if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then(() => {
      console.log('✅ Telegram Parser finished');
      process.exit(0);
    })
    .catch(async error => {
      console.error('❌ Telegram Parser failed:', error);
      try {
        await telegramMTProtoFetcher.forceDestroy();
      } catch {
        /* ignore */
      }
      releaseTelegramParserLock();
      process.exit(1);
    });
}

export { main };
