/**
 * [resume] Auto Mode auto-resume (auto-mode-resume.service.ts): the sweep,
 * the claim (compare-and-set on autoStatus/autoResumeCount), the 120 s gate,
 * the 3-resume cap, Stop/Start on an interrupted run, and the first step a
 * resumed run takes by its interrupt stage.
 *
 * The run tables are an in-memory store whose updateMany evaluates its
 * `where` atomically, like Postgres -- so two concurrent claimers really
 * race on the same row. Synthetic ids only.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, any>;
const { store, hooks, mockIsDraining } = vi.hoisted(() => ({
  store: { comparisonTrial: new Map<string, Record<string, any>>(), pdfAutoRemediationRun: new Map<string, Record<string, any>>() },
  hooks: { beforeUpdate: null as null | (() => void) },
  mockIsDraining: vi.fn(() => false),
}));

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key];
    if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
    if (cond && typeof cond === 'object') {
      if (cond.equals !== undefined && !(value instanceof Date && value.getTime() === cond.equals.getTime())) return false;
      if (cond.lte !== undefined && !(value instanceof Date && value.getTime() <= cond.lte.getTime())) return false;
      return true;
    }
    return value === cond;
  });
}

function table(name: 'comparisonTrial' | 'pdfAutoRemediationRun') {
  const rows = store[name];
  return {
    findUnique: vi.fn(async ({ where }: any) => {
      const row = rows.get(where.id);
      return row ? { ...row } : null;
    }),
    findMany: vi.fn(async ({ where }: any) => [...rows.values()].filter((r) => matches(r, where)).map((r) => ({ ...r }))),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const hook = hooks.beforeUpdate;
      hooks.beforeUpdate = null;
      hook?.();
      let count = 0;
      for (const row of rows.values()) {
        if (matches(row, where)) { Object.assign(row, data); count++; }
      }
      return { count };
    }),
  };
}

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    comparisonTrial: table('comparisonTrial'),
    pdfAutoRemediationRun: table('pdfAutoRemediationRun'),
    job: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../../src/workers/drain', () => ({ isDraining: mockIsDraining }));
vi.mock('../../../../src/queues', () => ({ areQueuesAvailable: vi.fn(), getAutoRemediationQueue: vi.fn() }));
vi.mock('../../../../src/services/pdf/remediation-cycle-lock.service');
vi.mock('../../../../src/services/pdf/remediation-cycle-history.service');
vi.mock('../../../../src/services/pdf/pdf-reaudit.service');
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/services/notification/notification.service');
vi.mock('../../../../src/services/pdf/remediated-save', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/services/pdf/remediated-save')>()),
  promotePendingRemediatedSave: vi.fn(),
}));
vi.mock('../../../../src/services/pdf/auto-remediation-loop.service', () => ({
  autoRemediationLoopService: { startAutoLoop: vi.fn() },
  ComparisonTrialAutoRemediationDriver: class { describe() { return 'trial (test)'; } },
  JobAutoRemediationDriver: class { describe() { return 'job-run (test)'; } },
}));
vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import prisma from '../../../../src/lib/prisma';
import { areQueuesAvailable, getAutoRemediationQueue } from '../../../../src/queues';
import { remediationCycleLockService } from '../../../../src/services/pdf/remediation-cycle-lock.service';
import { remediationCycleHistoryService } from '../../../../src/services/pdf/remediation-cycle-history.service';
import { pdfReauditService } from '../../../../src/services/pdf/pdf-reaudit.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { notificationService } from '../../../../src/services/notification/notification.service';
import { promotePendingRemediatedSave } from '../../../../src/services/pdf/remediated-save';
import { autoRemediationLoopService } from '../../../../src/services/pdf/auto-remediation-loop.service';
import type { AutoLoopResume } from '../../../../src/services/pdf/auto-remediation-loop.service';
import {
  autoModeResumeService,
  resumeFirstStep,
  MAX_AUTO_RESUMES,
  RESUME_MIN_DELAY_MS,
} from '../../../../src/services/pdf/auto-mode-resume.service';
import { processAutoRemediationJob } from '../../../../src/workers/processors/auto-remediation.processor';

const secondsAgo = (s: number) => new Date(Date.now() - s * 1000);

function interruptedRun(overrides: Row = {}): Row {
  return {
    id: 'run-1',
    jobId: 'job-1',
    autoStatus: 'interrupted',
    autoStopReason: null,
    autoStopRequested: false,
    autoStoppedAt: null,
    autoResumeCount: 0,
    autoInterruptedAt: secondsAgo(121),
    autoInterruptedStage: 'before_round',
    autoApplyStartedAt: null,
    autoRoundsCompleted: 4,
    autoCostSpentUsd: 0.5,
    ...overrides,
  };
}

const run = () => store.pdfAutoRemediationRun.get('run-1')!;

/** BullMQ's own behaviour for a fixed jobId: a second add while the job exists is a no-op. */
const queuedJobs = new Map<string, any>();
const mockQueueAdd = vi.fn(async (_name: string, data: any, opts: any) => {
  if (!queuedJobs.has(opts.jobId)) queuedJobs.set(opts.jobId, data);
  return { id: opts.jobId };
});

