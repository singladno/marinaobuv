/**
 * Cross-process lock for the Telegram MTProto parser.
 * Cron and the admin "parse now" worker must not share the same user session.
 */

import {
  closeSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'fs';

export const TELEGRAM_PARSER_LOCK_PATH = '/tmp/marinaobuv-telegram-parser.lock';

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockPid(): number | null {
  try {
    const raw = readFileSync(TELEGRAM_PARSER_LOCK_PATH, 'utf8');
    const pid = Number(raw.split('\n')[0]?.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isTelegramParserLockHeld(): boolean {
  const pid = readLockPid();
  return pid != null && isPidAlive(pid);
}

export function isTelegramParserLockHeldByOther(): boolean {
  const pid = readLockPid();
  return pid != null && pid !== process.pid && isPidAlive(pid);
}

function clearStaleLock(): void {
  if (isTelegramParserLockHeld()) return;
  try {
    unlinkSync(TELEGRAM_PARSER_LOCK_PATH);
  } catch {
    /* ignore */
  }
}

export function tryAcquireTelegramParserLock(): boolean {
  const tryCreate = (): boolean => {
    try {
      const fd = openSync(TELEGRAM_PARSER_LOCK_PATH, 'wx');
      writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };

  if (tryCreate()) return true;
  clearStaleLock();
  return tryCreate();
}

export function releaseTelegramParserLock(): void {
  if (readLockPid() !== process.pid) return;
  try {
    unlinkSync(TELEGRAM_PARSER_LOCK_PATH);
  } catch {
    /* ignore */
  }
}

/** Market vision + card generation needs more than the default channel ceiling. */
export function telegramChannelTimeoutMs(profile: string): number {
  return profile === 'market' ? 150 * 60 * 1000 : 20 * 60 * 1000;
}

/** Extra time after the soft deadline before a hung channel is cut off. */
export const TELEGRAM_HARD_TIMEOUT_GRACE_MS = 10 * 60 * 1000;
