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

// Fake Redis: a plain in-memory store (last-activity) plus a single sorted
// set (active leases) -- same role the real Redis instance plays across the
// 2 real worker processes in production. isRedisConfiguredMock defaults to
// true (most tests exercise the shared-state path); the "falls back"
// describe block below flips it to false to exercise the no-Redis path.
const { redisStore, zsetStore, redisMock, isRedisConfiguredMock } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const zset = new Map<string, number>(); // member (lease id) -> score (expiry ms)

  const bound = (b: string | number): number => {
    if (b === '-inf') return -Infinity;
    if (b === '+inf') return Infinity;
    return Number(b);
  };

  return {
    redisStore: store,
    zsetStore: zset,
    redisMock: {
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      zadd: vi.fn(async (_key: string, score: number, member: string) => {
        zset.set(member, score);
        return 1;
      }),
      zrem: vi.fn(async (_key: string, member: string) => (zset.delete(member) ? 1 : 0)),
      zremrangebyscore: vi.fn(async (_key: string, min: string | number, max: string | number) => {
        const lo = bound(min);
        const hi = bound(max);
        let removed = 0;
        for (const [member, score] of zset) {
          if (score >= lo && score <= hi) {
            zset.delete(member);
            removed++;
          }
        }
        return removed;
      }),
      zcard: vi.fn(async (_key: string) => zset.size),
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
  __clearYoloLeaseHeartbeatsForTest,
} from '../../../../src/services/zone-extractor/yolo-service-scaler';

const IDLE_MS = 10 * 60 * 1000;
const POLL_MS = 10_000;
const LEASE_TTL_MS = 60 * 60 * 1000;

// Must match the scaler's own (unexported) key literals.
const ACTIVE_LEASES_KEY = 'yolo:zone-detector:active-leases';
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
  zsetStore.clear();
  isRedisConfiguredMock.mockReset();
  isRedisConfiguredMock.mockReturnValue(true);
  redisMock.set.mockClear();
  redisMock.get.mockClear();
  redisMock.zadd.mockClear();
  redisMock.zrem.mockClear();
  redisMock.zremrangebyscore.mockClear();
  redisMock.zcard.mockClear();
  vi.mocked(logger.warn).mockClear();
});
afterEach(() => {
  __clearYoloIdleTimerForTest();
  __resetYoloActiveRequestCountForTest();
  __clearYoloLeaseHeartbeatsForTest();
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
    touchYoloIdleTimer(null);
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('debounces — a second touch resets the countdown (only one scale-down)', async () => {
    vi.useFakeTimers();
    sendMock.mockResolvedValue({});
    touchYoloIdleTimer(null);
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
    touchYoloIdleTimer(null); // reset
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
    const leaseA = await ensureYoloServiceUp(); // caller A
    const leaseB = await ensureYoloServiceUp(); // caller B

    // Caller A finishes; B is still active — must not scale to 0.
    touchYoloIdleTimer(leaseA);
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    // Caller B finishes; nothing left active — now it's safe to scale down.
    // touchYoloIdleTimer()'s shared-lease release is fire-and-forget, so
    // flush it before backdating the last-activity stamp it just wrote:
    // this test calls scaleYoloServiceDown() directly rather than waiting
    // for the real idle timer, so the shared-state "last activity was at
    // least IDLE_MS ago" check needs a hand here the way the real timer's
    // own wait would otherwise provide.
    touchYoloIdleTimer(leaseB);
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

    const leaseA = await ensureYoloServiceUp(); // caller A
    await ensureYoloServiceUp(); // caller B — stays active for the rest of this test
    touchYoloIdleTimer(leaseA); // A finishes: releases its lease, arms the countdown
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);

    expect(updateCalls()).toHaveLength(0); // B still holds a lease
  });

  it('releasing the lease never drops the count below zero', async () => {
    // touchYoloIdleTimer() called without a prior ensureYoloServiceUp() (e.g.
    // a defensive/duplicate release) must not push the count negative and
    // permanently block future scale-downs.
    touchYoloIdleTimer(null);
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
    // genuinely different Node process: only the shared Redis sorted set
    // reflects it, never worker A's local activeRequestCount, which
    // (pre-#1170-review) was the ONLY thing scaleYoloServiceDown() checked
    // -- exactly the gap Codex flagged (production runs 2 worker tasks).
    await redisMock.zadd(ACTIVE_LEASES_KEY, Date.now() + LEASE_TTL_MS, 'worker-b-lease');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));

    // Worker A (this process) was never active at all -- its own local
    // activeRequestCount is 0 -- so the pre-fix code would have scaled down
    // immediately, right out from under worker B's in-flight detection.
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    // Worker B finishes and releases its own lease -- again, from worker A's
    // point of view, only ever visible via the shared sorted set.
    await redisMock.zrem(ACTIVE_LEASES_KEY, 'worker-b-lease');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));

    await scaleYoloServiceDown();
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('does not scale down when the shared leases are empty but the last activity is too recent', async () => {
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - 1000)); // 1s ago, not IDLE_MS

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
  });

  it('prunes a crashed worker\'s expired lease on its own, but still blocks on another worker\'s unexpired one', async () => {
    // Crashed worker: acquired long ago, never released -- its score (an
    // absolute expiry timestamp) is already in the past.
    await redisMock.zadd(ACTIVE_LEASES_KEY, Date.now() - 1000, 'crashed-worker-lease');
    // A different, live worker: genuinely still active, expiry still ahead.
    await redisMock.zadd(ACTIVE_LEASES_KEY, Date.now() + LEASE_TTL_MS, 'live-worker-lease');
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0); // crashed lease pruned away, live one still blocks
    expect(zsetStore.has('crashed-worker-lease')).toBe(false); // confirms it was actually pruned
    expect(zsetStore.has('live-worker-lease')).toBe(true);

    // The live worker finishes too.
    await redisMock.zrem(ACTIVE_LEASES_KEY, 'live-worker-lease');
    await scaleYoloServiceDown();
    const down = updateCalls();
    expect(down).toHaveLength(1);
    expect(down[0][0].input.desiredCount).toBe(0);
  });

  it('releasing a never-written lease never removes a different caller\'s own lease (regression: lease ids are per-caller, never pooled)', async () => {
    mockAlreadyHealthy();
    // Caller A's shared acquire fails outright, every retry included (R05:
    // LEASE_WRITE_ATTEMPTS = 3) -- its lease id is still real (always
    // returned when Redis is configured, see "shared active-lease failure
    // modes" below), just never actually written to the shared set.
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const leaseA = await ensureYoloServiceUp();
    expect(leaseA).not.toBeNull();
    expect(zsetStore.size).toBe(0); // A's write never actually landed

    // Caller B's shared acquire succeeds normally (the 3 queued rejections
    // above are exhausted, so this call falls through to the real
    // implementation) and gets a real lease id.
    const leaseB = await ensureYoloServiceUp();
    expect(leaseB).not.toBeNull();
    expect(leaseB).not.toBe(leaseA);
    expect(zsetStore.size).toBe(1); // only B's

    // A finishes first and releases its own id. A pooled/FIFO release (the
    // bug this fixes) would instead remove whichever lease happened to be
    // first in a shared list, which here would be B's, even though A's own
    // write never landed in the first place.
    touchYoloIdleTimer(leaseA);
    await new Promise((r) => setTimeout(r, 0)); // flush the fire-and-forget release

    expect(zsetStore.size).toBe(1); // B's lease must still be exactly where it was
    expect(zsetStore.has(leaseB as string)).toBe(true);

    // B is still genuinely active -- scale-down must still be refused.
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    // B finishes too -- only now is it actually safe.
    touchYoloIdleTimer(leaseB);
    await new Promise((r) => setTimeout(r, 0));
    redisStore.set(LAST_ACTIVITY_KEY, String(Date.now() - IDLE_MS - 1000));
    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(1);
  });
});

