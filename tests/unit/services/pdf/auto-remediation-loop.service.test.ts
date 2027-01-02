/**
 * Auto Remediation Loop Service
 *
 * Covers the loop's stop conditions (converged / round_limit / budget_limit /
 * manual_stop / stalled / error), the decorative-suggestion carve-out, and
 * that the remediation-cycle lock is always released regardless of how the
 * loop ends.
 *
 * Convergence is driven by a count of 'pending' + 'approved' (non-decorative,
 * apply-to-pdf) rows taken at the top of each round, before auto-approving
 * or applying -- not by re-querying state after applying. Two distinct
 * regressions are pinned here: (1) a round that finds and fully resolves
 * work must still let a subsequent round's fresh analysis run against the
 * resulting re-audit before concluding convergence (a real bug caught live:
 * the loop stopped after a single successful round even though hundreds of
 * issues remained unanalyzed); (2) counting only newly-flipped 'pending'
 * rows would miss a leftover 'approved'-but-never-applied row from an
 * earlier round's partial apply failure, wrongly reporting convergence with
 * real unapplied work still outstanding.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// $transaction invokes its callback against a `tx` that shares the SAME
// comparisonTrial.updateMany/$queryRaw mock functions as the top-level
// client, matching the established pattern in
// tests/unit/controllers/mark-complete.controller.test.ts -- so a test can
// assert via prisma.comparisonTrial.updateMany regardless of whether the
// real code called it through `tx` or directly. vi.hoisted is required here
// (not just naming these `mock*`) since vi.mock's factory is hoisted above
// regular top-level const declarations.
const { mockComparisonTrialUpdateMany, mockPdfAutoRemediationRunUpdateMany, mockQueryRaw, mockExecuteRaw } = vi.hoisted(() => ({
  mockComparisonTrialUpdateMany: vi.fn(),
  mockPdfAutoRemediationRunUpdateMany: vi.fn(),
  mockQueryRaw: vi.fn(),
  mockExecuteRaw: vi.fn(),
}));

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    comparisonTrial: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: mockComparisonTrialUpdateMany },
    pdfAutoRemediationRun: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: mockPdfAutoRemediationRunUpdateMany },
    job: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    aiAnalysis: { updateMany: vi.fn(), count: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    $queryRaw: mockQueryRaw,
    $executeRaw: mockExecuteRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $queryRaw: mockQueryRaw,
        comparisonTrial: { updateMany: mockComparisonTrialUpdateMany },
        pdfAutoRemediationRun: { updateMany: mockPdfAutoRemediationRunUpdateMany },
      }),
  },
}));
vi.mock('../../../../src/services/pdf/ai-analysis.service');
// startAutoLoop resolves auto-escalate-on-stall (resolveEscalateOnStall)
// once per run via getEffectiveAiRemediationConfig -- mock it instead of
// letting it hit the real tenant-settings Prisma read, which this file's
// own prisma mock doesn't even define a `tenant` property for.
vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(),
  // Real module's own default -- read directly (not via the mocked
  // getEffectiveAiRemediationConfig) as the stallMinProgressPercent
  // fallback when a test mocks getEffectiveAiRemediationConfig with a
  // partial object that omits it.
  DEFAULT_AI_REMEDIATION_CONFIG: { autoStallMinProgressPercentDefault: 0.5 },
}));
vi.mock('../../../../src/services/pdf/pdf-reaudit.service');
vi.mock('../../../../src/services/pdf/remediation-cycle-lock.service');
vi.mock('../../../../src/services/pdf/remediation-cycle-history.service');
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/services/notification/notification.service');
vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../../src/services/pdf/alt-text-threshold-reconcile', () => ({
  reconcileAltTextAutoApplyThreshold: vi.fn(async () => ({ held: 0, released: 0, appliedBefore: 0, deferred: false })),
}));

import prisma from '../../../../src/lib/prisma';
import { logger } from '../../../../src/lib/logger';
import { autoRemediationLoopService, ComparisonTrialAutoRemediationDriver, JobAutoRemediationDriver, describeAutoLoopStop, type AutoLoopResume, resolveLinkTextMode, resolveBookmarkMode, resolveEscalateOnStall, resolveFullQC } from '../../../../src/services/pdf/auto-remediation-loop.service';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { getEffectiveAiRemediationConfig } from '../../../../src/services/pdf/ai-remediation-tenant-config.service';
import { pdfReauditService } from '../../../../src/services/pdf/pdf-reaudit.service';
import { remediationCycleLockService } from '../../../../src/services/pdf/remediation-cycle-lock.service';
import { notificationService } from '../../../../src/services/notification/notification.service';
import { remediationCycleHistoryService, computeStuckSuggestionTypes } from '../../../../src/services/pdf/remediation-cycle-history.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { reconcileAltTextAutoApplyThreshold } from '../../../../src/services/pdf/alt-text-threshold-reconcile';

function makeTrial(overrides: Record<string, unknown> = {}) {
  return {
    id: 'trial-1',
    ninjaJobId: 'job-1',
    mode: 'auto',
    autoMaxRounds: 10,
    autoCostLimitUsd: 2.0,
    autoRoundsCompleted: 0,
    autoStopRequested: false,
    autoColorContrastMode: null,
    ...overrides,
  };
}

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    jobId: 'job-1',
    autoMaxRounds: 10,
    autoCostLimitUsd: 2.0,
    autoRoundsCompleted: 0,
    autoStopRequested: false,
    autoColorContrastMode: null,
    autoLinkTextMode: null,
    autoBookmarkMode: null,
    autoStallEscalated: false,
    ...overrides,
  };
}

function mockLockAcquired(cycleNumber = 7) {
  vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({
    acquired: true,
    cycleNumber,
  } as any);
  vi.mocked(remediationCycleLockService.startHeartbeat).mockReturnValue('heartbeat' as any);
}

/** The initial job lookup (for tenantId) done once before the round loop
 * starts -- independent of whatever a round later mocks findUnique to
 * return for its own cost-accounting re-fetch. */
function mockJobFound() {
  vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
}

function mockReauditSuccess() {
  vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
    success: true,
    jobId: 'job-1',
    originalAuditId: 'job-1',
    reauditId: 'job-1-reaudit',
    fileName: 'doc.pdf',
    comparison: { resolved: [], remaining: [], regressions: [] },
    // resolvedCount is comfortably above STALL_MIN_NET_PROGRESS_FLOOR (5)
    // on purpose -- every test using this helper (directly, or via
    // mockProductiveRound) relies on it representing unambiguous,
    // counter-resetting progress, not a stall. 1 used to be enough under
    // the old sign-only check; it no longer is under the magnitude-aware
    // one (see auto-remediation-loop.service.ts's own stall-check comment).
    metrics: { totalOriginal: 0, totalNew: 0, resolvedCount: 10, remainingCount: 0, regressionCount: 0, resolutionRate: 100 },
    reauditReport: { issues: [] } as any,
  } as any);
}

type ColorContrastMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';
type AltTextMode = 'apply-to-pdf' | 'guidance-only';
type LinkTextMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';
type BookmarkMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';

/** A round that finds `actionableCount` suggestions, applies all of them
 * successfully, and re-audits cleanly. `colorContrastMode` is analyzeJob's
 * own *resolved effective* mode (what reconciliation keys off), independent
 * of whatever override the trial itself carries -- most tests don't care
 * about it and leave it undefined, which triggers neither reconciliation
 * branch, same as an effective 'apply-to-pdf'. */
function mockProductiveRound(actionableCount: number, costUsd = 0, colorContrastMode?: ColorContrastMode) {
  vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode } as any);
  vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(actionableCount);
  vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValueOnce({ count: actionableCount } as any);
  vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValueOnce({
    applied: actionableCount,
    failed: 0,
    errors: [],
    modifiedBuffer: Buffer.from('pdf'),
    fileName: 'doc.pdf',
  });
  mockReauditSuccess();
  vi.mocked(prisma.job.findUnique).mockResolvedValue({
    id: 'job-1',
    tenantId: 'tenant-1',
    output: { aiAnalysisStats: { gemini: { estimatedCostUsd: costUsd } } },
  } as any);
}

/** A round whose fresh analysis finds nothing actionable at all -- the
 * genuine convergence signal; apply/reaudit are never reached. See
 * mockProductiveRound's doc comment for what `colorContrastMode` means. */
function mockEmptyRound(colorContrastMode?: ColorContrastMode, altTextMode?: AltTextMode, linkTextMode?: LinkTextMode, bookmarkMode?: BookmarkMode) {
  vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 0, skipped: 0, colorContrastMode, altTextMode, linkTextMode, bookmarkMode } as any);
  vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(0);
}

describe('each round reconciles the alt-text threshold before approving anything', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
    vi.mocked(reconcileAltTextAutoApplyThreshold).mockResolvedValue({ held: 0, released: 0, appliedBefore: 0, deferred: false });
  });

  it('reconciles under the threshold the round\'s analysis ran under, before counting actionable work', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce(null);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 0, skipped: 0, altTextMode: 'apply-to-pdf', altTextAutoApplyThreshold: 'HIGH' } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(0);

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'HIGH', { trigger: 'auto-mode-round', thresholdChanged: false, altTextMode: 'apply-to-pdf' });
    const reconciledAt = vi.mocked(reconcileAltTextAutoApplyThreshold).mock.invocationCallOrder[0];
    const countedAt = vi.mocked(prisma.aiAnalysis.count).mock.invocationCallOrder[0];
    expect(reconciledAt).toBeLessThan(countedAt);
  });

  it("passes the round's guidance-only alt-text mode (the untagged-PDF downgrade included), so the step releases nothing", async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce(null);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 0, skipped: 0, altTextMode: 'guidance-only', altTextAutoApplyThreshold: 'OFF' } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(0);

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(reconcileAltTextAutoApplyThreshold).toHaveBeenCalledWith('job-1', 'OFF', expect.objectContaining({ altTextMode: 'guidance-only' }));
  });

  it('skips the step when the analysis reports no threshold', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce(null);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(reconcileAltTextAutoApplyThreshold).not.toHaveBeenCalled();
  });
});

// T6 incident fix (run-corpus.ts's own 2026-11-30 finding): round 1 of a
// freshly-started loop runs immediately after the job's own upload-time
// analysis already analyzed every current issue -- analyzeJob has no
// "skip if fresh" optimization of its own, so round 1 used to always
// re-pay for and recompute the exact same suggestions. runRound now tries
// aiAnalysisService.tryReuseFreshAnalysis first, ONLY on round 1.
describe('round 1 reuses the upload-time analysis instead of re-analyzing (tryReuseFreshAnalysis)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
  });

  it('skips analyzeJob entirely for round 1 when tryReuseFreshAnalysis succeeds, then calls analyzeJob normally from round 2 on', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);

    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce({
      analyzed: 1, skipped: 0, colorContrastMode: 'apply-to-pdf', altTextMode: 'apply-to-pdf', linkTextMode: 'apply-to-pdf', bookmarkMode: 'apply-to-pdf',
    } as any);
    mockProductiveRound(1); // round 1's own apply+reaudit, using the REUSED result
    mockEmptyRound(); // round 2: a genuine fresh analyzeJob call, finds nothing -> converges

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(aiAnalysisService.tryReuseFreshAnalysis).toHaveBeenCalledTimes(1);
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1); // only round 2's real call
  });

  it('falls back to a real analyzeJob call on round 1 when tryReuseFreshAnalysis returns null (nothing safely reusable)', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);

    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce(null);
    mockEmptyRound(); // round 1's own real analyzeJob call, converges immediately

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(aiAnalysisService.tryReuseFreshAnalysis).toHaveBeenCalledTimes(1);
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
  });

  it('has analyzeJob analyse only the issues without a usable stored row when round 1 reuse is partial', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);

    const reuseIssueIds = new Set(['issue-1']);
    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce({ kind: 'partial-reuse', reuseIssueIds, total: 2 } as any);
    mockEmptyRound(); // round 1's own analyzeJob call over the rest, converges

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(vi.mocked(aiAnalysisService.analyzeJob).mock.calls[0][3]).toEqual(expect.objectContaining({ reuseIssueIds }));
  });

  it('never attempts tryReuseFreshAnalysis past round 1, even across multiple rounds', async () => {
    mockLockAcquired();
    mockJobFound();
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);

    vi.mocked(aiAnalysisService.tryReuseFreshAnalysis).mockResolvedValueOnce(null);
    mockProductiveRound(1);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(aiAnalysisService.tryReuseFreshAnalysis).toHaveBeenCalledTimes(1);
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
  });
});

