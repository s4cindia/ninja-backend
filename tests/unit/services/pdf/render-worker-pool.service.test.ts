/**
 * RenderWorkerPool (item 4 of the 2026-12-02 build sequence -- see
 * project_t6_bullmq_redelivery_eventloop_lock memory).
 *
 * Uses a tiny synthetic worker (tests/fixtures/workers/synthetic-pool-
 * worker.ts), not the real color-contrast-render.worker.ts -- these tests
 * are about the POOL's own mechanics (queueing, crash recovery, timeout,
 * and the core payoff: isolating a CPU-bound busy-loop from the main
 * thread's own event loop), independent of pdfjs/canvas rendering.
 * color-contrast-verification.test.ts's own "destroy() cannot override"
 * suite separately covers the REAL worker file's business logic.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { RenderWorkerPool } from '../../../../src/services/pdf/render-worker-pool.service';

const SYNTHETIC_WORKER_PATH = path.join(__dirname, '../../../fixtures/workers/synthetic-pool-worker.ts');
// Same tsx-register-hook reasoning as RenderWorkerPool's own constructor --
// a worker thread doesn't inherit the spawning process's own ts/esbuild
// transform, so a .ts worker file needs its own loader inside the thread.
const TS_EXEC_ARGV = ['--require', 'tsx/cjs'];

function makePool(overrides: { poolSize?: number; timeoutMs?: number } = {}): RenderWorkerPool {
  return new RenderWorkerPool({
    poolSize: overrides.poolSize ?? 2,
    timeoutMs: overrides.timeoutMs ?? 2000,
    workerPath: SYNTHETIC_WORKER_PATH,
    execArgv: TS_EXEC_ARGV,
  });
}

describe('RenderWorkerPool', () => {
  const pools: RenderWorkerPool[] = [];
  function pool(overrides: { poolSize?: number; timeoutMs?: number } = {}): RenderWorkerPool {
    const p = makePool(overrides);
    pools.push(p);
    return p;
  }

  afterEach(async () => {
    await Promise.all(pools.map((p) => p.terminate()));
    pools.length = 0;
  });

  it('runs a task on a worker thread and returns its real result', async () => {
    const result = await pool().run<string>('echo', ['hello']);
    expect(result).toBe('hello');
  }, 10_000);

  it('queues calls beyond pool size and still resolves every one, in no particular order but all correctly', async () => {
    const p = pool({ poolSize: 2 });
    const results = await Promise.all([
      p.run<number>('echo', [1]),
      p.run<number>('echo', [2]),
      p.run<number>('echo', [3]),
      p.run<number>('echo', [4]),
    ]);
    expect(results.sort()).toEqual([1, 2, 3, 4]);
  }, 10_000);

  it('rejects a single call when the task itself reports an error, without affecting the pool', async () => {
    const p = pool();
    await expect(p.run('throwError', [])).rejects.toThrow('synthetic task failure');
    // The pool itself is unaffected -- same worker (still idle, never
    // crashed) or a sibling handles the next call normally.
    const result = await p.run<string>('echo', ['still works']);
    expect(result).toBe('still works');
  }, 10_000);

  it('recovers when a worker crashes mid-call: that call rejects, and a replacement worker handles the next one', async () => {
    const p = pool({ poolSize: 1 }); // force the crash and the next call onto the same logical slot
    await expect(p.run('crashProcess', [])).rejects.toThrow();
    const result = await p.run<string>('echo', ['healed']);
    expect(result).toBe('healed');
  }, 10_000);

  it('times out a hung worker rather than waiting forever, and the pool still works afterward', async () => {
    const p = pool({ poolSize: 1, timeoutMs: 200 });
    const start = Date.now();
    await expect(p.run('hangForever', [])).rejects.toThrow(/timed out/);
    expect(Date.now() - start).toBeLessThan(2000); // genuinely bounded by timeoutMs, not left hanging
    const result = await p.run<string>('echo', ['healed after timeout']);
    expect(result).toBe('healed after timeout');
  }, 10_000);

  // The core payoff: a CPU-bound busy-loop on a worker thread must not
  // block the MAIN thread's own event loop, unlike the exact same work
  // run directly on the main thread.
  it('keeps the main thread\'s event-loop lag low while a worker is busy, unlike the same work run directly on the main thread', async () => {
    const BUSY_MS = 400;

    // Negative control: the SAME busy work, run directly on the main
    // thread (not through the pool) -- establishes that this busy-loop
    // shape genuinely DOES spike lag when it's not isolated on its own
    // thread, so the positive assertion below isn't just "nothing was
    // ever measured."
    const directHistogram = monitorEventLoopDelay({ resolution: 10 });
    directHistogram.enable();
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the monitor start sampling
    const directStart = Date.now();
    while (Date.now() - directStart < BUSY_MS) {
      /* intentionally busy, directly on the main thread */
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    directHistogram.disable();
    const directMaxLagMs = Math.round(directHistogram.max / 1e6);
    expect(directMaxLagMs).toBeGreaterThan(BUSY_MS / 2); // confirms the control actually blocks

    // Positive case: the SAME busy work, dispatched to the pool.
    const p = pool({ poolSize: 1 });
    const pooledHistogram = monitorEventLoopDelay({ resolution: 10 });
    pooledHistogram.enable();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await p.run('busyWaitMs', [BUSY_MS]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    pooledHistogram.disable();
    const pooledMaxLagMs = Math.round(pooledHistogram.max / 1e6);
    expect(pooledMaxLagMs).toBeLessThan(BUSY_MS / 4); // the main thread stayed free while the worker was busy
  }, 10_000);
});
