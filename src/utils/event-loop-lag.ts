/**
 * Cooperative-scheduling helpers for long CPU work that shares a process
 * with other jobs (the EPUB converter runs in the same worker as PDF
 * remediation, and must never starve its event loop or the ECS health
 * check).
 *
 *   - yieldToEventLoop(): lets queued I/O and timers run before continuing.
 *   - createYielder(n): yields every n calls -- for loops over many small
 *     items, where yielding on every item would be slow.
 *   - measureEventLoopLag(stage, fn): runs fn and reports the worst event-
 *     loop delay seen while it ran, so every stage's cost to its neighbours
 *     is logged and testable.
 */

import { performance } from 'perf_hooks';
import { logger } from '../lib/logger';

const LAG_RESOLUTION_MS = 10;

/** Resolves on the next turn of the event loop, after pending I/O callbacks. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Returns a function that yields on every `every`-th call (and is a no-op otherwise). */
export function createYielder(every: number): () => Promise<void> {
  let calls = 0;
  return async () => {
    calls++;
    if (calls % every === 0) await yieldToEventLoop();
  };
}

export interface StageTiming<T> {
  result: T;
  durationMs: number;
  /** Worst event-loop delay observed while the stage ran, in ms. */
  maxEventLoopLagMs: number;
}

/**
 * Runs `fn`, measuring wall time and the worst event-loop delay while it
 * ran (a 10 ms interval timer's lateness), and logs both under `stage`.
 */
export async function measureEventLoopLag<T>(stage: string, fn: () => Promise<T>): Promise<StageTiming<T>> {
  // A ticking interval: each tick's lateness is how long the loop was blocked.
  let maxLag = 0;
  let expected = performance.now() + LAG_RESOLUTION_MS;
  const ticker = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - expected);
    expected = now + LAG_RESOLUTION_MS;
  }, LAG_RESOLUTION_MS);
  const started = Date.now();
  try {
    const result = await fn();
    // Let the ticker fire once more so a block at the stage's tail counts.
    await new Promise((resolve) => setTimeout(resolve, 2 * LAG_RESOLUTION_MS));
    const durationMs = Date.now() - started;
    const maxEventLoopLagMs = Math.round(maxLag);
    logger.info(`[EventLoopLag] ${stage}: ${durationMs} ms, max event-loop lag ${maxEventLoopLagMs} ms`);
    return { result, durationMs, maxEventLoopLagMs };
  } finally {
    clearInterval(ticker);
  }
}