describe('autoRemediationLoopService memory heartbeat (writeMemoryHeartbeat, private)', () => {
  // Real incident, 2026-11-28: T2 (T2.pdf, 377 pages) was
  // killed by the ECS health check mid cycle1_apply_fixes while a second
  // worker reached Redis fine in the same window (CloudWatch-confirmed) --
  // this worker's own event loop was blocked, Redis wasn't down.
  // writeMemoryHeartbeat/startMemoryHeartbeat are private; exercised via
  // cast, same pattern as every other *.service.test.ts file in this
  // suite that reaches into a private method.
  const svc = autoRemediationLoopService as any;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  // The heartbeat writes Job.output.memoryHeartbeat only, as one raw UPDATE:
  // the SQL text and its two values (the heartbeat JSON, the job id).
  const heartbeatWrite = (): { sql: string; heartbeat: Record<string, unknown>; jobId: unknown } => {
    const [strings, payload, jobId] = mockExecuteRaw.mock.calls[0] as [string[], string, unknown];
    return { sql: strings.join('?').replace(/\s+/g, ' '), heartbeat: JSON.parse(payload), jobId };
  };

  it('includes a numeric eventLoopLagMaxMs alongside rssBytes, and resets the histogram after reading it', async () => {
    mockExecuteRaw.mockResolvedValue(1);
    const fakeHistogram = { max: 12_500_000, reset: vi.fn() }; // 12.5ms in nanoseconds

    await svc.writeMemoryHeartbeat('job-1', 'cycle1_apply_fixes', fakeHistogram);

    expect(fakeHistogram.reset).toHaveBeenCalledTimes(1);
    const { heartbeat, jobId } = heartbeatWrite();
    expect(jobId).toBe('job-1');
    expect(heartbeat).toEqual(expect.objectContaining({
      stage: 'cycle1_apply_fixes',
      eventLoopLagMaxMs: 13, // 12_500_000ns / 1e6, rounded
      rssBytes: expect.any(Number),
    }));
  });

  it('writes null eventLoopLagMaxMs rather than NaN/Infinity when the histogram reports a non-finite value (e.g. no samples yet)', async () => {
    mockExecuteRaw.mockResolvedValue(1);
    const fakeHistogram = { max: Infinity, reset: vi.fn() };

    await svc.writeMemoryHeartbeat('job-1', 'cycle1_apply_fixes', fakeHistogram);

    expect(heartbeatWrite().heartbeat.eventLoopLagMaxMs).toBeNull();
  });

  it('writes only its own key with jsonb_set, and refreshes updatedAt for the stale-job watchdog', async () => {
    mockExecuteRaw.mockResolvedValue(1);

    await svc.writeMemoryHeartbeat('job-1', 'cycle1_ai_analysis', { max: 1_000_000, reset: vi.fn() });

    const { sql, heartbeat } = heartbeatWrite();
    expect(sql).toContain('UPDATE "Job"');
    expect(sql).toContain("jsonb_set(");
    expect(sql).toContain("'{memoryHeartbeat}'");
    expect(sql).toContain('"updatedAt" = NOW()');
    expect(Object.keys(heartbeat).sort()).toEqual(['at', 'eventLoopLagMaxMs', 'rssBytes', 'stage']);
    // No read-modify-write of the whole output.
    expect(prisma.job.findUnique).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('keeps a key another writer adds to Job.output while the heartbeat is being written', async () => {
    // Job.output in memory, with another writer that lands mid-heartbeat:
    // after a whole-output read (the old way), or just before the key-only
    // UPDATE applies (the new way).
    const stored: { output: Record<string, unknown> } = { output: { auditReport: { issues: [] } } };
    const otherWriter = () => { stored.output = { ...stored.output, altTextAutoApplyLog: { passes: [], drafts: {} } }; };
    vi.mocked(prisma.job.findUnique).mockImplementation((async () => {
      const snapshot = structuredClone(stored.output);
      otherWriter();
      return { id: 'job-1', output: snapshot };
    }) as any);
    vi.mocked(prisma.job.update).mockImplementation((async (args: any) => {
      stored.output = args.data.output;
      return {};
    }) as any);
    mockExecuteRaw.mockImplementation(async (strings: string[], payload: string) => {
      otherWriter();
      const sql = strings.join('?');
      const key = /'\{(\w+)\}'/.exec(sql)?.[1];
      if (sql.includes('jsonb_set(') && key) stored.output = { ...stored.output, [key]: JSON.parse(payload) };
      return 1;
    });

    await svc.writeMemoryHeartbeat('job-1', 'cycle1_ai_analysis', { max: 1_000_000, reset: vi.fn() });

    expect(stored.output.altTextAutoApplyLog).toEqual({ passes: [], drafts: {} });
    expect(stored.output.auditReport).toEqual({ issues: [] });
    expect(stored.output.memoryHeartbeat).toEqual(expect.objectContaining({ stage: 'cycle1_ai_analysis' }));
  });
});

describe('describeAutoLoopStop', () => {
  it('maps converged to a JOB_COMPLETED success notification', () => {
    const result = describeAutoLoopStop('converged', '"doc.pdf"', 3, 0.42, undefined);
    expect(result.type).toBe('JOB_COMPLETED');
    expect(result.title).toBe('Auto Mode finished');
    expect(result.message).toContain('"doc.pdf"');
    expect(result.message).toContain('3 rounds');
    expect(result.message).toContain('$0.42');
  });

  // QC brief Theme B3 (internal 2026-11-23 QC brief):
  // these requiresManualReview rows were never counted as actionable/stuck
  // work by the loop itself, so "converged" is still the right word -- the
  // message just also flags the still-waiting manual step.
  it('qualifies the converged message with unresolvedManualReviewCount when given', () => {
    const result = describeAutoLoopStop('converged', '"doc.pdf"', 3, 0.42, undefined, false, undefined, 2);
    expect(result.type).toBe('JOB_COMPLETED');
    expect(result.message).toContain('2 figures need manual alt text');
  });

  it('uses singular "figure" for a count of exactly 1', () => {
    const result = describeAutoLoopStop('converged', '"doc.pdf"', 3, 0.42, undefined, false, undefined, 1);
    expect(result.message).toContain('1 figure need');
  });

  it('keeps the plain "nothing left to fix automatically" message when unresolvedManualReviewCount is 0 or undefined', () => {
    const zero = describeAutoLoopStop('converged', '"doc.pdf"', 3, 0.42, undefined, false, undefined, 0);
    expect(zero.message).toContain('nothing left to fix automatically');
    const undef = describeAutoLoopStop('converged', '"doc.pdf"', 3, 0.42, undefined);
    expect(undef.message).toContain('nothing left to fix automatically');
  });

  it('maps round_limit and budget_limit to SYSTEM_ALERT, not a failure', () => {
    const roundLimit = describeAutoLoopStop('round_limit', '"doc.pdf"', 10, 2.0, undefined);
    expect(roundLimit.type).toBe('SYSTEM_ALERT');
    expect(roundLimit.title).toContain('round limit');

    const budgetLimit = describeAutoLoopStop('budget_limit', '"doc.pdf"', 5, 2.0, undefined);
    expect(budgetLimit.type).toBe('SYSTEM_ALERT');
    expect(budgetLimit.title).toContain('budget limit');
  });

  it('says, for a stop during analysis, what was spent, how many issues were left, where to raise the limit and that the work is kept', () => {
    const result = describeAutoLoopStop('budget_limit', '"doc.pdf"', 1, 1.97, undefined, false, undefined, undefined, { notAnalysed: 212, limitUsd: 2 });
    expect(result.type).toBe('SYSTEM_ALERT');
    expect(result.message).toContain('$1.97 spent of $2.00');
    expect(result.message).toContain('212 issues were not analysed');
    expect(result.message).toContain('kept and applied');
    expect(result.message).toContain('"Cost limit (USD)" in the Start Auto Remediation dialog');
    expect(describeAutoLoopStop('budget_limit', '"doc.pdf"', 1, 2, undefined, false, undefined, undefined, { notAnalysed: 1, limitUsd: 2 }).message)
      .toContain('1 issue was not analysed');
  });

  it('maps stalled to SYSTEM_ALERT', () => {
    const result = describeAutoLoopStop('stalled', '"doc.pdf"', 4, 0.10, undefined);
    expect(result.type).toBe('SYSTEM_ALERT');
    expect(result.title).toContain('no further progress');
  });

  it('names the stuck category in a stalled message when one was found', () => {
    const result = describeAutoLoopStop('stalled', '"doc.pdf"', 4, 0.10, undefined, false, 'color-contrast-fix (142)');
    expect(result.message).toContain('color-contrast-fix (142)');
  });

  it('says nothing about a stuck category when none was found (the lookup failed or nothing matched)', () => {
    const result = describeAutoLoopStop('stalled', '"doc.pdf"', 4, 0.10, undefined, false, undefined);
    expect(result.message).not.toContain('mostly');
  });

  it('mentions the already-tried escalation when a second stall happens after one', () => {
    const result = describeAutoLoopStop('stalled', '"doc.pdf"', 6, 0.15, undefined, true, 'color-contrast-fix (142)');
    expect(result.message).toContain('already auto-escalated');
    expect(result.message).toContain('color-contrast-fix (142)');
  });

  it('does not claim an escalation was tried when wasEscalated is false', () => {
    const result = describeAutoLoopStop('stalled', '"doc.pdf"', 2, 0.05, undefined, false, undefined);
    expect(result.message).not.toContain('already auto-escalated');
  });

  it('maps error to JOB_FAILED and includes the real error message when present', () => {
    const result = describeAutoLoopStop('error', '"doc.pdf"', 1, 0.01, 'Prisma connection lost');
    expect(result.type).toBe('JOB_FAILED');
    expect(result.message).toContain('Prisma connection lost');
  });

  it('falls back to a generic error message when none was captured', () => {
    const result = describeAutoLoopStop('error', '"doc.pdf"', 0, 0, undefined);
    expect(result.type).toBe('JOB_FAILED');
    expect(result.message).toContain('unexpected error');
  });

  it('uses singular "round" for exactly one round', () => {
    const result = describeAutoLoopStop('converged', '"doc.pdf"', 1, 0.01, undefined);
    expect(result.message).toContain('1 round ');
    expect(result.message).not.toContain('1 rounds');
  });
});

describe('resolveLinkTextMode', () => {
  it('passes through each of the three valid modes', () => {
    expect(resolveLinkTextMode('guidance-only')).toBe('guidance-only');
    expect(resolveLinkTextMode('disabled')).toBe('disabled');
    expect(resolveLinkTextMode('apply-to-pdf')).toBe('apply-to-pdf');
  });

  it('returns undefined for null (inherit) so the caller omits the override entirely', () => {
    expect(resolveLinkTextMode(null)).toBeUndefined();
  });

  it('treats an unrecognized stored value the same as null', () => {
    expect(resolveLinkTextMode('not-a-real-mode')).toBeUndefined();
  });
});

describe('resolveBookmarkMode', () => {
  it('passes through each of the three valid modes', () => {
    expect(resolveBookmarkMode('guidance-only')).toBe('guidance-only');
    expect(resolveBookmarkMode('disabled')).toBe('disabled');
    expect(resolveBookmarkMode('apply-to-pdf')).toBe('apply-to-pdf');
  });

  it('returns undefined for null (inherit) so the caller omits the override entirely', () => {
    expect(resolveBookmarkMode(null)).toBeUndefined();
  });

  it('treats an unrecognized stored value the same as null', () => {
    expect(resolveBookmarkMode('not-a-real-mode')).toBeUndefined();
  });
});

describe('resolveEscalateOnStall', () => {
  it('uses the job override when set, regardless of the tenant default', () => {
    expect(resolveEscalateOnStall(true, false)).toBe(true);
    expect(resolveEscalateOnStall(false, true)).toBe(false);
  });

  it('falls back to the tenant default when the job has no override (null)', () => {
    expect(resolveEscalateOnStall(null, true)).toBe(true);
    expect(resolveEscalateOnStall(null, false)).toBe(false);
  });
});

describe('resolveFullQC', () => {
  it('uses the job override when set, regardless of the tenant default', () => {
    expect(resolveFullQC(true, false)).toBe(true);
    expect(resolveFullQC(false, true)).toBe(false);
  });

  it('falls back to the tenant default when the job has no override (null)', () => {
    expect(resolveFullQC(null, true)).toBe(true);
    expect(resolveFullQC(null, false)).toBe(false);
  });
});

describe('autoRemediationLoopService.startAutoLoop', () => {
  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) -- also drains any unconsumed
    // mockResolvedValueOnce queue from a previous test, which clearAllMocks
    // leaves in place and would otherwise leak into the next test.
    vi.resetAllMocks();
    // Auto-escalate-on-stall defaults OFF, matching the real tenant
    // default -- individual escalation tests override this.
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
  });

  it('does nothing if the trial is not in auto mode', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ mode: 'manual' }) as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
  });

  it('does nothing if the remediation lock cannot be acquired', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1' } as any);
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: false } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
  });

  it('converges immediately when round 1 itself finds nothing actionable, without applying or re-auditing', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(7);
    mockJobFound();
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(aiAnalysisService.applyApprovedSuggestions).not.toHaveBeenCalled();
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
    // A round that found nothing to do doesn't count toward the ceiling --
    // only the initial reset (autoRoundsCompleted: 0) and the final stop
    // update happen, no separate per-round bookkeeping update in between.
    expect(prisma.comparisonTrial.update).toHaveBeenCalledTimes(2);

    // Operator notification: converged is a genuine success.
    await vi.waitFor(() => expect(notificationService.createNotification).toHaveBeenCalledTimes(1));
    expect(notificationService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'JOB_COMPLETED', title: 'Auto Mode finished' })
    );
  });

  it('sums Claude cost together with Gemini cost, not just Gemini alone (real bug: autoCostSpentUsd used to silently drop Claude-routed suggestion cost from the same round)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValueOnce({ count: 1 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValueOnce({
      applied: 1,
      failed: 0,
      errors: [],
      modifiedBuffer: Buffer.from('pdf'),
      fileName: 'doc.pdf',
    });
    mockReauditSuccess();
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      tenantId: 'tenant-1',
      output: { aiAnalysisStats: { gemini: { estimatedCostUsd: 0.1 }, claude: { estimatedCostUsd: 0.05 } } },
    } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoRoundsCompleted: 1, autoCostSpentUsd: expect.closeTo(0.15, 10) },
    });
  });

  it('regression: keeps going past a fully-successful round 1 and only converges once a fresh round finds nothing (the exact bug caught live)', async () => {
    // Round 1: 234 actionable suggestions found, all applied, re-audit
    // succeeds (425 -> 400 issues, matching the live X13 trial). Round 2:
    // fresh analysis against the post-reaudit state finds nothing left.
    // Before the fix, the loop wrongly stopped as "converged" right after
    // round 1 by re-checking round 1's own (now fully-resolved) suggestions
    // instead of giving round 2's analysis a chance to run at all.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(7);
    mockProductiveRound(234, 0.1);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(aiAnalysisService.applyApprovedSuggestions).toHaveBeenCalledTimes(1);
    expect(pdfReauditService.reauditAndCompare).toHaveBeenCalledTimes(1);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoRoundsCompleted: 1, autoCostSpentUsd: 0.1 },
    });
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('logs this round\'s AI cost on the ai_analysis history event (Operational Reports Group 2)', async () => {
    // Same fixture as the regression test above (234 actionable, $0.10
    // spent) -- just asserting a different, additive side effect: the
    // costUsd field on the already-logged ai_analysis event, read fresh off
    // job.output.aiAnalysisStats the same way the outer loop's own
    // autoCostSpentUsd accumulation does (duplicated read, not shared, by
    // design -- see getRoundAiCostUsd's doc comment).
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(7);
    mockProductiveRound(234, 0.1);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai_analysis', cycleNumber: 7, costUsd: 0.1 })
    );
  });

  it('real bug regression (2026-11-27, T2.pdf): marks postRemediationStatus failed and stops with reason error -- including the real exception message -- when the reaudit call itself throws (not a comparison.success: false return)', async () => {
    // applyApprovedSuggestions already set postRemediationStatus 'pending'
    // right before this call (production behavior, not asserted here);
    // without this fix, a throw leaves it stuck there forever, for the
    // watchdog (reconcileStalePostRemediation) to eventually find and
    // retry -- see that function's own test coverage for why it does NOT
    // write 'failed' on a throw (it may be transient); this call site is
    // different: it's the ORIGINAL, one-shot attempt within this exact
    // loop invocation, not a repeating sweep, so marking 'failed'
    // immediately is safe and avoids an unnecessary watchdog retry later.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(7);
    mockProductiveRound(5);
    vi.mocked(pdfReauditService.reauditAndCompare).mockRejectedValueOnce(
      new Error('invalid input syntax for type json')
    );
    vi.mocked(prisma.job.update).mockResolvedValue({} as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { output: expect.objectContaining({ postRemediationStatus: 'failed' }) },
    });
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto_loop_summary',
        status: 'failed',
        errorMessage: expect.stringContaining('invalid input syntax for type json'),
      })
    );
  });

  it('logs a per-issue-code breakdown of this round\'s resolved/regressions on the reaudit history event', async () => {
    // Same fixture shape as mockProductiveRound, but with non-empty
    // resolved/regressions arrays so tallyByCode has something real to
    // count -- confirms the breakdown reaches logEvent, not just the bare
    // counts it was already asserting on elsewhere in this file.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(7);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(5);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValueOnce({ count: 5 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValueOnce({
      applied: 5,
      failed: 0,
      errors: [],
      modifiedBuffer: Buffer.from('pdf'),
      fileName: 'doc.pdf',
    });
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: true,
      jobId: 'job-1',
      originalAuditId: 'job-1',
      reauditId: 'job-1-reaudit',
      fileName: 'doc.pdf',
      comparison: {
        resolved: [{ code: 'MATTERHORN-13-001' }, { code: 'MATTERHORN-13-001' }, { code: 'COLOR-CONTRAST' }],
        remaining: [],
        regressions: [{ code: 'SPAN-ILLEGAL-NESTING' }, { code: 'SPAN-ILLEGAL-NESTING' }, { code: 'SPAN-ILLEGAL-NESTING' }, { code: 'DUPLICATE-FIGURE-TILES' }],
      },
      metrics: { totalOriginal: 3, totalNew: 7, resolvedCount: 3, remainingCount: 0, regressionCount: 4, resolutionRate: 100 },
      reauditReport: { issues: [] } as any,
      parseMs: 1000,
      timingByValidatorLaneMs: { 'Structure & Tags': 500, 'Color Contrast': 4000, 'Alt Text': 1200 },
    } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'reaudit',
        resolvedByCode: { 'MATTERHORN-13-001': 2, 'COLOR-CONTRAST': 1 },
        regressionsByCode: { 'SPAN-ILLEGAL-NESTING': 3, 'DUPLICATE-FIGURE-TILES': 1 },
        // longestBlock is the slowest validator LANE (reaudit has no
        // per-item breakdown the way apply_fixes does) -- here, Color
        // Contrast's 4000ms beats Structure & Tags/Alt Text.
        longestBlock: { name: 'Color Contrast', durationMs: 4000 },
        maxEventLoopLagMs: expect.any(Number),
      })
    );
  });

  it('regression: does not converge while a leftover approved-but-unapplied row from a partial apply failure remains (CodeRabbit finding)', async () => {
    // Round 1: 10 actionable, but only 8 apply -- 2 stay stuck at 'approved'
    // (not a full stall since applied > 0, so this isn't caught by stall
    // detection). Round 2: analyzeJob finds no *new* pending suggestions,
    // but the actionable-count query (pending + approved) must still see
    // the 2 leftover approved rows and refuse to converge -- counting only
    // updateMany's newly-flipped-pending count would miss them entirely.
    // autoColorContrastMode: 'apply-to-pdf' so the stale-color-contrast-row
    // reconciliation (a separate concern, covered by its own tests below)
    // never fires here, keeping the mockResolvedValueOnce sequence below
    // paired 1:1 with the auto-approve updateMany calls this test cares about.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'apply-to-pdf' }) as any
    );
    mockLockAcquired(7);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      tenantId: 'tenant-1',
      output: { aiAnalysisStats: { gemini: { estimatedCostUsd: 0 } } },
    } as any);
    vi.mocked(prisma.aiAnalysis.count)
      .mockResolvedValueOnce(10) // round 1: 10 actionable
      .mockResolvedValueOnce(2) // round 2: 2 leftover approved-but-unapplied remain
      .mockResolvedValueOnce(0); // round 3: those 2 finally applied, now converged
    vi.mocked(prisma.aiAnalysis.updateMany)
      .mockResolvedValueOnce({ count: 10 } as any) // round 1: 10 pending -> approved
      .mockResolvedValueOnce({ count: 0 } as any); // round 2: nothing new pending (the 2 are already 'approved')
    vi.mocked(aiAnalysisService.applyApprovedSuggestions)
      .mockResolvedValueOnce({
        applied: 8,
        failed: 2,
        errors: [{ issueId: 'a', suggestionType: 'heading-fix', reason: 'unhandled' }, { issueId: 'b', suggestionType: 'heading-fix', reason: 'unhandled' }],
        modifiedBuffer: Buffer.from('pdf'),
        fileName: 'doc.pdf',
      })
      .mockResolvedValueOnce({
        applied: 2,
        failed: 0,
        errors: [],
        modifiedBuffer: Buffer.from('pdf'),
        fileName: 'doc.pdf',
      });
    mockReauditSuccess();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    expect(aiAnalysisService.applyApprovedSuggestions).toHaveBeenCalledTimes(2);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it("passes the trial's autoColorContrastMode through to analyzeJob as a session override", async () => {
    // Auto mode used to always call analyzeJob with no overrides at all, so
    // contrast issues silently stayed guidance-only even when an operator
    // set colorContrastMode to 'apply-to-pdf' via the manual-mode checkbox --
    // that override never carried over into auto mode.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'apply-to-pdf' }) as any
    );
    mockLockAcquired();
    mockProductiveRound(1, 0);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledWith('job-1', 'tenant-1', {
      colorContrastMode: 'apply-to-pdf',
    }, expect.objectContaining({ costGuard: expect.objectContaining({ remainingUsd: expect.any(Number) }) }));
  });

  it('passes no override (inherits tenant/default config) when autoColorContrastMode is null -- the default for every trial', async () => {
    // A trial nobody has explicitly configured must behave exactly as auto
    // mode did before this override existed: no session override at all, so
    // analyzeJob's own merge falls through to the tenant's own
    // aiRemediation.colorContrastMode setting (a real, operator-configurable
    // value) or the backend default. A non-null default here would silently
    // clobber that tenant setting for every trial (CodeRabbit finding).
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoColorContrastMode: null }) as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledWith('job-1', 'tenant-1', {}, expect.objectContaining({ costGuard: expect.objectContaining({ remainingUsd: expect.any(Number) }) }));
  });

  it('treats an unrecognized stored autoColorContrastMode the same as null -- no override passed', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'not-a-real-mode' }) as any
    );
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledWith('job-1', 'tenant-1', {}, expect.objectContaining({ costGuard: expect.objectContaining({ remainingUsd: expect.any(Number) }) }));
  });

  it('downgrades a stale pending/approved color-contrast-fix row when analyzeJob resolves guidance-only (Codex finding)', async () => {
    // A prior round (or a manual pass) left a color-contrast-fix row sitting
    // at applyMode 'apply-to-pdf'. analyzeJob only touches a row for an
    // issue it currently produces a suggestion for -- with colorContrastMode
    // now 'guidance-only', color-contrast issues never go through that path
    // this round, so the stale row would otherwise still be picked up and
    // applied by the actionable-count/auto-approve queries below, silently
    // overriding the switch away from apply-to-pdf.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'guidance-only' }) as any
    );
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound('guidance-only');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: 'color-contrast-fix',
        applyMode: 'apply-to-pdf',
        status: { in: ['pending', 'approved'] },
      },
      data: { applyMode: 'guidance-only' },
    });
    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes (not downgrades) a stale pending/approved color-contrast-fix row when analyzeJob resolves disabled (CodeRabbit finding)', async () => {
    // 'disabled' means fully suppressed -- downgrading to guidance-only
    // would still leave the row visible via GET /pdf/:jobId/ai-analysis and
    // counted toward the guidance-acknowledgment flow, contradicting what
    // "disabled" is supposed to mean.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'disabled' }) as any
    );
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound('disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: 'color-contrast-fix',
        status: { in: ['pending', 'approved'] },
      },
    });
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { applyMode: 'guidance-only' } })
    );
  });

  it('does not reconcile color-contrast-fix rows at all when analyzeJob resolves apply-to-pdf', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoColorContrastMode: 'apply-to-pdf' }) as any
    );
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound('apply-to-pdf');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { applyMode: 'guidance-only' } })
    );
  });

  it('reconciles against analyzeJob\'s resolved effective mode, not the trial\'s raw override (Codex finding)', async () => {
    // The trial itself has no explicit override (null -- inheriting tenant
    // config), but the tenant's own aiRemediation.colorContrastMode happens
    // to be 'disabled'. analyzeJob resolves that and reports it back;
    // reconciliation must key off analyzeJob's *resolved* colorContrastMode
    // (not the trial's raw autoColorContrastMode, which is merely null here)
    // or a stale apply-to-pdf row from an earlier explicit override would
    // survive an operator reverting back to "inherit".
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoColorContrastMode: null }) as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound('disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledWith('job-1', 'tenant-1', {}, expect.objectContaining({ costGuard: expect.objectContaining({ remainingUsd: expect.any(Number) }) }));
    expect(prisma.aiAnalysis.deleteMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: 'color-contrast-fix',
        status: { in: ['pending', 'approved'] },
      },
    });
  });

  it('downgrades stale pending/approved alt-text suggestion rows when analyzeJob resolves altTextMode guidance-only', async () => {
    // Same stale-row hazard as the color-contrast tests above, mirrored for
    // altTextMode: a prior round (or a per-job "client supplies their own
    // alt text" override) left an alt-text row at applyMode 'apply-to-pdf';
    // once the effective mode is 'guidance-only', that row must be
    // downgraded rather than silently surviving to the next apply. The
    // text-grounded types are alt text too, applied like the others.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, 'guidance-only');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: {
          in: ['alt-text', 'alt-text-glyph', 'alt-text-formula-transcript', 'alt-text-grounded-text-only', 'alt-text-grounded-text-only-literal', 'alt-text-improvement'],
        },
        applyMode: 'apply-to-pdf',
        status: { in: ['pending', 'approved'] },
      },
      data: { applyMode: 'guidance-only' },
    });
  });

  it('does not touch alt-text rows at all when analyzeJob resolves altTextMode apply-to-pdf', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, 'apply-to-pdf');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ suggestionType: expect.objectContaining({ in: expect.arrayContaining(['alt-text']) }) }),
      })
    );
  });

  it('downgrades a stale pending/approved link-text row when analyzeJob resolves linkTextMode guidance-only', async () => {
    // Same stale-row hazard as colorContrastMode/altTextMode above, for
    // linkTextMode -- the per-run override this file previously had no way
    // to set at all (see auto-escalate-on-stall's own design doc).
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, 'guidance-only');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: 'link-text',
        applyMode: 'apply-to-pdf',
        status: { in: ['pending', 'approved'] },
      },
      data: { applyMode: 'guidance-only' },
    });
    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes (not downgrades) a stale pending/approved link-text row when analyzeJob resolves linkTextMode disabled', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, 'disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: 'link-text',
        status: { in: ['pending', 'approved'] },
      },
    });
  });

  it('does not touch link-text rows at all when analyzeJob resolves linkTextMode apply-to-pdf', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, 'apply-to-pdf');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ suggestionType: 'link-text' }) })
    );
  });

  it('never reconciles link-missing-annotation-fix rows -- that suggestion type is unconditionally rule-based apply-to-pdf, not gated by linkTextMode', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, 'disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ suggestionType: 'link-missing-annotation-fix' }) })
    );
  });

  it('downgrades stale pending/approved bookmark rows (all three apply-to-pdf-capable suggestion types) when analyzeJob resolves bookmarkMode guidance-only', async () => {
    // regenerateGenericBookmarkTitles (bookmark-title-regenerate) is a real,
    // already-proven deterministic fixer that was sitting idle behind
    // bookmarkMode with zero per-run override -- the same gap linkTextMode
    // had before this feature existed.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, undefined, 'guidance-only');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: { in: ['bookmark-title-regenerate', 'bookmark-title', 'bookmark-generate'] },
        applyMode: 'apply-to-pdf',
        status: { in: ['pending', 'approved'] },
      },
      data: { applyMode: 'guidance-only' },
    });
    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes (not downgrades) stale pending/approved bookmark rows when analyzeJob resolves bookmarkMode disabled', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, undefined, 'disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).toHaveBeenCalledWith({
      where: {
        jobId: 'job-1',
        suggestionType: { in: ['bookmark-title-regenerate', 'bookmark-title', 'bookmark-generate'] },
        status: { in: ['pending', 'approved'] },
      },
    });
  });

  it('does not touch bookmark rows at all when analyzeJob resolves bookmarkMode apply-to-pdf', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, undefined, 'apply-to-pdf');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ suggestionType: expect.objectContaining({ in: expect.arrayContaining(['bookmark-title-regenerate']) }) }) })
    );
  });

  it('never reconciles bookmark-missing rows -- its own applyMode is hardcoded guidance-only always, regardless of bookmarkMode', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound(undefined, undefined, undefined, 'disabled');

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.deleteMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ suggestionType: expect.objectContaining({ in: expect.arrayContaining(['bookmark-missing']) }) }) })
    );
  });

  it('excludes alt-text-decorative from both the actionable-count query and the auto-approve update', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockProductiveRound(1, 0);
    mockEmptyRound(); // let it converge right after, so there's exactly one round to inspect

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(prisma.aiAnalysis.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          suggestionType: { notIn: ['alt-text-decorative'] },
          status: { in: ['pending', 'approved'] },
        }),
      })
    );
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ suggestionType: { notIn: ['alt-text-decorative'] }, status: 'pending' }),
        data: { status: 'approved', approvedBy: 'auto-mode' },
      })
    );
  });

  // autoSkipStuckSuggestionTypesDefault (OFF by default -- see
  // ai-remediation-tenant-config.service.ts): when a tenant turns it on,
  // a suggestionType computeStuckSuggestionTypes reports as stuck is
  // excluded from this round's own actionable-count and auto-approve
  // queries, the same way ALWAYS_MANUAL_SUGGESTION_TYPE already is.
  describe('autoSkipStuckSuggestionTypesDefault', () => {
    it('does not query computeStuckSuggestionTypes at all when the setting is off (default)', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false, autoSkipStuckSuggestionTypesDefault: false } as any);
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
      mockLockAcquired();
      mockProductiveRound(1, 0);
      mockEmptyRound();

      await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

      expect(computeStuckSuggestionTypes).not.toHaveBeenCalled();
    });

    it('excludes a type computeStuckSuggestionTypes reports as stuck from both the actionable-count query and the auto-approve update, when the setting is on', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false, autoSkipStuckSuggestionTypesDefault: true } as any);
      vi.mocked(computeStuckSuggestionTypes).mockResolvedValueOnce(['placedpdf-retag-fix']);
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
      mockLockAcquired();
      mockProductiveRound(1, 0);
      mockEmptyRound();

      await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

      expect(computeStuckSuggestionTypes).toHaveBeenCalledWith('job-1');
      expect(prisma.aiAnalysis.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ suggestionType: { notIn: ['alt-text-decorative', 'placedpdf-retag-fix'] } }),
        })
      );
      expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ suggestionType: { notIn: ['alt-text-decorative', 'placedpdf-retag-fix'] } }),
        })
      );
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('skipping retry this round for stuck suggestion type(s)'));
    });
  });

  it('stops at the round ceiling when suggestions never run out', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 2 }) as any);
    mockLockAcquired();
    mockProductiveRound(5, 0);
    mockProductiveRound(5, 0);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'round_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('stops at the budget ceiling once cumulative Gemini cost meets or exceeds the limit', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoCostLimitUsd: 1.0 }) as any);
    mockLockAcquired();
    mockProductiveRound(5, 1.5); // exceeds the $1.00 ceiling after round 1

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'budget_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('accumulates cost across multiple rounds rather than overwriting it, stopping only once the running total crosses the ceiling', async () => {
    // Each round alone costs less than the $1.00 ceiling (0.6) -- only the
    // cumulative total across two rounds (1.2) should trip it. A version
    // that overwrote instead of accumulated would run indefinitely.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoCostLimitUsd: 1.0 }) as any);
    mockLockAcquired();
    mockProductiveRound(5, 0.6);
    mockProductiveRound(5, 0.6);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'budget_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it("gives each round's analysis what is left of the budget as its cost guard", async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoCostLimitUsd: 1.0 }) as any);
    mockLockAcquired();
    mockProductiveRound(5, 0.3);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    const guards = vi.mocked(aiAnalysisService.analyzeJob).mock.calls.map((c) => (c[3] as any)?.costGuard?.remainingUsd);
    expect(guards[0]).toBeCloseTo(1.0);
    expect(guards[1]).toBeCloseTo(0.7);
  });

  it("applies and re-audits what was analysed when the analysis stops at the budget, then ends the run with budget_limit", async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoCostLimitUsd: 1.0 }) as any);
    mockLockAcquired();
    mockProductiveRound(5, 0.95);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 5, skipped: 0, budgetStopped: { notAnalysed: 3, spentUsd: 0.95 } } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(aiAnalysisService.applyApprovedSuggestions).toHaveBeenCalledTimes(1);
    expect(pdfReauditService.reauditAndCompare).toHaveBeenCalledTimes(1);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'budget_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('ends with budget_limit, not converged, when an analysis stopped at the budget finds nothing to apply', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoCostLimitUsd: 1.0 }) as any);
    mockLockAcquired();
    mockJobFound();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValueOnce({ analyzed: 0, skipped: 0, budgetStopped: { notAnalysed: 4, spentUsd: 0.99 } } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(0);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.applyApprovedSuggestions).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'budget_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('stops with reason "stalled" after consecutive rounds find work but apply none of it, rather than exhausting the round ceiling', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    // Every round finds something to approve but nothing actually applies
    // (e.g. an unhandled suggestionType) -- applyApprovedSuggestions leaves
    // it sitting at 'approved', so the suggestion count never reaches 0 on
    // its own; only the stall counter should end this.
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Stops well short of the round ceiling (10) -- after the stall
    // threshold, not after exhausting rounds.
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  /**
   * Real incident (X1.pdf, 2026-10-20): round 1 resolved 344
   * issues; rounds 2 and 3 then each applied a small, non-zero number (2) of
   * genuinely new, unrelated suggestions while the re-audit showed ZERO net
   * progress both times (resolvedCount: 0, remainingCount: 948 unchanged) --
   * the same ~190 permanently-failing suggestions were re-approved and
   * re-attempted every round, net-cancelling against that trickle. The old
   * `applied === 0` stall check never fired (applied was 2, not 0), so the
   * loop ran a 3rd full paid round for zero benefit before exhausting the
   * cost ceiling instead of stopping distinctly as 'stalled'.
   */
  it('stops with reason "stalled" when rounds apply a non-zero trickle of suggestions but the re-audit confirms zero net resolved progress', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(948);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 948 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({
      applied: 2,
      failed: 190,
      errors: [],
      modifiedBuffer: Buffer.from('pdf'),
      fileName: 'doc.pdf',
    });
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: true,
      jobId: 'job-1',
      originalAuditId: 'job-1',
      reauditId: 'job-1-reaudit',
      fileName: 'doc.pdf',
      comparison: { resolved: [], remaining: [], regressions: [] },
      metrics: { totalOriginal: 948, totalNew: 948, resolvedCount: 0, remainingCount: 948, regressionCount: 0, resolutionRate: 0 },
      reauditReport: { issues: [] } as any,
    } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Stops after STALL_ROUND_LIMIT (2) rounds, not the round ceiling (10) --
    // confirms resolvedCount, not the non-zero `applied` count, drives this.
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  /**
   * Real incident (X7, 2026-11-20): 7 consecutive rounds each
   * resolved exactly 1 issue and regressed exactly 1 different issue --
   * remainingCount pinned at 290 throughout, zero net progress -- but the
   * old `resolvedCount <= 0` check never fired because resolvedCount was 1
   * (never 0) every round, so consecutiveStalls kept resetting via the
   * non-stall branch and the run never got a chance to escalate before
   * eventually hitting its cost ceiling instead.
   */
  it('stops with reason "stalled" when every round resolves exactly as many issues as it regresses (net-zero progress)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(5);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 5 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({
      applied: 5,
      failed: 0,
      errors: [],
      modifiedBuffer: Buffer.from('pdf'),
      fileName: 'doc.pdf',
    });
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: true,
      jobId: 'job-1',
      originalAuditId: 'job-1',
      reauditId: 'job-1-reaudit',
      fileName: 'doc.pdf',
      comparison: { resolved: [{ code: 'ALT-TEXT-QUALITY' }], remaining: [], regressions: [{ code: 'ALT-TEXT-REDUNDANT-PREFIX' }] },
      metrics: { totalOriginal: 290, totalNew: 290, resolvedCount: 1, remainingCount: 290, regressionCount: 1, resolutionRate: 0 },
      reauditReport: { issues: [] } as any,
    } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Stops after STALL_ROUND_LIMIT (2) rounds, not the round ceiling (10) --
    // confirms the stall check nets resolvedCount against regressionCount
    // rather than looking at resolvedCount alone.
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('resets the stall counter once a round makes progress again', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);
    // Round 1 stalls (applied: 0), round 2 makes progress, round 3's fresh
    // analysis finds nothing left -- a single stall must not carry over and
    // trip the threshold later.
    vi.mocked(aiAnalysisService.applyApprovedSuggestions)
      .mockResolvedValueOnce({ applied: 0, failed: 1, errors: [] })
      .mockResolvedValueOnce({
        applied: 1,
        failed: 0,
        errors: [],
        modifiedBuffer: Buffer.from('pdf'),
        fileName: 'doc.pdf',
      });
    mockReauditSuccess();
    vi.mocked(prisma.aiAnalysis.count)
      .mockResolvedValueOnce(1) // round 1: stalls
      .mockResolvedValueOnce(1) // round 2: applies successfully
      .mockResolvedValueOnce(0); // round 3: converged

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  describe('magnitude-aware stall threshold', () => {
    /**
     * Replay of a real production run's per-round counts (numbers only --
     * no codes, filenames, or document identity; see this repo's
     * leak-check tooling for why). Starting remaining: 3,558 (derived from
     * round 1: 3,697 - 527 + 388). Round 1: applied 422, resolved 388,
     * regressions 527 (all newlyRevealed --
     * that layer was previously masked, not broken by the fixes;
     * trueRegressionCount 0), remaining 3,697. Round 2: applied 541,
     * resolved 540, 0 regressions (exactly that revealed layer, cleanly),
     * remaining 3,684. Round 3: 4/4/0, remaining 3,680. Round 4: 2/2/0,
     * remaining 3,678. Expected: rounds 1-2 are NOT stalled (large net
     * progress against thousands remaining); rounds 3-4 both resolve only
     * a handful against thousands remaining -- real, clean progress, but
     * far under the magnitude floor -- so STALL_ROUND_LIMIT (2)
     * consecutive stalled rounds stops the run right after round 4,
     * matching the real run, not at the round cap (10).
     */
    it('stops after 2 consecutive rounds whose net progress falls under the magnitude floor, not merely net <= 0', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
      mockLockAcquired();
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count)
        .mockResolvedValueOnce(422) // round 1
        .mockResolvedValueOnce(541) // round 2
        .mockResolvedValueOnce(4) // round 3 -- trickle
        .mockResolvedValueOnce(2); // round 4 -- trickle
      vi.mocked(prisma.aiAnalysis.updateMany)
        .mockResolvedValueOnce({ count: 422 } as any)
        .mockResolvedValueOnce({ count: 541 } as any)
        .mockResolvedValueOnce({ count: 4 } as any)
        .mockResolvedValueOnce({ count: 2 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions)
        .mockResolvedValueOnce({ applied: 422, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' })
        .mockResolvedValueOnce({ applied: 541, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' })
        .mockResolvedValueOnce({ applied: 4, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' })
        .mockResolvedValueOnce({ applied: 2, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' });
      vi.mocked(pdfReauditService.reauditAndCompare)
        .mockResolvedValueOnce({
          success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
          comparison: { resolved: [{ code: 'SYNTH-OUTER' }], remaining: [], regressions: [{ code: 'SYNTH-DEEPER' }] },
          metrics: { totalOriginal: 3558, totalNew: 4224, resolvedCount: 388, remainingCount: 3697, regressionCount: 527, trueRegressionCount: 0, newlyRevealedCount: 527, resolutionRate: 10 },
          reauditReport: { issues: [] } as any,
        } as any)
        .mockResolvedValueOnce({
          success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
          comparison: { resolved: [{ code: 'SYNTH-DEEPER' }], remaining: [], regressions: [] },
          metrics: { totalOriginal: 3697, totalNew: 3684, resolvedCount: 540, remainingCount: 3684, regressionCount: 0, trueRegressionCount: 0, newlyRevealedCount: 0, resolutionRate: 15 },
          reauditReport: { issues: [] } as any,
        } as any)
        .mockResolvedValueOnce({
          success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
          comparison: { resolved: [{ code: 'SYNTH-TRICKLE' }], remaining: [], regressions: [] },
          metrics: { totalOriginal: 3684, totalNew: 3680, resolvedCount: 4, remainingCount: 3680, regressionCount: 0, trueRegressionCount: 0, newlyRevealedCount: 0, resolutionRate: 0.1 },
          reauditReport: { issues: [] } as any,
        } as any)
        .mockResolvedValueOnce({
          success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
          comparison: { resolved: [{ code: 'SYNTH-TRICKLE' }], remaining: [], regressions: [] },
          metrics: { totalOriginal: 3680, totalNew: 3678, resolvedCount: 2, remainingCount: 3678, regressionCount: 0, trueRegressionCount: 0, newlyRevealedCount: 0, resolutionRate: 0.1 },
          reauditReport: { issues: [] } as any,
        } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);

      await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

      // Stops right after round 4 -- matching the real run -- not at the
      // round cap (10).
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(4);
      expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
        where: { id: 'trial-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('uses the tenant-configured percentage instead of the 0.5% default', async () => {
      // A round netting 8 against 1000 remaining clears the 0.5% default
      // floor (max(5, 5) = 5, 8 >= 5 -> not stalled) but falls under a
      // tenant that's raised it to 2% (max(5, 20) = 20, 8 < 20 -> stalled).
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({
        autoEscalateOnStallDefault: false,
        autoStallMinProgressPercentDefault: 2,
      } as any);
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
      mockLockAcquired();
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(8);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 8 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({
        applied: 8, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf',
      });
      vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
        success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
        comparison: { resolved: [{ code: 'SYNTH-A' }], remaining: [], regressions: [] },
        metrics: { totalOriginal: 1000, totalNew: 992, resolvedCount: 8, remainingCount: 992, regressionCount: 0, trueRegressionCount: 0, newlyRevealedCount: 0, resolutionRate: 0.8 },
        reauditReport: { issues: [] } as any,
      } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);

      await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

      // Stalls after 2 rounds under the tenant's 2% threshold -- a net of 8
      // a round would otherwise run until the round cap (10) under the 0.5%
      // default, confirming the configured value is what's actually read.
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
      expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
        where: { id: 'trial-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });
  });

  it('includes the top stuck category in the stop notification when a real stall leaves guidance-only work behind', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1', tenantId: 'tenant-1', output: {}, userId: 'user-1', input: { fileName: 'doc.pdf' },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { suggestionType: 'color-contrast-fix' },
      { suggestionType: 'color-contrast-fix' },
      { suggestionType: 'link-text' },
    ] as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    await vi.waitFor(() => expect(notificationService.createNotification).toHaveBeenCalledTimes(1));
    expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith({
      where: { jobId: 'job-1', status: { in: ['pending', 'approved'] }, applyMode: { not: 'apply-to-pdf' } },
      select: { suggestionType: true },
    });
    expect(notificationService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('color-contrast-fix (2)') })
    );
  });

  it('does not query stuck categories at all for a non-stalled stop reason', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired();
    mockJobFound();
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    await vi.waitFor(() => expect(notificationService.createNotification).toHaveBeenCalledTimes(1));
    expect(prisma.aiAnalysis.findMany).not.toHaveBeenCalled();
  });

  describe('auto-escalate-on-stall', () => {
    it('escalates once on a real stall (job-native path) and keeps going instead of stopping', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      // getConfig()'s own lookup, then rounds 1 & 2's getRoundState (neither
      // escalated yet) -- round 3 never re-checks autoStallEscalated since it
      // converges before reaching the stall branch at all.
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      // Rounds 1 & 2 stall (nothing applies); round 3's fresh analysis finds
      // nothing left at all -- the real convergence signal.
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only' } as any);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
      vi.mocked(prisma.aiAnalysis.count)
        .mockResolvedValueOnce(1) // round 1: stalls
        .mockResolvedValueOnce(1) // round 2: stalls again -> escalate
        .mockResolvedValueOnce(0); // round 3 (post-escalation): converges

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoColorContrastMode: 'apply-to-pdf', autoLinkTextMode: 'apply-to-pdf', autoBookmarkMode: 'apply-to-pdf', autoStallEscalated: true },
      });
      // 3 analysis passes, not 2 -- the loop kept going after escalating
      // instead of stopping 'stalled' right at the threshold.
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('gives every permanently-failed AiAnalysis suggestion for this job a fresh attempt budget when escalating -- real incident, X5.pdf (2026-11-20)', async () => {
      // A suggestion that failed twice in an earlier round (status: 'failed')
      // should get one more chance once a stall triggers escalation -- see
      // escalateStalledModes's own doc comment for why a stall is exactly
      // the "something changed, worth another look" moment this needs.
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only' } as any);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
      vi.mocked(prisma.aiAnalysis.count)
        .mockResolvedValueOnce(1) // round 1: stalls
        .mockResolvedValueOnce(1) // round 2: stalls again -> escalate
        .mockResolvedValueOnce(0); // round 3 (post-escalation): converges

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
        where: { jobId: 'job-1', status: 'failed' },
        data: { status: 'approved', failedAttempts: 0, updatedAt: expect.any(Date) },
      });
    });

    it('does not touch failed suggestions when auto-escalate-on-stall is disabled -- escalation never runs, so neither does the reset', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoMaxRounds: 2 }) as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
      const updateManySpy = vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(updateManySpy).not.toHaveBeenCalledWith({
        where: { jobId: 'job-1', status: 'failed' },
        data: { status: 'approved', failedAttempts: 0, updatedAt: expect.any(Date) },
      });
    });

    it('grants one grace round past the cap when a stall is detected on what would otherwise be the last round -- real incident, T1 (2026-11-16)', async () => {
      // Without this, escalateStalledModes() still ran (colorContrastMode/
      // linkTextMode/bookmarkMode flipped, autoStallEscalated: true
      // persisted), but the loop's very next iteration immediately hit
      // roundsCompleted(2) >= autoMaxRounds(2) and broke 'round_limit'
      // before a single round ever ran under the escalated modes -- from
      // the operator's side this reads as "escalation never kicked in"
      // even though the DB and the UI's "contrast: auto-apply" label say
      // it did.
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoMaxRounds: 2 }) as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only' } as any);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
      vi.mocked(prisma.aiAnalysis.count)
        .mockResolvedValueOnce(1) // round 1: stalls
        .mockResolvedValueOnce(1) // round 2: stalls again, AND == autoMaxRounds -> escalate, not round_limit
        .mockResolvedValueOnce(0); // grace round (round 3, past the cap): converges

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoColorContrastMode: 'apply-to-pdf', autoLinkTextMode: 'apply-to-pdf', autoBookmarkMode: 'apply-to-pdf', autoStallEscalated: true },
      });
      // 3 analysis passes despite autoMaxRounds: 2 -- the grace round the
      // escalation is owed actually ran.
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('spends the grace round and still stops "round_limit" when it does not converge -- grace is granted exactly once', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 2, autoStallEscalated: false }) as any) // getConfig()
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 2, autoStallEscalated: false }) as any) // round 1
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 2, autoStallEscalated: false }) as any) // round 2 -- stalls -> escalate
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 2, autoStallEscalated: true }) as any) // grace round -- still stalls
        // Fallback for the loop's next getRoundState() after the grace round
        // (checking the cap again, with the one-shot grace already spent).
        .mockResolvedValue(makeRun({ autoMaxRounds: 2, autoStallEscalated: true }) as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1); // every round finds the same actionable work
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      // Round 1, round 2 (triggers escalation), the grace round -- then
      // stops without a 4th analysis pass: the grace round not converging
      // reports round_limit directly rather than looping for a second grace
      // round (justEscalated is a one-shot, unlike escalatedThisRun).
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
      const escalationCalls = vi.mocked(prisma.pdfAutoRemediationRun.update).mock.calls.filter(
        ([arg]) => (arg as { data?: { autoStallEscalated?: boolean } }).data?.autoStallEscalated === true
      );
      expect(escalationCalls).toHaveLength(1);
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'round_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('does not grant a second grace round when the cap is hit well after an earlier, uneventful escalation -- real incident, T1 (2026-11-16)', async () => {
      // The actual production data: rounds 7 & 8 both resolved 0 (a genuine
      // stall) -> escalated cleanly at round 8 with 2 rounds still left in
      // a 10-round cap; round 9 then made real progress (27 applied/25
      // resolved). The run still reported "11 of 10 rounds" -- an
      // unwarranted bonus round when the cap was hit normally 2 rounds
      // later -- because the old `escalatedThisRun && !escalationGraceUsed`
      // check stayed eligible for the rest of the run, not just the one
      // iteration right after escalating. Scaled down to a 4-round cap here
      // (escalate at round 2, cap at round 4) -- same shape, cheaper mocks.
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 4, autoStallEscalated: false }) as any) // getConfig()
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 4, autoStallEscalated: false }) as any) // round 1 -- stalls
        .mockResolvedValueOnce(makeRun({ autoMaxRounds: 4, autoStallEscalated: false }) as any) // round 2 -- stalls again -> escalate (2 rounds still left)
        .mockResolvedValue(makeRun({ autoMaxRounds: 4, autoStallEscalated: true }) as any); // rounds 3, 4, and the final cap check -- already escalated
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1); // every round finds actionable work -- never converges on its own
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions)
        .mockResolvedValueOnce({ applied: 0, failed: 1, errors: [] }) // round 1: stalls
        .mockResolvedValueOnce({ applied: 0, failed: 1, errors: [] }) // round 2: stalls -> escalate
        // Rounds 3 & 4 (post-escalation): real, non-zero progress every
        // round -- never stalling again, so only the ordinary round cap
        // should end this run.
        .mockResolvedValue({ applied: 1, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' });
      mockReauditSuccess();

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      // Exactly 4 analysis passes -- the configured cap -- never a 5th.
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(4);
      const escalationCalls = vi.mocked(prisma.pdfAutoRemediationRun.update).mock.calls.filter(
        ([arg]) => (arg as { data?: { autoStallEscalated?: boolean } }).data?.autoStallEscalated === true
      );
      expect(escalationCalls).toHaveLength(1);
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'round_limit', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('stops "stalled" for real on a second stall after already escalating -- does not escalate twice', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique)
        .mockResolvedValueOnce(makeRun({ autoStallEscalated: false }) as any) // getConfig()'s own lookup
        .mockResolvedValueOnce(makeRun({ autoStallEscalated: false }) as any) // round 1
        .mockResolvedValueOnce(makeRun({ autoStallEscalated: false }) as any) // round 2 -- stalls -> escalate
        .mockResolvedValueOnce(makeRun({ autoStallEscalated: true }) as any) // round 3 -- already escalated
        .mockResolvedValueOnce(makeRun({ autoStallEscalated: true }) as any); // round 4 -- stalls again -> stop for real
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      // Every round stalls, even after escalation -- confirms escalation is
      // attempted exactly once, not retried indefinitely.
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode: 'apply-to-pdf', linkTextMode: 'apply-to-pdf' } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(4);
      // Escalated exactly once (after round 2) -- resetForNewRun and
      // recordRoundProgress also call this same mock each round, so this
      // filters for the escalation payload specifically rather than
      // asserting a raw total call count.
      const escalationCalls = vi.mocked(prisma.pdfAutoRemediationRun.update).mock.calls.filter(
        ([arg]) => (arg as { data?: { autoStallEscalated?: boolean } }).data?.autoStallEscalated === true
      );
      expect(escalationCalls).toHaveLength(1);
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('does not escalate when autoEscalateOnStallDefault resolves false -- stops "stalled" exactly like today', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
      expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ autoStallEscalated: true }) })
      );
      expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
        where: { id: 'run-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });

    it('a job-level autoEscalateOnStall: false override wins over a tenant default of true', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: false } as any);
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

      expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ autoStallEscalated: true }) })
      );
    });

    it('a ComparisonTrial never escalates even when the tenant default is true -- its own escalateStalledModes is always a no-op', async () => {
      vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
      mockLockAcquired();
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
      mockJobFound();
      vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
      vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(1);
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });

      await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

      // Still stops after exactly STALL_ROUND_LIMIT (2) rounds, not more --
      // the escalation gate resolved true (tenant default), but the trial
      // driver's own escalateStalledModes() returned false, so the loop
      // fell through to a normal stall exactly as before this feature.
      expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
      expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
        where: { id: 'trial-1' },
        data: { autoStatus: 'stopped', autoStopReason: 'stalled', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
      });
    });
  });

  it('honors a manual stop request between rounds, never mid-round', async () => {
    // findUnique is called once for the initial trial lookup, then once at
    // the top of each loop iteration. Call #1 = initial lookup, #2 = round
    // 1's pre-check (must allow it through), #3 = round 2's pre-check
    // (requests the stop, only after round 1 has already fully completed).
    let call = 0;
    vi.mocked(prisma.comparisonTrial.findUnique).mockImplementation(() => {
      call++;
      return Promise.resolve(makeTrial({ autoStopRequested: call > 2 }) as any);
    });
    mockLockAcquired();
    mockProductiveRound(5, 0);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'manual_stop', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });

    // Operator notification: deliberately NOT sent for manual_stop -- the
    // operator already knows, since they just did it themselves.
    await new Promise((resolve) => setImmediate(resolve));
    expect(notificationService.createNotification).not.toHaveBeenCalled();
  });

  it('stops with reason "error" and still releases the lock when a round throws', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(9);
    mockJobFound();
    vi.mocked(aiAnalysisService.analyzeJob).mockRejectedValue(new Error('Gemini circuit open'));

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 9);
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });

    await vi.waitFor(() => expect(notificationService.createNotification).toHaveBeenCalledTimes(1));
    expect(notificationService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'JOB_FAILED', title: 'Auto Mode stopped on error' })
    );
  });

  it('logs an error and stops with zero rounds (not silently) when getRoundState() returns null right after getConfig() found the same record -- real incident, 2026-10-17: this branch previously logged nothing at all, indistinguishable from the "hang" every other PDF-batch investigation that session turned out NOT to be', async () => {
    let call = 0;
    vi.mocked(prisma.comparisonTrial.findUnique).mockImplementation(() => {
      call++;
      // 1st call: getConfig() succeeds. 2nd call: getRoundState() -- the
      // record has vanished.
      return Promise.resolve(call === 1 ? (makeTrial() as any) : null);
    });
    mockLockAcquired(9);
    mockJobFound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('getRoundState() returned null'));
    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 9);
  });

  it('still releases the lock even when writing the terminal trial status itself fails (Codex finding)', async () => {
    // Writing terminal status before releasing the lock (the fix for the
    // CodeRabbit/Codex ordering race above) would otherwise leak the lock
    // for the full 20-minute staleness window if that write throws -- the
    // heartbeat has already stopped, so nothing would renew it either.
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockLockAcquired(9);
    mockJobFound();
    mockEmptyRound();
    // First update call is startAutoLoop's own "fresh run resets counters"
    // write, before the round loop even begins -- must succeed so the
    // rejection lands on the *terminal* write in the finally block instead.
    vi.mocked(prisma.comparisonTrial.update)
      .mockResolvedValueOnce({} as any)
      .mockRejectedValueOnce(new Error('DB connection reset'));

    // The write's own failure still propagates (the caller -- /auto-mode/start
    // -- already attaches a .catch() to this fire-and-forget call), but the
    // lock must not leak because of it.
    await expect(autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'))).rejects.toThrow('DB connection reset');

    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 9);
  });
});

