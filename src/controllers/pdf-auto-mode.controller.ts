/**
 * PDF Auto-Remediation-Mode Controller
 *
 * Start/status/stop endpoints for the backend-driven analyze->approve->
 * apply->reaudit loop implemented in auto-remediation-loop.service.ts.
 *
 * Two parallel paths, both reachable at the same three endpoints -- which
 * one applies is decided here, by whether the job has a linked
 * ComparisonTrial, not by anything the caller specifies:
 *   - Trial-linked job: EXACT original behavior, unchanged. Requires
 *     `trial.mode === 'auto'` (admin-configured ahead of time via
 *     PATCH /admin/comparison-study/trials/:id/auto-mode), ignores any
 *     request body, persists via ComparisonTrialAutoRemediationDriver.
 *   - Any other job the caller owns (authorizeJob already confirmed this):
 *     no trial required at all. An optional request body on `start` can
 *     override the round/cost/contrast ceiling for this run (validated by
 *     startAutoModeSchema); omitted fields fall back to
 *     PdfAutoRemediationRun's own schema defaults (10 rounds / $2.00 /
 *     apply-to-pdf). Persists via JobAutoRemediationDriver.
 *
 * This split exists because Auto Mode was originally built as part of the
 * Comparison Study research tooling and the trial requirement was never a
 * deliberate design choice for production use -- see JobAutoRemediationDriver
 * and the PdfAutoRemediationRun model (added for, but never wired into,
 * exactly this) for the production side.
 */

import { Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';
import { AppError } from '../utils/app-error';
import { logger } from '../lib/logger';
import { autoModeResumeService } from '../services/pdf/auto-mode-resume.service'; // [resume]
import {
  autoRemediationLoopService,
  resolveColorContrastMode,
  resolveAltTextMode,
  resolveLinkTextMode,
  resolveBookmarkMode,
  resolveFullAutoMode,
  resolveEscalateOnStall,
  resolveFullQC,
  enqueueOrRunAutoLoop,
  ComparisonTrialAutoRemediationDriver,
  JobAutoRemediationDriver,
} from '../services/pdf/auto-remediation-loop.service';
import { getEffectiveAiRemediationConfig } from '../services/pdf/ai-remediation-tenant-config.service';
import {
  effectiveAltTextAutoApplyThreshold,
  jobAltTextAutoApplyThreshold,
  resolveAltTextAutoApplyThreshold,
} from '../services/pdf/ai-analysis.service';
import { reconcileAltTextAutoApplyThreshold } from '../services/pdf/alt-text-threshold-reconcile';
import { estimateBudgetForJob } from '../services/pdf/auto-mode-budget-estimate.service';
import { liveSpendUsd } from '../services/pdf/live-spend';
import { remediationCycleLockService, lockHeldError } from '../services/pdf/remediation-cycle-lock.service';
import type { StartAutoModeBody, UpdateJobSettingsBody, UpdateJobEpubSettingsBody } from '../schemas/pdf-auto-mode.schemas';
import { resolveProduceAccessibleEpub, parseEpubIsbnField, parsePrintIsbnField, effectivePrintIsbn } from '../services/epub-from-pdf/epub-settings';
import { requestEpubGenerationSafely } from '../services/epub-from-pdf/epub-generation.service';

/**
 * Real incident (T3, 2026-11-20): a round died mid-reaudit with
 * no catchable exception (consistent with a hard container kill), leaving
 * the remediation-cycle lock held. autoStatus eventually self-healed to
 * 'stopped'/'error' via the periodic watchdog (reconcileAllOrphanedRuns),
 * but the lock itself only clears via its own STALE_LOCK_MS timer -- by
 * design (see forceStopForShutdown's own doc comment: touching the lock
 * early would reintroduce the exact two-cycles-running-at-once race it
 * exists to prevent). Every restart attempt in that window still returned
 * this endpoint's unconditional 202 "Auto-remediation loop started" --
 * `enqueueOrRunAutoLoop` is fire-and-forget, so the caller had no way to
 * learn their request actually did nothing until polling the status
 * endpoint and noticing `autoStartedAt` never changed. Checking the lock
 * BEFORE responding, in both branches below, makes this endpoint honest
 * about whether the loop can actually start right now, instead of
 * reporting false success -- the lock's own staleness safety margin is
 * left completely untouched.
 */
/**
 * [resume] A manual Start stays a fresh run. On an interrupted run it first
 * cancels the pending automatic resume (auto-mode-resume.service.ts); it is
 * refused while a resume already holds the run, and within 120 s of the
 * interruption (the stopping worker may still be finishing its apply).
 */
async function assertManualStartAllowed(kind: 'trial' | 'jobRun', id: string): Promise<void> {
  const check = await autoModeResumeService.prepareManualStart(kind, id);
  if (check.ok) return;
  if (check.code === 'RESUMING') {
    throw AppError.conflict('Auto mode is resuming this run after a server restart.', 'AUTO_MODE_ALREADY_RUNNING');
  }
  throw AppError.conflict(
    `The previous run was interrupted by a server restart moments ago. Try again in ${check.retryAfterSec} s.`,
    'AUTO_MODE_INTERRUPTED_RECENTLY',
    { retryAfterSec: check.retryAfterSec },
  );
}

interface AiAnalysisProgress {
  startedAt?: string;
  completedAt?: string;
}

// Review finding on PR #950: accessibility.processor.ts's own analysis
// pass can be killed mid-flight (a worker crash/ECS drain) after writing
// startedAt but before ever reaching its own completedAt write (success
// OR failure) -- with no staleness allowance, a job unlucky enough to hit
// that exact window would be permanently blocked from ever starting Auto
// Mode again. 2 hours comfortably exceeds every real analysis duration
// seen in this codebase's own history (even the largest real corpus
// titles complete in minutes), so a startedAt this old with no
// completedAt is treated as "the worker died", not "still running".
const ANALYSIS_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

/**
 * Real incident, T6 (job OnZkmxB8pLKJXC3HbXIvX, 2026-11-30): a caller
 * (run-corpus.ts, but any client hits the same gap) called this endpoint
 * at 06:19:31 while the job's upload-time AI analysis
 * (accessibility.processor.ts's own fire-and-forget analyzeJob call) was
 * still running. Nothing here rejected it, so the explicit loop ran
 * alongside that still-in-flight analysis for 33 minutes, re-analyzing
 * and potentially duplicating cost for the same issues the upload-time
 * pass was concurrently still discovering. When that pass finally
 * finished at 06:52:05, its own Full Auto Mode auto-start tried to start
 * a SECOND run, which the remediation lock correctly (but only silently,
 * in a log line) refused. This check closes the actual gap -- rejecting
 * BEFORE a second run is ever attempted, not just after.
 *
 * `startedAt` set with no `completedAt` means the pass is genuinely
 * in-flight (not merely absent, e.g. for a job AI analysis was never run
 * or is disabled for -- that case has no startedAt either, and is NOT
 * blocked here).
 */
function analysisInProgressError(aiAnalysisProgress: AiAnalysisProgress): AppError {
  return AppError.conflict(
    `This job's initial AI analysis started at ${aiAnalysisProgress.startedAt} and has not finished yet -- ` +
    'starting Auto Mode now would run the loop concurrently with that still-in-flight pass. ' +
    'Poll this job until aiAnalysisProgress.completedAt is set, then retry.',
    'ANALYSIS_IN_PROGRESS'
  );
}

/**
 * autoStatus/autoStopReason as reported to clients. A run stopped at a
 * worker-shutdown safe point is stored as autoStatus 'interrupted'
 * (resumable; see auto-remediation-loop.service.ts) but reported as
 * autoStatus 'stopped' with autoStopReason 'interrupted', so existing
 * clients (which poll until autoStatus is no longer 'running' and know only
 * 'running' | 'stopped') show it as stopped. autoInterruptedAt and
 * autoInterruptedStage are added for clients that want the detail.
 */
export function reportedAutoStatus(row: {
  autoStatus: string | null;
  autoStopReason: string | null;
  autoInterruptedAt?: Date | null;
  autoInterruptedStage?: string | null;
}): { autoStatus: string | null; autoStopReason: string | null; autoInterruptedAt: Date | null; autoInterruptedStage: string | null } {
  const interrupted = row.autoStatus === 'interrupted';
  return {
    autoStatus: interrupted ? 'stopped' : row.autoStatus,
    autoStopReason: interrupted ? 'interrupted' : row.autoStopReason,
    autoInterruptedAt: interrupted ? row.autoInterruptedAt ?? null : null,
    autoInterruptedStage: interrupted ? row.autoInterruptedStage ?? null : null,
  };
}

/**
 * The alt-text mode the job's last analysis ran under
 * (Job.output.effectiveAiRemediationModes.altTextMode, after the
 * untagged-PDF downgrade), or null when none is stored.
 */
export function storedAltTextMode(output: unknown): string | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null;
  const modes = (output as Record<string, unknown>).effectiveAiRemediationModes;
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) return null;
  const mode = (modes as Record<string, unknown>).altTextMode;
  return typeof mode === 'string' ? mode : null;
}

