import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.hoisted so sendMock exists before the mocked module loads (the scaler
// constructs its ECSClient at import time, before a plain `const` would run).
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock('@aws-sdk/client-ecs', () => {
  // Everything here is `new`ed by the scaler, so the mocks must be
  // constructor-compatible (regular functions, not arrows).
  const MockECSClient = vi.fn();
  MockECSClient.prototype.send = (...args: unknown[]) => sendMock(...args);
  const cmd = (type: string) =>
    vi.fn(function (this: Record<string, unknown>, input: unknown) {
      this.__type = type;
      this.input = input;
    });
  return {
    ECSClient: MockECSClient,
    UpdateServiceCommand: cmd('UpdateService'),
    DescribeServicesCommand: cmd('DescribeServices'),
    ListTasksCommand: cmd('ListTasks'),
    DescribeTasksCommand: cmd('DescribeTasks'),
  };
});

vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Fake Redis: a plain in-memory store, shared by every call in this test
// file -- same role the real Redis instance plays across the 2 real worker
// processes in production. isRedisConfiguredMock defaults to true (most
// tests exercise the shared-state path); the "falls back" describe block
// below flips it to false to exercise the no-Redis path instead.
const { redisStore, redisMock, isRedisConfiguredMock } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    redisStore: store,
    redisMock: {
      incr: vi.fn(async (key: string) => {
        const next = (Number(store.get(key)) || 0) + 1;
        store.set(key, String(next));
        return next;
      }),
      decr: vi.fn(async (key: string) => {
        const next = (Number(store.get(key)) || 0) - 1;
        store.set(key, String(next));
        return next;
      }),
      expire: vi.fn(async () => 1),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
    },
    isRedisConfiguredMock: vi.fn(() => true),
  };
});

vi.mock('../../../../src/config/redis.config', () => ({
  isRedisConfigured: isRedisConfiguredMock,
}));

vi.mock('../../../../src/lib/redis', () => ({
  getRedisClient: () => redisMock,
}));

import { logger } from '../../../../src/lib/logger';
import {
  ensureYoloServiceUp,
  scaleYoloServiceDown,
  touchYoloIdleTimer,
  isWithinWarmWindow,
  resyncIdleTimerOnStartup,
  __clearYoloIdleTimerForTest,
  __resetYoloActiveRequestCountForTest,
} from '../../../../src/services/zone-extractor/yolo-service-scaler';

const IDLE_MS = 10 * 60 * 1000;
const POLL_MS = 10_000;

// Must match the scaler's own (unexported) key literals.
const ACTIVE_COUNT_KEY = 'yolo:zone-detector:active-count';
const LAST_ACTIVITY_KEY = 'yolo:zone-detector:last-activity';

const updateCalls = () => sendMock.mock.calls.filter((c) => c[0].__type === 'UpdateService');

// A healthy task from the first check onward — lets ensureYoloServiceUp()
// resolve immediately without needing fake timers.
const mockAlreadyHealthy = () => {
  sendMock.mockImplementation((cmd) => {
    if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: ['t1'] });
    if (cmd.__type === 'DescribeTasks') {
      return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
    }
    return Promise.resolve({});
  });
};

beforeEach(() => {
  sendMock.mockReset();
  redisStore.clear();
  isRedisConfiguredMock.mockReset();
  isRedisConfiguredMock.mockReturnValue(true);
  redisMock.incr.mockClear();
  redisMock.decr.mockClear();
  redisMock.expire.mockClear();
  redisMock.set.mockClear();
  redisMock.mget.mockClear();
});
afterEach(() => {
  __clearYoloIdleTimerForTest();
  __resetYoloActiveRequestCountForTest();
  vi.useRealTimers();
});

