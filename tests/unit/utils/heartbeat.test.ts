import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { withHeartbeat } from '../../../src/utils/heartbeat';
import { logger } from '../../../src/lib/logger';

afterEach(() => vi.useRealTimers());

describe('withHeartbeat', () => {
  it('beats every interval while the work runs, and not after', async () => {
    vi.useFakeTimers();
    const beat = vi.fn(async () => {});
    let finish!: (v: string) => void;
    const running = withHeartbeat(() => new Promise<string>((r) => { finish = r; }), beat, 1000);

    await vi.advanceTimersByTimeAsync(3500);
    expect(beat).toHaveBeenCalledTimes(3);
    finish('done');
    await expect(running).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(5000);
    expect(beat).toHaveBeenCalledTimes(3);
  });

  it('logs a failed beat and keeps beating; the work\'s own error still propagates', async () => {
    vi.useFakeTimers();
    const beat = vi.fn(async () => { throw new Error('redis blip'); });
    let fail!: (e: Error) => void;
    const running = withHeartbeat(() => new Promise<never>((_, r) => { fail = r; }), beat, 1000, 'test');
    const settled = running.catch((e) => e);

    await vi.advanceTimersByTimeAsync(2500);
    expect(beat).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith('[test] beat failed: redis blip');
    fail(new Error('audit failed'));
    expect((await settled).message).toBe('audit failed');
  });
});