describe('shared active-lease failure modes (R05)', () => {
  it('does not scale down when the shared-lease acquire itself failed on every retry, since the request is still in-flight', async () => {
    // The local activeRequestCount is the only thing protecting this request
    // now -- the shared sorted set never got a member for it at all, even
    // after every retry (LEASE_WRITE_ATTEMPTS = 3).
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    mockAlreadyHealthy();
    await ensureYoloServiceUp();

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
  });

  it('retries the lease-set write and succeeds on a later attempt, without exhausting all of them', async () => {
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED')); // only the first attempt fails
    mockAlreadyHealthy();

    const leaseId = await ensureYoloServiceUp();
    expect(leaseId).not.toBeNull();
    expect(zsetStore.has(leaseId as string)).toBe(true); // the retry actually landed
    expect(redisMock.zadd).toHaveBeenCalledTimes(2); // one failure, one success
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalledWith(
      expect.stringContaining('failed to record shared active-lease after'),
    );
  });

  it('fails closed (does not scale down) when the shared-state read itself fails', async () => {
    redisMock.zcard.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('assuming still active'),
    );
  });

  it('keeps the real lease id, and does not throw, when the lease-set write fails on every retry', async () => {
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    mockAlreadyHealthy();
    const leaseId = await ensureYoloServiceUp();
    // R05 (point 1): never falls back to null while Redis is configured --
    // a null id here would skip the last-activity re-stamp on release too
    // (decrementSharedLease(null) is a no-op), not just at acquire time.
    expect(leaseId).not.toBeNull();
    expect(redisMock.set).toHaveBeenCalledWith(LAST_ACTIVITY_KEY, expect.any(String), 'EX', expect.any(Number));

    // zrem on a member that was never actually added is a harmless no-op --
    // confirms release still runs (and still re-stamps last-activity) even
    // though there was never a real lease-set entry to remove.
    expect(() => touchYoloIdleTimer(leaseId)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(redisMock.zrem).toHaveBeenCalledWith(ACTIVE_LEASES_KEY, leaseId);
  });

  it('keeps the real lease id, correctly written, when only the last-activity write fails (R05, point 4)', async () => {
    redisMock.set.mockRejectedValueOnce(new Error('ECONNREFUSED')); // the lease-set write still succeeds
    mockAlreadyHealthy();

    const leaseId = await ensureYoloServiceUp();
    expect(leaseId).not.toBeNull();
    expect(zsetStore.has(leaseId as string)).toBe(true); // the real write landed
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('failed to record shared last-activity'),
    );
  });
});