describe('ensureYoloServiceUp', () => {
  it('is a no-op when a HEALTHY task already exists', async () => {
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: ['t1'] });
      if (cmd.__type === 'DescribeTasks') {
        return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      }
      return Promise.resolve({});
    });

    await ensureYoloServiceUp();
    expect(updateCalls()).toHaveLength(0); // never scaled
  });

  it('scales to 1 when down, then resolves once a task is HEALTHY', async () => {
    vi.useFakeTimers();
    let listCall = 0;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'ListTasks') {
        listCall++;
        return Promise.resolve({ taskArns: listCall === 1 ? [] : ['t1'] });
      }
      if (cmd.__type === 'DescribeTasks') {
        return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      }
      if (cmd.__type === 'DescribeServices') {
        return Promise.resolve({ services: [{ desiredCount: 0 }] });
      }
      return Promise.resolve({});
    });

    const p = ensureYoloServiceUp();
    await vi.advanceTimersByTimeAsync(POLL_MS); // let one poll cycle run
    await p;

    const up = updateCalls();
    expect(up).toHaveLength(1);
    expect(up[0][0].input.desiredCount).toBe(1);
  });
});

describe('ensureYoloServiceUp retry on YOLO_SCALE_TIMEOUT', () => {
  const READY_MS = 10 * 60 * 1000;

  it('waits a second time when the first wait times out, rechecks the desired count, warns about the retry, and resolves once healthy', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let desired = 0;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'UpdateService') { desired = cmd.input.desiredCount; return Promise.resolve({}); }
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: desired }] });
      // Healthy only once the first wait (READY_MS) is over.
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: Date.now() - start > READY_MS + POLL_MS ? ['t1'] : [] });
      if (cmd.__type === 'DescribeTasks') return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      return Promise.resolve({});
    });

    const p = ensureYoloServiceUp();
    await vi.advanceTimersByTimeAsync(READY_MS + 3 * POLL_MS);
    await p;

    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining('retrying once'));
    const describes = sendMock.mock.calls.filter((c) => c[0].__type === 'DescribeServices');
    expect(describes.length).toBe(2); // before the first wait, and again before the retry
    expect(updateCalls()).toHaveLength(1); // still at 1 on the recheck, so not scaled again
  });

  it('scales to 1 again before the retry when the service was scaled back to 0 during the first wait', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let desired = 0;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'UpdateService') { desired = cmd.input.desiredCount; return Promise.resolve({}); }
      // Something sets it back to 0 during the first wait.
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: Date.now() - start >= READY_MS ? 0 : desired }] });
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: Date.now() - start > READY_MS + POLL_MS ? ['t1'] : [] });
      if (cmd.__type === 'DescribeTasks') return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      return Promise.resolve({});
    });

    const p = ensureYoloServiceUp();
    await vi.advanceTimersByTimeAsync(READY_MS + 3 * POLL_MS);
    await p;

    const up = updateCalls();
    expect(up).toHaveLength(2);
    expect(up[1][0].input.desiredCount).toBe(1);
  });

  it('throws YOLO_SCALE_TIMEOUT after the retry also times out', async () => {
    vi.useFakeTimers();
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 1 }] });
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: [] });
      return Promise.resolve({});
    });

    const p = ensureYoloServiceUp();
    const caught = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(2 * READY_MS + 3 * POLL_MS);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^YOLO_SCALE_TIMEOUT: .*after one retry/);
  });
});

describe('scaleYoloServiceDown', () => {
  it('sets desiredCount to 0', async () => {
    sendMock.mockResolvedValue({});
    await scaleYoloServiceDown();
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });
});