beforeEach(() => {
  vi.clearAllMocks();
  store.comparisonTrial.clear();
  store.pdfAutoRemediationRun.clear();
  queuedJobs.clear();
  hooks.beforeUpdate = null;
  mockIsDraining.mockReturnValue(false);
  vi.mocked(areQueuesAvailable).mockReturnValue(true);
  vi.mocked(getAutoRemediationQueue).mockReturnValue({ add: mockQueueAdd } as any);
  vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
  vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 9 } as any);
  vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', userId: 'user-1', tenantId: 'tenant-1', input: {}, output: {} } as any);
});

describe('claimAndResume -- the claim', () => {
  it('two claimers on the same interrupted run: exactly one wins', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());

    const outcomes = await Promise.all([
      autoModeResumeService.claimAndResume('jobRun', 'run-1', 0),
      autoModeResumeService.claimAndResume('jobRun', 'run-1', 0),
    ]);

    expect(outcomes.sort()).toEqual(['not_claimed', 'resumed']);
    expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledTimes(1);
    expect(run()).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });

  it('hands startAutoLoop the carried-over counters and the interrupt stage', async () => {
    const applyStartedAt = secondsAgo(200);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedStage: 'apply_fixes', autoApplyStartedAt: applyStartedAt }));

    await autoModeResumeService.claimAndResume('jobRun', 'run-1', 0);

    const resume = vi.mocked(autoRemediationLoopService.startAutoLoop).mock.calls[0][1] as AutoLoopResume;
    expect(resume).toMatchObject({ stage: 'apply_fixes', applyStartedAt, roundsCompleted: 4, costSpentUsd: 0.5 });
  });

  it('lock held by another cycle: the claim is rolled back to interrupted with the SAME count, and the next sweep retries', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    vi.mocked(autoRemediationLoopService.startAutoLoop).mockImplementationOnce(async (_driver, resume) => {
      await resume!.notStarted('lock_busy');
    });

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('lock_busy');
    expect(run()).toMatchObject({ autoStatus: 'interrupted', autoResumeCount: 0 });

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('resumed');
    expect(run()).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });

  it('a claim overtaken between the claim and the lock (e.g. an orphan sweep stopped it) does not run', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    vi.mocked(autoRemediationLoopService.startAutoLoop).mockImplementationOnce(async (_driver, resume) => {
      Object.assign(run(), { autoStatus: 'stopped', autoStopReason: 'error' });
      expect(await resume!.confirmClaim()).toBe(false);
    });

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
  });

  it('a run no longer eligible is stopped, not left to be re-claimed every sweep', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    vi.mocked(autoRemediationLoopService.startAutoLoop).mockImplementationOnce(async (_driver, resume) => {
      await resume!.notStarted('not_eligible');
    });

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'error' });
  });

  it('clearInterruptFields clears autoInterrupted* but keeps the resume count', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedStage: 'reaudit', autoApplyStartedAt: secondsAgo(300) }));
    vi.mocked(autoRemediationLoopService.startAutoLoop).mockImplementationOnce(async (_driver, resume) => {
      await resume!.clearInterruptFields();
    });

    await autoModeResumeService.claimAndResume('jobRun', 'run-1', 0);

    expect(run()).toMatchObject({
      autoStatus: 'running', autoResumeCount: 1, autoInterruptedAt: null, autoInterruptedStage: null, autoApplyStartedAt: null,
    });
  });

  it('a startAutoLoop that throws before the loop takes over rolls the claim back', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    vi.mocked(autoRemediationLoopService.startAutoLoop).mockRejectedValueOnce(new Error('tenant config read failed'));

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('lock_busy');
    expect(run()).toMatchObject({ autoStatus: 'interrupted', autoResumeCount: 0 });
  });

  it('works the same for a Comparison Study trial (ninjaJobId)', async () => {
    store.comparisonTrial.set('trial-1', { ...interruptedRun({ id: 'trial-1' }), jobId: undefined, ninjaJobId: 'job-1' });

    await expect(autoModeResumeService.claimAndResume('trial', 'trial-1', 0)).resolves.toBe('resumed');
    expect(store.comparisonTrial.get('trial-1')).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });
});