/**
 * The job's alt-text auto-apply threshold as the settings endpoints report
 * it: its own override (null = inherit), the tenant's setting, and the one
 * the job runs under.
 */
export function altTextThresholdSetting(jobValue: unknown, tenantValue: unknown): {
  override: string | null;
  tenantDefault: string;
  effective: string;
} {
  return {
    override: jobAltTextAutoApplyThreshold(jobValue),
    tenantDefault: resolveAltTextAutoApplyThreshold(tenantValue),
    effective: effectiveAltTextAutoApplyThreshold(jobValue, tenantValue),
  };
}

export class PdfAutoModeController {
  /**
   * POST /pdf/:jobId/auto-mode/start
   * Kicks off the auto-remediation loop for this job (fire-and-forget,
   * returns 202). Poll GET /pdf/:jobId/auto-mode/status for progress.
   */
  async start(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;

      const aiAnalysisProgress = (req.job!.input as Record<string, unknown> | null)?.aiAnalysisProgress as
        | AiAnalysisProgress
        | undefined;
      if (aiAnalysisProgress?.startedAt && !aiAnalysisProgress?.completedAt) {
        const startedAtMs = Date.parse(aiAnalysisProgress.startedAt);
        const isStale = Number.isFinite(startedAtMs) && Date.now() - startedAtMs > ANALYSIS_STALE_AFTER_MS;
        if (isStale) {
          logger.warn(
            `[PdfAutoMode] Job ${jobId}: aiAnalysisProgress.startedAt (${aiAnalysisProgress.startedAt}) is stale ` +
            `(>${ANALYSIS_STALE_AFTER_MS / 1000}s old, no completedAt) -- the analysis worker likely died ` +
            'mid-flight; allowing this start instead of blocking the job forever.'
          );
        } else {
          throw analysisInProgressError(aiAnalysisProgress);
        }
      }

      let trial = await prisma.comparisonTrial.findUnique({ where: { ninjaJobId: jobId } });
      if (trial) {
        if (trial.mode !== 'auto') {
          throw AppError.badRequest('Trial is not in auto mode. Set mode to "auto" before starting.');
        }
        if (trial.autoStatus === 'running') {
          // autoStatus can be stuck at 'running' from a crashed previous run
          // (e.g. an ECS deploy drained the task mid-round) -- reconcile
          // against the loop's own lock before treating this as a real
          // conflict, so a genuinely-dead run doesn't block a fresh start.
          await autoRemediationLoopService.reconcileIfOrphaned(trial.id);
          trial = await prisma.comparisonTrial.findUnique({ where: { id: trial.id } });
          if (trial?.autoStatus === 'running') {
            throw AppError.conflict('Auto mode is already running for this trial.', 'AUTO_MODE_ALREADY_RUNNING');
          }
        }
        if (!trial) {
          throw AppError.notFound('Trial not found.');
        }
        await assertManualStartAllowed('trial', trial.id); // [resume]

        const trialLockStatus = await remediationCycleLockService.getLockStatus(jobId);
        if (trialLockStatus.inProgress) {
          throw lockHeldError(trialLockStatus);
        }

        // Fire-and-forget -- client polls the status endpoint below. Runs on
        // the worker process via the auto-remediation queue when available
        // (see enqueueOrRunAutoLoop above).
        const trialId = trial.id;
        enqueueOrRunAutoLoop('trial', trialId, new ComparisonTrialAutoRemediationDriver(trialId));

        res.status(202).json({
          success: true,
          data: { status: 'running', message: 'Auto-remediation loop started. Poll GET /api/v1/pdf/:jobId/auto-mode/status for progress.' },
        });
        return;
      }

      // No trial -- the production, job-native path. The job is already
      // confirmed owned by the caller's tenant (authorizeJob), so there's
      // nothing else to gate on; an explicit POST to this endpoint IS the
      // opt-in.
      let run = await prisma.pdfAutoRemediationRun.findUnique({ where: { jobId } });
      if (run?.autoStatus === 'running') {
        await autoRemediationLoopService.reconcileIfOrphanedJobRun(run.id);
        run = await prisma.pdfAutoRemediationRun.findUnique({ where: { id: run.id } });
        if (run?.autoStatus === 'running') {
          throw AppError.conflict('Auto mode is already running for this job.', 'AUTO_MODE_ALREADY_RUNNING');
        }
      }
      if (run) await assertManualStartAllowed('jobRun', run.id); // [resume]

      const jobRunLockStatus = await remediationCycleLockService.getLockStatus(jobId);
      if (jobRunLockStatus.inProgress) {
        throw lockHeldError(jobRunLockStatus);
      }

      const body = (req.body ?? {}) as NonNullable<StartAutoModeBody>;
      run = await prisma.pdfAutoRemediationRun.upsert({
        where: { jobId },
        create: {
          jobId,
          ...(body.autoMaxRounds !== undefined && { autoMaxRounds: body.autoMaxRounds }),
          ...(body.autoCostLimitUsd !== undefined && { autoCostLimitUsd: body.autoCostLimitUsd }),
          ...(body.autoColorContrastMode !== undefined && { autoColorContrastMode: body.autoColorContrastMode }),
          ...(body.autoAltTextMode !== undefined && { autoAltTextMode: body.autoAltTextMode }),
          ...(body.autoLinkTextMode !== undefined && { autoLinkTextMode: body.autoLinkTextMode }),
          ...(body.autoBookmarkMode !== undefined && { autoBookmarkMode: body.autoBookmarkMode }),
        },
        update: {
          ...(body.autoMaxRounds !== undefined && { autoMaxRounds: body.autoMaxRounds }),
          ...(body.autoCostLimitUsd !== undefined && { autoCostLimitUsd: body.autoCostLimitUsd }),
          ...(body.autoColorContrastMode !== undefined && { autoColorContrastMode: body.autoColorContrastMode }),
          ...(body.autoAltTextMode !== undefined && { autoAltTextMode: body.autoAltTextMode }),
          ...(body.autoLinkTextMode !== undefined && { autoLinkTextMode: body.autoLinkTextMode }),
          ...(body.autoBookmarkMode !== undefined && { autoBookmarkMode: body.autoBookmarkMode }),
        },
      });

      const runId = run.id;
      enqueueOrRunAutoLoop('jobRun', runId, new JobAutoRemediationDriver(runId));

      res.status(202).json({
        success: true,
        data: { status: 'running', message: 'Auto-remediation loop started. Poll GET /api/v1/pdf/:jobId/auto-mode/status for progress.' },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/auto-mode/status
   */
  async getStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;

      let trial = await prisma.comparisonTrial.findUnique({ where: { ninjaJobId: jobId } });
      if (trial) {
        if (trial.autoStatus === 'running') {
          await autoRemediationLoopService.reconcileIfOrphaned(trial.id);
          trial = (await prisma.comparisonTrial.findUnique({ where: { id: trial.id } })) ?? trial;
        }

        res.json({
          success: true,
          data: {
            mode: trial.mode,
            ...reportedAutoStatus(trial),
            autoStartedAt: trial.autoStartedAt,
            autoRoundsCompleted: trial.autoRoundsCompleted,
            autoMaxRounds: trial.autoMaxRounds,
            autoCostSpentUsd: trial.autoCostSpentUsd,
            autoCostLimitUsd: trial.autoCostLimitUsd,
            // null means "inherits tenant/default config" -- normalized
            // through the same allowlist the loop itself uses, so a corrupted
            // stored value (only reachable via direct DB tampering) reports as
            // null rather than an unrecognized string.
            autoColorContrastMode: resolveColorContrastMode(trial.autoColorContrastMode) ?? null,
            // ComparisonTrial has no autoAltTextMode column -- always
            // inherits the tenant/default altTextMode (see
            // ComparisonTrialAutoRemediationDriver.getRoundState).
            autoAltTextMode: null,
          },
        });
        return;
      }

      // No trial -- the production, job-native path. No row yet means auto
      // mode has never been started for this job; report the same shape
      // with "never run" defaults rather than 404ing, since (unlike the
      // trial path) this is the expected, common state for a job nobody has
      // opted into Auto Mode for yet.
      let run = await prisma.pdfAutoRemediationRun.findUnique({ where: { jobId } });

      // Real err.message + first stack frame for the loop's own last
      // 'error' stop (see AutoRemediationLoopService.startAutoLoop's own
      // write site, auto-remediation-loop.service.ts) -- only ever
      // meaningful when autoStopReason is 'error', but harmless to
      // resolve unconditionally here since every branch below reports it.
      const jobOutput = (await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } }))?.output as
        | Record<string, unknown>
        | null
        | undefined;
      const autoLoopLastError = jobOutput?.autoLoopLastError ?? null;
      // The upload-time analysis's cost: the job's recorded spend, reported
      // apart from the Auto Mode budget (never counted against it).
      const uploadAnalysisCostUsd =
        (jobOutput?.aiAnalysisStats as { uploadAnalysisCostUsd?: number } | undefined)?.uploadAnalysisCostUsd ?? null;