describe('autoRemediationLoopService.reconcileIfOrphaned', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Default for every test in this block: a successful reconcile now
    // also explicitly clears the lock (prisma.job.updateMany) and reads the
    // job's own output for the orphan-reconcile reason (prisma.job.findUnique)
    // -- individual tests override either when they care about the
    // specific call/value.
    vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
  });

  it('does nothing when the trial is not marked running', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'stopped' }) as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(remediationCycleLockService.getLockStatus).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.updateMany).not.toHaveBeenCalled();
  });

  it('does nothing when the trial has no associated job', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoStatus: 'running', ninjaJobId: null }) as any
    );

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(remediationCycleLockService.getLockStatus).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.updateMany).not.toHaveBeenCalled();
  });

  it('leaves a genuinely still-running loop alone (lock actively held, any source) -- fast-path skips the transaction entirely', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: true, source: 'auto_loop' } as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(remediationCycleLockService.getLockStatus).toHaveBeenCalledWith('job-1');
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.updateMany).not.toHaveBeenCalled();
  });

  it('leaves alone when the lock is held by a different source, e.g. a manual analyze_job action (Codex finding: reconciling here would let a client start a new run that then silently fails to acquire the still-valid lock)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: true, source: 'analyze_job' } as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.updateMany).not.toHaveBeenCalled();
  });

  it("marks an orphaned run 'stopped'/'error' when the row-locked re-check confirms the lock is genuinely free", async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: null }]);
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(mockQueryRaw).toHaveBeenCalled();
    expect(prisma.comparisonTrial.updateMany).toHaveBeenCalledWith({
      where: { id: 'trial-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it("marks an orphaned run 'stopped'/'error' when the row-locked re-check confirms the lock is stale", async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(prisma.comparisonTrial.updateMany).toHaveBeenCalledWith({
      where: { id: 'trial-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('backs off without writing when the row lock reveals a concurrent run acquired it while waiting (CodeRabbit/Codex race finding)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    // By the time we won the FOR UPDATE row lock, a concurrent acquireLock
    // had already landed a fresh (non-stale) timestamp.
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date() }]);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(prisma.comparisonTrial.updateMany).not.toHaveBeenCalled();
  });

  it('logs an orphan_reconciled history event when it actually reconciles a stale run (Operational Reports Group 4)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoStatus: 'running', autoRoundsCompleted: 3 }) as any
    );
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cycleNumber: 4, action: 'orphan_reconciled', source: 'watchdog', status: 'failed' })
    );
  });

  it('does not log an interruption event when the row lock reveals a concurrent run and nothing was actually reconciled', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date() }]);

    await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

    expect(remediationCycleHistoryService.logEvent).not.toHaveBeenCalled();
  });

  // Real gap, found live investigating T2's own crash (2026-11-28): the
  // orphan_reconciled event carried no diagnostic detail at all, so
  // pinning down WHY a run was orphaned needed direct AWS CloudWatch
  // access every time. Also explicitly clears the lock on reconcile --
  // conditioned on remediationCycleLockedAt still matching the value read
  // inside the FOR UPDATE transaction (not unconditional: see the race test
  // below for why an unconditional clear here was a real bug, not just a
  // clarity nicety).
  describe('orphan-reconcile reason + explicit lock clear', () => {
    it('explicitly clears the lock (remediationCycleLockedAt/By -> null), conditioned on the lock still matching what was read, once it actually reconciles', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      const staleLockedAt = new Date(Date.now() - 30 * 60 * 1000);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: staleLockedAt }]);
      mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);

      await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(prisma.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', remediationCycleLockedAt: staleLockedAt },
        data: { remediationCycleLockedAt: null, remediationCycleLockedBy: null },
      });
    });

    it('does not touch the lock when the row-locked re-check finds a concurrent run (nothing reconciled)', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date() }]);

      await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(prisma.job.updateMany).not.toHaveBeenCalled();
    });

    it('sends null in the where clause (IS NULL, not a no-op match) when the lock was never set at all', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: null }]);
      mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);

      await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(prisma.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', remediationCycleLockedAt: null },
        data: { remediationCycleLockedAt: null, remediationCycleLockedBy: null },
      });
    });

    // Real race this guards against (CodeRabbit/Codex finding on the
    // unconditional version): the orphan-reconcile transaction commits
    // (trial marked 'stopped'/'error'), then -- before this explicit clear
    // runs -- a concurrent acquireLock lands for a brand-new cycle, stamping
    // a fresh non-stale lockedAt/lockedBy. An unconditional clear would wipe
    // that new cycle's lock out from under it, letting a third caller
    // acquire the same job concurrently. The conditioned updateMany instead
    // matches 0 rows (the lockedAt it's guarding on no longer matches) and
    // is a silent, non-fatal no-op -- the new cycle's lock survives untouched.
    it('is a harmless no-op when the lock was reclaimed by a fresh cycle between the transaction and this explicit clear', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
      mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);
      // 0 rows matched: by the time this runs, a concurrent acquireLock
      // already reclaimed the job with a fresh lockedAt/counter.
      vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 0 } as any);

      const reconciled = await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(reconciled).toBe(true);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Failed to explicitly clear the lock'));
      // The trial itself is still marked stopped/error and the interruption
      // still gets logged -- both happened inside the transaction, independent
      // of whether this explicit clear found anything left to touch.
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'orphan_reconciled' })
      );
    });

    it('builds a reason naming the lock staleness and the last memory heartbeat (stage/age/RSS/event-loop lag), persisted as the event\'s errorMessage', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
        makeTrial({ autoStatus: 'running', autoRoundsCompleted: 3 }) as any
      );
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      const lockedAt = new Date(Date.now() - 25 * 60 * 1000);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: lockedAt }]);
      mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);
      const heartbeatAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: 'job-1',
        output: { memoryHeartbeat: { stage: 'cycle1_apply_fixes', at: heartbeatAt, rssBytes: 2_327_089_152, eventLoopLagMaxMs: 4500 } },
      } as any);

      await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'orphan_reconciled',
          errorMessage: expect.stringContaining('cycle1_apply_fixes'),
        })
      );
      const call = vi.mocked(remediationCycleHistoryService.logEvent).mock.calls[0][0];
      expect(call.errorMessage).toContain('RSS: 2219MB');
      expect(call.errorMessage).toContain('event-loop lag: 4500ms');
    });

    it('still builds a reason (naming only the lock staleness) when the job has no memory heartbeat recorded at all', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
      mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);

      await autoRemediationLoopService.reconcileIfOrphaned('trial-1');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining('no memory heartbeat recorded') })
      );
    });
  });
});