describe('scaleYoloServiceDown re-arms on UpdateService failure (R05, point 4)', () => {
  it('re-arms the idle timer when setDesiredCount(0) itself fails, instead of leaving nothing scheduled to retry', async () => {
    vi.useFakeTimers();
    let updateCallCount = 0;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'UpdateService') {
        updateCallCount++;
        return updateCallCount === 1 ? Promise.reject(new Error('Throttling')) : Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await scaleYoloServiceDown(); // first attempt fails, but does not throw
    expect(updateCallCount).toBe(1);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('scale-down to 0 failed'),
    );

    // Nothing else re-arms this on its own -- confirms the re-armed timer
    // itself is what retries, not some other mechanism.
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    expect(updateCallCount).toBe(2);
  });
});

describe('ensureYoloServiceUp heartbeats shared last-activity on the failed-lease path (R05)', () => {
  it('keeps refreshing LAST_ACTIVITY_KEY through a slow detection after readiness, stopping only once touchYoloIdleTimer releases it', async () => {
    vi.useFakeTimers();
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redisMock.zadd.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const start = Date.now();
    // Past one heartbeat tick (LEASE_HEARTBEAT_MS = max(POLL_MS, IDLE_MS/2)
    // = 5 min by default), short of READY_TIMEOUT_MS (10 min) so no retry
    // wait kicks in.
    const HEALTHY_AFTER_MS = 6 * 60 * 1000;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 1 }] });
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: Date.now() - start > HEALTHY_AFTER_MS ? ['t1'] : [] });
      if (cmd.__type === 'DescribeTasks') return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      return Promise.resolve({});
    });
    const lastActivitySets = () => redisMock.set.mock.calls.filter(([key]) => key === LAST_ACTIVITY_KEY).length;

    const p = ensureYoloServiceUp();
    await vi.advanceTimersByTimeAsync(HEALTHY_AFTER_MS + POLL_MS);
    const leaseId = await p;

    expect(leaseId).not.toBeNull();
    expect(zsetStore.size).toBe(0); // the lease-set write really never landed

    // One stamp at acquire time, plus at least one heartbeat tick during
    // the ~6 minute wait for readiness.
    const ticksAtReadiness = lastActivitySets();
    expect(ticksAtReadiness).toBeGreaterThanOrEqual(2);

    // The gap the earlier version of this fix missed: a slow detection
    // after ensureYoloServiceUp() already resolved -- the caller's own span
    // between that and its matching touchYoloIdleTimer() -- must keep
    // getting heartbeated too, not just the wait for readiness.
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    expect(lastActivitySets()).toBeGreaterThan(ticksAtReadiness);

    // Release -- the heartbeat must stop right here, not drift on.
    touchYoloIdleTimer(leaseId);
    await vi.advanceTimersByTimeAsync(0); // flush touchYoloIdleTimer's fire-and-forget decrementSharedLease
    const ticksAtRelease = lastActivitySets();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000); // well past another tick, if one were still running
    expect(lastActivitySets()).toBe(ticksAtRelease);
  });

  it('does not heartbeat when the lease-set write succeeds -- the zset entry already protects it regardless of last-activity staleness', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const HEALTHY_AFTER_MS = 6 * 60 * 1000; // same slow wait as above, past one heartbeat tick
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 1 }] });
      if (cmd.__type === 'ListTasks') return Promise.resolve({ taskArns: Date.now() - start > HEALTHY_AFTER_MS ? ['t1'] : [] });
      if (cmd.__type === 'DescribeTasks') return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      return Promise.resolve({});
    });

    const p = ensureYoloServiceUp();
    await vi.advanceTimersByTimeAsync(HEALTHY_AFTER_MS + POLL_MS);
    await p;

    expect(zsetStore.size).toBe(1); // the lease really did land this time

    // Exactly the one stamp incrementSharedLease() wrote at acquire time --
    // no heartbeat ticks during the same slow wait that triggered one above.
    const lastActivitySets = redisMock.set.mock.calls.filter(([key]) => key === LAST_ACTIVITY_KEY);
    expect(lastActivitySets.length).toBe(1);
  });
});

