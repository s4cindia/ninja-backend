/**
 * PdfAutoModeController -- start/status/stop endpoints for the auto-
 * remediation loop. Two parallel paths: a ComparisonTrial-linked job (the
 * original, research-tooling behavior -- every test under "trial-linked
 * job" below is unchanged from before this file supported a second path)
 * and any other job the caller owns (the new, production path -- every
 * test under "job-native (no trial) path" below).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { SYNTHETIC_ISBN_A, SYNTHETIC_ISBN_A_HYPHENATED, SYNTHETIC_ISBN_B, SYNTHETIC_ISBN_B_HYPHENATED, withWrongCheckDigit } from '../fixtures/synthetic-isbn';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    comparisonTrial: { findUnique: vi.fn(), update: vi.fn() },
    pdfAutoRemediationRun: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    job: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
// resolveColorContrastMode is a pure function the controller uses to
// normalize the status response -- keep the real implementation via
// importOriginal so this test isn't duplicating its allowlist logic; only
// autoRemediationLoopService itself (the class with I/O side effects) needs
// mocking.
vi.mock('../../../src/services/pdf/auto-remediation-loop.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/pdf/auto-remediation-loop.service')>();
  // Mutates the REAL singleton's methods in place (Object.assign onto the
  // same object `actual` already holds) rather than replacing
  // autoRemediationLoopService with a fresh plain object. The real,
  // unmocked enqueueOrRunAutoLoop (spread in via `...actual`) calls
  // `autoRemediationLoopService.startAutoLoop(...)` via a same-module
  // closure over this exact singleton -- replacing the export binding with
  // a new object would be invisible to that internal call (vi.mock only
  // rebinds what OTHER modules see on import, not a module's own
  // self-references), so the stub has to land on the same instance instead.
  Object.assign(actual.autoRemediationLoopService, {
    startAutoLoop: vi.fn(),
    reconcileIfOrphaned: vi.fn().mockResolvedValue(undefined),
    reconcileIfOrphanedJobRun: vi.fn().mockResolvedValue(undefined),
  });
  return actual;
});
// Queue availability -- the controller enqueues onto the worker process's
// auto-remediation queue when Redis/BullMQ is available, falling back to
// the original direct in-process call otherwise (local dev without Redis).
vi.mock('../../../src/queues', () => ({
  areQueuesAvailable: vi.fn(),
  getAutoRemediationQueue: vi.fn(),
}));
// [resume] Start/Stop on an interrupted run go through auto-mode-resume.service.
vi.mock('../../../src/services/pdf/auto-mode-resume.service', () => ({
  autoModeResumeService: {
    prepareManualStart: vi.fn().mockResolvedValue({ ok: true }),
    cancelInterruptedRun: vi.fn().mockResolvedValue(false),
  },
}));
vi.mock('../../../src/services/pdf/auto-mode-budget-estimate.service', () => ({
  estimateBudgetForJob: vi.fn(),
}));
// getStatus resolves `pendingFullAutoMode` (whether Full Auto Mode is still
// expected to auto-start this job) whenever no run has started yet -- mock
// this instead of letting it hit the real tenant-settings Prisma read.
vi.mock('../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(),
}));
vi.mock('../../../src/services/epub-from-pdf/epub-generation.service', () => ({
  requestEpubGenerationSafely: vi.fn().mockResolvedValue(undefined),
}));
// The threshold reconcile step reads and writes AiAnalysis rows; its own
// tests cover it. Here only its inputs and the response are checked.
vi.mock('../../../src/services/pdf/alt-text-threshold-reconcile', () => ({
  reconcileAltTextAutoApplyThreshold: vi.fn(),
}));

import prisma from '../../../src/lib/prisma';
import { pdfAutoModeController } from '../../../src/controllers/pdf-auto-mode.controller';
import { autoRemediationLoopService, ComparisonTrialAutoRemediationDriver } from '../../../src/services/pdf/auto-remediation-loop.service';
import { getEffectiveAiRemediationConfig } from '../../../src/services/pdf/ai-remediation-tenant-config.service';
import { areQueuesAvailable, getAutoRemediationQueue } from '../../../src/queues';
import { estimateBudgetForJob } from '../../../src/services/pdf/auto-mode-budget-estimate.service';
import { requestEpubGenerationSafely } from '../../../src/services/epub-from-pdf/epub-generation.service';
import { autoModeResumeService } from '../../../src/services/pdf/auto-mode-resume.service';
import { reconcileAltTextAutoApplyThreshold } from '../../../src/services/pdf/alt-text-threshold-reconcile';
import { remediationCycleLockService } from '../../../src/services/pdf/remediation-cycle-lock.service';

const mockQueueAdd = vi.fn();

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(overrides: Partial<Request> = {}): Request {
  return {
    params: { jobId: 'job-1' },
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1', tenantId: 'tenant-1', fullAutoMode: null, autoEscalateOnStall: null },
    body: {},
    ...overrides,
  } as unknown as Request;
}

const next = vi.fn();

describe('PdfAutoModeController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: queues available, matching real deployed behavior. Individual
    // tests override this to false to exercise the in-process fallback.
    vi.mocked(areQueuesAvailable).mockReturnValue(true);
    vi.mocked(getAutoRemediationQueue).mockReturnValue({ add: mockQueueAdd } as any);
    mockQueueAdd.mockResolvedValue(undefined);
  });

  // T6 incident fix (job OnZkmxB8pLKJXC3HbXIvX, 2026-11-30): a caller
  // started Auto Mode explicitly at 06:19:31 while the job's upload-time AI
  // analysis was still running, ran alongside it for 33 minutes, and only
  // then hit a conflict (silently, when the analysis's own Full Auto Mode
  // auto-start was refused by the remediation lock). This gate rejects the
  // FIRST, premature start attempt outright instead. Checked before either
  // the trial or job-native branch, since both read the same underlying Job.
  describe('start -- ANALYSIS_IN_PROGRESS gate', () => {
    it('rejects with 409 ANALYSIS_IN_PROGRESS when aiAnalysisProgress has started but not completed', async () => {
      // Recent, relative to "now" -- NOT the T6 incident's own fixed
      // 2026-11-30 timestamp (now well past ANALYSIS_STALE_AFTER_MS as
      // real time has moved on), which would hit the staleness allowance
      // instead of this gate. See the "stale" test below for that case.
      const recentStartedAt = new Date(Date.now() - 60_000).toISOString();
      const req = makeReq({ job: { id: 'job-1', tenantId: 'tenant-1', input: { aiAnalysisProgress: { startedAt: recentStartedAt } } } as any });

      await pdfAutoModeController.start(req, makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ANALYSIS_IN_PROGRESS' }));
      expect(prisma.comparisonTrial.findUnique).not.toHaveBeenCalled();
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
    });

    it('proceeds normally once aiAnalysisProgress.completedAt is set', async () => {
      const req = makeReq({
        job: { id: 'job-1', tenantId: 'tenant-1', fullAutoMode: null, input: { aiAnalysisProgress: { startedAt: '2026-11-30T06:19:00.000Z', completedAt: '2026-11-30T06:20:00.000Z' } } } as any,
      });
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1' } as any);

      await pdfAutoModeController.start(req, makeRes(), next);

      expect(next).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'ANALYSIS_IN_PROGRESS' }));
    });

    it('proceeds normally when aiAnalysisProgress is entirely absent (analysis never run for this job)', async () => {
      const req = makeReq({ job: { id: 'job-1', tenantId: 'tenant-1', fullAutoMode: null, input: {} } as any });
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1' } as any);

      await pdfAutoModeController.start(req, makeRes(), next);

      expect(next).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'ANALYSIS_IN_PROGRESS' }));
    });
  });

  describe('start -- trial-linked job', () => {
    it('rejects with 400 when the trial is not in auto mode', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', mode: 'manual', autoStatus: null } as any);

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
    });

    it('rejects with 409 when auto mode is already running', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', mode: 'auto', autoStatus: 'running' } as any);

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'AUTO_MODE_ALREADY_RUNNING' }));
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
    });

    it('reconciles an orphaned run (crashed process, e.g. a mid-deploy ECS drain) and allows a fresh start', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique)
        .mockResolvedValueOnce({ id: 'trial-1', mode: 'auto', autoStatus: 'running' } as any)
        .mockResolvedValueOnce({ id: 'trial-1', mode: 'auto', autoStatus: 'stopped', autoStopReason: 'error' } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(autoRemediationLoopService.reconcileIfOrphaned).toHaveBeenCalledWith('trial-1');
      // jobId is unique per dispatch attempt (`${id}-${Date.now()}`), not the
      // bare trial id -- see enqueueOrRunAutoLoop's doc comment for why
      // (2026-10-14 incident: a stable jobId let a crashed run's wedged
      // BullMQ entry silently block every future start).
      expect(mockQueueAdd).toHaveBeenCalledWith('auto-remediation-trial-1', { kind: 'trial', id: 'trial-1' }, { jobId: expect.stringMatching(/^trial-1-\d+$/) });
      expect(res.status).toHaveBeenCalledWith(202);
      expect(next).not.toHaveBeenCalled();
    });

    /**
     * Real incident (T3, 2026-11-20): a crashed round left the
     * remediation-cycle lock held but non-stale; every retry during that
     * window got back this endpoint's unconditional 202 "started" even
     * though the fire-and-forget loop silently did nothing (lock still
     * held). Checking the lock before responding fixes that.
     */
    it('rejects with 409 when the remediation-cycle lock is currently held (not stale)', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValueOnce({ id: 'trial-1', mode: 'auto', autoStatus: 'stopped' } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValueOnce({
        remediationCycleLockedAt: new Date(),
        remediationCycleLockedBy: 'auto-mode',
        remediationCycleSource: 'auto_loop',
      } as any);

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    it('kicks off the loop and responds 202 when eligible, ignoring any request body (trial config is pre-set via the admin endpoint)', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', mode: 'auto', autoStatus: null } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq({ body: { autoMaxRounds: 15 } as any }), res, next);

      expect(mockQueueAdd).toHaveBeenCalledWith('auto-remediation-trial-1', { kind: 'trial', id: 'trial-1' }, { jobId: expect.stringMatching(/^trial-1-\d+$/) });
      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('falls back to calling startAutoLoop directly in-process when queues are unavailable (e.g. local dev without Redis)', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', mode: 'auto', autoStatus: null } as any);
      vi.mocked(areQueuesAvailable).mockReturnValue(false);
      vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(mockQueueAdd).not.toHaveBeenCalled();
      expect(autoRemediationLoopService.startAutoLoop).toHaveBeenCalledWith(new ComparisonTrialAutoRemediationDriver('trial-1'));
      expect(res.status).toHaveBeenCalledWith(202);
    });
  });

  describe('start -- job-native (no trial) path', () => {
    beforeEach(() => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
    });

    it('upserts a PdfAutoRemediationRun with defaults and starts the loop when no body overrides are given', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith({
        where: { jobId: 'job-1' },
        create: { jobId: 'job-1' },
        update: {},
      });
      expect(mockQueueAdd).toHaveBeenCalledWith('auto-remediation-run-1', { kind: 'jobRun', id: 'run-1' }, { jobId: expect.stringMatching(/^run-1-\d+$/) });
      expect(res.status).toHaveBeenCalledWith(202);
      expect(next).not.toHaveBeenCalled();
    });

    it('passes validated body overrides through to the upsert', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
      const res = makeRes();

      await pdfAutoModeController.start(
        makeReq({ body: { autoMaxRounds: 5, autoCostLimitUsd: 1.5, autoColorContrastMode: 'disabled' } as any }),
        res,
        next
      );

      expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith({
        where: { jobId: 'job-1' },
        create: { jobId: 'job-1', autoMaxRounds: 5, autoCostLimitUsd: 1.5, autoColorContrastMode: 'disabled' },
        update: { autoMaxRounds: 5, autoCostLimitUsd: 1.5, autoColorContrastMode: 'disabled' },
      });
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('passes a validated autoAltTextMode body override through to the upsert -- the per-job "client supplies their own alt text" lever', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
      const res = makeRes();

      await pdfAutoModeController.start(
        makeReq({ body: { autoAltTextMode: 'guidance-only' } as any }),
        res,
        next
      );

      expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith({
        where: { jobId: 'job-1' },
        create: { jobId: 'job-1', autoAltTextMode: 'guidance-only' },
        update: { autoAltTextMode: 'guidance-only' },
      });
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('passes a validated autoLinkTextMode body override through to the upsert -- previously had no per-run override at all', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
      const res = makeRes();

      await pdfAutoModeController.start(
        makeReq({ body: { autoLinkTextMode: 'apply-to-pdf' } as any }),
        res,
        next
      );

      expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith({
        where: { jobId: 'job-1' },
        create: { jobId: 'job-1', autoLinkTextMode: 'apply-to-pdf' },
        update: { autoLinkTextMode: 'apply-to-pdf' },
      });
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('passes a validated autoBookmarkMode body override through to the upsert -- regenerateGenericBookmarkTitles is a real, proven fixer that had no per-run override either', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      vi.mocked(autoRemediationLoopService.startAutoLoop).mockResolvedValue(undefined);
      const res = makeRes();

      await pdfAutoModeController.start(
        makeReq({ body: { autoBookmarkMode: 'apply-to-pdf' } as any }),
        res,
        next
      );

      expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith({
        where: { jobId: 'job-1' },
        create: { jobId: 'job-1', autoBookmarkMode: 'apply-to-pdf' },
        update: { autoBookmarkMode: 'apply-to-pdf' },
      });
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('rejects with 409 when auto mode is already running for this job', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', jobId: 'job-1', autoStatus: 'running' } as any);

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'AUTO_MODE_ALREADY_RUNNING' }));
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
    });

    it('rejects with 409 when the remediation-cycle lock is currently held (not stale) -- real incident, T3, 2026-11-20', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValueOnce({ id: 'run-1', jobId: 'job-1', autoStatus: 'stopped' } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValueOnce({
        remediationCycleLockedAt: new Date(),
        remediationCycleLockedBy: 'auto-mode',
        remediationCycleSource: 'auto_loop',
      } as any);

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
      expect(autoRemediationLoopService.startAutoLoop).not.toHaveBeenCalled();
      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
    });

    it('allows a fresh start once the lock has gone stale, even though the column is still non-null', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValueOnce({ id: 'run-1', jobId: 'job-1', autoStatus: 'stopped' } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValueOnce({
        remediationCycleLockedAt: new Date(Date.now() - 25 * 60 * 1000), // 25 min ago, past STALE_LOCK_MS (20 min)
        remediationCycleLockedBy: 'auto-mode',
        remediationCycleSource: 'auto_loop',
      } as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValueOnce({ id: 'run-1', jobId: 'job-1' } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('reconciles an orphaned job-run and allows a fresh start', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce({ id: 'run-1', jobId: 'job-1', autoStatus: 'running' } as any)
        .mockResolvedValueOnce({ id: 'run-1', jobId: 'job-1', autoStatus: 'stopped', autoStopReason: 'error' } as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(autoRemediationLoopService.reconcileIfOrphanedJobRun).toHaveBeenCalledWith('run-1');
      expect(mockQueueAdd).toHaveBeenCalledWith('auto-remediation-run-1', { kind: 'jobRun', id: 'run-1' }, { jobId: expect.stringMatching(/^run-1-\d+$/) });
      expect(res.status).toHaveBeenCalledWith(202);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('getStatus -- trial-linked job', () => {
    it('returns the trial\'s auto-mode fields', async () => {
      const startedAt = new Date('2026-10-15T01:00:00Z');
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({
        mode: 'auto',
        autoStatus: 'running',
        autoStopReason: null,
        autoStartedAt: startedAt,
        autoRoundsCompleted: 3,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.42,
        autoCostLimitUsd: 2.0,
        autoColorContrastMode: 'apply-to-pdf',
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          mode: 'auto',
          autoStatus: 'running',
          autoStopReason: null,
          autoInterruptedAt: null,
          autoInterruptedStage: null,
          autoStartedAt: startedAt,
          autoRoundsCompleted: 3,
          autoMaxRounds: 10,
          autoCostSpentUsd: 0.42,
          autoCostLimitUsd: 2.0,
          autoColorContrastMode: 'apply-to-pdf',
          autoAltTextMode: null,
        },
      });
    });

    it('reconciles an orphaned run before reporting status', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique)
        .mockResolvedValueOnce({
          id: 'trial-1', mode: 'auto', autoStatus: 'running', autoStopReason: null,
          autoRoundsCompleted: 6, autoMaxRounds: 10, autoCostSpentUsd: 0.5, autoCostLimitUsd: 2.0, autoColorContrastMode: null,
        } as any)
        .mockResolvedValueOnce({
          id: 'trial-1', mode: 'auto', autoStatus: 'stopped', autoStopReason: 'error',
          autoRoundsCompleted: 6, autoMaxRounds: 10, autoCostSpentUsd: 0.5, autoCostLimitUsd: 2.0, autoColorContrastMode: null,
        } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(autoRemediationLoopService.reconcileIfOrphaned).toHaveBeenCalledWith('trial-1');
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'error' }) })
      );
    });

    it('reports null (inherited) for a null or unrecognized stored autoColorContrastMode, not the raw value (CodeRabbit finding)', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({
        mode: 'auto',
        autoStatus: 'running',
        autoStopReason: null,
        autoRoundsCompleted: 3,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.42,
        autoCostLimitUsd: 2.0,
        autoColorContrastMode: 'not-a-real-mode',
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ autoColorContrastMode: null }) })
      );
    });
  });

  describe('getStatus -- job-native (no trial) path', () => {
    beforeEach(() => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: false, autoEscalateOnStallDefault: false } as any);
    });

    it('reports "never run" defaults (200, not 404) when no run row exists yet -- the expected common state for a job nobody has started Auto Mode on', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(getEffectiveAiRemediationConfig).toHaveBeenCalledWith('tenant-1');
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          mode: 'manual',
          autoStatus: null,
          autoStopReason: null,
          autoStartedAt: null,
          autoRoundsCompleted: 0,
          autoMaxRounds: 10,
          autoCostSpentUsd: 0,
          autoCostInRoundUsd: 0,
          autoCostLimitUsd: 2.0,
          uploadAnalysisCostUsd: null,
          autoColorContrastMode: null,
          autoAltTextMode: null,
          autoLinkTextMode: null,
          autoBookmarkMode: null,
          autoStallEscalated: false,
          pendingFullAutoMode: false,
          fullAutoModeEffective: false,
          autoEscalateOnStallEffective: false,
          autoLoopLastError: null,
        },
      });
    });

    it('reports pendingFullAutoMode: true when this job\'s own upload-time override is true, even with the tenant default off', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq({ job: { id: 'job-1', tenantId: 'tenant-1', fullAutoMode: true } as any }), res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ pendingFullAutoMode: true }) })
      );
    });

    it('reports pendingFullAutoMode: true when the tenant default is on and this job has no override', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ pendingFullAutoMode: true }) })
      );
    });

    it('reports pendingFullAutoMode once a run row exists but hasn\'t started yet (autoStatus still null), using the row\'s own stored overrides rather than hardcoded defaults', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        autoStatus: null,
        autoStopReason: null,
        autoStartedAt: null,
        autoRoundsCompleted: 0,
        autoMaxRounds: 7,
        autoCostSpentUsd: 0,
        autoCostLimitUsd: 1.5,
        autoColorContrastMode: null,
        autoLinkTextMode: null,
        autoBookmarkMode: null,
        autoStallEscalated: false,
      } as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true, autoEscalateOnStallDefault: false } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          mode: 'auto',
          autoStatus: null,
          autoStopReason: null,
          autoStartedAt: null,
          autoRoundsCompleted: 0,
          autoMaxRounds: 7,
          autoCostSpentUsd: 0,
          autoCostInRoundUsd: 0,
          autoCostLimitUsd: 1.5,
          uploadAnalysisCostUsd: null,
          autoColorContrastMode: null,
          autoAltTextMode: null,
          autoLinkTextMode: null,
          autoBookmarkMode: null,
          autoStallEscalated: false,
          pendingFullAutoMode: true,
          fullAutoModeEffective: true,
          autoEscalateOnStallEffective: false,
          autoLoopLastError: null,
        },
      });
    });

    it('also resolves fullAutoModeEffective/autoEscalateOnStallEffective once a run has actually started or stopped, even though pendingFullAutoMode no longer applies -- previously neither flag was visible anywhere during or after a run, only pre-start', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        autoStatus: 'stopped',
        autoStopReason: 'converged',
        autoRoundsCompleted: 3,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.2,
        autoCostLimitUsd: 2.0,
        autoColorContrastMode: null,
      } as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true, autoEscalateOnStallDefault: true } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(getEffectiveAiRemediationConfig).toHaveBeenCalledWith('tenant-1');
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ fullAutoModeEffective: true, autoEscalateOnStallEffective: true }),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.not.objectContaining({ pendingFullAutoMode: expect.anything() }) })
      );
    });

    it('returns the run\'s auto-mode fields once a run exists', async () => {
      const startedAt = new Date('2026-10-15T01:00:00Z');
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        autoStatus: 'running',
        autoStopReason: null,
        autoStartedAt: startedAt,
        autoRoundsCompleted: 2,
        autoMaxRounds: 5,
        autoCostSpentUsd: 0.1,
        autoCostLimitUsd: 1.5,
        autoColorContrastMode: 'disabled',
        autoLinkTextMode: 'apply-to-pdf',
        autoBookmarkMode: 'guidance-only',
        autoStallEscalated: true,
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          mode: 'auto',
          autoStatus: 'running',
          autoStopReason: null,
          autoInterruptedAt: null,
          autoInterruptedStage: null,
          autoStartedAt: startedAt,
          autoRoundsCompleted: 2,
          autoMaxRounds: 5,
          autoCostSpentUsd: 0.1,
          autoCostInRoundUsd: 0,
          autoCostLimitUsd: 1.5,
          uploadAnalysisCostUsd: null,
          autoColorContrastMode: 'disabled',
          autoAltTextMode: null,
          autoLinkTextMode: 'apply-to-pdf',
          autoBookmarkMode: 'guidance-only',
          autoStallEscalated: true,
          fullAutoModeEffective: false,
          autoEscalateOnStallEffective: false,
          autoLoopLastError: null,
        },
      });
    });

    it("adds the running round's unbilled analysis spend to the total while running, and reports the upload-time analysis's cost apart", async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        id: 'run-1',
        autoStatus: 'running',
        autoStopReason: null,
        autoStartedAt: new Date(),
        autoRoundsCompleted: 0,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.5,
        autoCostLimitUsd: 2.0,
        autoColorContrastMode: null,
        autoAltTextMode: null,
        autoLinkTextMode: null,
        autoBookmarkMode: null,
        autoStallEscalated: false,
      } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        output: {
          autoModeLiveSpend: { roundUsd: 1.25, cycleNumber: 1, at: 'x' },
          aiAnalysisStats: { uploadAnalysisCostUsd: 4.8 },
        },
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      const data = vi.mocked(res.json).mock.calls[0][0].data;
      expect(data).toMatchObject({ autoCostSpentUsd: 1.75, autoCostInRoundUsd: 1.25, autoCostLimitUsd: 2.0, uploadAnalysisCostUsd: 4.8 });
    });

    it('surfaces autoLoopLastError from job.output when the loop\'s last stop was a genuine error (real incident, 2026-11-27: a NUL-byte Postgres rejection only ever visible in CloudWatch before this)', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        autoStatus: 'stopped',
        autoStopReason: 'error',
        autoStartedAt: new Date('2026-11-27T19:33:58Z'),
        autoRoundsCompleted: 0,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.12,
        autoCostLimitUsd: 2,
        autoColorContrastMode: null,
        autoLinkTextMode: null,
        autoBookmarkMode: null,
        autoStallEscalated: false,
      } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        output: {
          autoLoopLastError: {
            message: 'invalid input syntax for type json | at Object.extractText (text-extractor.service.ts:255:1)',
            at: '2026-11-27T20:29:50.006Z',
            roundsCompleted: 0,
            costSpentUsd: 0.12,
          },
        },
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            autoStopReason: 'error',
            autoLoopLastError: expect.objectContaining({ message: expect.stringContaining('invalid input syntax for type json') }),
          }),
        })
      );
    });

    it('[drain] reports a run interrupted by a worker shutdown as stopped, reason interrupted, with where it stopped', async () => {
      const interruptedAt = new Date('2026-12-03T10:00:00Z');
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({
        id: 'run-1',
        autoStatus: 'interrupted',
        autoStopReason: null,
        autoInterruptedAt: interruptedAt,
        autoInterruptedStage: 'reaudit',
        autoRoundsCompleted: 2,
        autoMaxRounds: 10,
        autoCostSpentUsd: 0.3,
        autoCostLimitUsd: 2,
        autoColorContrastMode: null,
        autoLinkTextMode: null,
        autoBookmarkMode: null,
        autoStallEscalated: false,
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      // Not 'running', so no orphan reconcile (it must not flip 'interrupted' to 'stopped').
      expect(autoRemediationLoopService.reconcileIfOrphanedJobRun).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            autoStatus: 'stopped',
            autoStopReason: 'interrupted',
            autoInterruptedAt: interruptedAt,
            autoInterruptedStage: 'reaudit',
            autoRoundsCompleted: 2,
          }),
        })
      );
    });

    it('reconciles an orphaned job-run before reporting status', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce({
          id: 'run-1', autoStatus: 'running', autoStopReason: null,
          autoRoundsCompleted: 6, autoMaxRounds: 10, autoCostSpentUsd: 0.5, autoCostLimitUsd: 2.0, autoColorContrastMode: null,
        } as any)
        .mockResolvedValueOnce({
          id: 'run-1', autoStatus: 'stopped', autoStopReason: 'error',
          autoRoundsCompleted: 6, autoMaxRounds: 10, autoCostSpentUsd: 0.5, autoCostLimitUsd: 2.0, autoColorContrastMode: null,
        } as any);
      const res = makeRes();

      await pdfAutoModeController.getStatus(makeReq(), res, next);

      expect(autoRemediationLoopService.reconcileIfOrphanedJobRun).toHaveBeenCalledWith('run-1');
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'error' }) })
      );
    });
  });

  describe('stop -- trial-linked job', () => {
    it('is a no-op (200, no update) when auto mode is not running', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', autoStatus: 'stopped' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('reconciles an already-orphaned run and reports it as not running, without setting autoStopRequested', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique)
        .mockResolvedValueOnce({ id: 'trial-1', autoStatus: 'running' } as any)
        .mockResolvedValueOnce({ id: 'trial-1', autoStatus: 'stopped', autoStopReason: 'error' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(autoRemediationLoopService.reconcileIfOrphaned).toHaveBeenCalledWith('trial-1');
      expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ message: expect.stringContaining('not currently running') }) })
      );
    });

    it('sets autoStopRequested when auto mode is running', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', autoStatus: 'running' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
        where: { id: 'trial-1' },
        data: { autoStopRequested: true },
      });
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
  });

  describe('[resume] start/stop on an interrupted run (job-native path)', () => {
    beforeEach(() => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
      vi.mocked(autoModeResumeService.prepareManualStart).mockResolvedValue({ ok: true });
      vi.mocked(autoModeResumeService.cancelInterruptedRun).mockResolvedValue(false);
    });

    it('start goes through prepareManualStart and, once cleared, starts a fresh run', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'interrupted' } as any);
      vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
      const res = makeRes();

      await pdfAutoModeController.start(makeReq(), res, next);

      expect(autoModeResumeService.prepareManualStart).toHaveBeenCalledWith('jobRun', 'run-1');
      expect(mockQueueAdd).toHaveBeenCalledWith('auto-remediation-run-1', { kind: 'jobRun', id: 'run-1' }, { jobId: expect.stringMatching(/^run-1-\d+$/) });
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('start within 120 s of the interruption: 409 AUTO_MODE_INTERRUPTED_RECENTLY, nothing enqueued', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'interrupted' } as any);
      vi.mocked(autoModeResumeService.prepareManualStart).mockResolvedValue({ ok: false, code: 'TOO_SOON', retryAfterSec: 45 });

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'AUTO_MODE_INTERRUPTED_RECENTLY' }));
      expect(mockQueueAdd).not.toHaveBeenCalled();
      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
    });

    it('start when a resume has already claimed the run: 409 AUTO_MODE_ALREADY_RUNNING', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'interrupted' } as any);
      vi.mocked(autoModeResumeService.prepareManualStart).mockResolvedValue({ ok: false, code: 'RESUMING' });

      await pdfAutoModeController.start(makeReq(), makeRes(), next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'AUTO_MODE_ALREADY_RUNNING' }));
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    it('stop on an interrupted run cancels its pending resume', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'interrupted' } as any);
      vi.mocked(autoModeResumeService.cancelInterruptedRun).mockResolvedValue(true);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(autoModeResumeService.cancelInterruptedRun).toHaveBeenCalledWith('jobRun', 'run-1', 'manual_stop');
      expect(res.json).toHaveBeenCalledWith({ success: true, data: { message: expect.stringContaining('pending automatic resume was cancelled') } });
      expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalled();
    });

    it('stop racing a resume that already claimed it: falls through to the normal running-run stop request', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce({ id: 'run-1', autoStatus: 'interrupted' } as any)
        .mockResolvedValueOnce({ id: 'run-1', autoStatus: 'running' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({ where: { id: 'run-1' }, data: { autoStopRequested: true } });
    });

    it('trial path: stop on an interrupted trial cancels its pending resume', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue({ id: 'trial-1', mode: 'auto', autoStatus: 'interrupted' } as any);
      vi.mocked(autoModeResumeService.cancelInterruptedRun).mockResolvedValue(true);

      await pdfAutoModeController.stop(makeReq(), makeRes(), next);

      expect(autoModeResumeService.cancelInterruptedRun).toHaveBeenCalledWith('trial', 'trial-1', 'manual_stop');
      expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
    });
  });

  describe('stop -- job-native (no trial) path', () => {
    beforeEach(() => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
    });

    it('is a no-op (200) when no run row exists at all', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('is a no-op (200, no update) when the run exists but is not running', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'stopped' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('sets autoStopRequested when auto mode is running', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', autoStatus: 'running' } as any);
      const res = makeRes();

      await pdfAutoModeController.stop(makeReq(), res, next);

      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStopRequested: true },
      });
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
  });

  describe('getBudgetEstimate', () => {
    it('returns the estimate from the service as-is', async () => {
      const estimate = { estimatedCostUsd: 3.5, confidence: 'medium' as const, sampleSize: 8, basedOnIssueCount: 350 };
      vi.mocked(estimateBudgetForJob).mockResolvedValue(estimate);
      const res = makeRes();

      await pdfAutoModeController.getBudgetEstimate(makeReq(), res, next);

      expect(estimateBudgetForJob).toHaveBeenCalledWith('job-1');
      expect(res.json).toHaveBeenCalledWith({ success: true, data: estimate });
    });

    it('forwards a service error to next() rather than throwing', async () => {
      const error = new Error('db down');
      vi.mocked(estimateBudgetForJob).mockRejectedValue(error);
      const res = makeRes();

      await pdfAutoModeController.getBudgetEstimate(makeReq(), res, next);

      expect(next).toHaveBeenCalledWith(error);
    });
  });

  describe('getJobSettings / updateJobSettings', () => {
    beforeEach(() => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({
        fullAutoModeDefault: false,
        autoEscalateOnStallDefault: false,
        fullQCDefault: false,
        epubFromPdfDefault: false,
      } as any);
    });

    it('getJobSettings reports override/tenantDefault/effective for all three per-job overrides', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        fullAutoMode: true, autoEscalateOnStall: null, fullQC: true, produceAccessibleEpub: true, epubIsbn: '9780306406157',
        altTextAutoApplyThreshold: 'HIGH',
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getJobSettings(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          fullAutoMode: { override: true, tenantDefault: false, effective: true },
          autoEscalateOnStall: { override: null, tenantDefault: false, effective: false },
          altTextAutoApplyThreshold: { override: 'HIGH', tenantDefault: 'OFF', effective: 'HIGH' },
          fullQC: { override: true, tenantDefault: false, effective: true },
          produceAccessibleEpub: { override: true, tenantDefault: false, effective: true },
          epubIsbn: '9780306406157',
        },
      });
    });

    it('getJobSettings resolves a null override against the tenant default', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        fullAutoMode: null, autoEscalateOnStall: null, fullQC: null, produceAccessibleEpub: null, epubIsbn: null,
        altTextAutoApplyThreshold: null,
      } as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({
        fullAutoModeDefault: true,
        autoEscalateOnStallDefault: true,
        fullQCDefault: true,
        epubFromPdfDefault: true,
        altTextAutoApplyThreshold: 'HIGH_MEDIUM',
      } as any);
      const res = makeRes();

      await pdfAutoModeController.getJobSettings(makeReq(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          fullAutoMode: { override: null, tenantDefault: true, effective: true },
          autoEscalateOnStall: { override: null, tenantDefault: true, effective: true },
          altTextAutoApplyThreshold: { override: null, tenantDefault: 'HIGH_MEDIUM', effective: 'HIGH_MEDIUM' },
          fullQC: { override: null, tenantDefault: true, effective: true },
          produceAccessibleEpub: { override: null, tenantDefault: true, effective: true },
          epubIsbn: null,
        },
      });
    });

    it('getJobSettings forwards a not-found job to next() as a 404 AppError', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue(null as any);
      const res = makeRes();

      await pdfAutoModeController.getJobSettings(makeReq(), res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
      expect(res.json).not.toHaveBeenCalled();
    });

    it('updateJobSettings persists only the fields present in the body, leaving the other untouched', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: true, autoEscalateOnStall: null } as any);
      const res = makeRes();

      await pdfAutoModeController.updateJobSettings(makeReq({ body: { fullAutoMode: true } as any }), res, next);

      expect(prisma.job.update).toHaveBeenCalledWith({
        where: { id: 'job-1' },
        data: { fullAutoMode: true },
        select: { fullAutoMode: true, autoEscalateOnStall: true, altTextAutoApplyThreshold: true },
      });
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          fullAutoMode: { override: true, tenantDefault: false, effective: true },
          autoEscalateOnStall: { override: null, tenantDefault: false, effective: false },
          altTextAutoApplyThreshold: { override: null, tenantDefault: 'OFF', effective: 'OFF' },
        },
      });
      // The threshold was not sent: nothing to reconcile.
      expect(reconcileAltTextAutoApplyThreshold).not.toHaveBeenCalled();
    });

    it('updateJobSettings can explicitly reset an override back to null (inherit tenant default), distinct from omitting it', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: true } as any);
      const res = makeRes();

      await pdfAutoModeController.updateJobSettings(
        makeReq({ body: { fullAutoMode: null, autoEscalateOnStall: true } as any }),
        res,
        next
      );

      expect(prisma.job.update).toHaveBeenCalledWith({
        where: { id: 'job-1' },
        data: { fullAutoMode: null, autoEscalateOnStall: true },
        select: { fullAutoMode: true, autoEscalateOnStall: true, altTextAutoApplyThreshold: true },
      });
    });

    describe('the alt-text auto-apply threshold override', () => {
      const reconciled = { held: 2, released: 0, appliedBefore: 1, deferred: false };
      beforeEach(() => {
        vi.mocked(reconcileAltTextAutoApplyThreshold).mockResolvedValue(reconciled);
        vi.spyOn(remediationCycleLockService, 'getLockStatus').mockResolvedValue({ inProgress: false } as any);
        vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({
          fullAutoModeDefault: false,
          autoEscalateOnStallDefault: false,
          altTextAutoApplyThreshold: 'HIGH_MEDIUM',
        } as any);
      });

      it('saves a new override, reconciles the drafts under it, and reports what changed', async () => {
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'HIGH' } as any);
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(makeReq({ body: { altTextAutoApplyThreshold: 'HIGH' } as any }), res, next);

        expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: { altTextAutoApplyThreshold: 'HIGH' } }));
        // No analysis stored on this job: its alt-text mode is unknown, so nothing is released.
        expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'HIGH', {
          trigger: 'settings', thresholdChanged: true, altTextMode: null, deferRowChanges: false,
        });
        const data = (res.json as any).mock.calls[0][0].data;
        expect(data.altTextAutoApplyThreshold).toEqual({ override: 'HIGH', tenantDefault: 'HIGH_MEDIUM', effective: 'HIGH' });
        expect(data.altTextReconcile).toEqual(reconciled);
      });

      it('clears the override with null, reconciling under the tenant setting again', async () => {
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: null } as any);
        const req = makeReq({ body: { altTextAutoApplyThreshold: null } as any });
        (req.job as any).altTextAutoApplyThreshold = 'NEVER';
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(req, res, next);

        expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: { altTextAutoApplyThreshold: null } }));
        expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'HIGH_MEDIUM', expect.objectContaining({ thresholdChanged: true }));
        expect((res.json as any).mock.calls[0][0].data.altTextAutoApplyThreshold).toEqual({ override: null, tenantDefault: 'HIGH_MEDIUM', effective: 'HIGH_MEDIUM' });
      });

      it('treats OFF as an override of its own, not as clearing it', async () => {
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'OFF' } as any);
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(makeReq({ body: { altTextAutoApplyThreshold: 'OFF' } as any }), res, next);

        expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'OFF', expect.objectContaining({ thresholdChanged: true }));
        expect((res.json as any).mock.calls[0][0].data.altTextAutoApplyThreshold).toEqual({ override: 'OFF', tenantDefault: 'HIGH_MEDIUM', effective: 'OFF' });
      });

      it('does not count applied drafts when the threshold the job runs under is unchanged', async () => {
        // Override set to the tenant's own value: the override changed, the effective threshold did not.
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'HIGH_MEDIUM' } as any);
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(makeReq({ body: { altTextAutoApplyThreshold: 'HIGH_MEDIUM' } as any }), res, next);

        expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'HIGH_MEDIUM', expect.objectContaining({ thresholdChanged: false }));
      });

      it('does not reconcile when the override sent is the one already set', async () => {
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'HIGH' } as any);
        const req = makeReq({ body: { altTextAutoApplyThreshold: 'HIGH' } as any });
        (req.job as any).altTextAutoApplyThreshold = 'HIGH';
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(req, res, next);

        expect(reconcileAltTextAutoApplyThreshold).not.toHaveBeenCalled();
        expect((res.json as any).mock.calls[0][0].data.altTextReconcile).toBeUndefined();
      });

      it('defers the row changes while Auto Mode is running', async () => {
        vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: true } as any);
        vi.mocked(reconcileAltTextAutoApplyThreshold).mockResolvedValue({ held: 3, released: 0, appliedBefore: 0, deferred: true });
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'NEVER' } as any);
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(makeReq({ body: { altTextAutoApplyThreshold: 'NEVER' } as any }), res, next);

        expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'NEVER', expect.objectContaining({ deferRowChanges: true }));
        expect((res.json as any).mock.calls[0][0].data.altTextReconcile).toEqual({ held: 3, released: 0, appliedBefore: 0, deferred: true });
      });

      it("passes the alt-text mode stored with the job's last analysis, so a guidance-only job releases nothing", async () => {
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'OFF' } as any);
        for (const altTextMode of ['guidance-only', 'apply-to-pdf']) {
          vi.mocked(reconcileAltTextAutoApplyThreshold).mockClear();
          const req = makeReq({ body: { altTextAutoApplyThreshold: 'OFF' } as any });
          (req.job as any).output = { effectiveAiRemediationModes: { altTextMode } };

          await pdfAutoModeController.updateJobSettings(req, makeRes(), next);

          expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'OFF', expect.objectContaining({ altTextMode }));
        }
      });

      it('still saves the override and reports the step deferred when the reconcile fails', async () => {
        vi.mocked(reconcileAltTextAutoApplyThreshold).mockRejectedValue(new Error('db down'));
        vi.mocked(prisma.job.update).mockResolvedValue({ fullAutoMode: null, autoEscalateOnStall: null, altTextAutoApplyThreshold: 'HIGH' } as any);
        const res = makeRes();

        await pdfAutoModeController.updateJobSettings(makeReq({ body: { altTextAutoApplyThreshold: 'HIGH' } as any }), res, next);

        expect(next).not.toHaveBeenCalled();
        expect((res.json as any).mock.calls[0][0].data.altTextReconcile).toEqual({ held: 0, released: 0, appliedBefore: 0, deferred: true });
      });
    });

    it('updateJobSettings forwards a db error to next() rather than throwing', async () => {
      const error = new Error('db down');
      vi.mocked(prisma.job.update).mockRejectedValue(error);
      const res = makeRes();

      await pdfAutoModeController.updateJobSettings(makeReq({ body: {} as any }), res, next);

      expect(next).toHaveBeenCalledWith(error);
    });
  });

  describe('updateJobEpubSettings', () => {
    const pdfJob = { id: 'job-1', tenantId: 'tenant-1', type: 'PDF_ACCESSIBILITY' };

    beforeEach(() => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ epubFromPdfDefault: false } as any);
    });

    it('turns the EPUB flag on and stores a normalised ISBN', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: true, epubIsbn: '9780306406157' } as any);
      const res = makeRes();

      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { produceAccessibleEpub: true, epubIsbn: '978-0-306-40615-7' } as any }),
        res,
        next,
      );

      expect(prisma.job.update).toHaveBeenCalledWith({
        where: { id: 'job-1' },
        data: { produceAccessibleEpub: true, epubIsbn: '9780306406157' },
        select: { produceAccessibleEpub: true, epubIsbn: true, printIsbn: true, product: { select: { isbn: true } } },
      });
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          produceAccessibleEpub: { override: true, tenantDefault: false, effective: true },
          epubIsbn: '9780306406157',
          printIsbn: { override: undefined, effective: { isbn: null, source: null } },
        },
      });
      // Switched on: an already-certified job starts its EPUB build (Q3).
      expect(requestEpubGenerationSafely).toHaveBeenCalledWith('job-1', 'flag-enabled', 'user-1');
    });

    it('stores a normalised print ISBN and reports the effective one (PR E)', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: null, epubIsbn: null, printIsbn: SYNTHETIC_ISBN_B, product: null } as any);
      const res = makeRes();
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { printIsbn: `ISBN ${SYNTHETIC_ISBN_B_HYPHENATED}` } as any }),
        res,
        next,
      );
      expect(vi.mocked(prisma.job.update).mock.calls[0][0]).toMatchObject({ data: { printIsbn: SYNTHETIC_ISBN_B } });
      expect(vi.mocked(res.json).mock.calls[0][0].data.printIsbn).toEqual({ override: SYNTHETIC_ISBN_B, effective: { isbn: SYNTHETIC_ISBN_B, source: 'job' } });
      expect(requestEpubGenerationSafely).not.toHaveBeenCalled();
    });

    it('falls back to the linked Product\'s ISBN when no print ISBN is set', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: null, epubIsbn: null, printIsbn: null, product: { isbn: SYNTHETIC_ISBN_A_HYPHENATED } } as any);
      const res = makeRes();
      await pdfAutoModeController.updateJobEpubSettings(makeReq({ job: pdfJob as any, body: { printIsbn: null } as any }), res, next);
      expect(vi.mocked(prisma.job.update).mock.calls[0][0]).toMatchObject({ data: { printIsbn: null } });
      expect(vi.mocked(res.json).mock.calls[0][0].data.printIsbn.effective).toEqual({ isbn: SYNTHETIC_ISBN_A, source: 'product' });
    });

    it('rejects an invalid print ISBN, and one equal to the EPUB ISBN', async () => {
      await pdfAutoModeController.updateJobEpubSettings(makeReq({ job: pdfJob as any, body: { printIsbn: withWrongCheckDigit(SYNTHETIC_ISBN_B) } as any }), makeRes(), next);
      expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ statusCode: 400, code: 'INVALID_PRINT_ISBN' }));
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: { ...pdfJob, epubIsbn: SYNTHETIC_ISBN_A } as any, body: { printIsbn: SYNTHETIC_ISBN_A_HYPHENATED } as any }), makeRes(), next,
      );
      expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ statusCode: 400, code: 'PRINT_ISBN_IS_EPUB_ISBN' }));
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: { ...pdfJob, printIsbn: SYNTHETIC_ISBN_B } as any, body: { epubIsbn: SYNTHETIC_ISBN_B } as any }), makeRes(), next,
      );
      expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'PRINT_ISBN_IS_EPUB_ISBN' }));
      expect(prisma.job.update).not.toHaveBeenCalled();
    });

    it('does not request a build when the flag ends up off, or when only the ISBN changes', async () => {
      vi.mocked(prisma.job.update).mockResolvedValueOnce({ produceAccessibleEpub: false, epubIsbn: null } as any);
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { produceAccessibleEpub: false } as any }),
        makeRes(),
        next,
      );

      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValueOnce({ epubFromPdfDefault: true } as any);
      vi.mocked(prisma.job.update).mockResolvedValueOnce({ produceAccessibleEpub: null, epubIsbn: '9781861972712' } as any);
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { epubIsbn: '9781861972712' } as any }),
        makeRes(),
        next,
      );

      expect(requestEpubGenerationSafely).not.toHaveBeenCalled();
    });

    it('requests a build when reset to a tenant default that is on', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValueOnce({ epubFromPdfDefault: true } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: null, epubIsbn: null } as any);

      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { produceAccessibleEpub: null } as any }),
        makeRes(),
        next,
      );

      expect(requestEpubGenerationSafely).toHaveBeenCalledWith('job-1', 'flag-enabled', 'user-1');
    });

    it('leaves omitted fields untouched and can reset the flag to the tenant default', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: null, epubIsbn: null } as any);

      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { produceAccessibleEpub: null } as any }),
        makeRes(),
        next,
      );

      expect(vi.mocked(prisma.job.update).mock.calls[0][0].data).toEqual({ produceAccessibleEpub: null });
    });

    it('clears the ISBN with null', async () => {
      vi.mocked(prisma.job.update).mockResolvedValue({ produceAccessibleEpub: null, epubIsbn: null } as any);

      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { epubIsbn: null } as any }),
        makeRes(),
        next,
      );

      expect(vi.mocked(prisma.job.update).mock.calls[0][0].data).toEqual({ epubIsbn: null });
    });

    it('rejects an ISBN with a bad check digit without writing anything', async () => {
      const res = makeRes();

      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: pdfJob as any, body: { epubIsbn: '978-0-306-40615-8' } as any }),
        res,
        next,
      );

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, code: 'INVALID_EPUB_ISBN' }));
      expect(prisma.job.update).not.toHaveBeenCalled();
    });

    it('refuses non-PDF jobs', async () => {
      await pdfAutoModeController.updateJobEpubSettings(
        makeReq({ job: { ...pdfJob, type: 'EPUB_ACCESSIBILITY' } as any, body: { produceAccessibleEpub: true } as any }),
        makeRes(),
        next,
      );

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, code: 'NOT_A_PDF_JOB' }));
      expect(prisma.job.update).not.toHaveBeenCalled();
    });
  });
});
