/**
 * Full Auto Mode's automatic trigger -- right after the initial audit's own
 * AI analysis resolves (the existing 3s-delayed analyzeJob().then() block
 * that already fires the "Audit complete" notification), the processor now
 * also checks the effective fullAutoMode flag (Job.fullAutoMode override,
 * or the tenant's aiRemediation.fullAutoModeDefault) and, when true,
 * upserts a PdfAutoRemediationRun and calls the exact same
 * enqueueOrRunAutoLoop dispatch the manual "Start Auto Remediation" button
 * already uses -- skipping that one remaining manual click entirely.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Job } from 'bullmq';
import { PDFDocument } from 'pdf-lib';
import { processAccessibilityJob } from '../../../src/workers/processors/accessibility.processor';
import { JOB_TYPES, JobData, JobResult } from '../../../src/queues';
import { queueService } from '../../../src/services/queue.service';
import { pdfAuditService } from '../../../src/services/pdf/pdf-audit.service';
import { pdfParserService } from '../../../src/services/pdf/pdf-parser.service';
import { seamCTagService } from '../../../src/services/pdf/seam-c-tag.service';
import { fileStorageService } from '../../../src/services/storage/file-storage.service';
import { aiAnalysisService } from '../../../src/services/pdf/ai-analysis.service';
import { getEffectiveAiRemediationConfig } from '../../../src/services/pdf/ai-remediation-tenant-config.service';
import { resolveFullAutoMode, enqueueOrRunAutoLoop, JobAutoRemediationDriver } from '../../../src/services/pdf/auto-remediation-loop.service';
import { notificationService } from '../../../src/services/notification/notification.service';
import { pdfAutoModeController } from '../../../src/controllers/pdf-auto-mode.controller';
import prisma from '../../../src/lib/prisma';

vi.mock('../../../src/services/queue.service');
vi.mock('../../../src/services/pdf/pdf-audit.service');
vi.mock('../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../src/services/pdf/adobe-autotag.service');
vi.mock('../../../src/services/pdf/seam-c-tag.service');
vi.mock('../../../src/services/pdf/ai-analysis.service');
vi.mock('../../../src/services/pdf/pdf-modifier.service');
vi.mock('../../../src/services/pdf/pdf-structure-writer.service');
vi.mock('../../../src/services/storage/file-storage.service');
vi.mock('../../../src/services/notification/notification.service');
vi.mock('../../../src/services/pdf/ai-remediation-tenant-config.service');
vi.mock('../../../src/services/pdf/auto-remediation-loop.service');
// Deliberately NOT mocked -- the real getLockStatus reads
// remediationCycleLockedAt/By/Source off prisma.job.findUnique, which
// this file's own prisma mock already fully controls per test (no lock
// fields -> inProgress: false by default; the "already held" test below
// sets them to get inProgress: true). Both the processor's own
// Full-Auto-Mode trigger and the controller's start() gate share this
// same real implementation riding on the same mock, consistently.
// pdfAutoModeController.start's own dependencies, beyond what's already
// mocked above for the processor -- only needed by the gate-interaction
// tests below, which drive BOTH the real processor and the real
// controller against the SAME mocked prisma so the controller's own
// 409/allow decision reacts to exactly what the processor really wrote.
vi.mock('../../../src/queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/queues')>();
  return { ...actual, areQueuesAvailable: vi.fn().mockReturnValue(false), getAutoRemediationQueue: vi.fn() };
});
vi.mock('../../../src/services/pdf/auto-mode-budget-estimate.service', () => ({ estimateBudgetForJob: vi.fn() }));
vi.mock('../../../src/services/epub-from-pdf/epub-generation.service', () => ({ requestEpubGenerationSafely: vi.fn().mockResolvedValue(undefined) }));

vi.mock('../../../src/config/ai.config', () => ({
  aiConfig: { seamC: { enabled: true }, adobe: { enabled: false } },
}));

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    acrJob: { create: vi.fn().mockResolvedValue({}) },
    pdfAutoRemediationRun: { upsert: vi.fn(), findUnique: vi.fn() },
    comparisonTrial: { findUnique: vi.fn() },
  },
}));

vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function buildUntaggedDoc(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  return Buffer.from(await doc.save());
}

function makeJob(): Job<JobData, JobResult> {
  return {
    id: 'job-1',
    name: 'accessibility-job',
    data: {
      type: JOB_TYPES.PDF_ACCESSIBILITY,
      tenantId: 'tenant-1',
      userId: 'user-1',
      fileId: 'file-1',
      options: { dbJobId: 'job-1', fileName: 'test.pdf' },
    },
    updateProgress: vi.fn().mockResolvedValue(undefined),
  } as unknown as Job<JobData, JobResult>;
}

describe('accessibility.processor — Full Auto Mode trigger', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();

    const originalBuffer = await buildUntaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockResolvedValue({
      taggedPdfBuffer: Buffer.from('tagged-pdf'),
      reportBuffer: null,
      wordBuffer: null,
      elementCounts: {},
      parsedFlags: {},
    } as any);
    vi.mocked(queueService.updateJobProgress).mockResolvedValue(undefined as any);
    vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({ issues: [], score: 100 } as any);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 5, skipped: 0, serviceDegraded: false } as any);
    vi.mocked(notificationService.createNotification).mockResolvedValue(undefined as any);

    // Satisfies both the existing aiAnalysisProgress merge (select: input)
    // and this trigger's own fullAutoMode lookup (select: fullAutoMode) --
    // the mock doesn't need to honor `select` the way the real DB would.
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: null } as any);
    vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-1', jobId: 'job-1' } as any);
    // No existing run / no remediation-cycle lock held, by default -- the
    // Full Auto Mode trigger's own new pre-check (fix for the T6 incident,
    // 2026-11-30) reads this via pdfAutoRemediationRun.findUnique and
    // remediationCycleLockService.getLockStatus (the latter rides on the
    // SAME prisma.job.findUnique mock above, which carries no
    // remediationCycleLockedAt field, so it resolves inProgress: false
    // without needing its own separate mock).
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function runAndSettleAnalysis(job = makeJob()) {
    const jobPromise = processAccessibilityJob(job);
    // The AI-analysis step itself is a 3s-delayed setTimeout, deliberately
    // isolated from runAuditFromBuffer/the main job flow.
    await vi.advanceTimersByTimeAsync(5000);
    await jobPromise;
  }

  it('auto-starts the Auto Mode loop when the effective fullAutoMode flag is true (job override)', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: true } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: false } as any);
    vi.mocked(resolveFullAutoMode).mockImplementation((jobOverride, tenantDefault) => jobOverride ?? tenantDefault);

    await runAndSettleAnalysis();

    expect(prisma.pdfAutoRemediationRun.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { jobId: 'job-1' } })
    );
    expect(enqueueOrRunAutoLoop).toHaveBeenCalledWith('jobRun', 'run-1', expect.any(JobAutoRemediationDriver));
  });

  it('auto-starts when there is no job override but the tenant default is true', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: null } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true } as any);
    vi.mocked(resolveFullAutoMode).mockImplementation((jobOverride, tenantDefault) => jobOverride ?? tenantDefault);

    await runAndSettleAnalysis();

    expect(enqueueOrRunAutoLoop).toHaveBeenCalledWith('jobRun', 'run-1', expect.any(JobAutoRemediationDriver));
  });

  it('does nothing when the effective fullAutoMode flag is false', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: false } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true } as any);
    vi.mocked(resolveFullAutoMode).mockImplementation((jobOverride, tenantDefault) => jobOverride ?? tenantDefault);

    await runAndSettleAnalysis();

    expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
    expect(enqueueOrRunAutoLoop).not.toHaveBeenCalled();
  });

  it('never triggers when the AI analysis service itself is degraded, regardless of the effective flag', async () => {
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 0, skipped: 0, serviceDegraded: true, serviceError: 'down' } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true } as any);
    vi.mocked(resolveFullAutoMode).mockReturnValue(true);

    await runAndSettleAnalysis();

    expect(getEffectiveAiRemediationConfig).not.toHaveBeenCalled();
    expect(enqueueOrRunAutoLoop).not.toHaveBeenCalled();
  });

  it('swallows a failure inside the trigger itself without throwing (the audit already completed normally)', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: true } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockRejectedValue(new Error('tenant config read failed'));
    vi.mocked(resolveFullAutoMode).mockReturnValue(true);

    await expect(runAndSettleAnalysis()).resolves.not.toThrow();
    expect(enqueueOrRunAutoLoop).not.toHaveBeenCalled();
  });

  // T6 incident fix, part (b): previously this trigger went straight to
  // upsert+enqueueOrRunAutoLoop, relying ENTIRELY on enqueueOrRunAutoLoop's
  // own deep, silent lock-acquire failure to avoid a double-run -- which is
  // exactly what swallowed the T6 job's second attempt into a single log
  // line. It now checks first and skips loudly.
  describe('skips loudly instead of attempting a second run', () => {
    beforeEach(() => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: true } as any);
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: true } as any);
      vi.mocked(resolveFullAutoMode).mockReturnValue(true);
    });

    it('when a PdfAutoRemediationRun is already running for this job', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue({ id: 'run-1', jobId: 'job-1', autoStatus: 'running' } as any);

      await runAndSettleAnalysis();

      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
      expect(enqueueOrRunAutoLoop).not.toHaveBeenCalled();
    });

    it('when the remediation-cycle lock is already held by a non-stale source', async () => {
      // Shared with the fullAutoMode lookup above (the mock doesn't honor
      // `select`) -- carries a fresh remediationCycleLockedAt so
      // remediationCycleLockService.getLockStatus's own read of it resolves
      // inProgress: true.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        input: {}, fullAutoMode: true,
        remediationCycleLockedAt: new Date(), remediationCycleLockedBy: 'user-2', remediationCycleSource: 'apply_all',
      } as any);

      await runAndSettleAnalysis();

      expect(prisma.pdfAutoRemediationRun.upsert).not.toHaveBeenCalled();
      expect(enqueueOrRunAutoLoop).not.toHaveBeenCalled();
    });
  });

  // T6 incident fix, part (c): aiAnalysisProgress.completedAt must be
  // written and durably committed BEFORE this trigger ever runs its own
  // fullAutoMode check -- the two used to be independent fire-and-forget
  // operations with no ordering between them at all.
  it('writes aiAnalysisProgress.completedAt before running the fullAutoMode check', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {}, fullAutoMode: true } as any);
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: false } as any);
    vi.mocked(resolveFullAutoMode).mockReturnValue(true);

    const callOrder: string[] = [];
    vi.mocked(prisma.job.update).mockImplementation(async (args: any) => {
      // Narrowed to the COMPLETION write specifically (completedAt
      // present) -- the startedAt-only write now also lands via
      // prisma.job.update (item 2's own review fix), earlier still, but
      // this test is specifically about completedAt's own ordering
      // relative to the fullAutoMode check, not startedAt's.
      if (args?.data?.input?.aiAnalysisProgress?.completedAt) callOrder.push('completedAt-written');
      return {} as any;
    });
    vi.mocked(getEffectiveAiRemediationConfig).mockImplementation(async () => {
      callOrder.push('fullAutoMode-checked');
      return { fullAutoModeDefault: false } as any;
    });

    await runAndSettleAnalysis();

    expect(callOrder).toEqual(['completedAt-written', 'fullAutoMode-checked']);
  });
});

// Review finding on PR #950: aiAnalysisProgress used to be written
// ATOMICALLY only on completion (startedAt and completedAt always
// appearing together), so PdfAutoModeController's own ANALYSIS_IN_PROGRESS
// gate could never actually observe "started but not completed" in
// production -- its own unit test only passed because it fabricated that
// state directly. These tests drive the REAL processor sequence AND the
// REAL controller gate against the SAME mocked prisma, so the gate's
// decision reacts to exactly what the processor really wrote, at each
// point in time.
describe('accessibility.processor + PdfAutoModeController -- the ANALYSIS_IN_PROGRESS gate reacts to what the processor really writes', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();

    const originalBuffer = await buildUntaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockResolvedValue({
      taggedPdfBuffer: Buffer.from('tagged-pdf'), reportBuffer: null, wordBuffer: null, elementCounts: {}, parsedFlags: {},
    } as any);
    vi.mocked(queueService.updateJobProgress).mockResolvedValue(undefined as any);
    vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({ issues: [], score: 100 } as any);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 5, skipped: 0, serviceDegraded: false } as any);
    vi.mocked(notificationService.createNotification).mockResolvedValue(undefined as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeStatefulJobState(initial: Record<string, unknown>) {
    let state: Record<string, unknown> = { ...initial };
    vi.mocked(prisma.job.findUnique).mockImplementation(async () => ({ ...state }) as any);
    vi.mocked(prisma.job.update).mockImplementation(async (args: any) => {
      state = { ...state, ...args.data };
      return { ...state } as any;
    });
    return {
      get: () => state,
    };
  }

  function makeControllerReq(jobState: Record<string, unknown>) {
    return {
      params: { jobId: 'job-1' },
      user: { id: 'user-1', tenantId: 'tenant-1' },
      job: { id: 'job-1', tenantId: 'tenant-1', fullAutoMode: null, autoEscalateOnStall: null, ...jobState },
      body: {},
    } as any;
  }

  function makeControllerRes() {
    const res: any = {};
    res.status = vi.fn().mockReturnValue(res);
    res.json = vi.fn().mockReturnValue(res);
    return res;
  }

  it('upload -> startedAt written -> start() returns 409 -> analysis completes -> start() is allowed', async () => {
    const jobState = makeStatefulJobState({ input: {}, fullAutoMode: null });
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ fullAutoModeDefault: false } as any);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);

    const jobPromise = processAccessibilityJob(makeJob());
    // Everything up to (but not including) the 3s-delayed analyzeJob call
    // is awaited internally before the processor's own function returns
    // (the setTimeout itself is fire-and-forget) -- by the time this
    // resolves, the startedAt-only write has already landed.
    await jobPromise;

    expect((jobState.get().input as any).aiAnalysisProgress).toEqual({ startedAt: expect.any(String) });

    const next1 = vi.fn();
    await pdfAutoModeController.start(makeControllerReq(jobState.get()), makeControllerRes(), next1);
    expect(next1).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ANALYSIS_IN_PROGRESS' }));

    // Lets the 3s-delayed analyzeJob().then() actually run and write its
    // own completion state.
    await vi.advanceTimersByTimeAsync(3000);

    expect((jobState.get().input as any).aiAnalysisProgress.completedAt).toEqual(expect.any(String));

    const next2 = vi.fn();
    const res2 = makeControllerRes();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-2' } as any);
    await pdfAutoModeController.start(makeControllerReq(jobState.get()), res2, next2);
    expect(next2).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'ANALYSIS_IN_PROGRESS' }));
    expect(res2.status).toHaveBeenCalledWith(202);
  });

  it('a rejected analyzeJob call still writes completedAt (failed:true), unblocking start() afterward', async () => {
    const jobState = makeStatefulJobState({ input: {}, fullAutoMode: null });
    vi.mocked(aiAnalysisService.analyzeJob).mockRejectedValue(new Error('analysis pass crashed'));
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-3' } as any);

    await processAccessibilityJob(makeJob());
    await vi.advanceTimersByTimeAsync(3000);

    const progress = (jobState.get().input as any).aiAnalysisProgress;
    expect(progress.completedAt).toEqual(expect.any(String));
    expect(progress.failed).toBe(true);
    expect(progress.error).toContain('analysis pass crashed');

    const next = vi.fn();
    const res = makeControllerRes();
    await pdfAutoModeController.start(makeControllerReq(jobState.get()), res, next);
    expect(next).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'ANALYSIS_IN_PROGRESS' }));
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('allows start() when startedAt is stale (>2h, no completedAt -- the analysis worker died) and logs it', async () => {
    const staleStartedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(); // 3h ago
    const jobState = makeStatefulJobState({ input: { aiAnalysisProgress: { startedAt: staleStartedAt } }, fullAutoMode: null });
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.pdfAutoRemediationRun.upsert).mockResolvedValue({ id: 'run-4' } as any);

    const next = vi.fn();
    const res = makeControllerRes();
    await pdfAutoModeController.start(makeControllerReq(jobState.get()), res, next);

    expect(next).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'ANALYSIS_IN_PROGRESS' }));
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('still rejects with ANALYSIS_IN_PROGRESS when startedAt is recent (not stale) and completedAt is absent', async () => {
    const recentStartedAt = new Date(Date.now() - 60_000).toISOString(); // 1 minute ago
    const jobState = makeStatefulJobState({ input: { aiAnalysisProgress: { startedAt: recentStartedAt } }, fullAutoMode: null });

    const next = vi.fn();
    await pdfAutoModeController.start(makeControllerReq(jobState.get()), makeControllerRes(), next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ANALYSIS_IN_PROGRESS' }));
  });
});