// Direct, isolated coverage of the driver extracted from startAutoLoop's own
// former body -- every prisma call here should be byte-for-byte the same
// call/data shape startAutoLoop used to make directly against
// comparisonTrial, confirmed independently of the loop's own control flow
// (already covered end-to-end by the startAutoLoop tests above, which all
// pass unchanged with this driver wrapping the same trialId).
describe('ComparisonTrialAutoRemediationDriver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('describe() labels the trial for log lines', () => {
    expect(new ComparisonTrialAutoRemediationDriver('trial-1').describe()).toBe('trial trial-1');
  });

  describe('getConfig', () => {
    it('resolves jobId/tenantId when the trial exists, has a job, and is in auto mode', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1' } as any);

      const config = await new ComparisonTrialAutoRemediationDriver('trial-1').getConfig();

      expect(prisma.comparisonTrial.findUnique).toHaveBeenCalledWith({ where: { id: 'trial-1' } });
      expect(prisma.job.findUnique).toHaveBeenCalledWith({ where: { id: 'job-1' } });
      // Trials never escalate -- always null regardless of the underlying
      // job's own autoEscalateOnStall value (which this mock doesn't even
      // set, to make that explicit).
      expect(config).toEqual({ jobId: 'job-1', tenantId: 'tenant-1', autoEscalateOnStall: null });
    });

    it('returns null when the trial does not exist', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);

      expect(await new ComparisonTrialAutoRemediationDriver('trial-1').getConfig()).toBeNull();
      expect(prisma.job.findUnique).not.toHaveBeenCalled();
    });

    it('returns null when the trial has no associated job', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ ninjaJobId: null }) as any);

      expect(await new ComparisonTrialAutoRemediationDriver('trial-1').getConfig()).toBeNull();
    });

    it('returns null when the trial is not in auto mode', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ mode: 'manual' }) as any);

      expect(await new ComparisonTrialAutoRemediationDriver('trial-1').getConfig()).toBeNull();
      expect(prisma.job.findUnique).not.toHaveBeenCalled();
    });

    it('returns null when the associated job no longer exists', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue(null as any);

      expect(await new ComparisonTrialAutoRemediationDriver('trial-1').getConfig()).toBeNull();
    });
  });

  it('resetForNewRun writes the exact fresh-run reset payload startAutoLoop used to write directly', async () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    await new ComparisonTrialAutoRemediationDriver('trial-1').resetForNewRun(startedAt);

    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: {
        autoStatus: 'running',
        autoStopReason: null,
        autoStopRequested: false,
        autoRoundsCompleted: 0,
        autoCostSpentUsd: 0,
        autoStartedAt: startedAt,
        autoStoppedAt: null,
        autoInterruptedAt: null,
        autoInterruptedStage: null,
        autoApplyStartedAt: null,
        autoResumeCount: 0,
      },
    });
  });

  describe('getRoundState', () => {
    it('returns the per-round control values from the current trial row', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
        makeTrial({ autoStopRequested: true, autoMaxRounds: 5, autoCostLimitUsd: 1.5, autoColorContrastMode: 'apply-to-pdf' }) as any
      );

      const state = await new ComparisonTrialAutoRemediationDriver('trial-1').getRoundState();

      expect(state).toEqual({
        autoStopRequested: true,
        autoMaxRounds: 5,
        autoCostLimitUsd: 1.5,
        autoColorContrastMode: 'apply-to-pdf',
        autoAltTextMode: null,
        autoLinkTextMode: null,
        autoBookmarkMode: null,
        autoStallEscalated: false,
      });
    });

    it('returns null when the trial has disappeared mid-run', async () => {
      vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(null as any);

      expect(await new ComparisonTrialAutoRemediationDriver('trial-1').getRoundState()).toBeNull();
    });

    it('recovers from a transient null read instead of treating it as genuinely gone -- real incident, 2026-11-04, same signature as the 2026-10-17 one above but this time the row reappeared seconds later', async () => {
      let call = 0;
      vi.mocked(prisma.comparisonTrial.findUnique).mockImplementation(() => {
        call++;
        return Promise.resolve(call === 1 ? null : (makeTrial({ autoMaxRounds: 7 }) as any));
      });

      const state = await new ComparisonTrialAutoRemediationDriver('trial-1').getRoundState();

      expect(state).toEqual(expect.objectContaining({ autoMaxRounds: 7 }));
      expect(prisma.comparisonTrial.findUnique).toHaveBeenCalledTimes(2);
    });
  });

  it('recordRoundProgress writes rounds/cost exactly as startAutoLoop used to', async () => {
    await new ComparisonTrialAutoRemediationDriver('trial-1').recordRoundProgress(3, 0.42);

    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoRoundsCompleted: 3, autoCostSpentUsd: 0.42 },
    });
  });

  it('markStopped writes the exact terminal payload startAutoLoop used to write directly', async () => {
    const stoppedAt = new Date('2026-01-01T01:00:00Z');
    await new ComparisonTrialAutoRemediationDriver('trial-1').markStopped('converged', stoppedAt);

    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: stoppedAt },
    });
  });
});

