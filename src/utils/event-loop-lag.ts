/**
 * Cooperative-scheduling and event-loop-lag helpers for long CPU work that
 * shares a process with other jobs (the EPUB converter runs in the same
 * worker as PDF remediation, and must never starve its event loop or the
 * ECS health check).
 *
 *   - yieldToEventLoop(): lets queued I/O and timers run before continuing.
 *   - createYielder(n): yields every n calls -- for loops over many small
 *     items, where yielding on every item would be slow.
 *   - startEventLoopLagMonitor(): starts measuring; stop() resolves to the
 *     worst event-loop delay since the start, in ms.
 *   - measureEventLoopLag(stage, fn): runs fn under a monitor and logs its
 *     duration and worst event-loop delay.
 *
 * Lag is node:perf_hooks monitorEventLoopDelay's max, in whole ms -- the
 * same measure RemediationCycleEvent.maxEventLoopLagMs records -- so the
 * converter's numbers and the remediation rounds' numbers compare directly.
 * Two edges of that histogram are handled here: it samples nothing until
 * about one resolution interval after enable() (a block in that window is
 * missed), and a block at the very end is only recorded once its late
 * sample fires.
 */

import { monitorEventLoopDelay } from 'perf_hooks';
import { logger } from '../lib/logger';

const LAG_RESOLUTION_MS = 10;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

export interface EventLoopLagMonitor {
  /** Stops the monitor; resolves to the worst event-loop delay since it started, in ms. */
  stop(): Promise<number>;
}

/**
 * Starts an event-loop delay monitor. Resolves once it is sampling (one
 * resolution interval after enabling), so work started after the await is
 * fully covered.
 */
export async function startEventLoopLagMonitor(): Promise<EventLoopLagMonitor> {
  const histogram = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  histogram.enable();
  // Not reset() afterwards: resetting drops the sample in flight, so the
  // next block is missed. The warm-up only records idle delays (~resolution).
  await sleep(2 * LAG_RESOLUTION_MS);
  return {
    async stop() {
      // Let the sample after a block at the tail fire before reading.
      await sleep(2 * LAG_RESOLUTION_MS);
      histogram.disable();
      const ms = Math.round(histogram.max / 1e6);
      return Number.isFinite(ms) ? ms : 0;
    },
  };
}

export interface StageTiming<T> {
  result: T;
  durationMs: number;
  /** Worst event-loop delay observed while the stage ran, in ms. */
  maxEventLoopLagMs: number;
}

/** Runs `fn`, measuring wall time and the worst event-loop delay while it ran, and logs both under `stage`. */
export async function measureEventLoopLag<T>(stage: string, fn: () => Promise<T>): Promise<StageTiming<T>> {
  const monitor = await startEventLoopLagMonitor();
  const started = Date.now();
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    await monitor.stop();
    throw err;
  }
  const durationMs = Date.now() - started;
  const maxEventLoopLagMs = await monitor.stop();
  logger.info(`[EventLoopLag] ${stage}: ${durationMs} ms, max event-loop lag ${maxEventLoopLagMs} ms`);
  return { result, durationMs, maxEventLoopLagMs };
}
