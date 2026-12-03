/**
 * Orphaned-job recovery around the web/worker split.
 *
 * Real incident (2026-09-26): a worker redeploy SIGKILLed a 529-page PDF's
 * Alt Text step ~25 minutes in. ECS Fargate's stopTimeout is capped at 120s
 * regardless of task-definition value, so worker.close()'s default "wait for
 * the active job to finish" could never complete before SIGKILL. The job's
 * BullMQ lock was left to expire passively and its DB row stayed at
 * PROCESSING/error:null indefinitely — no failure, no retry, no visibility.
 *
 * Three independent layers close that gap, each covered below:
 *  1. The shutdown helpers (failActiveJobsBeforeShutdown and its auto-
 *     remediation / EPUB build siblings) -- run on SIGTERM after the workers
 *     are paused, and fail only the jobs THIS process is running (the
 *     drain registry, workers/drain.ts), as the lock owner.
 *  2. cleanupStaleActiveJobs() -- the startup sweep, unchanged, still catches
 *     whatever a crash/OOM with no graceful SIGTERM leaves behind.
 *  3. cleanupStalePdfJobs() -- periodic (watchdog-interval) DB-level sweep
 *     for anything layers 1 and 2 miss.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { UnrecoverableError, type Worker } from 'bullmq';

const { mockJobUpdateMany, mockEpubBuildUpdateMany, mockForceStop, mockInterruptLocalRuns } = vi.hoisted(() => ({
  mockJobUpdateMany: vi.fn(),
  mockEpubBuildUpdateMany: vi.fn(),
  mockForceStop: vi.fn(),
  mockInterruptLocalRuns: vi.fn(),
}));

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { updateMany: mockJobUpdateMany },
    epubBuild: { updateMany: mockEpubBuildUpdateMany },
  },
}));

vi.mock('../../../src/services/pdf/auto-remediation-loop.service', () => ({
  autoRemediationLoopService: { forceStopForShutdown: mockForceStop, interruptLocalRunsForShutdown: mockInterruptLocalRuns },
}));

const { mockGetAccessibilityQueue } = vi.hoisted(() => ({ mockGetAccessibilityQueue: vi.fn() }));

vi.mock('../../../src/queues', async () => {
  const actual = await vi.importActual<typeof import('../../../src/queues')>('../../../src/queues');
  return { ...actual, getAccessibilityQueue: mockGetAccessibilityQueue };
});

import {
  failActiveJobsBeforeShutdown, failActiveAutoRemediationBeforeShutdown, interruptActiveEpubBuildsBeforeShutdown,
  cleanupStalePdfJobs,
} from '../../../src/workers/index';
import { trackActiveJobs, resetDrainForTests } from '../../../src/workers/drain';
import { QUEUE_NAMES } from '../../../src/queues';

/** A worker this process runs: emits 'active' / 'completed' like BullMQ's. */
function localWorker(queueName: string) {
  const worker = Object.assign(new EventEmitter(), { name: queueName });
  trackActiveJobs(worker as unknown as Worker);
  return worker;
}
function bullJob(id: string, data: Record<string, unknown>) {
  return { id, data, token: `token-${id}`, moveToFailed: vi.fn().mockResolvedValue(undefined) };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDrainForTests();
  mockJobUpdateMany.mockResolvedValue({ count: 1 });
  mockEpubBuildUpdateMany.mockResolvedValue({ count: 1 });
});

describe('failActiveJobsBeforeShutdown', () => {
  it('fails the accessibility jobs this process is running, with its own lock token, and their DB rows', async () => {
    const worker = localWorker(QUEUE_NAMES.ACCESSIBILITY);
    const job = bullJob('job-1', { options: { dbJobId: 'db-1' } });
    worker.emit('active', job);

    await failActiveJobsBeforeShutdown();

    expect(job.moveToFailed).toHaveBeenCalledWith(expect.any(UnrecoverableError), 'token-job-1', false);
    expect(mockJobUpdateMany).toHaveBeenCalledWith({
      where: { id: 'db-1', status: 'PROCESSING' },
      data: expect.objectContaining({ status: 'FAILED', error: expect.stringContaining('Worker restarted (deploy)') }),
    });
  });

  it('never touches jobs other worker tasks are running (it does not read the queue-wide active list)', async () => {
    localWorker(QUEUE_NAMES.ACCESSIBILITY);
    mockGetAccessibilityQueue.mockReturnValue({ getActive: vi.fn().mockResolvedValue([bullJob('other-task-job', {})]) });

    await failActiveJobsBeforeShutdown();

    expect(mockGetAccessibilityQueue).not.toHaveBeenCalled();
    expect(mockJobUpdateMany).not.toHaveBeenCalled();
  });

  it('forgets jobs that already finished, and falls back to the queue job id without options.dbJobId', async () => {
    const worker = localWorker(QUEUE_NAMES.ACCESSIBILITY);
    const done = bullJob('done', {});
    const running = bullJob('running', {});
    worker.emit('active', done);
    worker.emit('active', running);
    worker.emit('completed', done);

    await failActiveJobsBeforeShutdown();

    expect(done.moveToFailed).not.toHaveBeenCalled();
    expect(mockJobUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockJobUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'running', status: 'PROCESSING' } }));
  });

  it('never throws (must not block shutdown) when the queue or the database fails', async () => {
    const worker = localWorker(QUEUE_NAMES.ACCESSIBILITY);
    const job = bullJob('job-3', {});
    job.moveToFailed.mockRejectedValue(new Error('Redis unreachable'));
    worker.emit('active', job);
    mockJobUpdateMany.mockRejectedValue(new Error('db down'));

    await expect(failActiveJobsBeforeShutdown()).resolves.toBeUndefined();
  });
});