describe('the 120 s gate', () => {
  it('no claim and no enqueue within 120 s of the interruption', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedAt: secondsAgo(60) }));

    await autoModeResumeService.sweepInterruptedRuns();
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'interrupted', autoResumeCount: 0 });
  });

  it('enqueued once the gate has passed, with the fixed resume jobId', async () => {
    expect(RESUME_MIN_DELAY_MS).toBe(120_000);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedAt: secondsAgo(121) }));

    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).toHaveBeenCalledWith(
      'auto-remediation-resume-run-1',
      { kind: 'jobRun', id: 'run-1', resumeCount: 0 },
      { jobId: 'resume-jobRun-run-1-1', removeOnComplete: true, removeOnFail: true },
    );
  });
});

describe('the resume cap', () => {
  it(`allows ${MAX_AUTO_RESUMES} resumes; the 4th interruption stops the run as interrupted_too_often`, async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());

    for (let n = 0; n < MAX_AUTO_RESUMES; n++) {
      await autoModeResumeService.sweepInterruptedRuns();
      expect(mockQueueAdd).toHaveBeenLastCalledWith(expect.any(String), { kind: 'jobRun', id: 'run-1', resumeCount: n }, expect.objectContaining({ jobId: `resume-jobRun-run-1-${n + 1}` }));
      await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', n)).resolves.toBe('resumed');
      // ...and the resumed run is interrupted again by the next deploy.
      Object.assign(run(), { autoStatus: 'interrupted', autoInterruptedAt: secondsAgo(121), autoInterruptedStage: 'ai_analysis' });
    }
    mockQueueAdd.mockClear();

    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'interrupted_too_often', autoResumeCount: 3 });
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job-1',
      action: 'force_stopped',
      source: 'watchdog',
      status: 'failed',
      errorMessage: expect.stringContaining('interrupted_too_often'),
    }));
    expect(notificationService.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1', tenantId: 'tenant-1', type: 'SYSTEM_ALERT',
    }));
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 3)).resolves.toBe('not_claimed');
  });

  it('a capped run stopped mid-apply gets that pass settled (reverted when the save did not commit)', async () => {
    const applyStartedAt = secondsAgo(200);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoResumeCount: 3, autoInterruptedStage: 'apply_fixes', autoApplyStartedAt: applyStartedAt }));

    await autoModeResumeService.sweepInterruptedRuns();

    expect(pdfReauditService.revertUnpersistedApplies).toHaveBeenCalledWith('job-1', applyStartedAt);
    expect(remediationCycleLockService.acquireLock).toHaveBeenCalledWith('job-1', 'watchdog', 'watchdog');
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 9);
  });
});