// The production, non-trial path's own orphan-recovery -- a direct
// structural mirror of reconcileIfOrphaned above, targeting
// PdfAutoRemediationRun instead of ComparisonTrial.
describe('autoRemediationLoopService.reconcileIfOrphanedJobRun', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // See reconcileIfOrphaned's own beforeEach above for why these two
    // defaults are needed now.
    vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
  });

  it('does nothing when the run is not marked running', async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'stopped' }) as any);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(remediationCycleLockService.getLockStatus).not.toHaveBeenCalled();
    expect(prisma.pdfAutoRemediationRun.updateMany).not.toHaveBeenCalled();
  });

  it('leaves a genuinely still-running loop alone -- fast-path skips the transaction entirely', async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: true, source: 'auto_loop' } as any);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(remediationCycleLockService.getLockStatus).toHaveBeenCalledWith('job-1');
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(prisma.pdfAutoRemediationRun.updateMany).not.toHaveBeenCalled();
  });

  it("marks an orphaned run 'stopped'/'error' when the row-locked re-check confirms the lock is genuinely free", async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: null }]);
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(mockQueryRaw).toHaveBeenCalled();
    expect(prisma.pdfAutoRemediationRun.updateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it("marks an orphaned run 'stopped'/'error' when the row-locked re-check confirms the lock is stale", async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(prisma.pdfAutoRemediationRun.updateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('backs off without writing when the row lock reveals a concurrent run acquired it while waiting', async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date() }]);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(prisma.pdfAutoRemediationRun.updateMany).not.toHaveBeenCalled();
  });

  it('logs an orphan_reconciled history event when it actually reconciles a stale run (Operational Reports Group 4)', async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(
      makeRun({ autoStatus: 'running', autoRoundsCompleted: 2 }) as any
    );
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 } as any);

    await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cycleNumber: 3, action: 'orphan_reconciled', source: 'watchdog', status: 'failed' })
    );
  });

  // Same conditioned-clear guard as reconcileIfOrphaned's own block above --
  // see that block's comments for the full race this closes.
  describe('explicit lock clear', () => {
    it('clears the lock conditioned on remediationCycleLockedAt still matching what was read inside the transaction', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      const staleLockedAt = new Date(Date.now() - 30 * 60 * 1000);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: staleLockedAt }]);
      mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 } as any);

      await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

      expect(prisma.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', remediationCycleLockedAt: staleLockedAt },
        data: { remediationCycleLockedAt: null, remediationCycleLockedBy: null },
      });
    });

    it('is a harmless no-op when the lock was reclaimed by a fresh cycle between the transaction and this explicit clear', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun({ autoStatus: 'running' }) as any);
      vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
      mockQueryRaw.mockResolvedValue([{ remediationCycleLockedAt: new Date(Date.now() - 30 * 60 * 1000) }]);
      mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 } as any);
      // 0 rows matched: a concurrent acquireLock already reclaimed the job
      // with a fresh lockedAt/counter before this explicit clear ran.
      vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 0 } as any);

      const reconciled = await autoRemediationLoopService.reconcileIfOrphanedJobRun('run-1');

      expect(reconciled).toBe(true);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Failed to explicitly clear the lock'));
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'orphan_reconciled' })
      );
    });
  });
});