describe('falls back to the local lease count when Redis is not configured', () => {
  it('scales down based on the local count alone, never touching Redis', async () => {
    isRedisConfiguredMock.mockReturnValue(false);
    mockAlreadyHealthy();

    const lease = await ensureYoloServiceUp();
    expect(lease).toBeNull(); // no Redis configured -- nothing to register
    touchYoloIdleTimer(lease);
    await scaleYoloServiceDown();

    expect(updateCalls()).toHaveLength(1);
    expect(redisMock.zadd).not.toHaveBeenCalled();
    expect(redisMock.zcard).not.toHaveBeenCalled();
  });

  it('does not scale down while the local count is still above zero', async () => {
    isRedisConfiguredMock.mockReturnValue(false);
    mockAlreadyHealthy();

    const leaseA = await ensureYoloServiceUp(); // caller A
    await ensureYoloServiceUp(); // caller B
    touchYoloIdleTimer(leaseA); // A releases; B still active

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);
  });
});

describe('shared lease bookkeeping', () => {
  it('adds a scored lease member and stamps last-activity on acquire', async () => {
    mockAlreadyHealthy();
    await ensureYoloServiceUp();

    expect(redisMock.zadd).toHaveBeenCalledWith(ACTIVE_LEASES_KEY, expect.any(Number), expect.any(String));
    expect(redisMock.set).toHaveBeenCalledWith(LAST_ACTIVITY_KEY, expect.any(String), 'EX', expect.any(Number));
    expect(zsetStore.size).toBe(1);
  });

  it('removes its own lease member and re-stamps last-activity on release', async () => {
    mockAlreadyHealthy();
    const lease = await ensureYoloServiceUp();
    touchYoloIdleTimer(lease);
    await new Promise((r) => setTimeout(r, 0)); // flush the fire-and-forget release

    expect(redisMock.zrem).toHaveBeenCalledWith(ACTIVE_LEASES_KEY, expect.any(String));
    expect(zsetStore.size).toBe(0);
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

  it('arms the idle timer instead of rejecting when the startup desiredCount read fails (R05, point 4)', async () => {
    vi.useFakeTimers();
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.reject(new Error('boom'));
      return Promise.resolve({});
    });

    await expect(resyncIdleTimerOnStartup()).resolves.toBeUndefined();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('arming idle timer anyway'),
    );

    // The armed timer re-checks the real shared state for itself when it
    // fires; nothing is active, so it scales to 0 as normal.
    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    expect(updateCalls()).toHaveLength(1);
    expect(updateCalls()[0][0].input.desiredCount).toBe(0);
  });
});

