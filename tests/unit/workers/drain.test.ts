/**
 * Graceful drain (workers/drain.ts): the drain flag and window, the
 * per-process active-job registry, and pausing workers without waiting for
 * their active jobs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { UnrecoverableError, type Job, type Worker } from 'bullmq';

vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  DRAIN_BUDGET_MS, beginDrain, isDraining, drainSignal, drainTimeLeftMs,
  trackActiveJobs, localActiveJobs, failLocalJob, pauseWorkersForDrain, resetDrainForTests,
} from '../../../src/workers/drain';

beforeEach(() => resetDrainForTests());

describe('drain state', () => {
  it('starts once, aborts the signal and counts down a 90 s window', () => {
    expect(DRAIN_BUDGET_MS).toBe(90_000);
    expect(isDraining()).toBe(false);
    expect(drainSignal().aborted).toBe(false);
    expect(drainTimeLeftMs(1_000)).toBe(90_000);

    expect(beginDrain(1_000)).toBe(true);
    expect(beginDrain(5_000)).toBe(false); // a second signal doesn't restart the window

    expect(isDraining()).toBe(true);
    expect(drainSignal().aborted).toBe(true);
    expect(drainTimeLeftMs(31_000)).toBe(60_000);
    expect(drainTimeLeftMs(200_000)).toBe(0);
  });
});

describe('active-job registry', () => {
  const worker = (name: string) => Object.assign(new EventEmitter(), { name }) as unknown as Worker & EventEmitter;
  const job = (id: string) => ({ id }) as Job;

  it('holds the jobs a worker of this process is running, per queue, until they complete or fail', () => {
    const a = worker('queue-a');
    const b = worker('queue-b');
    trackActiveJobs(a);
    trackActiveJobs(b);

    a.emit('active', job('1'));
    a.emit('active', job('2'));
    a.emit('active', job('3'));
    b.emit('active', job('9'));
    a.emit('completed', job('1'));
    a.emit('failed', job('2'), new Error('x'));
    a.emit('failed', undefined, new Error('job-less failure'));

    expect(localActiveJobs('queue-a').map((j) => j.id)).toEqual(['3']);
    expect(localActiveJobs('queue-b').map((j) => j.id)).toEqual(['9']);
    expect(localActiveJobs('queue-unknown')).toEqual([]);
  });
});

describe('failLocalJob', () => {
  it('fails the job as its lock owner, unrecoverably (no retry behind a FAILED row)', async () => {
    const moveToFailed = vi.fn().mockResolvedValue(undefined);
    const ok = await failLocalJob({ id: 'j', token: 'tok', moveToFailed } as unknown as Job, 'deploy', '[T]');

    expect(ok).toBe(true);
    expect(moveToFailed).toHaveBeenCalledWith(expect.any(UnrecoverableError), 'tok', false);
    expect((moveToFailed.mock.calls[0][0] as Error).message).toBe('deploy');
  });

  it('reports failure instead of throwing', async () => {
    const moveToFailed = vi.fn().mockRejectedValue(new Error('Missing lock'));
    await expect(failLocalJob({ id: 'j', token: 'tok', moveToFailed } as unknown as Job, 'deploy', '[T]')).resolves.toBe(false);
  });
});

describe('pauseWorkersForDrain', () => {
  it('pauses every worker without waiting for active jobs, and survives one that fails to pause', async () => {
    const ok = { name: 'a', pause: vi.fn().mockResolvedValue(undefined) };
    const broken = { name: 'b', pause: vi.fn().mockRejectedValue(new Error('closed')) };

    await expect(pauseWorkersForDrain([ok, broken] as unknown as Worker[])).resolves.toBeUndefined();

    expect(ok.pause).toHaveBeenCalledWith(true);
    expect(broken.pause).toHaveBeenCalledWith(true);
  });
});