      // Resolved once up front so every branch below can report it --
      // previously neither flag was visible anywhere once a run existed
      // (only `pendingFullAutoMode`, and only pre-start), so there was no
      // way to tell from the Audit Results page whether the run actually in
      // flight had Full Auto Mode / Auto-escalate-on-stall on. Real
      // incident (2026-11-16): an apparently-recurring stall with no
      // escalation looked like a live bug when it was actually a stale page
      // view of an old job whose settings nobody could see to compare.
      const aiRemediationConfig = await getEffectiveAiRemediationConfig(req.job!.tenantId);
      const fullAutoModeEffective = resolveFullAutoMode(req.job!.fullAutoMode, aiRemediationConfig.fullAutoModeDefault);
      const autoEscalateOnStallEffective = resolveEscalateOnStall(req.job!.autoEscalateOnStall, aiRemediationConfig.autoEscalateOnStallDefault);

      // autoStatus is null both when no row exists yet and when one does
      // but the loop hasn't made its first write yet (schema: 'running' |
      // 'stopped' | null -- "never started"). Either way, Full Auto Mode
      // may still auto-start this job on its own once the initial audit +
      // AI analysis complete (accessibility.processor.ts) -- resolve it the
      // same way that trigger does and report it as `pendingFullAutoMode`,
      // so ninja-frontend's useAutoModeStatus (whose refetchInterval
      // otherwise stops polling for good the instant it sees ANY
      // non-'running' snapshot) knows to keep polling for a transition
      // nothing on the client ever requested. Real bug, caught live
      // (2026-11-14): a page left open since upload never saw a
      // Full-Auto-Mode run start OR finish, because its very first fetch --
      // taken right after upload, long before the trigger fires -- always
      // raced ahead of it and disabled the interval permanently.
      if (!run || run.autoStatus === null) {
        res.json({
          success: true,
          data: {
            mode: run ? 'auto' : 'manual',
            autoStatus: null,
            autoStopReason: run?.autoStopReason ?? null,
            autoStartedAt: run?.autoStartedAt ?? null,
            autoRoundsCompleted: run?.autoRoundsCompleted ?? 0,
            autoMaxRounds: run?.autoMaxRounds ?? 10,
            autoCostSpentUsd: run?.autoCostSpentUsd ?? 0,
            autoCostInRoundUsd: 0,
            autoCostLimitUsd: run?.autoCostLimitUsd ?? 2.0,
            uploadAnalysisCostUsd,
            autoColorContrastMode: run ? resolveColorContrastMode(run.autoColorContrastMode) ?? null : null,
            autoAltTextMode: run ? resolveAltTextMode(run.autoAltTextMode) ?? null : null,
            autoLinkTextMode: run ? resolveLinkTextMode(run.autoLinkTextMode) ?? null : null,
            autoBookmarkMode: run ? resolveBookmarkMode(run.autoBookmarkMode) ?? null : null,
            autoStallEscalated: run?.autoStallEscalated ?? false,
            pendingFullAutoMode: fullAutoModeEffective,
            fullAutoModeEffective,
            autoEscalateOnStallEffective,
            autoLoopLastError,
          },
        });
        return;
      }

