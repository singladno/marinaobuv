import { spawn } from 'child_process';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';

import { requireAuth } from '@/lib/server/auth-helpers';
import { logger } from '@/lib/server/logger';
import { ParsingCoordinator } from '@/lib/services/parsing-coordinator';
import { ParsingProgressService } from '@/lib/services/parsing-progress-service';
import { getTelegramChannelById } from '@/lib/telegram-channels';
import { isTelegramParserLockHeld } from '@/lib/telegram-parser-lock';

/**
 * Launch the parser as an orphaned background process. Running it inside the
 * Next.js server made PM2 kill the whole site on memory limit, leaving the
 * history row stuck in "running".
 */
function spawnParserWorker(channelId: string, parsingHistoryId: string) {
  const cwd = process.cwd();
  const tsxCli = path.join(cwd, 'node_modules/tsx/dist/cli.mjs');
  const script = path.join(cwd, 'src/scripts/telegram-parser-cron.ts');
  if (!existsSync(tsxCli) || !existsSync(script)) {
    throw new Error('Telegram parser worker is not available on this server');
  }
  mkdirSync(path.join(cwd, 'logs'), { recursive: true });

  return new Promise<void>((resolve, reject) => {
    // The shell backgrounds the worker and exits, so the worker is reparented
    // away from the PM2-managed process tree.
    const shell = spawn(
      '/bin/sh',
      [
        '-c',
        'nohup "$0" "$@" </dev/null >>logs/telegram-parser.log 2>&1 &',
        process.execPath,
        tsxCli,
        script,
        '--manual-channel',
        channelId,
        '--history-id',
        parsingHistoryId,
      ],
      { cwd, env: process.env, detached: true, stdio: 'ignore' }
    );
    shell.once('error', reject);
    shell.once('exit', code =>
      code === 0
        ? resolve()
        : reject(new Error(`Failed to start parser worker (exit ${code})`))
    );
  });
}

/**
 * POST /api/admin/parsing-run { sourceId }
 * Manually (re)parse one Telegram channel now, in the background.
 * Returns 202 immediately; progress is visible via parsing-history/status.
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

  const target = getTelegramChannelById(sourceId);
  if (!target) {
    return NextResponse.json(
      { error: 'Telegram channel not configured' },
      { status: 404 }
    );
  }

  if (isTelegramParserLockHeld()) {
    return NextResponse.json(
      { error: 'Telegram parser is already running' },
      { status: 409 }
    );
  }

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

  try {
    await spawnParserWorker(target.id, parsingHistoryId);
  } catch (error) {
    logger.error(
      { err: error, channelId: target.id },
      'Failed to start manual Telegram parse'
    );
    const message =
      error instanceof Error ? error.message : 'Failed to start parser';
    await new ParsingProgressService(parsingHistoryId).markFailed(message);
    return NextResponse.json({ error: message }, { status: 500 });
  }

  return NextResponse.json(
    { parsingHistoryId, channelId: target.id },
    { status: 202 }
  );
}
