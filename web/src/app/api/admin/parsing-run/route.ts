import { NextRequest, NextResponse } from 'next/server';

import { requireAuth } from '@/lib/server/auth-helpers';
import { logger } from '@/lib/server/logger';
import { prisma } from '@/lib/server/db';
import { TelegramParser } from '@/lib/services/telegram-parser';
import { ParsingCoordinator } from '@/lib/services/parsing-coordinator';
import { ParsingProgressService } from '@/lib/services/parsing-progress-service';
import {
  getTelegramChannels,
  getTelegramChannelById,
} from '@/lib/telegram-channels';
import { telegramMTProtoFetcher } from '@/lib/telegram-mtproto-fetcher';

/**
 * POST /api/admin/parsing-run { sourceId }
 * Manually (re)parse one Telegram channel now, in the background.
 * Returns 202 immediately; progress is visible via parsing-history/status.
 *
 * NOTE: cron (telegram-parser-cron.ts) holds a process lock file, but this
 * in-process run does not. ParsingCoordinator prevents overlapping runs
 * recorded in ParsingHistory. GramJS session is force-destroyed afterwards,
 * mirroring the cron script.
 */
export async function POST(request: NextRequest) {
  const auth = await requireAuth(request, 'ADMIN');
  if (auth.error) return auth.error;

  let body: { sourceId?: string } = {};
  try {
    body = (await request.json()) ?? {};
  } catch {
    body = {};
  }
  const sourceId = body.sourceId?.trim();
  if (!sourceId) {
    return NextResponse.json(
      { error: 'sourceId is required' },
      { status: 400 }
    );
  }

  const channel = getTelegramChannelById(sourceId);
  if (!channel) {
    // Fall back to exact match against configured channels
    const found = getTelegramChannels().find(c => c.id === sourceId);
    if (!found) {
      return NextResponse.json(
        { error: 'Telegram channel not configured' },
        { status: 404 }
      );
    }
  }
  const target = channel ?? getTelegramChannels().find(c => c.id === sourceId)!;

  const guard = await ParsingCoordinator.canStartParsing({
    type: 'manual',
    reason: `Manual Telegram parse — ${target.name}`,
  });
  if (!guard.canProceed) {
    return NextResponse.json(
      { error: guard.reason || 'Parsing is already running' },
      { status: 409 }
    );
  }

  const parsingHistoryId = await ParsingCoordinator.createParsingHistory(
    'manual',
    `Telegram parser manual — ${target.name}`,
    target.id
  );

  // Fire-and-forget: the admin page polls status/history every 5s.
  (async () => {
    const progressService = new ParsingProgressService();
    progressService.setParsingHistoryId(parsingHistoryId);
    try {
      const parser = new TelegramParser(prisma);
      const result = await parser.parseChannel(target, { hoursBack: 48 });
      await progressService.updateProgress({
        status: 'completed',
        messagesRead: result.messagesRead,
        productsCreated: result.productsCreated,
      });
    } catch (error) {
      logger.error(
        { err: error, channelId: target.id },
        'Manual Telegram parse failed'
      );
      await progressService
        .updateProgress({
          status: 'failed',
          errorMessage:
            error instanceof Error ? error.message : 'Unknown error',
          messagesRead: 0,
          productsCreated: 0,
        })
        .catch(() => {});
    } finally {
      try {
        await telegramMTProtoFetcher.forceDestroy();
      } catch {
        /* ignore */
      }
    }
  })().catch(err =>
    logger.error({ err }, 'Manual Telegram parse crashed')
  );

  return NextResponse.json(
    { parsingHistoryId, channelId: target.id },
    { status: 202 }
  );
}