      if (run.autoStatus === 'running') {
        await autoRemediationLoopService.reconcileIfOrphanedJobRun(run.id);
        run = (await prisma.pdfAutoRemediationRun.findUnique({ where: { id: run.id } })) ?? run;
      }

      // The running round's analysis spend, not yet billed (live-spend.ts):
      // added to the billed total while the run is running, and reported on
      // its own too.
      const autoCostInRoundUsd = liveSpendUsd(jobOutput, run.autoStatus === 'running');

      res.json({
        success: true,
        data: {
          mode: 'auto',
          ...reportedAutoStatus(run),
          autoStartedAt: run.autoStartedAt,
          autoRoundsCompleted: run.autoRoundsCompleted,
          autoMaxRounds: run.autoMaxRounds,
          autoCostSpentUsd: Math.round((run.autoCostSpentUsd + autoCostInRoundUsd) * 1_000_000) / 1_000_000,
          autoCostInRoundUsd,
          autoCostLimitUsd: run.autoCostLimitUsd,
          uploadAnalysisCostUsd,
          autoColorContrastMode: resolveColorContrastMode(run.autoColorContrastMode) ?? null,
          autoAltTextMode: resolveAltTextMode(run.autoAltTextMode) ?? null,
          autoLinkTextMode: resolveLinkTextMode(run.autoLinkTextMode) ?? null,
          autoBookmarkMode: resolveBookmarkMode(run.autoBookmarkMode) ?? null,
          autoStallEscalated: run.autoStallEscalated,
          fullAutoModeEffective,
          autoEscalateOnStallEffective,
          autoLoopLastError,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/auto-mode/stop
   * Cooperative stop: honored at the top of the loop's next round, never
   * mid-round, so a stop request never leaves the PDF half-applied.
   */
  async stop(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;

      let trial = await prisma.comparisonTrial.findUnique({ where: { ninjaJobId: jobId } });
      if (trial) {
        if (trial.autoStatus === 'running') {
          await autoRemediationLoopService.reconcileIfOrphaned(trial.id);
          trial = (await prisma.comparisonTrial.findUnique({ where: { id: trial.id } })) ?? trial;
        }
        // [resume] Stop on an interrupted run cancels its pending resume.
        if (trial.autoStatus === 'interrupted') {
          if (await autoModeResumeService.cancelInterruptedRun('trial', trial.id, 'manual_stop')) {
            res.json({ success: true, data: { message: 'Auto mode stopped. Its pending automatic resume was cancelled.' } });
            return;
          }
          trial = (await prisma.comparisonTrial.findUnique({ where: { id: trial.id } })) ?? trial;
        }

        if (trial.autoStatus !== 'running') {
          res.json({ success: true, data: { message: 'Auto mode is not currently running.' } });
          return;
        }

        await prisma.comparisonTrial.update({
          where: { id: trial.id },
          data: { autoStopRequested: true },
        });

        res.json({ success: true, data: { message: 'Stop requested. The loop will stop after its current round finishes.' } });
        return;
      }

      // No trial -- the production, job-native path.
      let run = await prisma.pdfAutoRemediationRun.findUnique({ where: { jobId } });
      if (!run) {
        res.json({ success: true, data: { message: 'Auto mode is not currently running.' } });
        return;
      }

      if (run.autoStatus === 'running') {
        await autoRemediationLoopService.reconcileIfOrphanedJobRun(run.id);
        run = (await prisma.pdfAutoRemediationRun.findUnique({ where: { id: run.id } })) ?? run;
      }
      // [resume] Stop on an interrupted run cancels its pending resume.
      if (run.autoStatus === 'interrupted') {
        if (await autoModeResumeService.cancelInterruptedRun('jobRun', run.id, 'manual_stop')) {
          res.json({ success: true, data: { message: 'Auto mode stopped. Its pending automatic resume was cancelled.' } });
          return;
        }
        run = (await prisma.pdfAutoRemediationRun.findUnique({ where: { id: run.id } })) ?? run;
      }

      if (run.autoStatus !== 'running') {
        res.json({ success: true, data: { message: 'Auto mode is not currently running.' } });
        return;
      }

      await prisma.pdfAutoRemediationRun.update({
        where: { id: run.id },
        data: { autoStopRequested: true },
      });

      res.json({ success: true, data: { message: 'Stop requested. The loop will stop after its current round finishes.' } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/auto-mode/budget-estimate
   * Suggested autoCostLimitUsd for this job, derived from real historical
   * spend on similarly-sized documents instead of the flat $2.00 default --
   * see auto-mode-budget-estimate.service.ts. Requires this job's own audit
   * to already be complete; returns the flat default (confidence: 'low')
   * rather than an error when it isn't.
   */
  async getBudgetEstimate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;

      const estimate = await estimateBudgetForJob(jobId);
      res.json({ success: true, data: estimate });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/settings
   * Reports this job's own `fullAutoMode`/`autoEscalateOnStall` overrides
   * alongside the tenant default and the effective (resolved) value for
   * each -- previously fullAutoMode was set-and-forget at upload time with
   * no way to see or change it afterward; this and updateJobSettings below
   * give both per-job overrides a real, visible, editable-any-time home
   * (see the auto-escalate-on-stall design doc's "per-job override" section).
   * Changing either override after its own trigger moment has already
   * resolved for this job/run does nothing retroactively -- editable any
   * time, but only acts on what hasn't happened yet.
   */
  async getJobSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;

      const [job, aiRemediationConfig] = await Promise.all([
        prisma.job.findUnique({
          where: { id: jobId },
          select: { fullAutoMode: true, autoEscalateOnStall: true, fullQC: true, produceAccessibleEpub: true, epubIsbn: true, altTextAutoApplyThreshold: true },
        }),
        getEffectiveAiRemediationConfig(req.job!.tenantId),
      ]);
      if (!job) throw AppError.notFound('Job not found.');

      res.json({
        success: true,
        data: {
          fullAutoMode: {
            override: job.fullAutoMode,
            tenantDefault: aiRemediationConfig.fullAutoModeDefault,
            effective: resolveFullAutoMode(job.fullAutoMode, aiRemediationConfig.fullAutoModeDefault),
          },
          autoEscalateOnStall: {
            override: job.autoEscalateOnStall,
            tenantDefault: aiRemediationConfig.autoEscalateOnStallDefault,
            effective: resolveEscalateOnStall(job.autoEscalateOnStall, aiRemediationConfig.autoEscalateOnStallDefault),
          },
          altTextAutoApplyThreshold: altTextThresholdSetting(job.altTextAutoApplyThreshold, aiRemediationConfig.altTextAutoApplyThreshold),
          // Read-only here, unlike the two above -- fullQC is set once at
          // upload time and deliberately has no PATCH support (see the Full
          // QC design decision, 2026-11-16).
          fullQC: {
            override: job.fullQC,
            tenantDefault: aiRemediationConfig.fullQCDefault,
            effective: resolveFullQC(job.fullQC, aiRemediationConfig.fullQCDefault),
          },
          // EPUB-from-certified-PDF -- editable via PATCH /settings/epub.
          produceAccessibleEpub: {
            override: job.produceAccessibleEpub,
            tenantDefault: aiRemediationConfig.epubFromPdfDefault,
            effective: resolveProduceAccessibleEpub(job.produceAccessibleEpub, aiRemediationConfig.epubFromPdfDefault),
          },
          epubIsbn: job.epubIsbn,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /pdf/:jobId/settings
   * Updates any of the overrides; omitted fields are left untouched. A
   * field set to `null` explicitly resets that override back to "inherit
   * the tenant default" (distinct from omitting it, which leaves whatever
   * value was already there).
   *
   * When the alt-text threshold override changes, the job's stored AI alt
   * drafts are reconciled with the threshold it now runs under
   * (reconcileAltTextAutoApplyThreshold) and the response carries
   * `altTextReconcile: { held, released, appliedBefore, deferred }`. While
   * Auto Mode is running, no draft is changed under it (deferred: true):
   * applied drafts are still counted, and the next round's approve step
   * holds and releases the rest.
   */
  async updateJobSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const jobId = req.job!.id;
      const body = (req.body ?? {}) as NonNullable<UpdateJobSettingsBody>;
      const previousThresholdOverride = jobAltTextAutoApplyThreshold(req.job!.altTextAutoApplyThreshold);
      const thresholdOverrideChanged =
        body.altTextAutoApplyThreshold !== undefined && body.altTextAutoApplyThreshold !== previousThresholdOverride;

      const [job, aiRemediationConfig] = await Promise.all([
        prisma.job.update({
          where: { id: jobId },
          data: {
            ...(body.fullAutoMode !== undefined && { fullAutoMode: body.fullAutoMode }),
            ...(body.autoEscalateOnStall !== undefined && { autoEscalateOnStall: body.autoEscalateOnStall }),
            ...(body.altTextAutoApplyThreshold !== undefined && { altTextAutoApplyThreshold: body.altTextAutoApplyThreshold }),
          },
          select: { fullAutoMode: true, autoEscalateOnStall: true, altTextAutoApplyThreshold: true },
        }),
        getEffectiveAiRemediationConfig(req.job!.tenantId),
      ]);

      let altTextReconcile: Awaited<ReturnType<typeof reconcileAltTextAutoApplyThreshold>> | undefined;
      if (thresholdOverrideChanged) {
        const tenantThreshold = aiRemediationConfig.altTextAutoApplyThreshold;
        const before = effectiveAltTextAutoApplyThreshold(previousThresholdOverride, tenantThreshold);
        const after = effectiveAltTextAutoApplyThreshold(job.altTextAutoApplyThreshold, tenantThreshold);
        try {
          const lock = await remediationCycleLockService.getLockStatus(jobId);
          altTextReconcile = await reconcileAltTextAutoApplyThreshold(jobId, after, {
            trigger: 'settings',
            thresholdChanged: before !== after,
            // Releases only under the alt-text mode the job's last analysis
            // ran under (effectiveAiRemediationModes, which includes the
            // untagged-PDF downgrade); none stored releases nothing.
            altTextMode: storedAltTextMode(req.job!.output),
            deferRowChanges: lock.inProgress,
          });
        } catch (reconcileError) {
          // The override is saved; a retry would see no change and skip
          // this. Report it deferred: the next Auto Mode round's approve
          // step reconciles the drafts.
          logger.warn(
            `[PdfAutoMode] job ${jobId}: alt-text threshold reconcile failed after the override was saved: ` +
            `${reconcileError instanceof Error ? reconcileError.message : String(reconcileError)}`,
          );
          altTextReconcile = { held: 0, released: 0, appliedBefore: 0, deferred: true };
        }
      }

      res.json({
        success: true,
        data: {
          fullAutoMode: {
            override: job.fullAutoMode,
            tenantDefault: aiRemediationConfig.fullAutoModeDefault,
            effective: resolveFullAutoMode(job.fullAutoMode, aiRemediationConfig.fullAutoModeDefault),
          },
          autoEscalateOnStall: {
            override: job.autoEscalateOnStall,
            tenantDefault: aiRemediationConfig.autoEscalateOnStallDefault,
            effective: resolveEscalateOnStall(job.autoEscalateOnStall, aiRemediationConfig.autoEscalateOnStallDefault),
          },
          altTextAutoApplyThreshold: altTextThresholdSetting(job.altTextAutoApplyThreshold, aiRemediationConfig.altTextAutoApplyThreshold),
          ...(altTextReconcile && { altTextReconcile }),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /pdf/:jobId/settings/epub
   * Turns "Also produce accessible EPUB" on/off (null = back to the tenant
   * default) and/or sets the EPUB ISBN, at any time after upload. Behind
   * authorizeJobForTeamLeaderAction, so the owner's Team Leader can do it
   * too -- that's why it isn't part of PATCH /settings above (owner/ADMIN
   * only). Omitted fields are left untouched. PDF jobs only.
   *
   * Switching the flag on for an already-certified job starts the EPUB
   * build (Q3; B4 gate, converter from Phase 1). Cancelling a build when it
   * is switched off before delivery comes with the EPUB job (Phase 1).
   */
  async updateJobEpubSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      if (req.job!.type !== 'PDF_ACCESSIBILITY') {
        throw AppError.badRequest('EPUB settings apply to PDF accessibility jobs only', 'NOT_A_PDF_JOB');
      }
      const body = (req.body ?? {}) as UpdateJobEpubSettingsBody;
      const epubIsbn = parseEpubIsbnField(body.epubIsbn);
      const printIsbn = parsePrintIsbnField(body.printIsbn);
      // The print and EPUB editions never share an ISBN.
      const nextEpub = epubIsbn !== undefined ? epubIsbn : req.job!.epubIsbn;
      const nextPrint = printIsbn !== undefined ? printIsbn : req.job!.printIsbn;
      if ((epubIsbn !== undefined || printIsbn !== undefined) && nextEpub && nextEpub === nextPrint) {
        throw AppError.badRequest("The print ISBN can't be the EPUB edition's ISBN", 'PRINT_ISBN_IS_EPUB_ISBN');
      }

      const [job, aiRemediationConfig] = await Promise.all([
        prisma.job.update({
          where: { id: req.job!.id },
          data: {
            ...(body.produceAccessibleEpub !== undefined && { produceAccessibleEpub: body.produceAccessibleEpub }),
            ...(epubIsbn !== undefined && { epubIsbn }),
            ...(printIsbn !== undefined && { printIsbn }),
          },
          select: { produceAccessibleEpub: true, epubIsbn: true, printIsbn: true, product: { select: { isbn: true } } },
        }),
        getEffectiveAiRemediationConfig(req.job!.tenantId),
      ]);

      const effective = resolveProduceAccessibleEpub(job.produceAccessibleEpub, aiRemediationConfig.epubFromPdfDefault);
      if (body.produceAccessibleEpub !== undefined && effective) {
        // Not awaited, and never fails the settings change.
        void requestEpubGenerationSafely(req.job!.id, 'flag-enabled', req.user.id);
      }

      res.json({
        success: true,
        data: {
          produceAccessibleEpub: {
            override: job.produceAccessibleEpub,
            tenantDefault: aiRemediationConfig.epubFromPdfDefault,
            effective,
          },
          epubIsbn: job.epubIsbn,
          printIsbn: { override: job.printIsbn, effective: effectivePrintIsbn(job.printIsbn, job.product?.isbn, job.epubIsbn) },
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

export const pdfAutoModeController = new PdfAutoModeController();
