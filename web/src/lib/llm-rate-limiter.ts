/**
 * Process-wide LLM request throttle (token-bucket over a rolling 60s window).
 * Caps RPM under Immers public plan (25/min) with headroom for other jobs.
 */

import { logger } from '@/lib/server/logger';

function maxRpm(): number {
  const parsed = Number(process.env.LLM_MAX_RPM || 20);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(parsed, 60);
}

class LlmRateLimiter {
  private timestamps: number[] = [];
  private chain: Promise<void> = Promise.resolve();

  /** Serialize acquires so concurrent callers don't burst past the cap. */
  acquire(): Promise<void> {
    const run = async () => {
      const limit = maxRpm();
      const now = Date.now();
      this.timestamps = this.timestamps.filter(t => now - t < 60_000);
      if (this.timestamps.length >= limit) {
        const waitMs = Math.max(
          50,
          60_000 - (now - this.timestamps[0]) + 25
        );
        logger.debug(
          `[LLM throttle] ${this.timestamps.length}/${limit} RPM — waiting ${waitMs}ms`
        );
        await new Promise(r => setTimeout(r, waitMs));
        const after = Date.now();
        this.timestamps = this.timestamps.filter(t => after - t < 60_000);
      }
      this.timestamps.push(Date.now());
    };

    const next = this.chain.then(run, run);
    // Keep chain alive even if acquire rejects (shouldn't).
    this.chain = next.catch(() => undefined);
    return next;
  }
}

export const llmRateLimiter = new LlmRateLimiter();