// Direct, isolated coverage of the production, non-trial path's driver --
// a structural mirror of ComparisonTrialAutoRemediationDriver's own tests
// above, targeting PdfAutoRemediationRun instead. No `mode` field exists on
// this table (see the driver's own doc comment), so getConfig has one fewer
// branch than the trial driver's.
describe('JobAutoRemediationDriver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('describe() labels the job-run for log lines', () => {
    expect(new JobAutoRemediationDriver('run-1').describe()).toBe('job-run run-1');
  });

  describe('getConfig', () => {
    it('resolves jobId/tenantId when the run exists and has a job', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', autoEscalateOnStall: true } as any);

      const config = await new JobAutoRemediationDriver('run-1').getConfig();

      expect(prisma.pdfAutoRemediationRun.findUnique).toHaveBeenCalledWith({ where: { id: 'run-1' } });
      expect(prisma.job.findUnique).toHaveBeenCalledWith({ where: { id: 'job-1' } });
      expect(config).toEqual({ jobId: 'job-1', tenantId: 'tenant-1', autoEscalateOnStall: true });
    });

    it('returns null when the run does not exist', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);

      expect(await new JobAutoRemediationDriver('run-1').getConfig()).toBeNull();
      expect(prisma.job.findUnique).not.toHaveBeenCalled();
    });

    it('returns null when the associated job no longer exists', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue(null as any);

      expect(await new JobAutoRemediationDriver('run-1').getConfig()).toBeNull();
    });
  });

  it('resetForNewRun writes the exact fresh-run reset payload the trial driver uses, plus clearing autoStallEscalated', async () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    await new JobAutoRemediationDriver('run-1').resetForNewRun(startedAt);

    expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
      where: { id: 'run-1' },
      data: {
        autoStatus: 'running',
        autoStopReason: null,
        autoStopRequested: false,
        autoRoundsCompleted: 0,
        autoCostSpentUsd: 0,
        autoStartedAt: startedAt,
        autoStoppedAt: null,
        autoInterruptedAt: null,
        autoInterruptedStage: null,
        autoApplyStartedAt: null,
        autoResumeCount: 0,
        autoStallEscalated: false,
      },
    });
  });

  it('a fresh run can escalate again after a prior run already escalated once -- real incident, X5.pdf (2026-11-20)', async () => {
    // Prior run already escalated (autoStallEscalated: true persisted on the
    // row) -- without resetForNewRun clearing it, this fresh run's own
    // stall would skip escalation entirely (see resetForNewRun's own doc
    // comment: "one escalation attempt ever for this job" was the bug).
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: true } as any);
    mockLockAcquired();
    let autoStallEscalatedState = true;
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockImplementation(async () =>
      makeRun({ autoStallEscalated: autoStallEscalatedState }) as any
    );
    vi.mocked(prisma.pdfAutoRemediationRun.update).mockImplementation(async (args: any) => {
      if (args.data.autoStallEscalated !== undefined) autoStallEscalatedState = args.data.autoStallEscalated;
      return makeRun({ autoStallEscalated: autoStallEscalatedState }) as any;
    });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0, colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only' } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 1, errors: [] });
    vi.mocked(prisma.aiAnalysis.count)
      .mockResolvedValueOnce(1) // round 1: stalls
      .mockResolvedValueOnce(1) // round 2: stalls again -- escalates, now that resetForNewRun cleared the flag
      .mockResolvedValueOnce(0); // round 3 (post-escalation): converges

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
      where: { id: 'run-1' },
      data: { autoColorContrastMode: 'apply-to-pdf', autoLinkTextMode: 'apply-to-pdf', autoBookmarkMode: 'apply-to-pdf', autoStallEscalated: true },
    });
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
  });

  describe('getRoundState', () => {
    it('returns the per-round control values from the current run row', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(
        makeRun({
          autoStopRequested: true,
          autoMaxRounds: 5,
          autoCostLimitUsd: 1.5,
          autoColorContrastMode: 'apply-to-pdf',
          // Only PdfAutoRemediationRun has this column -- real passthrough,
          // not just the no-column-set default null ComparisonTrial always
          // reports (see that driver's own getRoundState test above).
          autoAltTextMode: 'guidance-only',
          autoLinkTextMode: 'disabled',
          autoBookmarkMode: 'apply-to-pdf',
          autoStallEscalated: true,
        }) as any
      );

      const state = await new JobAutoRemediationDriver('run-1').getRoundState();

      expect(state).toEqual({
        autoStopRequested: true,
        autoMaxRounds: 5,
        autoCostLimitUsd: 1.5,
        autoColorContrastMode: 'apply-to-pdf',
        autoAltTextMode: 'guidance-only',
        autoLinkTextMode: 'disabled',
        autoBookmarkMode: 'apply-to-pdf',
        autoStallEscalated: true,
      });
    });

    it('returns null when the run has disappeared mid-run', async () => {
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(null as any);

      expect(await new JobAutoRemediationDriver('run-1').getRoundState()).toBeNull();
    });

    it('recovers from a transient null read instead of treating it as genuinely gone -- real incident, 2026-11-04 (T4 Run 3): the job-native driver hits the exact same getRoundState() null-read gap the trial-native one does', async () => {
      let call = 0;
      vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockImplementation(() => {
        call++;
        return Promise.resolve(call === 1 ? null : (makeRun({ autoMaxRounds: 7 }) as any));
      });

      const state = await new JobAutoRemediationDriver('run-1').getRoundState();

      expect(state).toEqual(expect.objectContaining({ autoMaxRounds: 7 }));
      expect(prisma.pdfAutoRemediationRun.findUnique).toHaveBeenCalledTimes(2);
    });
  });

  it('recordRoundProgress writes rounds/cost exactly as the trial driver does', async () => {
    await new JobAutoRemediationDriver('run-1').recordRoundProgress(3, 0.42);

    expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
      where: { id: 'run-1' },
      data: { autoRoundsCompleted: 3, autoCostSpentUsd: 0.42 },
    });
  });

  it('markStopped writes the exact terminal payload the trial driver uses', async () => {
    const stoppedAt = new Date('2026-01-01T01:00:00Z');
    await new JobAutoRemediationDriver('run-1').markStopped('converged', stoppedAt);

    expect(prisma.pdfAutoRemediationRun.update).toHaveBeenCalledWith({
      where: { id: 'run-1' },
      data: { autoStatus: 'stopped', autoStopReason: 'converged', autoStopRequested: false, autoStoppedAt: stoppedAt },
    });
  });
});

// 2026-10-14 incident: a worker-service deploy SIGKILLed the task mid-round;
// autoStatus stayed at 'running' for ~11 hours because nothing polled the
// one endpoint that lazily reconciles it. forceStopForShutdown (called from
// the worker's SIGTERM handler) and reconcileAllOrphanedRuns (called from
// the watchdog interval) close that gap -- see their own doc comments in
// auto-remediation-loop.service.ts for the full reasoning.
describe('autoRemediationLoopService.forceStopForShutdown', () => {
  it('force-stops a running trial, unconditionally (no lock-staleness wait)', async () => {
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 });

    await autoRemediationLoopService.forceStopForShutdown('trial', 'trial-1');

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith({
      where: { id: 'trial-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('force-stops a running job-run', async () => {
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 });

    await autoRemediationLoopService.forceStopForShutdown('jobRun', 'run-1');

    expect(mockPdfAutoRemediationRunUpdateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoStatus: 'running' },
      data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });
  });

  it('swallows a DB failure instead of throwing -- non-fatal, self-heals via lock staleness', async () => {
    mockComparisonTrialUpdateMany.mockRejectedValue(new Error('db down'));

    await expect(autoRemediationLoopService.forceStopForShutdown('trial', 'trial-1')).resolves.toBeUndefined();
  });

  it('logs a force_stopped history event for a trial it actually stopped (Operational Reports Group 4)', async () => {
    // This describe block has no beforeEach reset (the existing tests above
    // only ever use toHaveBeenCalledWith, which tolerates leaked call
    // history from earlier tests) -- clear explicitly here since this test
    // and the two below it DO care about call history.
    vi.clearAllMocks();
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoRoundsCompleted: 5 }) as any
    );

    await autoRemediationLoopService.forceStopForShutdown('trial', 'trial-1');

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cycleNumber: 6, action: 'force_stopped', source: 'shutdown', status: 'failed' })
    );
  });

  it('logs a force_stopped history event for a job-run it actually stopped (Operational Reports Group 4)', async () => {
    vi.clearAllMocks();
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 });
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(
      makeRun({ autoRoundsCompleted: 1 }) as any
    );

    await autoRemediationLoopService.forceStopForShutdown('jobRun', 'run-1');

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cycleNumber: 2, action: 'force_stopped', source: 'shutdown', status: 'failed' })
    );
  });

  it('does not log an interruption event when nothing was actually running to stop', async () => {
    vi.clearAllMocks();
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 0 });

    await autoRemediationLoopService.forceStopForShutdown('trial', 'trial-1');

    expect(prisma.comparisonTrial.findUnique).not.toHaveBeenCalled();
    expect(remediationCycleHistoryService.logEvent).not.toHaveBeenCalled();
  });
});

describe('autoRemediationLoopService.reconcileAllOrphanedRuns', () => {
  it('reconciles every trial/job-run currently reporting autoStatus running', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([{ id: 'trial-1' }, { id: 'trial-2' }] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as any);
    const reconcileSpy = vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(undefined);
    const reconcileRunSpy = vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphanedJobRun').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(prisma.comparisonTrial.findMany).toHaveBeenCalledWith({
      where: { autoStatus: 'running' },
      select: { id: true, ninjaJobId: true, autoStopRequested: true },
    });
    expect(prisma.pdfAutoRemediationRun.findMany).toHaveBeenCalledWith({
      where: { autoStatus: 'running' },
      select: { id: true, jobId: true, autoStopRequested: true },
    });
    expect(reconcileSpy).toHaveBeenCalledWith('trial-1');
    expect(reconcileSpy).toHaveBeenCalledWith('trial-2');
    expect(reconcileRunSpy).toHaveBeenCalledWith('run-1');

    reconcileSpy.mockRestore();
    reconcileRunSpy.mockRestore();
  });

  it('does not throw when an individual reconcile call fails', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([{ id: 'trial-1' }] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    const reconcileSpy = vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockRejectedValue(new Error('boom'));

    await expect(autoRemediationLoopService.reconcileAllOrphanedRuns()).resolves.toBeUndefined();

    reconcileSpy.mockRestore();
  });
});

// Real incident, 2026-10-29: a job's postRemediationStatus was stuck at
// 'pending' -- the process that applied its fixes died between the
// (synchronous) PDF save and the re-audit that was meant to follow it --
// leaving its audit report stale relative to a newer file already on
// storage. See reconcileStalePostRemediation's own doc comment for the
// full shape.
describe('autoRemediationLoopService.reconcileStalePostRemediation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function mockStuckJob(outputOverrides: Record<string, unknown> = {}) {
    vi.mocked(prisma.job.findMany).mockResolvedValue([{ id: 'job-1' }] as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: {
        postRemediationStatus: 'pending',
        fileName: 'doc.pdf',
        remediatedFileUrl: 's3://remediated/doc.pdf',
        ...outputOverrides,
      },
    } as any);
  }

  it('does nothing when no job has a stuck pending status', async () => {
    vi.mocked(prisma.job.findMany).mockResolvedValue([] as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
  });

  it('queries only jobs with a free-or-stale remediation-cycle lock, same threshold as reconcileIfOrphaned', async () => {
    vi.mocked(prisma.job.findMany).mockResolvedValue([] as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(prisma.job.findMany).toHaveBeenCalledWith({
      where: {
        output: { path: ['postRemediationStatus'], equals: 'pending' },
        OR: [
          { remediationCycleLockedAt: null },
          { remediationCycleLockedAt: { lt: expect.any(Date) } },
        ],
      },
      select: { id: true },
    });
  });

  it('skips a job when a legitimate cycle wins the lock first, without touching its data', async () => {
    mockStuckJob();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: false } as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).not.toHaveBeenCalled();
  });

  it('skips and releases the lock when the re-check under the lock finds the status already resolved', async () => {
    vi.mocked(prisma.job.findMany).mockResolvedValue([{ id: 'job-1' }] as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: { postRemediationStatus: 'complete' },
    } as any);
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });

  it('skips and releases the lock when the job has no recorded remediated file to re-audit', async () => {
    mockStuckJob({ fileName: undefined, remediatedFileUrl: undefined });
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(fileStorageService.getRemediatedFile).not.toHaveBeenCalled();
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });

  it('skips and releases the lock when the remediated file is missing from storage', async () => {
    mockStuckJob();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(null);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });

  it('re-audits the current file and marks postRemediationStatus complete on success', async () => {
    mockStuckJob();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: true,
      jobId: 'job-1',
      originalAuditId: 'job-1',
      reauditId: 'job-1-reaudit',
      fileName: 'doc.pdf',
      comparison: { resolved: [], remaining: [], regressions: [] },
      metrics: { totalOriginal: 0, totalNew: 0, resolvedCount: 3, remainingCount: 1, regressionCount: 0, resolutionRate: 75 },
      reauditReport: { issues: [{ id: 'issue-1' }] } as any,
      parseMs: 800,
      timingByValidatorLaneMs: { 'Structure & Tags': 200, 'Color Contrast': 3000 },
    } as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(pdfReauditService.reauditAndCompare).toHaveBeenCalledWith('job-1', Buffer.from('pdf'), 'doc.pdf');
    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: {
        output: expect.objectContaining({
          auditReport: { issues: [{ id: 'issue-1' }] },
          postRemediationStatus: 'complete',
          postRemediationAudit: expect.objectContaining({ resolved: 3, remaining: 1, regressions: 0, resolutionRate: 75 }),
        }),
      },
    });
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1', cycleNumber: 5, action: 'reaudit', source: 'watchdog', status: 'completed', triggeredBy: 'watchdog',
        longestBlock: { name: 'Color Contrast', durationMs: 3000 },
        maxEventLoopLagMs: expect.any(Number),
      })
    );
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });

  it('marks postRemediationStatus failed when the re-audit itself reports failure, without throwing', async () => {
    mockStuckJob();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue({
      success: false,
      jobId: 'job-1',
      originalAuditId: 'job-1',
      reauditId: '',
      fileName: 'doc.pdf',
      comparison: { resolved: [], remaining: [], regressions: [] },
      metrics: { totalOriginal: 0, totalNew: 0, resolvedCount: 0, remainingCount: 0, regressionCount: 0, resolutionRate: 0 },
      error: 'audit failed',
    } as any);

    await autoRemediationLoopService.reconcileStalePostRemediation();

    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { output: expect.objectContaining({ postRemediationStatus: 'failed' }) },
    });
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'audit failed' })
    );
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });

  it('still releases the lock when reauditAndCompare itself throws', async () => {
    mockStuckJob();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 5 } as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfReauditService.reauditAndCompare).mockRejectedValue(new Error('storage unavailable'));

    await expect(autoRemediationLoopService.reconcileStalePostRemediation()).resolves.toBeUndefined();

    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 5);
  });
});

// Auto-resume after a genuinely reconciled crash (Operational Reports-
// adjacent reliability work, 2026-10-26 X4 incident: a worker task died
// mid-reaudit, reconcileIfOrphaned correctly marked the round stopped/error,
// but nothing ever resumed it -- it sat for 9+ hours until someone noticed
// by hand). maybeAutoResume is private, so every test here drives it through
// reconcileAllOrphanedRuns, its only caller, with reconcileIfOrphaned/
// reconcileIfOrphanedJobRun stubbed to simulate "just found a genuine
// orphan" (returns true) vs. "nothing to do" (returns false).
describe('autoRemediationLoopService.maybeAutoResume (via reconcileAllOrphanedRuns)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('auto-resumes a trial after a genuine crash-recovery, under every cap', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoRoundsCompleted: 2, autoCostSpentUsd: 0.5 }) as any
    );
    vi.mocked(remediationCycleHistoryService.listForJob).mockResolvedValue([] as any);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).toHaveBeenCalledWith(new ComparisonTrialAutoRemediationDriver('trial-1'));
  });

  it('auto-resumes a job-run after a genuine crash-recovery, under every cap', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([
      { id: 'run-1', jobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphanedJobRun').mockResolvedValue(true);
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(
      makeRun({ autoRoundsCompleted: 2, autoCostSpentUsd: 0.5 }) as any
    );
    vi.mocked(remediationCycleHistoryService.listForJob).mockResolvedValue([] as any);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).toHaveBeenCalledWith(new JobAutoRemediationDriver('run-1'));
  });

  it('does not auto-resume when reconcile found nothing to do (not a genuine orphan)', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(false);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.findUnique).not.toHaveBeenCalled();
  });

  it('does not auto-resume when a stop was requested before the crash was reconciled', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: true },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.findUnique).not.toHaveBeenCalled();
  });

  it('does not auto-resume when the round limit was already reached', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoMaxRounds: 10, autoRoundsCompleted: 10, autoCostSpentUsd: 0.5 }) as any
    );
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('does not auto-resume when the cost limit was already reached', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoCostLimitUsd: 2.0, autoCostSpentUsd: 2.0 }) as any
    );
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('does not auto-resume once the crash-recovery cap is exceeded, leaving it for manual review', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoRoundsCompleted: 2, autoCostSpentUsd: 0.5 }) as any
    );
    // 3 crash-recoveries already logged within the lookback window -- over
    // the MAX_AUTO_CRASH_RESUMES (2) cap.
    const now = Date.now();
    vi.mocked(remediationCycleHistoryService.listForJob).mockResolvedValue([
      { action: 'orphan_reconciled', startedAt: new Date(now - 1000) },
      { action: 'orphan_reconciled', startedAt: new Date(now - 2000) },
      { action: 'orphan_reconciled', startedAt: new Date(now - 3000) },
      { action: 'reaudit', startedAt: new Date(now - 4000) }, // unrelated action, must not count
    ] as any);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('ignores crash-recoveries outside the lookback window when checking the cap', async () => {
    vi.mocked(prisma.comparisonTrial.findMany).mockResolvedValue([
      { id: 'trial-1', ninjaJobId: 'job-1', autoStopRequested: false },
    ] as any);
    vi.mocked(prisma.pdfAutoRemediationRun.findMany).mockResolvedValue([] as any);
    vi.spyOn(autoRemediationLoopService, 'reconcileIfOrphaned').mockResolvedValue(true);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(
      makeTrial({ autoRoundsCompleted: 2, autoCostSpentUsd: 0.5 }) as any
    );
    const now = Date.now();
    vi.mocked(remediationCycleHistoryService.listForJob).mockResolvedValue([
      // 3 old crashes, well outside the 1-hour lookback -- must not count
      // toward the cap.
      { action: 'orphan_reconciled', startedAt: new Date(now - 5 * 60 * 60 * 1000) },
      { action: 'orphan_reconciled', startedAt: new Date(now - 6 * 60 * 60 * 1000) },
      { action: 'orphan_reconciled', startedAt: new Date(now - 7 * 60 * 60 * 1000) },
    ] as any);
    const startSpy = vi.spyOn(autoRemediationLoopService, 'startAutoLoop').mockResolvedValue(undefined);

    await autoRemediationLoopService.reconcileAllOrphanedRuns();

    expect(startSpy).toHaveBeenCalledWith(new ComparisonTrialAutoRemediationDriver('trial-1'));
  });
});

