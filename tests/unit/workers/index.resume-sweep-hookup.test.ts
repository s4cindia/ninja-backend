/**
 * [resume] Hookup of the Auto Mode resume sweep in startBackgroundWorkers():
 * it runs once at worker startup and on every watchdog tick, and stops once
 * the drain has started (pauseBackgroundWorkersForDrain clears the watchdog;
 * the sweep itself also returns early while draining, covered in
 * auto-mode-resume.service.test.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

const { mockSweep, mockReconcileOrphans, mockReconcilePostRemediation, mockReconcileLeases, mockReconcileItems } = vi.hoisted(() => ({
  mockSweep: vi.fn(),
  mockReconcileOrphans: vi.fn(),
  mockReconcilePostRemediation: vi.fn(),
  mockReconcileLeases: vi.fn(),
  mockReconcileItems: vi.fn(),
}));

function fakeWorker(name: string) {
  return Object.assign(new EventEmitter(), {
    name,
    pause: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  });
}

vi.mock('../../../src/workers/base.worker', () => ({
  createWorker: vi.fn(({ queueName }: { queueName: string }) => fakeWorker(queueName)),
}));
vi.mock('../../../src/workers/calibration.worker', () => ({ startCalibrationWorker: vi.fn(() => null) }));
vi.mock('../../../src/lib/redis', () => ({ isRedisConfigured: vi.fn(() => false) }));
vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    epubBuild: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  },
}));
vi.mock('../../../src/queues', async () => {
  const actual = await vi.importActual<typeof import('../../../src/queues')>('../../../src/queues');
  return { ...actual, areQueuesAvailable: vi.fn(() => false), getBullMQConnection: vi.fn(() => null) };
});
vi.mock('../../../src/services/pdf/auto-mode-resume.service', () => ({
  autoModeResumeService: { sweepInterruptedRuns: mockSweep },
}));
vi.mock('../../../src/services/pdf/auto-remediation-loop.service', () => ({
  autoRemediationLoopService: {
    reconcileAllOrphanedRuns: mockReconcileOrphans,
    reconcileStalePostRemediation: mockReconcilePostRemediation,
  },
}));
vi.mock('../../../src/services/pdf-batch/concurrency-budget.service', () => ({
  concurrencyBudgetService: { reconcileStaleLeases: mockReconcileLeases },
}));
vi.mock('../../../src/services/pdf-batch/pdf-batch-orchestrator.service', () => ({
  pdfBatchOrchestratorService: { reconcileOrphanedItems: mockReconcileItems },
}));

import { startBackgroundWorkers, stopBackgroundWorkers, pauseBackgroundWorkersForDrain } from '../../../src/workers/index';
import { resetDrainForTests } from '../../../src/workers/drain';

const WATCHDOG_MS = 3 * 60 * 1000;

describe('Auto Mode resume sweep hookup (startBackgroundWorkers)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetDrainForTests();
    mockSweep.mockResolvedValue(undefined);
    mockReconcileOrphans.mockResolvedValue(undefined);
    mockReconcilePostRemediation.mockResolvedValue(undefined);
    mockReconcileLeases.mockResolvedValue(undefined);
    mockReconcileItems.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await stopBackgroundWorkers();
    resetDrainForTests();
    vi.useRealTimers();
  });

  it('runs the sweep once at worker startup', () => {
    startBackgroundWorkers();
    expect(mockSweep).toHaveBeenCalledTimes(1);
  });

  it('runs it again on every watchdog tick, next to the orphan sweep', async () => {
    startBackgroundWorkers();
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(mockSweep).toHaveBeenCalledTimes(2);
    expect(mockReconcileOrphans).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(mockSweep).toHaveBeenCalledTimes(3);
  });

  it('a failing sweep is logged, never thrown, and the next tick still runs it', async () => {
    mockSweep.mockRejectedValue(new Error('db down'));
    expect(() => startBackgroundWorkers()).not.toThrow();
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(mockSweep).toHaveBeenCalledTimes(2);
  });

  it('not while draining: once the drain pauses the workers, no further tick runs the sweep', async () => {
    startBackgroundWorkers();
    await pauseBackgroundWorkersForDrain();
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 3);
    expect(mockSweep).toHaveBeenCalledTimes(1); // the startup run only
  });
});
