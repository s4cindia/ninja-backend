/**
 * [resume] Auto Mode auto-resume after a worker drain.
 *
 * A worker shutdown stops a run at a safe point and persists it as
 * autoStatus 'interrupted' (auto-remediation-loop.service.ts, [drain]). This
 * service continues such runs:
 *
 *   sweepInterruptedRuns()   worker startup + the worker watchdog interval;
 *                            never while this process is draining.
 *     interrupted >= RESUME_MIN_DELAY_MS ago (the dying process is gone:
 *     Fargate SIGKILLs it within 120 s of SIGTERM):
 *       stop requested           -> stopped / manual_stop
 *       autoResumeCount >= cap   -> stopped / interrupted_too_often
 *       otherwise                -> enqueue resume-<kind>-<id>-<n+1>
 *                                   (a fixed jobId: duplicates collapse)
 *   claimAndResume()         the auto-remediation queue processor.
 *     claim:  CAS interrupted/n -> running/n+1   (exactly one claimer wins)
 *     lock:   remediation-cycle lock, in startAutoLoop as for any run;
 *             not acquired -> CAS back to interrupted/n, next sweep retries
 *     run:    startAutoLoop(driver, resume) -- counters carried over, first
 *             step chosen by autoInterruptedStage (resumeFirstStep below).
 *
 * The cap is applied at the sweep, not at interrupt time: the interrupt
 * write stays the single PR 3 write, and the stop happens only once the
 * dying process is gone, so settling a half-finished apply cannot race it.
 *
 * Stop / Start on an interrupted run: cancelInterruptedRun turns it into
 * 'stopped' with a CAS on 'interrupted', so a pending resume can no longer
 * claim it (and a resume that already claimed it makes the CAS fail).
 */