// QC Theme E, item 7 (#927): an alt-text suggestion for an image that is
// already inside tagged content is skipped by applyApprovedSuggestions and
// left terminal 'not-applicable'. Auto Mode must treat a job whose only
// remaining rows are like that exactly as a job with nothing left. The
// actionable-work count runs against an in-memory row store that honours
// the loop's real `where` (status in pending/approved, applyMode,
// suggestionType not ALWAYS_MANUAL, appliedButUnresolved not true), so the
// test exercises the actual query rather than a canned number.
describe('autoRemediationLoopService.startAutoLoop -- not-applicable rows (QC Theme E item 7)', () => {
  type Row = { status: string; applyMode: string; suggestionType: string; appliedButUnresolved?: boolean };

  const matches = (row: Row, where: Record<string, any>): boolean =>
    Object.entries(where).every(([k, cond]) => {
      if (k === 'jobId') return true;
      const v = (row as any)[k];
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(v);
      if (cond && typeof cond === 'object' && 'notIn' in cond) return !cond.notIn.includes(v);
      if (cond && typeof cond === 'object' && 'not' in cond) return v !== cond.not;
      return v === cond;
    });

  const runWith = async (rows: Row[], overrides: Record<string, unknown> = {}) => {
    vi.resetAllMocks();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoColorContrastMode: 'apply-to-pdf', ...overrides }) as any);
    mockLockAcquired(7);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {}, autoEscalateOnStall: null } as any);
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: rows.length, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockImplementation((async (args: { where: Record<string, any> }) =>
      rows.filter(r => matches(r, args.where)).length) as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 0 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({ applied: 0, failed: 0, errors: [] } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    const stopCall = vi.mocked(prisma.comparisonTrial.update).mock.calls
      .map(([arg]) => arg as any)
      .find(arg => arg.data?.autoStatus === 'stopped');
    return {
      stopReason: stopCall?.data.autoStopReason,
      analyzeCalls: vi.mocked(aiAnalysisService.analyzeJob).mock.calls.length,
      applyCalls: vi.mocked(aiAnalysisService.applyApprovedSuggestions).mock.calls.length,
      reauditCalls: vi.mocked(pdfReauditService.reauditAndCompare).mock.calls.length,
      trialUpdates: vi.mocked(prisma.comparisonTrial.update).mock.calls.length,
    };
  };

  const notApplicable = (suggestionType: string): Row => ({ status: 'not-applicable', applyMode: 'apply-to-pdf', suggestionType });

  it('a job whose only remaining rows are not-applicable stops exactly like a job with nothing left (converged, round 1, nothing applied)', async () => {
    const empty = await runWith([]);
    const onlySkipped = await runWith([notApplicable('alt-text'), notApplicable('alt-text-improvement'), notApplicable('alt-text')]);

    expect(empty).toEqual({ stopReason: 'converged', analyzeCalls: 1, applyCalls: 0, reauditCalls: 0, trialUpdates: 2 });
    expect(onlySkipped).toEqual(empty);
  });

  it('not-applicable rows next to applied/failed/rejected ones still leave nothing outstanding', async () => {
    const result = await runWith([
      notApplicable('alt-text'),
      { status: 'applied', applyMode: 'apply-to-pdf', suggestionType: 'alt-text' },
      { status: 'failed', applyMode: 'apply-to-pdf', suggestionType: 'heading-fix' },
      { status: 'rejected', applyMode: 'apply-to-pdf', suggestionType: 'alt-text' },
    ]);
    expect(result.stopReason).toBe('converged');
    expect(result.applyCalls).toBe(0);
  });

  it('control: the same row left "approved" WOULD count as outstanding work -- which is why it is made terminal', async () => {
    const result = await runWith([{ status: 'approved', applyMode: 'apply-to-pdf', suggestionType: 'alt-text' }], { autoMaxRounds: 1 });
    expect(result.applyCalls).toBe(1);
    expect(result.stopReason).not.toBe('converged');
  });
});


// ─── [drain] Safe points on a graceful worker shutdown (PR 3) ───────────────
// The real drain module (workers/drain.ts): beginDrain() is what SIGTERM calls.
import { beginDrain, resetDrainForTests } from '../../../../src/workers/drain';

describe('Auto Mode safe points on worker drain', () => {
  const never = <T,>() => new Promise<T>(() => undefined);

  beforeEach(() => {
    vi.resetAllMocks();
    resetDrainForTests();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 });
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 });
    mockLockAcquired(7);
    mockJobFound();
  });

  afterEach(() => resetDrainForTests());

  function interruptedWrite(stage: string, extra: Record<string, unknown> = {}) {
    return {
      where: { id: 'trial-1', autoStatus: 'running' },
      data: {
        autoStatus: 'interrupted',
        autoInterruptedAt: expect.any(Date),
        autoInterruptedStage: stage,
        autoApplyStartedAt: null,
        autoRoundsCompleted: 0,
        autoCostSpentUsd: 0,
        ...extra,
      },
    };
  }

  function expectInterruptedNotStopped() {
    expect(prisma.comparisonTrial.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped' }) }),
    );
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'force_stopped', source: 'shutdown' }),
    );
    expect(remediationCycleHistoryService.logEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto_loop_summary' }),
    );
    expect(notificationService.createNotification).not.toHaveBeenCalled();
  }

  it('before a round: a drain already under way stops the run before any work, as ONE interrupted write', async () => {
    beginDrain();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('before_round'));
    expectInterruptedNotStopped();
  });

  it('during the AI analysis: abandons it and stops at ai_analysis', async () => {
    vi.mocked(aiAnalysisService.analyzeJob).mockImplementation(() => never());
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(aiAnalysisService.analyzeJob).toHaveBeenCalled());

    beginDrain();
    await run;

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('ai_analysis'));
    expect(aiAnalysisService.applyApprovedSuggestions).not.toHaveBeenCalled();
    expectInterruptedNotStopped();
  });

  it('before apply: stops after auto-approve, before applyApprovedSuggestions', async () => {
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(3);
    vi.mocked(prisma.aiAnalysis.updateMany).mockImplementation((async () => { beginDrain(); return { count: 3 }; }) as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.applyApprovedSuggestions).not.toHaveBeenCalled();
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('before_apply'));
    expectInterruptedNotStopped();
  });

  it('after the save: the apply is never abandoned; the run stops with the save committed and records when apply started', async () => {
    mockProductiveRound(3);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockReset().mockImplementation(async () => {
      beginDrain(); // SIGTERM arrives mid-apply
      return { applied: 3, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' };
    });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.applyApprovedSuggestions).toHaveBeenCalledTimes(1);
    expect(pdfReauditService.reauditAndCompare).not.toHaveBeenCalled();
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('after_save', { autoApplyStartedAt: expect.any(Date) }));
    expectInterruptedNotStopped();
  });

  it('during the re-audit: abandons it, leaves postRemediationStatus pending (not failed), and a later rejection of the abandoned re-audit is swallowed', async () => {
    mockProductiveRound(3);
    let rejectReaudit: (e: Error) => void = () => undefined;
    vi.mocked(pdfReauditService.reauditAndCompare).mockReset().mockImplementation(
      () => new Promise((_, reject) => { rejectReaudit = reject; }),
    );
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(pdfReauditService.reauditAndCompare).toHaveBeenCalled());

    beginDrain();
    await run;
    rejectReaudit(new Error('Redis connection closed')); // the dying process tears down under it
    await new Promise((r) => setTimeout(r, 0));

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('reaudit', { autoApplyStartedAt: expect.any(Date) }));
    expect(prisma.job.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { output: expect.objectContaining({ postRemediationStatus: 'failed' }) } }),
    );
    expectInterruptedNotStopped();
  });

  it('keeps completed rounds and cost on the interrupted row', async () => {
    mockProductiveRound(3, 0.25);
    // Round 2's analysis is under way when the drain starts.
    vi.mocked(aiAnalysisService.analyzeJob)
      .mockResolvedValueOnce({ analyzed: 1, skipped: 0 } as any)
      .mockImplementationOnce(() => never());
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2));

    beginDrain();
    await run;

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(
      interruptedWrite('ai_analysis', { autoRoundsCompleted: 1, autoCostSpentUsd: 0.25 }),
    );
  });

  // The budget is the cost guard: an interrupted round's AI analysis was
  // really paid for even though the round never completed.
  function mockAnalysisSpend(costUsd: { gemini: number; claude: number }) {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      tenantId: 'tenant-1',
      output: { aiAnalysisStats: { gemini: { estimatedCostUsd: costUsd.gemini }, claude: { estimatedCostUsd: costUsd.claude } } },
    } as any);
  }

  it("bills the interrupted round's finished analysis: interrupted before apply, its actual spend is on the interrupted row", async () => {
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    mockAnalysisSpend({ gemini: 0.25, claude: 0.125 });
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(3);
    vi.mocked(prisma.aiAnalysis.updateMany).mockImplementation((async () => { beginDrain(); return { count: 3 }; }) as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('before_apply', { autoCostSpentUsd: 0.375 }));
  });

  it('bills a completed round once and the interrupted round on top (no double count)', async () => {
    mockProductiveRound(3, 0.25);
    // Round 2: analysis finishes ($0.5), then the drain starts before apply.
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValueOnce(3);
    vi.mocked(prisma.aiAnalysis.updateMany).mockImplementationOnce((async () => {
      beginDrain();
      return { count: 3 };
    }) as any);
    vi.mocked(aiAnalysisService.analyzeJob)
      .mockResolvedValueOnce({ analyzed: 1, skipped: 0 } as any)
      .mockImplementationOnce((async () => { mockAnalysisSpend({ gemini: 0.5, claude: 0 }); return { analyzed: 1, skipped: 0 }; }) as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(
      interruptedWrite('before_apply', { autoRoundsCompleted: 1, autoCostSpentUsd: 0.75 }),
    );
  });

  it('an analysis abandoned at ai_analysis that finishes later adds its actual spend to THAT interruption (atomic increment)', async () => {
    let finishAnalysis: (v: unknown) => void = () => undefined;
    vi.mocked(aiAnalysisService.analyzeJob).mockImplementation(() => new Promise((resolve) => { finishAnalysis = resolve; }) as any);
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(aiAnalysisService.analyzeJob).toHaveBeenCalled());

    beginDrain();
    await run;
    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('ai_analysis'));
    const interruptedAt = mockComparisonTrialUpdateMany.mock.calls[0][0].data.autoInterruptedAt;

    // The dying process's abandoned analysis completes and writes its stats.
    mockAnalysisSpend({ gemini: 0.5, claude: 0.25 });
    finishAnalysis({ analyzed: 1, skipped: 0 });

    await vi.waitFor(() => expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith({
      where: { id: 'trial-1', autoStatus: 'interrupted', autoInterruptedAt: interruptedAt },
      data: { autoCostSpentUsd: { increment: 0.75 } },
    }));
  });

  it('an abandoned analysis that fails afterwards adds nothing', async () => {
    let failAnalysis: (e: Error) => void = () => undefined;
    vi.mocked(aiAnalysisService.analyzeJob).mockImplementation(() => new Promise((_, reject) => { failAnalysis = reject; }) as any);
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(aiAnalysisService.analyzeJob).toHaveBeenCalled());

    beginDrain();
    await run;
    failAnalysis(new Error('Redis connection closed'));
    await new Promise((r) => setTimeout(r, 10));

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('job-native driver: the late spend goes to PdfAutoRemediationRun with the same guard', async () => {
    mockPdfAutoRemediationRunUpdateMany.mockResolvedValue({ count: 1 });
    const at = new Date('2026-12-03T10:00:00Z');
    await expect(new JobAutoRemediationDriver('run-1').addAbandonedAnalysisSpend(0.2, at)).resolves.toBe(true);
    expect(mockPdfAutoRemediationRunUpdateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoStatus: 'interrupted', autoInterruptedAt: at },
      data: { autoCostSpentUsd: { increment: 0.2 } },
    });
  });

  it('job-native runs write the same interruption to PdfAutoRemediationRun', async () => {
    vi.mocked(prisma.pdfAutoRemediationRun.findUnique).mockResolvedValue(makeRun() as any);
    beginDrain();

    await autoRemediationLoopService.startAutoLoop(new JobAutoRemediationDriver('run-1'));

    expect(mockPdfAutoRemediationRunUpdateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoStatus: 'running' },
      data: expect.objectContaining({ autoStatus: 'interrupted', autoInterruptedStage: 'before_round' }),
    });
    expect(prisma.pdfAutoRemediationRun.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped' }) }),
    );
  });

  describe('interruptLocalRunsForShutdown', () => {
    it('returns at once when this process runs no Auto Mode run', async () => {
      await expect(autoRemediationLoopService.interruptLocalRunsForShutdown(60_000)).resolves.toBeUndefined();
      expect(mockComparisonTrialUpdateMany).not.toHaveBeenCalled();
    });

    it('waits for a run to reach its safe point, then returns well inside the budget', async () => {
      mockProductiveRound(3);
      vi.mocked(pdfReauditService.reauditAndCompare).mockReset().mockImplementation(() => never());
      const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
      await vi.waitFor(() => expect(pdfReauditService.reauditAndCompare).toHaveBeenCalled());

      beginDrain();
      const started = Date.now();
      await autoRemediationLoopService.interruptLocalRunsForShutdown(60_000);
      await run;

      expect(Date.now() - started).toBeLessThan(5_000);
      expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(1);
      expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('reaudit', { autoApplyStartedAt: expect.any(Date) }));
    });

    it('budget runs out mid-apply: persists apply_fixes with autoApplyStartedAt, stops the lock heartbeat and releases the lock', async () => {
      mockProductiveRound(3);
      let finishApply: () => void = () => undefined;
      vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockReset().mockImplementation(
        () => new Promise((resolve) => {
          finishApply = () => resolve({ applied: 3, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf' });
        }),
      );
      const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
      await vi.waitFor(() => expect(aiAnalysisService.applyApprovedSuggestions).toHaveBeenCalled());

      beginDrain();
      await autoRemediationLoopService.interruptLocalRunsForShutdown(20);

      expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith(interruptedWrite('apply_fixes', { autoApplyStartedAt: expect.any(Date) }));
      expect(remediationCycleLockService.stopHeartbeat).toHaveBeenCalledWith('heartbeat');
      expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);

      // If the apply still finishes before the process exits, the run stops at
      // the next safe point and does not overwrite 'interrupted' with a stop.
      finishApply();
      await run;
      expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(1);
      expectInterruptedNotStopped();
    });
  });
});