describe('touchYoloIdleTimer', () => {
  it('scales to 0 after the idle window elapses', async () => {
    vi.useFakeTimers();
    sendMock.mockResolvedValue({});
    touchYoloIdleTimer();
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('debounces — a second touch resets the countdown (only one scale-down)', async () => {
    vi.useFakeTimers();
    sendMock.mockResolvedValue({});
    touchYoloIdleTimer();
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
    touchYoloIdleTimer(); // reset
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2); // half-way from the reset — not yet
    expect(updateCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2 + 100); // now past the reset window
    expect(updateCalls()).toHaveLength(1);
  });
});

describe('isWithinWarmWindow (business-hours warm window, IST Mon-Fri)', () => {
  const S = 'YOLO_WARM_START_HOUR_IST';
  const E = 'YOLO_WARM_END_HOUR_IST';
  afterEach(() => { delete process.env[S]; delete process.env[E]; });

  it('is false when the window env is unset', () => {
    expect(isWithinWarmWindow(new Date('2026-07-22T05:00:00Z'))).toBe(false); // Wed 10:30 IST
  });

  it('is true for a weekday time inside the window', () => {
    process.env[S] = '9'; process.env[E] = '19';
    expect(isWithinWarmWindow(new Date('2026-07-22T05:00:00Z'))).toBe(true);  // Wed 10:30 IST
  });

  it('honours the start (inclusive) and end (exclusive) boundaries', () => {
    process.env[S] = '9'; process.env[E] = '19';
    expect(isWithinWarmWindow(new Date('2026-07-22T03:30:00Z'))).toBe(true);  // 09:00 IST
    expect(isWithinWarmWindow(new Date('2026-07-22T13:30:00Z'))).toBe(false); // 19:00 IST
  });

  it('is false outside the window on a weekday', () => {
    process.env[S] = '9'; process.env[E] = '19';
    expect(isWithinWarmWindow(new Date('2026-07-22T20:00:00Z'))).toBe(false); // Thu 01:30 IST
  });

  it('is false on the weekend even within the hours', () => {
    process.env[S] = '9'; process.env[E] = '19';
    expect(isWithinWarmWindow(new Date('2026-07-25T05:00:00Z'))).toBe(false); // Sat 10:30 IST
  });
});

describe('active-request lease (concurrent worker jobs)', () => {
  it('skips scale-down while another caller is still active, then scales down once released', async () => {
    mockAlreadyHealthy();

    // Two concurrent callers each acquire the service (worker concurrency: 5).
    await ensureYoloServiceUp(); // caller A
    await ensureYoloServiceUp(); // caller B

    // Caller A finishes; B is still active — must not scale to 0.
    touchYoloIdleTimer();
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    // Caller B finishes; nothing left active — now it's safe to scale down.
    // touchYoloIdleTimer()'s shared-lease release is fire-and-forget, so
    // flush it before backdating the last-activity stamp it just wrote:
    // this test calls scaleYoloServiceDown() directly rather than waiting
    // for the real idle timer, so the shared-state "last activity was at
    // least IDLE_MS ago" check needs a hand here the way the real timer's
    // own wait would otherwise provide.
    touchYoloIdleTimer();
    await new Promise((r) => setTimeout(r, 0));
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));
    await scaleYoloServiceDown();
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('the idle timer itself is blocked from scaling down while a caller is active', async () => {
    vi.useFakeTimers();
    mockAlreadyHealthy();

    await ensureYoloServiceUp(); // caller A
    await ensureYoloServiceUp(); // caller B — stays active for the rest of this test
    touchYoloIdleTimer(); // A finishes: releases its lease, arms the countdown
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);

    expect(updateCalls()).toHaveLength(0); // B still holds a lease
  });

  it('releasing the lease never drops the count below zero', async () => {
    // touchYoloIdleTimer() called without a prior ensureYoloServiceUp() (e.g.
    // a defensive/duplicate release) must not push the count negative and
    // permanently block future scale-downs.
    touchYoloIdleTimer();
    await new Promise((r) => setTimeout(r, 0)); // flush the fire-and-forget shared-lease release
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(1);
    expect(updateCalls()[0][0].input.desiredCount).toBe(0);
  });
});

describe('scaleYoloServiceDown warm-window suppression', () => {
  const S = 'YOLO_WARM_START_HOUR_IST';
  const E = 'YOLO_WARM_END_HOUR_IST';
  afterEach(() => { delete process.env[S]; delete process.env[E]; });

  it('scales to 0 when no warm window is configured', async () => {
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(1);
    expect(updateCalls()[0][0].input.desiredCount).toBe(0);
  });
});

describe('cross-process shared active-lease (two worker tasks)', () => {
  it('worker A does not scale down while worker B -- a separate process A has no local visibility into -- still holds a lease', async () => {
    // Simulates worker B's own ensureYoloServiceUp() having already run in a
    // genuinely different Node process: only the shared Redis state reflects
    // it, never worker A's local activeRequestCount, which (pre-#1170-review)
    // was the ONLY thing scaleYoloServiceDown() checked -- exactly the gap
    // Codex flagged (production runs 2 worker tasks).
    redisStore.set(ACTIVE_COUNT_KEY, '1');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));

    // Worker A (this process) was never active at all -- its own local
    // activeRequestCount is 0 -- so the pre-fix code would have scaled down
    // immediately, right out from under worker B's in-flight detection.
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    // Worker B finishes and releases its own lease -- again, from worker A's
    // point of view, only ever visible via shared state.
    redisStore.set(ACTIVE_COUNT_KEY, '0');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));

    await scaleYoloServiceDown();
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('does not scale down when the shared count is 0 but the last activity is too recent', async () => {
    redisStore.set(ACTIVE_COUNT_KEY, '0');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - 1000)); // 1s ago, not IDLE_MS

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
  });
});