import type { NotificationType, Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { isDraining } from '../../workers/drain';
import { areQueuesAvailable, getAutoRemediationQueue } from '../../queues';
import { remediationCycleLockService } from './remediation-cycle-lock.service';
import { remediationCycleHistoryService } from './remediation-cycle-history.service';
import { pdfReauditService } from './pdf-reaudit.service';
import { fileStorageService } from '../storage/file-storage.service';
import { notificationService } from '../notification/notification.service';
import { promotePendingRemediatedSave, readRemediatedSave } from './remediated-save';
import {
  autoRemediationLoopService,
  ComparisonTrialAutoRemediationDriver,
  JobAutoRemediationDriver,
  type AutoInterruptStage,
  type AutoLoopResume,
  type AutoResumeCompletedRound,
} from './auto-remediation-loop.service';
import { buildRegressionDetailsJson } from './regression-details';

/** No resume before autoInterruptedAt + this (Fargate's SIGTERM-to-SIGKILL cap). */
export const RESUME_MIN_DELAY_MS = 120 * 1000;
/** Resumes per run in total; the next interruption stops it. */
export const MAX_AUTO_RESUMES = 3;

const AUTO_MODE_ACTOR = 'auto-mode';
const INTERRUPT_STAGES: ReadonlySet<string> = new Set([
  'starting', 'before_round', 'ai_analysis', 'before_apply', 'apply_fixes', 'after_save', 'reaudit',
]);

export type AutoRunKind = 'trial' | 'jobRun';
export type ClaimOutcome = 'resumed' | 'not_claimed' | 'lock_busy' | 'draining';
export type CancelReason = 'manual_stop' | 'interrupted';
export type ManualStartCheck =
  | { ok: true }
  | { ok: false; code: 'RESUMING' }
  | { ok: false; code: 'TOO_SOON'; retryAfterSec: number };

interface RunSnapshot {
  kind: AutoRunKind;
  id: string;
  jobId: string | null;
  autoStatus: string | null;
  autoStopRequested: boolean;
  autoResumeCount: number;
  autoInterruptedAt: Date | null;
  autoInterruptedStage: string | null;
  autoApplyStartedAt: Date | null;
  autoRoundsCompleted: number;
  autoCostSpentUsd: number;
  /** jobRun only: set when a PDF batch item started this run (the batch owns its retries). */
  batchItemId?: string | null;
}

const RUN_SELECT = {
  id: true,
  autoStatus: true,
  autoStopRequested: true,
  autoResumeCount: true,
  autoInterruptedAt: true,
  autoInterruptedStage: true,
  autoApplyStartedAt: true,
  autoRoundsCompleted: true,
  autoCostSpentUsd: true,
} as const;

type RunWhere = Record<string, unknown>;
type RunData = Record<string, unknown>;

/** updateMany on the run's own table; returns the number of rows written. */
async function updateRun(kind: AutoRunKind, where: RunWhere, data: RunData): Promise<number> {
  const result = kind === 'trial'
    ? await prisma.comparisonTrial.updateMany({
        where: where as Prisma.ComparisonTrialWhereInput,
        data: data as Prisma.ComparisonTrialUpdateManyMutationInput,
      })
    : await prisma.pdfAutoRemediationRun.updateMany({
        where: where as Prisma.PdfAutoRemediationRunWhereInput,
        data: data as Prisma.PdfAutoRemediationRunUpdateManyMutationInput,
      });
  return result.count;
}

async function readRun(kind: AutoRunKind, id: string): Promise<RunSnapshot | null> {
  if (kind === 'trial') {
    const row = await prisma.comparisonTrial.findUnique({ where: { id }, select: { ...RUN_SELECT, ninjaJobId: true } });
    return row ? { kind, ...row, jobId: row.ninjaJobId } : null;
  }
  const row = await prisma.pdfAutoRemediationRun.findUnique({ where: { id }, select: { ...RUN_SELECT, jobId: true, batchItemId: true } });
  return row ? { kind, ...row } : null;
}

async function findRuns(where: RunWhere): Promise<RunSnapshot[]> {
  const [trials, runs] = await Promise.all([
    prisma.comparisonTrial.findMany({ where: where as Prisma.ComparisonTrialWhereInput, select: { ...RUN_SELECT, ninjaJobId: true } }),
    prisma.pdfAutoRemediationRun.findMany({ where: where as Prisma.PdfAutoRemediationRunWhereInput, select: { ...RUN_SELECT, jobId: true, batchItemId: true } }),
  ]);
  return [
    ...trials.map((t) => ({ kind: 'trial' as const, ...t, jobId: t.ninjaJobId })),
    ...runs.map((r) => ({ kind: 'jobRun' as const, ...r })),
  ];
}

function describeRun(run: { kind: AutoRunKind; id: string }): string {
  return `${run.kind === 'trial' ? 'trial' : 'job-run'} ${run.id}`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function gateCutoff(): Date {
  return new Date(Date.now() - RESUME_MIN_DELAY_MS);
}

function pastGate(interruptedAt: Date | null): boolean {
  return interruptedAt !== null && interruptedAt.getTime() <= gateCutoff().getTime();
}

/** The interrupted apply pass reached its committed save (remediated-save.ts). */
export function isApplyCommitted(output: unknown, applyStartedAt: Date | null): boolean {
  if (!applyStartedAt) return false;
  const rec = readRemediatedSave(output);
  if (!rec) return false;
  const savedAt = Date.parse(rec.savedAt);
  return Number.isFinite(savedAt) && savedAt >= applyStartedAt.getTime();
}

/**
 * The resumed run's first step, by the stage it was interrupted at:
 *  - 'apply_fixes': committed save -> as 'after_save'; otherwise revert this
 *    pass's 'applied' rows (the stored file doesn't have them) and start
 *    the next round.
 *  - 'after_save' | 'reaudit': finish the committed save's promotion, then
 *    re-audit the saved file -- unless postRemediationStatus is already
 *    'complete' (the watchdog's post-remediation sweep can get there first
 *    while the lock is free): then count the round from the stored result.
 *    A committed pass is never reverted: the stored file has its fixes, so
 *    reverting would make a later round apply them twice. A failed
 *    re-audit therefore stops the run with 'error' without a revert.
 *  - anything earlier: nothing of the round reached the PDF; next round.
 * Returns the completed round, or null when the next round simply starts.
 */
export async function resumeFirstStep(
  jobId: string,
  cycleNumber: number,
  stage: AutoInterruptStage,
  applyStartedAt: Date | null,
): Promise<AutoResumeCompletedRound | null> {
  if (stage !== 'apply_fixes' && stage !== 'after_save' && stage !== 'reaudit') return null;

  if (stage === 'apply_fixes') {
    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
    if (!isApplyCommitted(job?.output, applyStartedAt)) {
      await revertApplyPass(jobId, applyStartedAt);
      return null;
    }
  }

  await promotePendingRemediatedSave(jobId);
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
  const output = (job?.output ?? {}) as Record<string, unknown>;
  const status = output.postRemediationStatus;

  if (status === 'complete') {
    const audit = (output.postRemediationAudit ?? {}) as { resolved?: number; regressions?: number };
    return { resolvedCount: audit.resolved ?? 0, regressionCount: audit.regressions ?? 0 };
  }

  const fileName = output.fileName as string | undefined;
  const buffer = fileName ? await fileStorageService.getRemediatedFile(jobId, fileName) : null;
  if (!fileName || !buffer) {
    logger.warn(`[AutoModeResume] Job ${jobId}: committed save has no readable remediated file -- leaving postRemediationStatus 'pending' for the watchdog, starting the next round`);
    return null;
  }

  const startedAt = new Date();
  const comparison = await pdfReauditService.reauditAndCompare(jobId, buffer, fileName);
  const fresh = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
  const freshOutput = (fresh?.output ?? {}) as Record<string, unknown>;
  const { resolvedCount, remainingCount, regressionCount, resolutionRate } = comparison.metrics;
  await prisma.job.update({
    where: { id: jobId },
    data: {
      output: {
        ...freshOutput,
        ...(comparison.success && comparison.reauditReport ? { auditReport: comparison.reauditReport } : {}),
        postRemediationStatus: comparison.success ? 'complete' : 'failed',
        postRemediationAudit: {
          runAt: new Date().toISOString(),
          resolved: resolvedCount,
          remaining: remainingCount,
          regressions: regressionCount,
          resolutionRate,
        },
      } as unknown as Prisma.InputJsonObject,
    },
  });
  await remediationCycleHistoryService.logEvent({
    jobId,
    cycleNumber,
    action: 'reaudit',
    source: 'auto_loop',
    status: comparison.success ? 'completed' : 'failed',
    resolvedCount,
    remainingCount,
    regressionCount,
    regressionDetailsJson: buildRegressionDetailsJson(comparison.comparison),
    resolutionRate,
    errorMessage: comparison.success ? undefined : comparison.error,
    triggeredBy: AUTO_MODE_ACTOR,
    startedAt,
    parseMs: comparison.parseMs,
    timingByValidatorLaneMs: comparison.timingByValidatorLaneMs,
  });
  if (!comparison.success) {
    throw new Error(comparison.error ?? 'Re-audit failed while resuming an interrupted Auto Mode round');
  }
  return { resolvedCount, regressionCount };
}

async function revertApplyPass(jobId: string, applyStartedAt: Date | null): Promise<void> {
  if (!applyStartedAt) {
    logger.warn(`[AutoModeResume] Job ${jobId}: interrupted apply has no applyStartedAt -- nothing to scope a revert to`);
    return;
  }
  await pdfReauditService.revertUnpersistedApplies(jobId, applyStartedAt);
}

class AutoModeResumeService {
  /**
   * Worker startup + watchdog tick. Never while this process is draining.
   * Also settles stopped runs left with an unsettled interrupted apply
   * (a Stop/batch cancel within the 120 s gate defers that to here).
   */
  async sweepInterruptedRuns(): Promise<void> {
    if (isDraining()) return;
    try {
      const cutoff = gateCutoff();
      const [due, unsettled] = await Promise.all([
        findRuns({ autoStatus: 'interrupted', autoInterruptedAt: { lte: cutoff } }),
        findRuns({ autoStatus: 'stopped', autoInterruptedStage: 'apply_fixes', autoInterruptedAt: { lte: cutoff } }),
      ]);
      for (const run of unsettled) {
        if (isDraining()) return;
        await this.settleStoppedApply(run).catch((err) => {
          logger.warn(`[AutoModeResume] Settling ${describeRun(run)} failed (retried next sweep): ${errText(err)}`);
        });
      }
      for (const run of due) {
        if (isDraining()) return;
        await this.handleDueRun(run).catch((err) => {
          logger.warn(`[AutoModeResume] Resume check for ${describeRun(run)} failed (retried next sweep): ${errText(err)}`);
        });
      }
    } catch (err) {
      logger.warn(`[AutoModeResume] Sweep failed (non-fatal): ${errText(err)}`);
    }
  }

  private async handleDueRun(run: RunSnapshot): Promise<void> {
    if (run.batchItemId) {
      // A batch-owned run is never auto-resumed: the batch retries it. The
      // orchestrator normally cancels the resume itself, but that runs in the
      // dying process and can fail; this is the backstop.
      await this.cancelInterruptedRun(run.kind, run.id, 'interrupted');
      return;
    }
    if (run.autoStopRequested) {
      await this.cancelInterruptedRun(run.kind, run.id, 'manual_stop');
      return;
    }
    if (run.autoResumeCount >= MAX_AUTO_RESUMES) {
      await this.stopInterruptedTooOften(run);
      return;
    }
    await this.enqueueResume(run.kind, run.id, run.autoResumeCount);
  }

  /** Fixed jobId per (run, resume number): a second enqueue while the first
   *  is waiting or running is a no-op in BullMQ. Removed on completion /
   *  failure so a rolled-back claim can be enqueued again next sweep. */
  async enqueueResume(kind: AutoRunKind, id: string, resumeCount: number): Promise<void> {
    const queue = areQueuesAvailable() ? getAutoRemediationQueue() : null;
    if (!queue) {
      this.claimAndResume(kind, id, resumeCount).catch((err) => {
        logger.error(`[AutoModeResume] In-process resume of ${describeRun({ kind, id })} failed: ${errText(err)}`);
      });
      return;
    }
    await queue.add(
      `auto-remediation-resume-${id}`,
      { kind, id, resumeCount },
      { jobId: `resume-${kind}-${id}-${resumeCount + 1}`, removeOnComplete: true, removeOnFail: true },
    );
    logger.info(`[AutoModeResume] Enqueued resume ${resumeCount + 1}/${MAX_AUTO_RESUMES} of ${describeRun({ kind, id })}`);
  }

  /**
   * The claim (queue processor). Only the caller whose CAS moves the run
   * from interrupted/expectedCount to running/expectedCount+1 continues it.
   */
  async claimAndResume(kind: AutoRunKind, id: string, expectedCount: number): Promise<ClaimOutcome> {
    if (isDraining()) return 'draining';
    const before = await readRun(kind, id);
    if (!before?.jobId || before.autoStatus !== 'interrupted' || before.autoResumeCount !== expectedCount || !before.autoInterruptedAt) {
      return 'not_claimed';
    }
    if (before.batchItemId) return 'not_claimed'; // batch-owned: the batch retries it, never an auto-resume
    const interruptedAt = before.autoInterruptedAt;
    const claimed = await updateRun(
      kind,
      {
        id,
        autoStatus: 'interrupted',
        autoResumeCount: expectedCount,
        autoInterruptedAt: { equals: interruptedAt, lte: gateCutoff() },
        autoStopRequested: false,
      },
      { autoStatus: 'running', autoResumeCount: expectedCount + 1 },
    );
    if (claimed === 0) return 'not_claimed';

    const claimedWhere = { id, autoStatus: 'running', autoResumeCount: expectedCount + 1, autoInterruptedAt: interruptedAt };
    let outcome: ClaimOutcome = 'resumed';
    const rawStage = before.autoInterruptedStage ?? 'before_round';
    const stage = (INTERRUPT_STAGES.has(rawStage) ? rawStage : 'before_round') as AutoInterruptStage;
    const applyStartedAt = before.autoApplyStartedAt;
    const jobId = before.jobId;

    const resume: AutoLoopResume = {
      stage,
      applyStartedAt,
      roundsCompleted: before.autoRoundsCompleted,
      costSpentUsd: before.autoCostSpentUsd,
      notStarted: async (reason) => {
        outcome = 'lock_busy';
        if (reason === 'lock_busy') {
          // Undo the claim with the same count: retried next sweep.
          await updateRun(kind, claimedWhere, { autoStatus: 'interrupted', autoResumeCount: expectedCount }).catch((err) => {
            logger.warn(`[AutoModeResume] Could not roll back the claim on ${describeRun({ kind, id })} (an orphan sweep will stop it): ${errText(err)}`);
          });
          logger.info(`[AutoModeResume] ${describeRun({ kind, id })}: remediation lock busy -- claim rolled back, retrying next sweep`);
        } else {
          outcome = 'not_claimed';
          await updateRun(kind, claimedWhere, {
            autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: new Date(),
          }).catch(() => undefined);
          logger.warn(`[AutoModeResume] ${describeRun({ kind, id })}: no longer eligible for Auto Mode -- stopped instead of resumed`);
        }
      },
      confirmClaim: async () => {
        const now = await readRun(kind, id);
        const mine = !!now && now.autoStatus === 'running' && now.autoResumeCount === expectedCount + 1
          && now.autoInterruptedAt?.getTime() === interruptedAt.getTime();
        if (!mine) outcome = 'not_claimed';
        return mine;
      },
      firstStep: (stepJobId, cycleNumber) => resumeFirstStep(stepJobId, cycleNumber, stage, applyStartedAt),
      clearInterruptFields: async () => {
        await updateRun(kind, { id, autoStatus: 'running' }, {
          autoInterruptedAt: null, autoInterruptedStage: null, autoApplyStartedAt: null,
        });
      },
    };

    logger.warn(
      `[AutoModeResume] Resuming ${describeRun({ kind, id })} (job ${jobId}): resume ${expectedCount + 1}/${MAX_AUTO_RESUMES}, ` +
        `interrupted at '${stage}', ${before.autoRoundsCompleted} round(s) / $${before.autoCostSpentUsd.toFixed(4)} so far`,
    );
    const driver = kind === 'trial' ? new ComparisonTrialAutoRemediationDriver(id) : new JobAutoRemediationDriver(id);
    try {
      await autoRemediationLoopService.startAutoLoop(driver, resume);
    } catch (err) {
      // Thrown before the loop took over (e.g. tenant config read): undo the claim.
      if (outcome === 'resumed') await resume.notStarted('lock_busy');
      logger.error(`[AutoModeResume] ${describeRun({ kind, id })}: resume failed to start: ${errText(err)}`);
      return 'lock_busy';
    }
    return outcome;
  }

  /**
   * Stop (or a batch giving up on the run) on an interrupted run: CAS
   * 'interrupted' -> 'stopped', so no pending resume can claim it. False if
   * it was no longer 'interrupted' (e.g. a resume already claimed it).
   */
  async cancelInterruptedRun(kind: AutoRunKind, id: string, reason: CancelReason): Promise<boolean> {
    const before = await readRun(kind, id);
    if (before?.autoStatus !== 'interrupted') return false;
    const cancelled = await updateRun(
      kind,
      { id, autoStatus: 'interrupted', autoResumeCount: before.autoResumeCount },
      { autoStatus: 'stopped', autoStopReason: reason, autoStopRequested: false, autoStoppedAt: new Date() },
    );
    if (cancelled === 0) return false;
    logger.info(`[AutoModeResume] ${describeRun({ kind, id })}: interrupted run stopped (${reason}); pending resume cancelled`);
    // Settle a half-finished apply now if the dying process is surely gone,
    // otherwise the sweep does it once the gate has passed.
    if (pastGate(before.autoInterruptedAt)) {
      await this.settleStoppedApply({ ...before, autoStatus: 'stopped' }).catch((err) => {
        logger.warn(`[AutoModeResume] Settling ${describeRun({ kind, id })} failed (retried next sweep): ${errText(err)}`);
      });
    }
    return true;
  }

  /**
   * Gate for a manual Start (pdf-auto-mode.controller.ts). A Start stays a
   * fresh run: an interrupted run is cancelled first. Refused while the
   * interrupted process may still be applying (within the 120 s gate), and
   * when a resume has already claimed the run.
   */
  async prepareManualStart(kind: AutoRunKind, id: string): Promise<ManualStartCheck> {
    const run = await readRun(kind, id);
    if (!run) return { ok: true };
    const leftover = run.autoStatus === 'interrupted' || (run.autoStatus === 'stopped' && run.autoInterruptedStage === 'apply_fixes');
    if (!leftover) return { ok: true };
    if (!pastGate(run.autoInterruptedAt)) {
      const waitMs = (run.autoInterruptedAt?.getTime() ?? Date.now()) + RESUME_MIN_DELAY_MS - Date.now();
      return { ok: false, code: 'TOO_SOON', retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    if (run.autoStatus === 'interrupted') {
      const cancelled = await this.cancelInterruptedRun(kind, id, 'manual_stop');
      if (!cancelled) {
        const now = await readRun(kind, id);
        if (now?.autoStatus === 'running') return { ok: false, code: 'RESUMING' };
      }
      return { ok: true };
    }
    await this.settleStoppedApply(run);
    return { ok: true };
  }

  /** The 4th interruption: stop for good, record it, tell the operator. */
  private async stopInterruptedTooOften(run: RunSnapshot): Promise<void> {
    const stopped = await updateRun(
      run.kind,
      { id: run.id, autoStatus: 'interrupted', autoResumeCount: run.autoResumeCount },
      { autoStatus: 'stopped', autoStopReason: 'interrupted_too_often', autoStopRequested: false, autoStoppedAt: new Date() },
    );
    if (stopped === 0 || !run.jobId) return;
    const jobId = run.jobId;
    const message =
      `Stopped after ${run.autoResumeCount + 1} worker-shutdown interruptions (${run.autoResumeCount} automatic resumes, cap ${MAX_AUTO_RESUMES}); ` +
      `last at '${run.autoInterruptedStage ?? 'unknown'}' after ${run.autoRoundsCompleted} round(s)`;
    logger.warn(`[AutoModeResume] ${describeRun(run)} (job ${jobId}): ${message}`);
    await this.settleStoppedApply({ ...run, autoStatus: 'stopped' }).catch((err) => {
      logger.warn(`[AutoModeResume] Settling ${describeRun(run)} failed (retried next sweep): ${errText(err)}`);
    });
    await remediationCycleHistoryService.logEvent({
      jobId,
      cycleNumber: run.autoRoundsCompleted + 1,
      action: 'force_stopped',
      source: 'watchdog',
      status: 'failed',
      errorMessage: `interrupted_too_often: ${message}`,
      startedAt: new Date(),
    });
    try {
      const job = await prisma.job.findUnique({ where: { id: jobId }, select: { userId: true, tenantId: true, input: true } });
      if (!job) return;
      const fileName = (job.input as Record<string, unknown> | null)?.fileName as string | undefined;
      const label = fileName ? `"${fileName}"` : 'Your document';
      const type: NotificationType = 'SYSTEM_ALERT';
      await notificationService.createNotification({
        userId: job.userId,
        tenantId: job.tenantId,
        type,
        title: 'Auto Mode stopped -- interrupted too often',
        message: `${label} was interrupted by a server restart ${run.autoResumeCount + 1} times after ${run.autoRoundsCompleted} round(s) ($${run.autoCostSpentUsd.toFixed(2)} spent). Start Auto Mode again to continue.`,
        link: `/pdf/audit/${jobId}`,
      });
    } catch (err) {
      logger.warn(`[AutoModeResume] Failed to notify about ${describeRun(run)} (non-fatal): ${errText(err)}`);
    }
  }

  /**
   * A stopped run whose interruption was mid-apply: if the save didn't
   * commit, put that pass's 'applied' rows back to 'approved' so a later
   * run applies them to the stored file. Under the remediation-cycle lock;
   * the CAS clearing the interrupt fields makes it run once.
   */
  private async settleStoppedApply(run: RunSnapshot): Promise<void> {
    if (run.autoInterruptedStage !== 'apply_fixes' || !run.jobId || !run.autoInterruptedAt) return;
    const lock = await remediationCycleLockService.acquireLock(run.jobId, 'watchdog', 'watchdog');
    if (!lock.acquired) return; // retried next sweep
    try {
      const claimed = await updateRun(
        run.kind,
        { id: run.id, autoStatus: 'stopped', autoInterruptedStage: 'apply_fixes', autoInterruptedAt: run.autoInterruptedAt },
        { autoInterruptedAt: null, autoInterruptedStage: null, autoApplyStartedAt: null },
      );
      if (claimed === 0) return;
      const job = await prisma.job.findUnique({ where: { id: run.jobId }, select: { output: true } });
      if (!isApplyCommitted(job?.output, run.autoApplyStartedAt)) {
        await revertApplyPass(run.jobId, run.autoApplyStartedAt);
      }
    } finally {
      await remediationCycleLockService.releaseLock(run.jobId, lock.cycleNumber!);
    }
  }
}

export const autoModeResumeService = new AutoModeResumeService();
