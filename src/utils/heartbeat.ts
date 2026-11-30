import { logger } from '../lib/logger';

/**
 * Runs `fn`, calling `beat` every `intervalMs` until it settles. Used by
 * long waits (an EPUB audit's EPUBCheck + Ace) to keep their queue lock
 * and their job's "last progress" fresh, so neither BullMQ's stalled-job
 * check nor the stale-job watchdog takes a slow job for a dead one.
 *
 * A beat that throws is logged and the next one still runs: a missed
 * heartbeat must never fail the work it is reporting on. Beats never
 * overlap; a slow beat delays the next one.
 */
export async function withHeartbeat<T>(
  fn: () => Promise<T>,
  beat: () => Promise<void>,
  intervalMs: number,
  label = 'heartbeat',
): Promise<T> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const schedule = () => {
    timer = setTimeout(async () => {
      if (stopped) return;
      try {
        await beat();
      } catch (error) {
        logger.warn(`[${label}] beat failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!stopped) schedule();
    }, intervalMs);
  };

  schedule();
  try {
    return await fn();
  } finally {
    stopped = true;
    if (timer) clearTimeout(timer);
  }
}
