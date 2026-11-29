import { describe, it, expect } from 'vitest';
import { createYielder, measureEventLoopLag, yieldToEventLoop } from '../../../src/utils/event-loop-lag';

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

  it('measures the worst event-loop delay of a stage', async () => {
    const blockFor = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy */ } };

    const quiet = await measureEventLoopLag('test-quiet', async () => {
      for (let i = 0; i < 5; i++) await yieldToEventLoop();
      return 'ok';
    });
    const blocking = await measureEventLoopLag('test-blocking', async () => {
      await yieldToEventLoop();
      blockFor(120);
      await yieldToEventLoop();
    });

    expect(quiet.result).toBe('ok');
    expect(blocking.maxEventLoopLagMs).toBeGreaterThanOrEqual(80);
    expect(blocking.durationMs).toBeGreaterThanOrEqual(120);
  });
});
