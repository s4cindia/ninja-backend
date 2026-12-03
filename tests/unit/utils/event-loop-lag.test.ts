import { describe, it, expect } from 'vitest';
import {
  createYielder, measureEventLoopLag, startEventLoopLagMonitor, yieldToEventLoop,
} from '../../../src/utils/event-loop-lag';

const blockFor = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy */ } };

/*
 * Timing-sensitive tests (the lag measurements below). They measure the real
 * event loop, so a heavily loaded machine (a full parallel unit run, mostly
 * on Windows) can occasionally skew one reading -- e.g. the histogram's
 * first sample lands late and part of a block falls outside it, or a
 * scheduling pause inflates the "quiet" stage. To keep them meaningful but
 * not flaky:
 *   - blocks are BLOCK_MS (250 ms) and must read at least BLOCK_MIN_LAG_MS
 *     (150 ms, 60% of the block); the quiet stage must stay under
 *     QUIET_MAX_LAG_MS (150 ms) -- under load it reads ~15-25 ms;
 *   - only these tests get `retry: 2` and a 20 s timeout. A real regression
 *     (a block not seen at all, or a monitor that never stops) still fails
 *     every attempt.
 */
const BLOCK_MS = 250;
const BLOCK_MIN_LAG_MS = 150;
const QUIET_MAX_LAG_MS = 150;
const TIMING = { retry: 2, timeout: 20_000 };

describe('event-loop-lag', () => {
  it('yieldToEventLoop lets an already-queued setImmediate callback run first', async () => {
    let ran = false;
    setImmediate(() => { ran = true; });
    await yieldToEventLoop();
    expect(ran).toBe(true);
  });

  it('createYielder yields only on every n-th call', async () => {
    const yieldEvery3 = createYielder(3);
    let ticks = 0;
    const tick = () => setImmediate(() => { ticks++; });

    tick(); await yieldEvery3(); // call 1: no yield
    tick(); await yieldEvery3(); // call 2: no yield
    expect(ticks).toBe(0);
    tick(); await yieldEvery3(); // call 3: yields, the queued ticks run
    expect(ticks).toBe(3);
  });

  it('measures the worst event-loop delay of a stage', TIMING, async () => {
    const quiet = await measureEventLoopLag('test-quiet', async () => {
      for (let i = 0; i < 5; i++) await yieldToEventLoop();
      return 'ok';
    });
    const blocking = await measureEventLoopLag('test-blocking', async () => {
      await yieldToEventLoop();
      blockFor(BLOCK_MS);
      await yieldToEventLoop();
    });

    expect(quiet.result).toBe('ok');
    expect(blocking.maxEventLoopLagMs).toBeGreaterThanOrEqual(BLOCK_MIN_LAG_MS);
    expect(blocking.durationMs).toBeGreaterThanOrEqual(BLOCK_MS);
    expect(quiet.maxEventLoopLagMs).toBeLessThan(QUIET_MAX_LAG_MS);
    // The loose bound above only guards against a stuck monitor; this is what
    // shows the measure tells a quiet stage from a blocking one.
    expect(quiet.maxEventLoopLagMs).toBeLessThan(blocking.maxEventLoopLagMs);
  });

  it('catches a block at the very start of a stage and at its very end', TIMING, async () => {
    const atStart = await measureEventLoopLag('test-start', async () => { blockFor(BLOCK_MS); });
    const atEnd = await measureEventLoopLag('test-end', async () => { await yieldToEventLoop(); blockFor(BLOCK_MS); });

    expect(atStart.maxEventLoopLagMs).toBeGreaterThanOrEqual(BLOCK_MIN_LAG_MS);
    expect(atEnd.maxEventLoopLagMs).toBeGreaterThanOrEqual(BLOCK_MIN_LAG_MS);
  });

  it('stops its monitor and rethrows when the stage fails', async () => {
    await expect(measureEventLoopLag('test-fail', async () => { throw new Error('stage failed'); }))
      .rejects.toThrow('stage failed');
  });

  it('startEventLoopLagMonitor reports the worst delay between start and stop', TIMING, async () => {
    const monitor = await startEventLoopLagMonitor();
    blockFor(BLOCK_MS);
    expect(await monitor.stop()).toBeGreaterThanOrEqual(BLOCK_MIN_LAG_MS);
  });
});