// ─── [resume] startAutoLoop continuing an interrupted run (PR 4) ────────────
// The claim, cap and first-step logic live in auto-mode-resume.service.ts
// (own test file); these pin the loop-side hooks with a stub AutoLoopResume.
describe('startAutoLoop resuming an interrupted run', () => {
  const never = <T,>() => new Promise<T>(() => undefined);

  function makeResume(overrides: Partial<AutoLoopResume> = {}): AutoLoopResume {
    return {
      stage: 'before_round',
      applyStartedAt: null,
      roundsCompleted: 4,
      costSpentUsd: 0.5,
      notStarted: vi.fn().mockResolvedValue(undefined),
      confirmClaim: vi.fn().mockResolvedValue(true),
      firstStep: vi.fn().mockResolvedValue(null),
      clearInterruptFields: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    resetDrainForTests();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial() as any);
    mockComparisonTrialUpdateMany.mockResolvedValue({ count: 1 });
    mockLockAcquired(7);
    mockJobFound();
  });

  afterEach(() => resetDrainForTests());

  function expectNoFreshReset() {
    expect(prisma.comparisonTrial.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoRoundsCompleted: 0, autoResumeCount: 0 }) }),
    );
  }

  it('keeps the counters (no fresh-run reset), runs the first step, clears the interrupt fields, then the next round', async () => {
    const resume = makeResume();
    mockProductiveRound(3, 0.25);
    mockEmptyRound();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expectNoFreshReset();
    expect(resume.firstStep).toHaveBeenCalledWith('job-1', 7);
    expect(resume.clearInterruptFields).toHaveBeenCalledTimes(1);
    // Round 5 (not round 1): 4 carried over + this one; cost continues from $0.50.
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoRoundsCompleted: 5, autoCostSpentUsd: 0.75 },
    });
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'converged' }) }),
    );
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
  });

  it('a first step that finishes the interrupted round counts it; the round cap still holds (no extra round)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10 }) as any);
    const resume = makeResume({
      stage: 'reaudit',
      roundsCompleted: 9,
      firstStep: vi.fn().mockResolvedValue({ resolvedCount: 2, regressionCount: 0 }),
    });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    // The round's spend was billed at the interruption: not added again.
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoRoundsCompleted: 10, autoCostSpentUsd: 0.5 },
    });
    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'round_limit' }) }),
    );
  });

  it('the cost limit still holds across a resume', async () => {
    const resume = makeResume({ costSpentUsd: 2.0 }); // limit is $2.00

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'budget_limit' }) }),
    );
  });

  it("interrupted at ai_analysis with $X spent: the resumed run's spend includes $X and the budget stop triggers on it", async () => {
    // Run 1: one completed round ($1.25), then round 2's analysis is under
    // way when the drain starts; it finishes in the dying process ($0.75).
    mockProductiveRound(3, 1.25);
    let finishAnalysis: (v: unknown) => void = () => undefined;
    vi.mocked(aiAnalysisService.analyzeJob)
      .mockResolvedValueOnce({ analyzed: 1, skipped: 0 } as any)
      .mockImplementationOnce(() => new Promise((resolve) => { finishAnalysis = resolve; }) as any);
    const run = autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));
    await vi.waitFor(() => expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2));
    beginDrain();
    await run;
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1', tenantId: 'tenant-1', output: { aiAnalysisStats: { gemini: { estimatedCostUsd: 0.75 } } },
    } as any);
    finishAnalysis({ analyzed: 1, skipped: 0 });
    await vi.waitFor(() => expect(mockComparisonTrialUpdateMany).toHaveBeenCalledTimes(2));

    // What the row holds: the interrupt write's spend plus the late increment.
    const [interruptCall, incrementCall] = mockComparisonTrialUpdateMany.mock.calls.map((c) => c[0]);
    expect(interruptCall.data).toMatchObject({ autoStatus: 'interrupted', autoInterruptedStage: 'ai_analysis', autoCostSpentUsd: 1.25 });
    expect(incrementCall.data).toEqual({ autoCostSpentUsd: { increment: 0.75 } });
    const rowSpend = interruptCall.data.autoCostSpentUsd + incrementCall.data.autoCostSpentUsd.increment;
    expect(rowSpend).toBe(2.0);

    // Run 2: the resume, with the limit at $2.00, stops on budget before any new analysis.
    resetDrainForTests();
    vi.mocked(aiAnalysisService.analyzeJob).mockReset();
    vi.mocked(prisma.comparisonTrial.update).mockClear();
    const resume = makeResume({ stage: 'ai_analysis', roundsCompleted: 1, costSpentUsd: rowSpend });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(aiAnalysisService.analyzeJob).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'budget_limit' }) }),
    );
  });

  it('lock busy: undoes the claim via notStarted, touches nothing else', async () => {
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: false } as any);
    const resume = makeResume();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(resume.notStarted).toHaveBeenCalledWith('lock_busy');
    expect(resume.firstStep).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
  });

  it('claim overtaken before the lock: releases the lock and does not run', async () => {
    const resume = makeResume({ confirmClaim: vi.fn().mockResolvedValue(false) });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
    expect(remediationCycleLockService.startHeartbeat).not.toHaveBeenCalled();
    expect(resume.firstStep).not.toHaveBeenCalled();
    expect(prisma.comparisonTrial.update).not.toHaveBeenCalled();
  });

  it('no longer eligible (getConfig null): notStarted(not_eligible)', async () => {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ mode: 'manual' }) as any);
    const resume = makeResume();

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(resume.notStarted).toHaveBeenCalledWith('not_eligible');
    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
  });

  it('a drain during the first step re-interrupts at the ORIGINAL stage, keeping the interrupt fields for the next resume', async () => {
    const applyStartedAt = new Date('2026-12-03T10:00:00Z');
    const resume = makeResume({
      stage: 'reaudit',
      applyStartedAt,
      firstStep: vi.fn().mockImplementation(() => { beginDrain(); return never(); }),
    });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(mockComparisonTrialUpdateMany).toHaveBeenCalledWith({
      where: { id: 'trial-1', autoStatus: 'running' },
      data: expect.objectContaining({
        autoStatus: 'interrupted',
        autoInterruptedStage: 'reaudit',
        autoApplyStartedAt: applyStartedAt,
        autoRoundsCompleted: 4,
        autoCostSpentUsd: 0.5,
      }),
    });
    expect(resume.clearInterruptFields).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
  });

  it('a first step that throws (e.g. a failed re-audit) stops the run with error', async () => {
    const resume = makeResume({ stage: 'after_save', firstStep: vi.fn().mockRejectedValue(new Error('Re-audit failed')) });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'), resume);

    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ autoStatus: 'stopped', autoStopReason: 'error' }) }),
    );
    expect(resume.clearInterruptFields).not.toHaveBeenCalled();
  });
});

/**
 * A round whose fixes create Figures with no alt text: their drafts only
 * come from the next round's analysis, so a stall stop right after that
 * round left them undrafted. One more round runs instead, within the round
 * limit, once per Figure (keyed by page and box) per run.
 */
describe('extra round for Figures a stalled round created without alt text', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ autoEscalateOnStallDefault: false } as any);
  });

  function figureNoAlt(id: string, x = 100, page = 3) {
    return {
      id, code: 'MATTERHORN-13-001', severity: 'critical', message: 'Figure has no alternative text',
      category: 'alt-text', pageNumber: page, element: id,
      boundingBox: { x, y: 200, width: 120, height: 80, pageWidth: 600, pageHeight: 800 },
    };
  }

  /** A re-audit with no net progress; `newly` are this round's newly revealed issues, `remaining` its remaining ones. */
  function stalledReaudit(newly: unknown[] = [], remaining: unknown[] = []) {
    return {
      success: true, jobId: 'job-1', originalAuditId: 'job-1', reauditId: 'job-1-reaudit', fileName: 'doc.pdf',
      comparison: { resolved: [], remaining, regressions: newly, trueRegressions: [], newlyRevealed: newly },
      metrics: {
        totalOriginal: 948, totalNew: 948 + newly.length, resolvedCount: 0, remainingCount: 948,
        regressionCount: newly.length, trueRegressionCount: 0, newlyRevealedCount: newly.length, resolutionRate: 0,
      },
      reauditReport: { issues: [] } as any,
    } as any;
  }

  function mockRounds(maxRounds: number, reaudits: unknown[]) {
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: maxRounds }) as any);
    mockLockAcquired();
    vi.mocked(aiAnalysisService.analyzeJob).mockResolvedValue({ analyzed: 1, skipped: 0 } as any);
    vi.mocked(prisma.aiAnalysis.count).mockResolvedValue(948);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 948 } as any);
    vi.mocked(aiAnalysisService.applyApprovedSuggestions).mockResolvedValue({
      applied: 2, failed: 0, errors: [], modifiedBuffer: Buffer.from('pdf'), fileName: 'doc.pdf',
    });
    for (const r of reaudits) vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValueOnce(r as any);
    vi.mocked(pdfReauditService.reauditAndCompare).mockResolvedValue(stalledReaudit());
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', tenantId: 'tenant-1', output: {} } as any);
  }

  const extraRoundEvents = () =>
    vi.mocked(remediationCycleHistoryService.logEvent).mock.calls.filter(([e]) => e.action === 'extra_round_new_figures');
  const leftWithoutAltEvents = () =>
    vi.mocked(remediationCycleHistoryService.logEvent).mock.calls.filter(([e]) => e.action === 'figures_left_without_alt');
  const summaryMessage = () =>
    vi.mocked(remediationCycleHistoryService.logEvent).mock.calls.find(([e]) => e.action === 'auto_loop_summary')?.[0].errorMessage;

  /** A re-audit with real net progress (so no stall); `newly` are this round's newly revealed issues. */
  function progressReaudit(newly: unknown[] = []) {
    const r = stalledReaudit(newly);
    return {
      ...r,
      metrics: { ...r.metrics, totalNew: 848 + newly.length, resolvedCount: 100, remainingCount: 848, resolutionRate: 10.5 },
    };
  }

  const stoppedWith = (reason: string) =>
    expect(prisma.comparisonTrial.update).toHaveBeenCalledWith({
      where: { id: 'trial-1' },
      data: { autoStatus: 'stopped', autoStopReason: reason, autoStopRequested: false, autoStoppedAt: expect.any(Date) },
    });

  it('runs one more drafting round when the stalling round created a Figure with no alt text, and records why', async () => {
    mockRounds(10, [stalledReaudit(), stalledReaudit([figureNoAlt('figure-new')])]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Round 2 stalls (the stall limit) but created a Figure: round 3 runs, stalls with nothing new, and stops.
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    const events = extraRoundEvents();
    expect(events).toHaveLength(1);
    expect(events[0][0]).toMatchObject({
      source: 'auto_loop',
      status: 'completed',
      newlyRevealedByCode: { 'MATTERHORN-13-001': 1 },
    });
    expect(events[0][0].errorMessage).toMatch(/^1 Figure\(s\) created by round 2 have no alt text; one more drafting round .*figure-new/);
    stoppedWith('stalled');
  });

  it('does not count a Figure already there at the round start (declined or held), which the re-audit reports as remaining', async () => {
    mockRounds(10, [stalledReaudit(), stalledReaudit([figureNoAlt('figure-new')], [figureNoAlt('figure-held', 300)])]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Only the new Figure earns the extra round; the held one is not in its count or list.
    const events = extraRoundEvents();
    expect(events).toHaveLength(1);
    expect(events[0][0].errorMessage).toMatch(/^1 Figure\(s\) created by round 2/);
    expect(events[0][0].errorMessage).not.toMatch(/figure-held/);
    stoppedWith('stalled');
  });

  it('runs no extra round for a Figure that is still there after its extra round (its draft was declined or held)', async () => {
    mockRounds(10, [
      stalledReaudit(),
      stalledReaudit([figureNoAlt('figure-new')]),
      stalledReaudit([], [figureNoAlt('figure-new')]),
    ]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    expect(extraRoundEvents()).toHaveLength(1);
    stoppedWith('stalled');
  });

  it('gives one Figure (same page and box, even under a new id) at most one extra round per run', async () => {
    mockRounds(10, [
      stalledReaudit(),
      stalledReaudit([figureNoAlt('figure-a')]),
      // Its draft was declined; renumbering gave it a new id, and it shows as new again.
      stalledReaudit([figureNoAlt('figure-a-renumbered')]),
    ]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    expect(extraRoundEvents()).toHaveLength(1);
    // It was drafted (and declined), so it is not reported as left undrafted.
    expect(leftWithoutAltEvents()).toHaveLength(0);
    stoppedWith('stalled');
  });

  it('goes at most one round past the round limit for new Figures, and flags the ones that round leaves', async () => {
    // Round 3 is the last the limit allows: its new Figure gets a fourth
    // round, past the cap. Round 4 creates another, which gets no fifth.
    mockRounds(3, [
      stalledReaudit(),
      stalledReaudit([figureNoAlt('figure-a')]),
      stalledReaudit([figureNoAlt('figure-b', 300)]),
      stalledReaudit([figureNoAlt('figure-c', 450)]),
    ]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(4);
    expect(extraRoundEvents()).toHaveLength(2);
    const left = leftWithoutAltEvents();
    expect(left).toHaveLength(1);
    expect(left[0][0].errorMessage).toMatch(/^1 Figure\(s\) created by round 4 have no alt text and were not drafted before the run stopped \(stalled\): figure-c$/);
    stoppedWith('stalled');
  });

  it('runs one round past the limit when the last allowed round created a Figure with no alt text', async () => {
    mockRounds(2, [progressReaudit(), progressReaudit([figureNoAlt('figure-new')])]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    // Round 3 drafts it; then the run stops at its limit, with nothing left undrafted.
    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    const events = extraRoundEvents();
    expect(events).toHaveLength(1);
    expect(events[0][0].errorMessage).toMatch(/one more drafting round instead of stopping 'round_limit' \(figure-new\)/);
    expect(leftWithoutAltEvents()).toHaveLength(0);
    stoppedWith('round_limit');
  });

  it('runs one round past the limit when the run stalls in its last allowed round having created a Figure', async () => {
    mockRounds(2, [stalledReaudit(), stalledReaudit([figureNoAlt('figure-new')])]);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(3);
    const events = extraRoundEvents();
    expect(events).toHaveLength(1);
    expect(events[0][0].errorMessage).toMatch(/instead of stopping 'stalled' \(figure-new\)/);
    expect(leftWithoutAltEvents()).toHaveLength(0);
    stoppedWith('stalled');
  });

  it.each([
    ['round_limit', () => progressReaudit()],
    ['stalled', () => stalledReaudit()],
  ] as const)('runs no round past the limit once the budget is spent, and flags the Figures (stop: %s)', async (reason, round1) => {
    // Round 2 is the last allowed and creates a Figure; the budget is spent by then ($1 a round, $1.50 limit).
    mockRounds(2, [round1(), reason === 'stalled' ? stalledReaudit([figureNoAlt('figure-new')]) : progressReaudit([figureNoAlt('figure-new')])]);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 2, autoCostLimitUsd: 1.5 }) as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1', tenantId: 'tenant-1', output: { aiAnalysisStats: { gemini: { estimatedCostUsd: 1 } } },
    } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(extraRoundEvents()).toHaveLength(0);
    const left = leftWithoutAltEvents();
    expect(left).toHaveLength(1);
    expect(left[0][0].errorMessage).toBe(`1 Figure(s) created by round 2 have no alt text and were not drafted before the run stopped (${reason}): figure-new`);
    expect(summaryMessage()).toMatch(new RegExp(`stopped: ${reason}; 1 Figure\\(s\\) created by round 2`));
    stoppedWith(reason);
  });

  it('runs no extra round at the budget limit, and records the undrafted Figures and a summary note', async () => {
    mockRounds(10, [progressReaudit(), progressReaudit([figureNoAlt('figure-new')])]);
    vi.mocked(prisma.comparisonTrial.findUnique).mockResolvedValue(makeTrial({ autoMaxRounds: 10, autoCostLimitUsd: 1.5 }) as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1', tenantId: 'tenant-1', output: { aiAnalysisStats: { gemini: { estimatedCostUsd: 1 } } },
    } as any);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(2);
    expect(extraRoundEvents()).toHaveLength(0);
    const left = leftWithoutAltEvents();
    expect(left).toHaveLength(1);
    expect(left[0][0]).toMatchObject({ source: 'auto_loop', status: 'completed', newlyRevealedByCode: { 'MATTERHORN-13-001': 1 } });
    expect(left[0][0].errorMessage).toMatch(/^1 Figure\(s\) created by round 2 have no alt text and were not drafted before the run stopped \(budget_limit\): figure-new$/);
    expect(summaryMessage()).toMatch(/stopped: budget_limit; 1 Figure\(s\) created by round 2 have no alt text/);
    stoppedWith('budget_limit');
  });

  it('runs no extra round after a manual stop, and records the undrafted Figures and a summary note', async () => {
    mockRounds(10, [progressReaudit([figureNoAlt('figure-new')])]);
    // Call 1: the initial lookup; 2: round 1's pre-check; 3: round 2's, which finds the stop request.
    let call = 0;
    vi.mocked(prisma.comparisonTrial.findUnique).mockImplementation(() => {
      call++;
      return Promise.resolve(makeTrial({ autoMaxRounds: 10, autoStopRequested: call > 2 }) as any);
    });

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(1);
    expect(extraRoundEvents()).toHaveLength(0);
    const left = leftWithoutAltEvents();
    expect(left).toHaveLength(1);
    expect(left[0][0].errorMessage).toMatch(/^1 Figure\(s\) created by round 1 have no alt text and were not drafted before the run stopped \(manual_stop\): figure-new$/);
    expect(summaryMessage()).toMatch(/stopped: manual_stop; 1 Figure\(s\) created by round 1/);
    stoppedWith('manual_stop');
  });

  it('leaves a converged stop unchanged: the next round\'s analysis has already drafted the new Figures', async () => {
    mockRounds(10, [
      stalledReaudit(),
      stalledReaudit([figureNoAlt('figure-a')]),
      // The extra round makes real progress and creates another Figure; the next analysis finds nothing to apply.
      {
        ...stalledReaudit([figureNoAlt('figure-b', 300)]),
        metrics: {
          totalOriginal: 948, totalNew: 849, resolvedCount: 100, remainingCount: 848,
          regressionCount: 1, trueRegressionCount: 0, newlyRevealedCount: 1, resolutionRate: 10.5,
        },
      },
    ]);
    vi.mocked(prisma.aiAnalysis.count).mockReset()
      .mockResolvedValueOnce(948).mockResolvedValueOnce(948).mockResolvedValueOnce(948).mockResolvedValue(0);

    await autoRemediationLoopService.startAutoLoop(new ComparisonTrialAutoRemediationDriver('trial-1'));

    expect(aiAnalysisService.analyzeJob).toHaveBeenCalledTimes(4);
    expect(extraRoundEvents()).toHaveLength(1);
    stoppedWith('converged');
  });
});