describe('Stop and Start on an interrupted run', () => {
  it('Stop cancels the pending resume', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    await autoModeResumeService.sweepInterruptedRuns(); // resume already queued

    await expect(autoModeResumeService.cancelInterruptedRun('jobRun', 'run-1', 'manual_stop')).resolves.toBe(true);

    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'manual_stop' });
    // The queued resume then finds nothing to claim.
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
    expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
  });

  it('Stop loses to a resume that already claimed the run (the caller then stops it as a running run)', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoStatus: 'running', autoResumeCount: 1 }));

    await expect(autoModeResumeService.cancelInterruptedRun('jobRun', 'run-1', 'manual_stop')).resolves.toBe(false);
    expect(run()).toMatchObject({ autoStatus: 'running' });
  });

  it('a stop requested on an interrupted row is honoured by the sweep instead of a resume', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoStopRequested: true }));

    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'manual_stop' });
  });

  it('Stop within the gate leaves the half-finished apply for the sweep to settle once the gate has passed', async () => {
    const applyStartedAt = secondsAgo(90);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedAt: secondsAgo(30), autoInterruptedStage: 'apply_fixes', autoApplyStartedAt: applyStartedAt }));

    await autoModeResumeService.cancelInterruptedRun('jobRun', 'run-1', 'manual_stop');
    expect(pdfReauditService.revertUnpersistedApplies).not.toHaveBeenCalled();

    run().autoInterruptedAt = secondsAgo(121);
    await autoModeResumeService.sweepInterruptedRuns();
    expect(pdfReauditService.revertUnpersistedApplies).toHaveBeenCalledWith('job-1', applyStartedAt);
    expect(run()).toMatchObject({ autoStatus: 'stopped', autoInterruptedStage: null, autoApplyStartedAt: null });

    // Settled once only.
    await autoModeResumeService.sweepInterruptedRuns();
    expect(pdfReauditService.revertUnpersistedApplies).toHaveBeenCalledTimes(1);
  });

  it('settling never reverts a pass whose save committed', async () => {
    const applyStartedAt = secondsAgo(200);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedStage: 'apply_fixes', autoApplyStartedAt: applyStartedAt }));
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      output: { remediatedSave: { cycleNumber: 3, fileName: 'doc.pdf', savedAt: secondsAgo(150).toISOString() } },
    } as any);

    await autoModeResumeService.cancelInterruptedRun('jobRun', 'run-1', 'manual_stop');

    expect(pdfReauditService.revertUnpersistedApplies).not.toHaveBeenCalled();
  });

  it('manual Start within the gate is refused with a retry time (the stopping worker may still be applying)', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoInterruptedAt: secondsAgo(60) }));

    const check = await autoModeResumeService.prepareManualStart('jobRun', 'run-1');

    expect(check).toMatchObject({ ok: false, code: 'TOO_SOON' });
    expect((check as any).retryAfterSec).toBeGreaterThan(50);
    expect((check as any).retryAfterSec).toBeLessThanOrEqual(61);
    expect(run().autoStatus).toBe('interrupted');
  });

  it('manual Start after the gate stays a fresh run: the interrupted run is cancelled, so a queued resume cannot also run', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    await autoModeResumeService.sweepInterruptedRuns();

    await expect(autoModeResumeService.prepareManualStart('jobRun', 'run-1')).resolves.toEqual({ ok: true });

    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'manual_stop' });
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
    expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
  });

  it('manual Start racing a resume that claims first: refused as RESUMING, the resume runs', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    // The resume's claim lands between Start's read and its cancel CAS.
    hooks.beforeUpdate = () => Object.assign(run(), { autoStatus: 'running', autoResumeCount: 1 });

    await expect(autoModeResumeService.prepareManualStart('jobRun', 'run-1')).resolves.toEqual({ ok: false, code: 'RESUMING' });
    expect(run()).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });

  it('manual Start on a plain stopped run is unaffected', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ autoStatus: 'stopped', autoInterruptedStage: null, autoInterruptedAt: null }));

    await expect(autoModeResumeService.prepareManualStart('jobRun', 'run-1')).resolves.toEqual({ ok: true });
    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
  });
});

describe('duplicate enqueues', () => {
  it('two sweeps enqueue the same fixed jobId (BullMQ keeps one job), and a second claim with the same count is a no-op', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());

    await autoModeResumeService.sweepInterruptedRuns();
    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).toHaveBeenCalledTimes(2);
    expect(mockQueueAdd.mock.calls[0][2]).toEqual(mockQueueAdd.mock.calls[1][2]);
    expect(queuedJobs.size).toBe(1);

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('resumed');
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
    expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledTimes(1);
  });

  it('without queues, the sweep resumes in-process', async () => {
    vi.mocked(areQueuesAvailable).mockReturnValue(false);
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());

    await autoModeResumeService.sweepInterruptedRuns();

    await vi.waitFor(() => expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledTimes(1));
    expect(run()).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });
});