describe('scale-down re-checks after every await (#1170 review part 3)', () => {
  it('does not scale down when a new request registers while the shared-state check is still awaiting Redis', async () => {
    mockAlreadyHealthy();
    // Simulates a concurrent caller's ensureYoloServiceUp() landing in the
    // gap between isSafeToScaleDown()'s first Redis await starting and its
    // own re-check running right after -- isSafeToScaleDown() must notice
    // and bail rather than finish the rest of its checks on a now-stale
    // "nothing active" snapshot.
    let concurrentLease: string | null = null;
    redisMock.zremrangebyscore.mockImplementationOnce(async (_key: string, min: string | number, max: string | number) => {
      concurrentLease = await ensureYoloServiceUp();
      const lo = min === '-inf' ? -Infinity : Number(min);
      const hi = max === '+inf' ? Infinity : Number(max);
      let removed = 0;
      for (const [member, score] of zsetStore) {
        if (score >= lo && score <= hi) { zsetStore.delete(member); removed++; }
      }
      return removed;
    });

    await scaleYoloServiceDown();
    expect(updateCalls()).toHaveLength(0);

    touchYoloIdleTimer(concurrentLease); // release the lease ensureYoloServiceUp() registered above
  });

  it('does not scale down while a cold start is still pending alongside the startup-armed idle timer', async () => {
    vi.useFakeTimers();
    let resolveFirstListTasks!: (v: { taskArns: string[] }) => void;
    const firstListTasks = new Promise<{ taskArns: string[] }>((resolve) => { resolveFirstListTasks = resolve; });
    let listTasksCallCount = 0;
    sendMock.mockImplementation((cmd) => {
      if (cmd.__type === 'DescribeServices') return Promise.resolve({ services: [{ desiredCount: 1 }] });
      if (cmd.__type === 'ListTasks') {
        listTasksCallCount++;
        return listTasksCallCount === 1 ? firstListTasks : Promise.resolve({ taskArns: ['t1'] });
      }
      if (cmd.__type === 'DescribeTasks') {
        return Promise.resolve({ tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] });
      }
      return Promise.resolve({});
    });

    // Startup: the service was already warm from a previous process, so
    // resyncIdleTimerOnStartup() arms the idle timer.
    await resyncIdleTimerOnStartup();

    // A real caller's own cold start begins concurrently and is stuck on its
    // very first health check -- under the #1170-part-2 fix (register before
    // waiting), activeRequestCount is already incremented at this point, so
    // it's "pending" exactly as described: registered, but not yet healthy.
    const pending = ensureYoloServiceUp();
    await Promise.resolve(); // let its registration awaits settle before the timer fires

    await vi.advanceTimersByTimeAsync(IDLE_MS + 100);
    expect(updateCalls()).toHaveLength(0); // the pending cold start's local count protects it

    // Let the pending call resolve cleanly so nothing's left dangling.
    resolveFirstListTasks({ taskArns: ['t1'] });
    const lease = await pending;
    touchYoloIdleTimer(lease);
  });
});