describe('failActiveAutoRemediationBeforeShutdown', () => {
  it('force-stops only the runs this process is running', async () => {
    const worker = localWorker(QUEUE_NAMES.AUTO_REMEDIATION);
    const job = bullJob('run-1-1733200000000', { kind: 'jobRun', id: 'run-1' });
    worker.emit('active', job);

    await failActiveAutoRemediationBeforeShutdown();

    expect(mockForceStop).toHaveBeenCalledTimes(1);
    expect(mockForceStop).toHaveBeenCalledWith('jobRun', 'run-1');
    expect(job.moveToFailed).toHaveBeenCalledWith(expect.any(UnrecoverableError), 'token-run-1-1733200000000', false);
  });

  it('[drain] first waits, within the drain budget, for local runs to reach a safe point, then fails the queue jobs', async () => {
    const order: string[] = [];
    mockInterruptLocalRuns.mockImplementation(async () => { order.push('wait'); });
    mockForceStop.mockImplementation(async () => { order.push('forceStop'); });
    const worker = localWorker(QUEUE_NAMES.AUTO_REMEDIATION);
    worker.emit('active', bullJob('run-2-1733200000001', { kind: 'jobRun', id: 'run-2' }));

    await failActiveAutoRemediationBeforeShutdown();

    expect(mockInterruptLocalRuns).toHaveBeenCalledWith(expect.any(Number));
    expect(mockInterruptLocalRuns.mock.calls[0][0]).toBeLessThanOrEqual(90_000);
    expect(order).toEqual(['wait', 'forceStop']);
  });

  it('[drain] a failure while waiting still fails the queue jobs', async () => {
    mockInterruptLocalRuns.mockRejectedValue(new Error('db down'));
    const worker = localWorker(QUEUE_NAMES.AUTO_REMEDIATION);
    const job = bullJob('run-3-1733200000002', { kind: 'jobRun', id: 'run-3' });
    worker.emit('active', job);

    await expect(failActiveAutoRemediationBeforeShutdown()).resolves.toBeUndefined();
    expect(job.moveToFailed).toHaveBeenCalledTimes(1);
  });
});

describe('interruptActiveEpubBuildsBeforeShutdown', () => {
  it('marks the EPUB builds this process is running FAILED / INTERRUPTED, so the next request starts fresh', async () => {
    const worker = localWorker(QUEUE_NAMES.EPUB_BUILD);
    const job = bullJob('epub-build-b1', { buildId: 'b1' });
    worker.emit('active', job);

    await interruptActiveEpubBuildsBeforeShutdown();

    expect(mockEpubBuildUpdateMany).toHaveBeenCalledWith({
      where: { id: 'b1', status: { in: ['QUEUED', 'RUNNING'] } },
      data: expect.objectContaining({ status: 'FAILED', errorCode: 'INTERRUPTED', finishedAt: expect.any(Date) }),
    });
    expect(job.moveToFailed).toHaveBeenCalledTimes(1);
  });

  it('does nothing without a local build, and never throws', async () => {
    await interruptActiveEpubBuildsBeforeShutdown();
    expect(mockEpubBuildUpdateMany).not.toHaveBeenCalled();

    const worker = localWorker(QUEUE_NAMES.EPUB_BUILD);
    worker.emit('active', bullJob('epub-build-b2', { buildId: 'b2' }));
    mockEpubBuildUpdateMany.mockRejectedValue(new Error('db down'));
    await expect(interruptActiveEpubBuildsBeforeShutdown()).resolves.toBeUndefined();
  });
});

describe('cleanupStalePdfJobs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks PDF/EPUB accessibility jobs stuck at PROCESSING with no recent progress as FAILED', async () => {
    mockJobUpdateMany.mockResolvedValue({ count: 1 });

    await cleanupStalePdfJobs();

    expect(mockJobUpdateMany).toHaveBeenCalledWith({
      where: {
        type: { in: ['PDF_ACCESSIBILITY', 'EPUB_ACCESSIBILITY'] },
        status: 'PROCESSING',
        updatedAt: { lt: expect.any(Date) },
      },
      data: expect.objectContaining({
        status: 'FAILED',
        error: expect.stringContaining('orphaned'),
      }),
    });
  });

  it('does not throw if the update itself fails', async () => {
    mockJobUpdateMany.mockRejectedValue(new Error('DB unavailable'));

    await expect(cleanupStalePdfJobs()).resolves.toBeUndefined();
  });
});