describe('batch-owned runs (never auto-resumed)', () => {
  it('the sweep cancels a batch-owned interrupted run the orchestrator failed to cancel, without enqueueing a resume', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ batchItemId: 'item-1' }));

    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'stopped', autoStopReason: 'interrupted', autoResumeCount: 0 });
  });

  it('a resume job already queued for a batch-owned run does not claim it', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ batchItemId: 'item-1' }));

    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('not_claimed');
    expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'interrupted', autoResumeCount: 0 });
  });

  it('a run with no batch item is still resumed', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun({ batchItemId: null }));

    await autoModeResumeService.sweepInterruptedRuns();

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });
});

describe('while this process is draining', () => {
  it('the sweep does nothing and a queued claim does not claim', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());
    mockIsDraining.mockReturnValue(true);

    await autoModeResumeService.sweepInterruptedRuns();
    await expect(autoModeResumeService.claimAndResume('jobRun', 'run-1', 0)).resolves.toBe('draining');

    expect(prisma.pdfAutoRemediationRun.findMany).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ autoStatus: 'interrupted', autoResumeCount: 0 });
  });
});

describe('the queue processor', () => {
  it('a job with resumeCount goes through the claim, not a fresh start', async () => {
    store.pdfAutoRemediationRun.set('run-1', interruptedRun());

    await processAutoRemediationJob({ data: { kind: 'jobRun', id: 'run-1', resumeCount: 0 } } as any);

    expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ stage: 'before_round' }));
    expect(run()).toMatchObject({ autoStatus: 'running', autoResumeCount: 1 });
  });

  it('a job without resumeCount is a fresh start (no resume context)', async () => {
    await processAutoRemediationJob({ data: { kind: 'jobRun', id: 'run-1' } } as any);

    expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledWith(expect.anything());
    expect(vi.mocked(autoRemediationLoopService.startAutoLoop).mock.calls[0]).toHaveLength(1);
  });
});