describe('shared active-lease failure modes', () => {
  it('fails closed (does not scale down) when the shared-state read itself fails', async () => {
    redisMock.mget.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('assuming still active'),
    );
  });

  it('does not throw when the shared-state write itself fails on acquire or release', async () => {
    redisMock.incr.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    mockAlreadyHealthy();
    await expect(ensureYoloServiceUp()).resolves.toBeUndefined();

    redisMock.decr.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(() => touchYoloIdleTimer()).not.toThrow();
  });
});

describe('falls back to the local lease count when Redis is not configured', () => {
  it('scales down based on the local count alone, never touching Redis', async () => {
    isRedisConfiguredMock.mockReturnValue(false);
    mockAlreadyHealthy();

    await ensureYoloServiceUp();
    touchYoloIdleTimer();
    await scaleYoloServiceDown();

    expect(updateCalls()).toHaveLength(1);
    expect(redisMock.incr).not.toHaveBeenCalled();
    expect(redisMock.mget).not.toHaveBeenCalled();
  });

  it('does not scale down while the local count is still above zero', async () => {
    isRedisConfiguredMock.mockReturnValue(false);
    mockAlreadyHealthy();

    await ensureYoloServiceUp(); // caller A
    await ensureYoloServiceUp(); // caller B
    touchYoloIdleTimer(); // A releases; B still active

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
  });
});

describe('shared lease bookkeeping', () => {
  it('increments the shared count and stamps last-activity on acquire', async () => {
    mockAlreadyHealthy();
    await ensureYoloServiceUp();

    expect(redisMock.incr).toHaveBeenCalledWith(ACTIVE_COUNT_KEY);
    expect(redisMock.expire).toHaveBeenCalledWith(ACTIVE_COUNT_KEY, expect.any(Number));
    expect(redisMock.set).toHaveBeenCalledWith(LAST_ACTIVITY_KEY, expect.any(String), 'EX', expect.any(Number));
    expect(redisStore.get(ACTIVE_COUNT_KEY)).toBe('1');
  });

  it('decrements the shared count and re-stamps last-activity on release', async () => {
    mockAlreadyHealthy();
    await ensureYoloServiceUp();
    touchYoloIdleTimer();

    expect(redisMock.decr).toHaveBeenCalledWith(ACTIVE_COUNT_KEY);
    expect(redisStore.get(ACTIVE_COUNT_KEY)).toBe('0');
  });
});

describe('resyncIdleTimerOnStartup', () => {
  it('arms the idle timer when the service was left warm from a previous process, so it still scales down once idle', async () => {
    vi.useFakeTimers();
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 1 }] });
      return Promise.resolve({});
    });

    await resyncIdleTimerOnStartup();
    expect(updateCalls()).toHaveLength(0); // doesn't scale anything itself, just arms the countdown
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(expect.stringContaining('arming idle timer'));

    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('does nothing when the service is already at 0 -- no dangling timer to arm', async () => {
    vi.useFakeTimers();
    vi.mocked(logger.info).mockClear(); // isolate from the previous test's own "arming" log
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 0 }] });
      return Promise.resolve({});
    });

    await resyncIdleTimerOnStartup();
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(expect.stringContaining('arming idle timer'));

    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    expect(updateCalls()).toHaveLength(0); // nothing was armed, so nothing fires
  });

  it('rejects when the ECS call fails -- the caller (worker startup) decides how to log it, not this function', async () => {
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.reject(new Error('boom'));
      return Promise.resolve({});
    });

    await expect(resyncIdleTimerOnStartup()).rejects.toThrow('boom');
  });
});