describe('resumeFirstStep -- by interrupt stage', () => {
  const applyStartedAt = new Date('2026-12-03T10:00:00Z');
  const committedSave = { cycleNumber: 3, fileName: 'doc.pdf', savedAt: '2026-12-03T10:05:00Z' };

  function jobOutput(output: Row) {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output } as any);
  }

  function reauditResult(success: boolean) {
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success,
      error: success ? undefined : 'audit failed',
      comparison: { resolved: [], remaining: [], regressions: [] },
      metrics: { resolvedCount: 5, remainingCount: 10, regressionCount: 1, resolutionRate: 33 },
      reauditReport: { issues: [] },
    } as any);
  }

  beforeEach(() => {
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('%PDF-synthetic'));
  });

  it.each(['starting', 'before_round', 'ai_analysis', 'before_apply'] as const)(
    "'%s': nothing reached the PDF -- straight to the next round",
    async (stage) => {
      await expect(resumeFirstStep('job-1', 9, stage, null)).resolves.toBeNull();
      expect(prisma.job.findUnique).not.toHaveBeenCalled();
      expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
      expect(pdfReauditService.revertUnpersistedApplies).not.toHaveBeenCalled();
    },
  );

  it("'apply_fixes', save NOT committed: reverts that pass's applies and starts the next round", async () => {
    jobOutput({ remediatedSave: { ...committedSave, savedAt: '2026-12-03T09:59:00Z' }, postRemediationStatus: 'complete' });

    await expect(resumeFirstStep('job-1', 9, 'apply_fixes', applyStartedAt)).resolves.toBeNull();

    expect(pdfReauditService.revertUnpersistedApplies).toHaveBeenCalledWith('job-1', applyStartedAt);
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
  });

  it("'apply_fixes', save committed: treated as after_save -- re-audits the saved file and counts the round", async () => {
    jobOutput({ remediatedSave: committedSave, postRemediationStatus: 'pending', fileName: 'doc.pdf', aiAnalysisStats: { gemini: { estimatedCostUsd: 0.2 }, claude: { estimatedCostUsd: 0.05 } } });
    reauditResult(true);

    await expect(resumeFirstStep('job-1', 9, 'apply_fixes', applyStartedAt)).resolves.toEqual({ resolvedCount: 5, regressionCount: 1 }); // spend: billed at the interruption, not again here

    expect(pdfReauditService.revertUnpersistedApplies).not.toHaveBeenCalled();
    expect(promotePendingRemediatedSave).toHaveBeenCalledWith('job-1');
    expect(pdfReauditService.reauditAndCompare).toHaveBeenCalledWith('job-1', Buffer.from('%PDF-synthetic'), 'doc.pdf');
  });

  it('records the re-audit event with page-level regression detail', async () => {
    jobOutput({ remediatedSave: committedSave, postRemediationStatus: 'pending', fileName: 'doc.pdf' });
    const regression = { id: 'r1', code: 'SYNTH-CODE', message: 'Synthetic regression', pageNumber: 4, matterhornCheckpoint: '01-001' };
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: true,
      comparison: { resolved: [], remaining: [], regressions: [regression], trueRegressions: [], newlyRevealed: [regression], trueRegressionPriors: [] },
      metrics: { resolvedCount: 0, remainingCount: 0, regressionCount: 1, resolutionRate: 0 },
      reauditReport: { issues: [] },
    } as any);

    await resumeFirstStep('job-1', 9, 'reaudit', applyStartedAt);

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'reaudit',
      regressionDetailsJson: {
        regressions: [{ code: 'SYNTH-CODE', matterhornCheckpoint: '01-001', page: 4, message: 'Synthetic regression', kind: 'newly_revealed', before: null }],
        totalRegressions: 1,
        truncated: false,
      },
    }));
  });

  it.each(['after_save', 'reaudit'] as const)(
    "'%s', postRemediationStatus pending: promotes the committed save FIRST, then re-audits it and records the result",
    async (stage) => {
      jobOutput({ remediatedSave: committedSave, postRemediationStatus: 'pending', fileName: 'doc.pdf' });
      reauditResult(true);

      await expect(resumeFirstStep('job-1', 9, stage, applyStartedAt)).resolves.toMatchObject({ resolvedCount: 5, regressionCount: 1 });

      const promoteOrder = vi.mocked(promotePendingRemediatedSave).mock.invocationCallOrder[0];
      const readOrder = vi.mocked(fileStorageService.getRemediatedFile).mock.invocationCallOrder[0];
      expect(promoteOrder).toBeLessThan(readOrder);
      expect(prisma.job.update).toHaveBeenCalledWith({
        where: { id: 'job-1' },
        data: { output: expect.objectContaining({ postRemediationStatus: 'complete', auditReport: { issues: [] } }) },
      });
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-1', cycleNumber: 9, action: 'reaudit', source: 'auto_loop', status: 'completed',
      }));
    },
  );

  it("'reaudit', already complete (another sweep got there first): skips the re-audit, counts the round from the stored result", async () => {
    jobOutput({ remediatedSave: committedSave, postRemediationStatus: 'complete', postRemediationAudit: { resolved: 7, regressions: 2 } });

    await expect(resumeFirstStep('job-1', 9, 'reaudit', applyStartedAt)).resolves.toEqual({ resolvedCount: 7, regressionCount: 2 });
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
  });

  it('a failed re-audit of a committed save throws (run stops with error) and never reverts: the stored file has those fixes', async () => {
    jobOutput({ remediatedSave: committedSave, postRemediationStatus: 'pending', fileName: 'doc.pdf' });
    reauditResult(false);

    await expect(resumeFirstStep('job-1', 9, 'after_save', applyStartedAt)).rejects.toThrow('audit failed');
    expect(pdfReauditService.revertUnpersistedApplies).not.toHaveBeenCalled();
    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { output: expect.objectContaining({ postRemediationStatus: 'failed' }) },
    });
  });
});
