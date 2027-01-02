/**
 * Auto Remediation Loop Service
 *
 * Drives a ComparisonTrial's "auto mode": loops analyze -> auto-approve ->
 * apply -> re-audit on a job until no AI-actionable fixes remain, or a
 * round-count / cumulative Gemini $ cost ceiling is hit, or the operator
 * requests a stop. Manual mode (an operator triggering each step by hand via
 * the existing controllers) is completely untouched by this service.
 *
 * Holds a single remediation-cycle lock (source 'auto_loop') for the entire
 * run rather than one lock per round, since triggerAnalysis/applyAll each
 * acquire and release their own short-lived lock and would 409 against each
 * other if driven back-to-back by a background loop -- this service calls
 * the underlying aiAnalysisService/pdfReauditService methods directly
 * instead, bypassing that per-endpoint lock acquisition entirely. Holding
 * one lock for the whole run also naturally blocks any concurrent manual
 * action on the same job (an operator clicking "Apply Fixes" mid-run gets
 * the same 409 as any other cycle conflict) with no new conflict handling
 * needed.
 */

import { Prisma } from '@prisma/client';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { aiAnalysisService } from './ai-analysis.service';
import { isRound1PartialReuse } from './round1-reuse';
import { LiveSpendRecorder, clearLiveSpend } from './live-spend';
import type { AnalysisCostGuard } from './analysis-cost-guard';
import { reconcileAltTextAutoApplyThreshold } from './alt-text-threshold-reconcile';
import { pdfReauditService } from './pdf-reaudit.service';
import { remediationCycleLockService, STALE_LOCK_MS } from './remediation-cycle-lock.service';
import { remediationCycleHistoryService, computeStuckSuggestionTypes } from './remediation-cycle-history.service';
import { fileStorageService } from '../storage/file-storage.service';
import { notificationService } from '../notification/notification.service';
import { drainSignal, drainTimeLeftMs, isDraining } from '../../workers/drain'; // [drain]
import { promotePendingRemediatedSave } from './remediated-save'; // [atomic-save]
import type { AuditIssue } from '../audit/base-audit.service';
import { areQueuesAvailable, getAutoRemediationQueue } from '../../queues';
import { getEffectiveAiRemediationConfig, DEFAULT_AI_REMEDIATION_CONFIG } from './ai-remediation-tenant-config.service';
import type { NotificationType } from '@prisma/client';
import { buildRegressionDetailsJson } from './regression-details';

/** Suggestion type that always requires manual approval, even in auto mode --
 * a wrong decorative classification silently suppresses image content
 * (sets alt="") rather than just producing an imperfect description, and
 * that failure is invisible on re-audit. Kept pending indefinitely; excluded
 * from the convergence check below so it never blocks the loop from ending. */
const ALWAYS_MANUAL_SUGGESTION_TYPE = 'alt-text-decorative';

const AUTO_MODE_ACTOR = 'auto-mode';

// Deliberately much shorter than remediationCycleLockService's own 5-minute
// lock heartbeat -- that one only has to beat STALE_LOCK_MS (20 min); this
// one has to beat how recently-stale evidence of a hard kill is still
// useful. 30s keeps the DB-write volume trivial (one job.update per round-
// phase, not per page/item) while still landing well inside the handful of
// seconds a container typically has between crossing its memory limit and
// the OOM killer actually firing.
const MEMORY_HEARTBEAT_INTERVAL_MS = 30 * 1000;

// Bundles the heartbeat's own setInterval handle with the event-loop-delay
// histogram that lives for the same lifetime (enabled on start, disabled on
// stop) -- see writeMemoryHeartbeat's own doc comment for why the histogram
// exists.
interface MemoryHeartbeatHandle {
  interval: NodeJS.Timeout;
  eventLoopDelay: ReturnType<typeof monitorEventLoopDelay>;
}

/**
 * Retries a possibly-transient null read up to 2 extra times (300ms, then
 * 600ms backoff) before accepting it as genuinely absent. Built for
 * getRoundState's own real incident: the driver's row has come back null
 * on a routine poll moments after an earlier read of the exact same row
 * succeeded (getConfig(), at loop startup) -- confirmed twice live
 * (2026-10-17, 2026-11-04), root cause still unconfirmed (a genuine
 * delete? a Neon serverless read-after-write/connection-pooling gap?).
 * Both incidents show the SAME signature: the loop stops with
 * stopReason: 'error' and no corresponding Remediation History entry
 * (this branch only ever logged to CloudWatch, never to that table),
 * after one or more rounds had already completed cleanly moments before.
 * A short retry costs nothing when the row really is gone (same null
 * result, just delayed ~900ms) and very likely recovers the loop when
 * it's transient -- a plain, self-contained retry rather than a shared
 * utility, since this is (so far) the only caller.
 */
async function retryNullableRead<T>(read: () => Promise<T | null>): Promise<T | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await read();
    if (result) return result;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  return null;
}

/** How many consecutive crash-recoveries (reconcileIfOrphaned/
 *  reconcileIfOrphanedJobRun finding a genuinely dead run) within
 *  CRASH_RECOVERY_LOOKBACK_MS get an automatic resume from maybeAutoResume
 *  below before giving up and leaving the run for manual review -- caps the
 *  blast radius of a document that dies (OOM or otherwise) on every
 *  attempt, so it can't be auto-resumed forever. */
const MAX_AUTO_CRASH_RESUMES = 2;
/** Rolling window maybeAutoResume counts recent 'orphan_reconciled' history
 *  events in. Deliberately not tied to the run's own autoStartedAt, which
 *  resets on every resume (see resetForNewRun) and would otherwise make
 *  each resume forget the crashes that came before it. */
const CRASH_RECOVERY_LOOKBACK_MS = 60 * 60 * 1000;

export type ColorContrastMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';
const VALID_COLOR_CONTRAST_MODES: ReadonlySet<string> = new Set(['guidance-only', 'disabled', 'apply-to-pdf']);

/** ComparisonTrial.autoColorContrastMode is nullable with no default: null
 * means "not explicitly overridden for this trial," which must inherit
 * whatever analyzeJob would already resolve to without a session override
 * (the tenant's own aiRemediation.colorContrastMode setting -- a real,
 * operator-configurable value, see tenant-config.controller.ts -- or the
 * backend default if the tenant hasn't set one either). Returns undefined in
 * that case so the caller omits the override entirely, rather than forcing
 * a value that could silently clobber tenant config. Also treats a stored
 * value outside the three the API actually accepts (only reachable via
 * direct DB tampering, since the PATCH endpoint validates against this same
 * enum) as "not set," for the same reason. */
export function resolveColorContrastMode(raw: string | null): ColorContrastMode | undefined {
  if (raw === null) return undefined;
  return VALID_COLOR_CONTRAST_MODES.has(raw) ? (raw as ColorContrastMode) : undefined;
}

export type AltTextMode = 'apply-to-pdf' | 'guidance-only';
const VALID_ALT_TEXT_MODES: ReadonlySet<string> = new Set(['apply-to-pdf', 'guidance-only']);

/** Same inherit semantics as resolveColorContrastMode above, for
 * PdfAutoRemediationRun.autoAltTextMode -- the per-job override for "this
 * client supplies their own alt text." Only PdfAutoRemediationRun has this
 * column (see its own schema doc comment); ComparisonTrialAutoRemediationDriver
 * always reports this field as null, so a trial always inherits the
 * tenant/default altTextMode. */
export function resolveAltTextMode(raw: string | null): AltTextMode | undefined {
  if (raw === null) return undefined;
  return VALID_ALT_TEXT_MODES.has(raw) ? (raw as AltTextMode) : undefined;
}

export type LinkTextMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';
const VALID_LINK_TEXT_MODES: ReadonlySet<string> = new Set(['guidance-only', 'disabled', 'apply-to-pdf']);

/** Same inherit semantics as resolveColorContrastMode/resolveAltTextMode
 * above, for PdfAutoRemediationRun.autoLinkTextMode -- added alongside
 * auto-escalate-on-stall (see resolveEscalateOnStall below), which needs a
 * per-run link-text override the loop previously had no way to set at all
 * (analyzeJob already accepted one; runRound never passed it). Like
 * autoAltTextMode, ComparisonTrial has no autoLinkTextMode column -- a trial
 * always inherits the tenant/default linkTextMode. */
export function resolveLinkTextMode(raw: string | null): LinkTextMode | undefined {
  if (raw === null) return undefined;
  return VALID_LINK_TEXT_MODES.has(raw) ? (raw as LinkTextMode) : undefined;
}

export type BookmarkMode = 'guidance-only' | 'disabled' | 'apply-to-pdf';
const VALID_BOOKMARK_MODES: ReadonlySet<string> = new Set(['guidance-only', 'disabled', 'apply-to-pdf']);

/** Same inherit semantics as resolveLinkTextMode above, for
 * PdfAutoRemediationRun.autoBookmarkMode -- added for the same reason:
 * regenerateGenericBookmarkTitles (pdf-structure-writer.service.ts) is a
 * deterministic, already-proven fixer with zero per-run override, sitting
 * idle behind bookmarkMode's tenant-wide guidance-only default on every
 * Auto Mode run. */
export function resolveBookmarkMode(raw: string | null): BookmarkMode | undefined {
  if (raw === null) return undefined;
  return VALID_BOOKMARK_MODES.has(raw) ? (raw as BookmarkMode) : undefined;
}

/**
 * Same inherit semantics as resolveColorContrastMode/resolveAltTextMode
 * above, for Job.fullAutoMode -- null means "inherit the tenant's own
 * aiRemediation.fullAutoModeDefault setting" (see
 * getEffectiveAiRemediationConfig in tenant-config.controller.ts), used by
 * pdf-audit.worker.ts's Full Auto Mode trigger right after the initial
 * audit completes.
 */
export function resolveFullAutoMode(jobOverride: boolean | null, tenantDefault: boolean): boolean {
  return jobOverride ?? tenantDefault;
}

/**
 * Same inherit-with-null semantics as resolveFullAutoMode above, for
 * Job.autoEscalateOnStall -- null means "inherit the tenant's own
 * aiRemediation.autoEscalateOnStallDefault setting". Resolved once per
 * startAutoLoop invocation (not per round): when true, a run that would
 * otherwise stop 'stalled' escalates its guidance-only
 * colorContrastMode/linkTextMode to apply-to-pdf for one more pass first
 * (see startAutoLoop's own stall-handling branch and
 * AutoRemediationDriver.escalateStalledModes).
 */
export function resolveEscalateOnStall(jobOverride: boolean | null, tenantDefault: boolean): boolean {
  return jobOverride ?? tenantDefault;
}

/**
 * Same inherit-with-null semantics as resolveFullAutoMode/resolveEscalateOnStall
 * above, for Job.fullQC -- null means "inherit the tenant's own
 * aiRemediation.fullQCDefault setting". Not an auto-loop behavior at all (it
 * gates visibility of the page-by-page structure-tag review UI), but kept
 * alongside the other two "job override ?? tenant default" resolvers since
 * this file is already the de facto home for all of them.
 */
export function resolveFullQC(jobOverride: boolean | null, tenantDefault: boolean): boolean {
  return jobOverride ?? tenantDefault;
}

/** A round that applies nothing still counts toward the round/cost ceilings
 * (analyzeJob still runs, still spends tokens) without making any progress --
 * e.g. every approved suggestion this round hit an unhandled suggestionType
 * or a missing value and applyApprovedSuggestions left it sitting at
 * 'approved' rather than resolving it. Left unchecked, the loop would keep
 * re-analyzing and re-approving the same stuck suggestion every round until
 * the round/cost ceiling silently absorbs the blame. Stopping distinctly
 * after this many consecutive no-progress rounds surfaces the real cause. */
const STALL_ROUND_LIMIT = 2;

/**
 * Absolute floor for "a round made real progress" -- see the stall check's
 * own doc comment at its call site for the magnitude-aware formula this is
 * half of (`max(STALL_MIN_NET_PROGRESS_FLOOR, remainingAtRoundStart *
 * autoStallMinProgressPercentDefault / 100)`). Real incident (2026-12):
 * the old sign-only check (`resolvedCount - regressionCount <=
 * 0`) treated any positive net progress, however tiny relative to the
 * document, as "not stalled" -- a run that nets +1 or +2 issues a round
 * against ~3,700 remaining kept going for 9 rounds (and most of a Gemini
 * budget) before two rounds finally landed at net <= 0 back to back. Not
 * tenant-configurable, unlike the percentage half -- a document-size-
 * relative floor wouldn't make sense as a flat percentage on its own for a
 * small document, and no incident has yet called for tuning it.
 */
const STALL_MIN_NET_PROGRESS_FLOOR = 5;

/**
 * Per-issue-code counts for a reaudit round's resolved/regressions arrays --
 * the breakdown behind resolvedCount/regressionCount that was previously
 * only ever visible in pdf-reaudit.service.ts's own log line
 * ("Regressions this round: CODE@pN, ..."), never persisted or surfaced in
 * the UI. Shared by both reaudit logEvent call sites below.
 */
/**
 * Issue codes the audit raises for a Figure (or image) with no alt text at
 * all: MATTERHORN-13-001 from pdf-alttext.validator.ts and
 * pdf-figure-structtree.validator.ts, and PDF-IMAGE-NO-ALT from
 * pdf-audit.service.ts's fallback validators. Generic or poor alt text
 * (MATTERHORN-13-004, ALT-TEXT-QUALITY) is not "no alt text".
 */
const FIGURE_NO_ALT_CODES: ReadonlySet<string> = new Set(['MATTERHORN-13-001', 'PDF-IMAGE-NO-ALT']);

/**
 * A Figure's identity across rounds for the extra-round rule: its page and
 * its box, rounded to whole points. Not its element id, which changes when
 * a later fix renumbers the page's MCIDs.
 */
function figureKey(issue: AuditIssue): string {
  const b = issue.boundingBox;
  return b
    ? `p${issue.pageNumber ?? '?'}:${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)}`
    : `p${issue.pageNumber ?? '?'}:${issue.element ?? issue.id}`;
}

function tallyByCode(issues: AuditIssue[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const issue of issues) {
    counts[issue.code] = (counts[issue.code] ?? 0) + 1;
  }
  return counts;
}

/** The single slowest validator lane this reaudit round, as { name,
 * durationMs } -- see RemediationCycleEvent.longestBlock's own doc
 * comment. Reaudit has no per-item breakdown the way apply_fixes does
 * (validator lanes, not individual suggestions), so the lane itself is
 * the finest grain available. Null when there's nothing to report (an
 * empty or missing timingByValidatorLaneMs). */
function longestValidatorLane(timingByValidatorLaneMs: Record<string, number> | undefined): { name: string; durationMs: number } | null {
  if (!timingByValidatorLaneMs) return null;
  let longest: { name: string; durationMs: number } | null = null;
  for (const [name, durationMs] of Object.entries(timingByValidatorLaneMs)) {
    if (!longest || durationMs > longest.durationMs) {
      longest = { name, durationMs };
    }
  }
  return longest;
}

export type AutoStopReason = 'converged' | 'round_limit' | 'budget_limit' | 'manual_stop' | 'stalled' | 'error';

// ─── [drain] Safe points for a graceful worker shutdown ─────────────────────
//
// On SIGTERM (workers/drain.ts) a run stops at the next safe point and is
// persisted autoStatus 'interrupted' -- resumable -- instead of 'stopped'.
// autoInterruptedStage says what the resume (PR 4) has to do first:
//   'starting' | 'before_round' | 'ai_analysis' | 'before_apply'
//       nothing of the current round reached the PDF: start a fresh round;
//   'apply_fixes'  (only when the drain budget ran out mid-apply)
//       committed iff job.output.remediatedSave.savedAt >= autoApplyStartedAt;
//       otherwise revert this pass's 'applied' rows
//       (pdfReauditService.revertUnpersistedApplies(jobId, autoApplyStartedAt));
//   'after_save' | 'reaudit'
//       the round's save is committed (postRemediationStatus 'pending'):
//       re-audit the saved file first.
// The remediation-cycle lock is released when the run is persisted. Work
// abandoned at 'ai_analysis'/'reaudit' (and, on budget expiry, 'apply_fixes')
// may keep running in the dying process until it exits, which Fargate
// guarantees within 120 s of SIGTERM -- so a resume must not start before
// autoInterruptedAt + 120 s.

export type AutoInterruptStage =
  | 'starting' | 'before_round' | 'ai_analysis' | 'before_apply' | 'apply_fixes' | 'after_save' | 'reaudit';

export interface AutoRemediationInterruption {
  stage: AutoInterruptStage;
  interruptedAt: Date;
  /** When this round's apply pass started; null if it hadn't. */
  applyStartedAt: Date | null;
  roundsCompleted: number;
  costSpentUsd: number;
}

/** Thrown at a safe point once the drain has started; startAutoLoop's catch turns it into 'interrupted'. */
export class AutoLoopDrainInterrupt extends Error {
  constructor(readonly stage: AutoInterruptStage) {
    super(`Auto Mode interrupted by worker shutdown (${stage})`);
    this.name = 'AutoLoopDrainInterrupt';
  }
}

/** Shared between startAutoLoop, runRound, the memory heartbeat and the shutdown waiter. */
interface AutoLoopStageRef {
  current: string;
  drainStage: AutoInterruptStage;
  applyStartedAt: Date | null;
  /** This round's finished AI analysis spend, not yet added to the run's
   *  costSpentUsd (the loop adds it only after runRound returns). An
   *  interruption bills it: the budget is the cost guard. */
  unbilledAnalysisCostUsd: number;
  /** The analysis abandoned at 'ai_analysis': resolves to its spend if it
   *  finishes in this (dying) process, null if it fails. */
  abandonedAnalysisSpend: Promise<number | null> | null;
  /** What is left of the run's budget for this round's analysis (set by the
   *  loop before each round); null means no cost guard. */
  analysisBudgetUsd: number | null;
  /** Set by runRound when the cost guard stopped this round's analysis. */
  analysisBudgetStop: { notAnalysed: number; spentUsd: number } | null;
}

/** The cost guard's stop for the round just run (runRound sets it on the shared ref). */
function analysisBudgetStopOf(stageRef: AutoLoopStageRef): AutoLoopStageRef['analysisBudgetStop'] {
  return stageRef.analysisBudgetStop;
}

/** Throws AutoLoopDrainInterrupt at a safe point between steps. */
function drainSafePoint(stage: AutoInterruptStage): void {
  if (isDraining()) throw new AutoLoopDrainInterrupt(stage);
}

/**
 * Awaits `work`, but gives up with AutoLoopDrainInterrupt as soon as the
 * drain starts. Only for steps that are safe to abandon (they commit
 * nothing the next round relies on): the AI analysis and the re-audit.
 * The abandoned promise's rejection is swallowed, never unhandled.
 */
async function untilDrain<T>(work: Promise<T>, stage: AutoInterruptStage): Promise<T> {
  work.catch(() => undefined);
  const signal = drainSignal();
  if (signal.aborted) throw new AutoLoopDrainInterrupt(stage);
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AutoLoopDrainInterrupt(stage));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface ActiveAutoLoop {
  driver: AutoRemediationDriver;
  jobId: string;
  cycleNumber: number;
  stageRef: AutoLoopStageRef;
  heartbeat: ReturnType<typeof remediationCycleLockService.startHeartbeat>;
  roundsCompleted: number;
  costSpentUsd: number;
  interruptPersisted: boolean;
  /** autoInterruptedAt of this process's interrupt write, if it wrote. */
  interruptRecordedAt: Date | null;
  done: Promise<void>;
  resolveDone: () => void;
}
// ─── [/drain] ────────────────────────────────────────────────────────────────

// ─── [resume] Continuing an 'interrupted' run (auto-mode-resume.service.ts) ──
/** A resumed run's first step finished the interrupted round (its save was
 *  committed and is now re-audited): counted like any completed round. Its
 *  AI spend is not here: the interruption already added it to the run's
 *  costSpentUsd (persistInterruption / billAbandonedAnalysis). */
export interface AutoResumeCompletedRound {
  resolvedCount: number;
  regressionCount: number;
}

/** Passed to startAutoLoop by the resume claimer (the run is already claimed
 *  'running' with autoResumeCount n+1); never by a fresh start. */
export interface AutoLoopResume {
  stage: AutoInterruptStage;
  applyStartedAt: Date | null;
  roundsCompleted: number;
  costSpentUsd: number;
  /** The run could not start (lock busy / not eligible): undo the claim. */
  notStarted(reason: 'lock_busy' | 'not_eligible'): Promise<void>;
  /** After the lock is acquired: is the claim still ours? */
  confirmClaim(): Promise<boolean>;
  /** Settles the interrupted round by stage; non-null if it completed it. */
  firstStep(jobId: string, cycleNumber: number): Promise<AutoResumeCompletedRound | null>;
  /** Clears autoInterrupted* once the first step is done. */
  clearInterruptFields(): Promise<void>;
}
// ─── [/resume] ───────────────────────────────────────────────────────────────

/**
 * Maps a terminal AutoStopReason to the operator notification it deserves.
 * 'converged' is a genuine success (nothing left to auto-fix); the two
 * ceilings and 'stalled' are each a real decision point (continue with a
 * higher limit, or move to manual review) rather than a failure, hence
 * SYSTEM_ALERT rather than JOB_FAILED; 'error' is the one case that's
 * actually broken. 'manual_stop' never reaches here -- the caller skips it
 * entirely (see startAutoLoop's own finally block).
 */
export function describeAutoLoopStop(
  stopReason: Exclude<AutoStopReason, 'manual_stop'>,
  docLabel: string,
  roundsCompleted: number,
  costSpentUsd: number,
  errorMessage: string | undefined,
  /** 'stalled' only: whether auto-escalate-on-stall already tried (and this
   *  is the SECOND stall, after escalation). */
  wasEscalated = false,
  /** 'stalled' only: top remaining suggestion type(s) still not apply-to-pdf,
   *  e.g. "color-contrast-fix (142)" -- from getStuckCategorySummary.
   *  Undefined when nothing stuck was found (or the lookup itself failed). */
  stuckCategorySummary?: string,
  /** 'converged' only: how many requiresManualReview rows still have no
   *  manualReviewCompletedAt (QC brief Theme B3, docs/qc/2026-11-23-ninja-
   *  qc-T1-brief.md) -- a complex diagram/chart whose short-alt
   *  baseline auto-applied, but whose long description (or a deliberate
   *  "keep the short alt" decision) no human has reviewed yet. These rows
   *  were never counted as actionable/stuck work by the loop itself (see
   *  the auto-loop's own appliedButUnresolved-mirroring exclusion), so
   *  "converged" is still the right word -- this just tells the operator
   *  there's still a manual step waiting. undefined/0 keeps the plain
   *  message. */
  unresolvedManualReviewCount?: number,
  /** 'budget_limit' only: the round's analysis stopped at the limit before
   *  every issue was analysed (AnalysisBudgetTracker). */
  budgetStop?: { notAnalysed: number; limitUsd: number },
): { type: NotificationType; title: string; message: string } {
  const spent = `$${costSpentUsd.toFixed(2)}`;
  const rounds = `${roundsCompleted} round${roundsCompleted === 1 ? '' : 's'}`;
  switch (stopReason) {
    case 'converged': {
      const manualReviewClause = unresolvedManualReviewCount
        ? ` -- ${unresolvedManualReviewCount} figure${unresolvedManualReviewCount === 1 ? '' : 's'} need manual alt text`
        : ' -- nothing left to fix automatically';
      return {
        type: 'JOB_COMPLETED',
        title: 'Auto Mode finished',
        message: `${docLabel} converged after ${rounds} (${spent} spent)${manualReviewClause}. Ready for your review.`,
      };
    }
    case 'round_limit':
      return {
        type: 'SYSTEM_ALERT',
        title: 'Auto Mode paused -- round limit reached',
        message: `${docLabel} hit its round limit after ${rounds} (${spent} spent), with more actionable work still found. Start another round or review progress so far.`,
      };
    case 'budget_limit':
      if (budgetStop) {
        const issues = `${budgetStop.notAnalysed} issue${budgetStop.notAnalysed === 1 ? ' was' : 's were'}`;
        return {
          type: 'SYSTEM_ALERT',
          title: 'Auto Mode paused -- budget limit reached',
          message:
            `${docLabel} reached its cost limit during analysis (${spent} spent of $${budgetStop.limitUsd.toFixed(2)}), so ${issues} ` +
            `not analysed. Everything analysed before the limit was kept and applied. To continue, start Auto Mode again and ` +
            `raise "Cost limit (USD)" in the Start Auto Remediation dialog; the next run picks up the issues not yet analysed.`,
        };
      }
      return {
        type: 'SYSTEM_ALERT',
        title: 'Auto Mode paused -- budget limit reached',
        message: `${docLabel} hit its cost limit after ${rounds} (${spent} spent), with more actionable work still found. Raise the budget or review progress so far.`,
      };
    case 'stalled': {
      const stuckClause = stuckCategorySummary ? ` -- remaining work is mostly ${stuckCategorySummary}` : '';
      const message = wasEscalated
        ? `${docLabel} stopped after ${rounds} (${spent} spent): already auto-escalated guidance-only fixes for one more pass, but still made no further progress${stuckClause}. Review what's left manually.`
        : `${docLabel} stopped after ${rounds} (${spent} spent): the last few rounds made no measurable progress${stuckClause}. Review what's left manually.`;
      return {
        type: 'SYSTEM_ALERT',
        title: 'Auto Mode paused -- no further progress',
        message,
      };
    }
    case 'error':
      return {
        type: 'JOB_FAILED',
        title: 'Auto Mode stopped on error',
        message: errorMessage
          ? `${docLabel} stopped after ${rounds} (${spent} spent): ${errorMessage}`
          : `${docLabel} stopped after ${rounds} (${spent} spent) due to an unexpected error.`,
      };
  }
}

/**
 * Driver abstraction for startAutoLoop -- lets the SAME loop body (below)
 * persist its state to either ComparisonTrial (an admin-created Comparison
 * Study trial) or PdfAutoRemediationRun (any job the caller owns, via
 * POST /pdf/:jobId/auto-mode/start) without either becoming a dependency of
 * the other. Extracted from what used to be startAutoLoop's own direct
 * prisma.comparisonTrial.* calls -- see ComparisonTrialAutoRemediationDriver
 * below for the zero-behavior-change wrapper of that exact logic.
 *
 * Deliberately does NOT cover reconcileIfOrphaned/reconcileIfOrphanedJobRun
 * above: both are controller-level plumbing (pdf-auto-mode.controller.ts's
 * start/status/stop handlers call the matching one before treating an
 * existing 'running' row as authoritative), not part of the loop body
 * itself. Both trial and job-run paths go through the exact same
 * reconcile-on-read pattern today -- there is no separate scheduler.
 */
export interface AutoRemediationConfig {
  jobId: string;
  tenantId: string;
  /** Job.autoEscalateOnStall -- null for ComparisonTrialAutoRemediationDriver
   *  (trials never escalate, regardless of the tenant default; see
   *  escalateStalledModes's own doc comment). Resolved once, before the
   *  round loop starts, via resolveEscalateOnStall. */
  autoEscalateOnStall: boolean | null;
}

export interface AutoRemediationRoundState {
  autoStopRequested: boolean;
  autoMaxRounds: number;
  autoCostLimitUsd: number;
  autoColorContrastMode: string | null;
  autoAltTextMode: string | null;
  autoLinkTextMode: string | null;
  autoBookmarkMode: string | null;
  /** Caps auto-escalate-on-stall at one attempt per run -- re-read fresh
   *  each round so a prior round's escalation is visible before the next
   *  stall check. Always false for ComparisonTrialAutoRemediationDriver. */
  autoStallEscalated: boolean;
}

export interface AutoRemediationDriver {
  /** Short label for log lines (e.g. `trial abc123`). Not a behavioral
   *  contract -- callers should not parse this string. */
  describe(): string;
  /** Resolves the job/tenant this run targets, and whether it's eligible to
   *  start at all (e.g. ComparisonTrial.mode === 'auto'). Null means refuse
   *  to start: the caller logs a warning and returns without acquiring a
   *  lock or marking anything running. */
  getConfig(): Promise<AutoRemediationConfig | null>;
  /** Fresh-run reset, called once after the lock is acquired and before the
   *  loop begins -- resets round/cost counters and records the start time,
   *  even over a previous run's leftover values. */
  resetForNewRun(startedAt: Date): Promise<void>;
  /** Re-reads the current per-round control values -- called once per loop
   *  iteration, before running a round (never mid-round). Null means the
   *  underlying record disappeared (e.g. deleted mid-run); the caller stops
   *  with 'error'. */
  getRoundState(): Promise<AutoRemediationRoundState | null>;
  /** Persists round progress after each completed round. */
  recordRoundProgress(roundsCompleted: number, costSpentUsd: number): Promise<void>;
  /** Terminal write, called from the loop's finally block (before the
   *  remediation-cycle lock is released -- see startAutoLoop's own comment
   *  on why that ordering matters). */
  markStopped(stopReason: AutoStopReason, stoppedAt: Date): Promise<void>;
  /** [drain] The ONE write for a run stopped at a drain safe point:
   *  autoStatus 'interrupted' plus where it stopped, keeping its round/cost
   *  counters. Only from 'running' (never overwrites a terminal state).
   *  Returns whether it wrote. */
  markInterrupted(info: AutoRemediationInterruption): Promise<boolean>;
  /** [drain] Adds the spend of an analysis abandoned at 'ai_analysis' that
   *  finished afterwards in the dying process, to the interruption recorded
   *  at `interruptedAt` only (atomic increment; no-op once the run has been
   *  resumed, restarted or stopped). Returns whether it wrote. */
  addAbandonedAnalysisSpend(costUsd: number, interruptedAt: Date): Promise<boolean>;
  /** Called once, right before the loop would otherwise stop 'stalled', when
   *  resolveEscalateOnStall resolved true and this run hasn't escalated yet.
   *  Sets colorContrastMode/linkTextMode/bookmarkMode to 'apply-to-pdf' and records that
   *  escalation happened (so a second stall stops for real). Returns true
   *  if it actually escalated something (the caller resets the stall
   *  counter and continues the loop); false means "not supported" --
   *  ComparisonTrialAutoRemediationDriver always returns false, since
   *  trials are the admin research-tooling path and deliberately don't
   *  participate in this (same reasoning as altTextMode's trial carve-out
   *  above).
   *
   *  Also gives every 'failed' AiAnalysis suggestion for `jobId` one fresh
   *  attempt budget (see JobAutoRemediationDriver's own implementation) --
   *  a stall is exactly the "something changed, worth another look" moment
   *  recordApplyFailure's own doc comment didn't have a hook for: a
   *  suggestion that failed in an early round because of some OTHER
   *  structural problem on its page may well succeed now if a later
   *  round's unrelated fix already cleared that blocker, but nothing ever
   *  gave it a second chance before this (real incident, X5.pdf,
   *  2026-11-20 -- see fixLinkMissingAnnotation's own apply history on that
   *  job: failed twice by round 2 citing an untagged /Artifact span that a
   *  later round's own fix resolved, then sat 'failed' for 8 more rounds). */
  escalateStalledModes(jobId: string): Promise<boolean>;
}

/**
 * Wraps the exact prisma.comparisonTrial.* calls startAutoLoop used to make
 * directly -- zero behavior change for Comparison Study. Every read/write,
 * in the same order, with the same data, as before this driver existed.
 */
export class ComparisonTrialAutoRemediationDriver implements AutoRemediationDriver {
  constructor(private readonly trialId: string) {}

  describe(): string {
    return `trial ${this.trialId}`;
  }

  async getConfig(): Promise<AutoRemediationConfig | null> {
    const trial = await prisma.comparisonTrial.findUnique({ where: { id: this.trialId } });
    if (!trial?.ninjaJobId || trial.mode !== 'auto') return null;
    const job = await prisma.job.findUnique({ where: { id: trial.ninjaJobId } });
    if (!job) return null;
    // Trials never escalate (see escalateStalledModes below) -- reporting
    // null here regardless of the underlying job's own autoEscalateOnStall
    // value keeps that decision in one place rather than two.
    return { jobId: trial.ninjaJobId, tenantId: job.tenantId, autoEscalateOnStall: null };
  }

  async resetForNewRun(startedAt: Date): Promise<void> {
    await prisma.comparisonTrial.update({
      where: { id: this.trialId },
      data: {
        autoStatus: 'running',
        autoStopReason: null,
        autoStopRequested: false,
        autoRoundsCompleted: 0,
        autoCostSpentUsd: 0,
        autoStartedAt: startedAt,
        autoStoppedAt: null,
        // [drain] a fresh start is not a resume
        autoInterruptedAt: null,
        autoInterruptedStage: null,
        autoApplyStartedAt: null,
        autoResumeCount: 0,
      },
    });
  }

  async getRoundState(): Promise<AutoRemediationRoundState | null> {
    const current = await retryNullableRead(() =>
      prisma.comparisonTrial.findUnique({ where: { id: this.trialId } })
    );
    if (!current) return null;
    return {
      autoStopRequested: current.autoStopRequested,
      autoMaxRounds: current.autoMaxRounds,
      autoCostLimitUsd: current.autoCostLimitUsd,
      autoColorContrastMode: current.autoColorContrastMode,
      // ComparisonTrial has no autoAltTextMode/autoLinkTextMode column -- the
      // admin research-trial flow always inherits the tenant/default mode;
      // only PdfAutoRemediationRun (below) supports these per-job overrides.
      autoAltTextMode: null,
      autoLinkTextMode: null,
      autoBookmarkMode: null,
      // Trials never escalate (see escalateStalledModes below) -- always
      // reporting false means the loop's stall check never even tries.
      autoStallEscalated: false,
    };
  }

  async recordRoundProgress(roundsCompleted: number, costSpentUsd: number): Promise<void> {
    await prisma.comparisonTrial.update({
      where: { id: this.trialId },
      data: { autoRoundsCompleted: roundsCompleted, autoCostSpentUsd: costSpentUsd },
    });
  }

  async markStopped(stopReason: AutoStopReason, stoppedAt: Date): Promise<void> {
    await prisma.comparisonTrial.update({
      where: { id: this.trialId },
      data: { autoStatus: 'stopped', autoStopReason: stopReason, autoStopRequested: false, autoStoppedAt: stoppedAt },
    });
  }

  /** [drain] See AutoRemediationDriver.markInterrupted. */
  async markInterrupted(info: AutoRemediationInterruption): Promise<boolean> {
    const result = await prisma.comparisonTrial.updateMany({
      where: { id: this.trialId, autoStatus: 'running' },
      data: {
        autoStatus: 'interrupted',
        autoInterruptedAt: info.interruptedAt,
        autoInterruptedStage: info.stage,
        autoApplyStartedAt: info.applyStartedAt,
        autoRoundsCompleted: info.roundsCompleted,
        autoCostSpentUsd: info.costSpentUsd,
      },
    });
    return result.count > 0;
  }

  /** [drain] See AutoRemediationDriver.addAbandonedAnalysisSpend. */
  async addAbandonedAnalysisSpend(costUsd: number, interruptedAt: Date): Promise<boolean> {
    const result = await prisma.comparisonTrial.updateMany({
      where: { id: this.trialId, autoStatus: 'interrupted', autoInterruptedAt: interruptedAt },
      data: { autoCostSpentUsd: { increment: costUsd } },
    });
    return result.count > 0;
  }

  /** Trials are the admin research-tooling path -- auto-escalate-on-stall is
   *  an operator-facing production feature, same carve-out this file
   *  already makes for altTextMode. Always a no-op, including the
   *  failed-suggestion retry the job-native driver's own implementation
   *  now also does on escalation -- trials deliberately don't participate
   *  in either. */
  async escalateStalledModes(): Promise<boolean> {
    return false;
  }
}

/**
 * Backs the loop with `PdfAutoRemediationRun` instead of `ComparisonTrial` --
 * the production, non-trial path (any job, started via
 * POST /pdf/:jobId/auto-mode/start when the job has no ComparisonTrial). This
 * table already existed (added for the batch-processing feature) with the
 * exact same auto-mode field set, just never had a driver written against it.
 *
 * No `mode` gate in getConfig() -- unlike ComparisonTrial, PdfAutoRemediationRun
 * has no `mode` column. The row's existence (created by the controller's own
 * upsert right before calling startAutoLoop) IS the opt-in signal; there's
 * nothing else to check eligibility against.
 */
export class JobAutoRemediationDriver implements AutoRemediationDriver {
  constructor(private readonly runId: string) {}

  describe(): string {
    return `job-run ${this.runId}`;
  }

  async getConfig(): Promise<AutoRemediationConfig | null> {
    const run = await prisma.pdfAutoRemediationRun.findUnique({ where: { id: this.runId } });
    if (!run) return null;
    const job = await prisma.job.findUnique({ where: { id: run.jobId } });
    if (!job) return null;
    return { jobId: run.jobId, tenantId: job.tenantId, autoEscalateOnStall: job.autoEscalateOnStall };
  }

  /** Also resets autoStallEscalated to false -- without this, a job that
   *  escalated once stayed permanently un-escalatable on every future
   *  start, contradicting escalateStalledModes' own doc comment ("one
   *  escalation attempt per run"): this field is only ever set true by
   *  escalateStalledModes and was never cleared anywhere else, so it
   *  silently meant "one escalation attempt ever for this job" instead.
   *  Real incident (X5.pdf, 2026-11-20): the original run
   *  escalated once, stalled again, and stopped; a fresh round started
   *  afterward inherited autoStallEscalated: true from that same row and
   *  would have skipped escalation entirely on a second stall, defeating
   *  the whole point of starting a fresh round to give stuck suggestions
   *  (see PR #847's retry-on-escalation fix) another chance. The
   *  apply-to-pdf mode flips escalateStalledModes also makes are
   *  deliberately NOT reset here -- those are a real, intentional
   *  "gentler settings didn't work" decision that should persist across
   *  restarts; only the one-shot gate resets. */
  async resetForNewRun(startedAt: Date): Promise<void> {
    await prisma.pdfAutoRemediationRun.update({
      where: { id: this.runId },
      data: {
        autoStatus: 'running',
        autoStopReason: null,
        autoStopRequested: false,
        autoRoundsCompleted: 0,
        autoCostSpentUsd: 0,
        autoStartedAt: startedAt,
        autoStoppedAt: null,
        // [drain] a fresh start is not a resume
        autoInterruptedAt: null,
        autoInterruptedStage: null,
        autoApplyStartedAt: null,
        autoResumeCount: 0,
        autoStallEscalated: false,
      },
    });
  }

  async getRoundState(): Promise<AutoRemediationRoundState | null> {
    const current = await retryNullableRead(() =>
      prisma.pdfAutoRemediationRun.findUnique({ where: { id: this.runId } })
    );
    if (!current) return null;
    return {
      autoStopRequested: current.autoStopRequested,
      autoMaxRounds: current.autoMaxRounds,
      autoCostLimitUsd: current.autoCostLimitUsd,
      autoColorContrastMode: current.autoColorContrastMode,
      autoAltTextMode: current.autoAltTextMode,
      autoLinkTextMode: current.autoLinkTextMode,
      autoBookmarkMode: current.autoBookmarkMode,
      autoStallEscalated: current.autoStallEscalated,
    };
  }

  async recordRoundProgress(roundsCompleted: number, costSpentUsd: number): Promise<void> {
    await prisma.pdfAutoRemediationRun.update({
      where: { id: this.runId },
      data: { autoRoundsCompleted: roundsCompleted, autoCostSpentUsd: costSpentUsd },
    });
  }

  async markStopped(stopReason: AutoStopReason, stoppedAt: Date): Promise<void> {
    await prisma.pdfAutoRemediationRun.update({
      where: { id: this.runId },
      data: { autoStatus: 'stopped', autoStopReason: stopReason, autoStopRequested: false, autoStoppedAt: stoppedAt },
    });
  }

  /** [drain] See AutoRemediationDriver.markInterrupted. */
  async markInterrupted(info: AutoRemediationInterruption): Promise<boolean> {
    const result = await prisma.pdfAutoRemediationRun.updateMany({
      where: { id: this.runId, autoStatus: 'running' },
      data: {
        autoStatus: 'interrupted',
        autoInterruptedAt: info.interruptedAt,
        autoInterruptedStage: info.stage,
        autoApplyStartedAt: info.applyStartedAt,
        autoRoundsCompleted: info.roundsCompleted,
        autoCostSpentUsd: info.costSpentUsd,
      },
    });
    return result.count > 0;
  }

  /** [drain] See AutoRemediationDriver.addAbandonedAnalysisSpend. */
  async addAbandonedAnalysisSpend(costUsd: number, interruptedAt: Date): Promise<boolean> {
    const result = await prisma.pdfAutoRemediationRun.updateMany({
      where: { id: this.runId, autoStatus: 'interrupted', autoInterruptedAt: interruptedAt },
      data: { autoCostSpentUsd: { increment: costUsd } },
    });
    return result.count > 0;
  }

  /** Forces colorContrastMode/linkTextMode/bookmarkMode to 'apply-to-pdf' for
   *  the rest of this run and records that escalation happened, so a second stall stops
   *  for real instead of escalating again. Unconditional -- the caller
   *  (startAutoLoop) already checked resolveEscalateOnStall and
   *  !state.autoStallEscalated before calling this.
   *
   *  Also gives every 'failed' AiAnalysis row for this job one fresh
   *  attempt budget -- see the interface's own doc comment for why a stall
   *  is the right moment for this. Scoped to apply-to-pdf suggestions only
   *  (status 'failed' is never reached by guidance-only rows in the first
   *  place, since recordApplyFailure is only ever called from the apply
   *  path), and capped by this same one-escalation-per-run gate, so this
   *  can't compound into unbounded retries across a long-running job. */
  async escalateStalledModes(jobId: string): Promise<boolean> {
    await prisma.pdfAutoRemediationRun.update({
      where: { id: this.runId },
      data: { autoColorContrastMode: 'apply-to-pdf', autoLinkTextMode: 'apply-to-pdf', autoBookmarkMode: 'apply-to-pdf', autoStallEscalated: true },
    });
    await prisma.aiAnalysis.updateMany({
      where: { jobId, status: 'failed' },
      data: { status: 'approved', failedAttempts: 0, updatedAt: new Date() },
    });
    return true;
  }
}

class AutoRemediationLoopService {
  // ─── [drain] ──────────────────────────────────────────────────────────────
  /** Runs this process is executing, keyed by driver.describe(). */
  private readonly activeLoops = new Map<string, ActiveAutoLoop>();

  /** The run's ONE 'interrupted' write. Idempotent per run; never throws. */
  private async persistInterruption(entry: ActiveAutoLoop, stage: AutoInterruptStage): Promise<void> {
    if (entry.interruptPersisted) return;
    entry.interruptPersisted = true;
    const applyStarted = stage === 'apply_fixes' || stage === 'after_save' || stage === 'reaudit';
    const interruptedAt = new Date();
    try {
      const written = await entry.driver.markInterrupted({
        stage,
        interruptedAt,
        applyStartedAt: applyStarted ? entry.stageRef.applyStartedAt : null,
        roundsCompleted: entry.roundsCompleted,
        // The interrupted round's finished analysis was really paid for,
        // even though the round never completed: it counts toward the budget.
        costSpentUsd: entry.costSpentUsd + entry.stageRef.unbilledAnalysisCostUsd,
      });
      if (written) entry.interruptRecordedAt = interruptedAt;
      logger.warn(
        `[AutoRemediationLoop] ${entry.driver.describe()} (job ${entry.jobId}): ` +
          (written ? `interrupted by worker shutdown at '${stage}'` : `not 'running' any more, interruption at '${stage}' not recorded`),
      );
    } catch (err) {
      logger.warn(
        `[AutoRemediationLoop] Failed to record interruption of ${entry.driver.describe()} at '${stage}' (non-fatal -- reconciled later as an orphan): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * An analysis abandoned at 'ai_analysis' keeps running (and spending) in
   * this dying process. If it finishes before the process exits, add its
   * actual spend to the recorded interruption. Not awaited: the shutdown
   * doesn't wait for it, so an analysis still running at exit isn't billed
   * (its partial token count only exists inside analyzeJob).
   */
  private billAbandonedAnalysis(entry: ActiveAutoLoop): void {
    const pending = entry.stageRef.abandonedAnalysisSpend;
    const interruptedAt = entry.interruptRecordedAt;
    if (!pending || !interruptedAt) return;
    entry.stageRef.abandonedAnalysisSpend = null;
    void pending.then(async (costUsd) => {
      if (!costUsd || costUsd <= 0) return;
      const added = await entry.driver.addAbandonedAnalysisSpend(costUsd, interruptedAt);
      logger.info(
        `[AutoRemediationLoop] ${entry.driver.describe()} (job ${entry.jobId}): abandoned analysis finished after the interruption -- ` +
          (added ? `$${costUsd.toFixed(4)} added to the run's spend` : `$${costUsd.toFixed(4)} not added (run no longer at that interruption)`),
      );
    }).catch((err) => {
      logger.warn(`[AutoRemediationLoop] Failed to bill abandoned analysis for ${entry.driver.describe()} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Called on SIGTERM (workers/index.ts) after the drain has started. Waits,
   * up to `budgetMs`, for this process's runs to stop at a safe point (each
   * one persists itself 'interrupted' and releases its lock). A run still
   * busy when the budget runs out (in practice: mid-apply) is persisted
   * 'interrupted' at its current stage here, and its lock released.
   */
  async interruptLocalRunsForShutdown(budgetMs: number = drainTimeLeftMs()): Promise<void> {
    const running = [...this.activeLoops.values()];
    if (running.length === 0) return;
    logger.info(`[AutoRemediationLoop] Waiting up to ${Math.round(budgetMs / 1000)} s for ${running.length} Auto Mode run(s) to reach a safe point`);
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs); });
    await Promise.race([Promise.all(running.map((e) => e.done)), budget]);
    clearTimeout(timer);
    for (const entry of [...this.activeLoops.values()]) {
      remediationCycleLockService.stopHeartbeat(entry.heartbeat);
      await this.persistInterruption(entry, entry.stageRef.drainStage);
      await remediationCycleLockService.releaseLock(entry.jobId, entry.cycleNumber);
    }
  }
  // ─── [/drain] ─────────────────────────────────────────────────────────────

  /**
   * Reconciles a trial whose autoStatus is stuck at 'running' because the
   * process actually driving its loop died without reaching the `finally`
   * block in startAutoLoop below -- e.g. an ECS deployment drained the task
   * mid-round. autoStatus has no staleness recovery of its own; only that
   * `finally` block ever flips it back to 'stopped'. remediationCycleLock
   * Service's own lock (source 'auto_loop', heartbeat every 5 min, stale
   * after 20 -- see remediation-cycle-lock.service.ts) is the one liveness
   * signal a crashed run leaves behind: a genuinely-running loop is still
   * heartbeating it, so if that lock is free or stale, nothing is actually
   * driving this trial anymore and nothing else ever will reconcile it.
   *
   * Safe to call before every start/status/stop request -- a no-op both
   * when the run is genuinely still in progress and when it's already
   * terminal. Reusing the lock's own 20-minute staleness window means
   * detection can lag up to that long after a real crash; that matches the
   * lock's own accepted tradeoff rather than inventing a separate one.
   *
   * Deliberately scoped to ONLY the free/stale case -- an earlier version
   * also reconciled when the lock was actively held by a *different* source
   * (e.g. a manual analyze_job action that had reclaimed the auto-loop's
   * stale lock), reasoning that auto_loop was then provably dead. Codex
   * found that this introduced a worse problem than it solved: a client
   * seeing autoStatus flip to 'stopped' would reasonably start a new run,
   * but that run's own acquireLock would then fail against the *other*
   * source's still-valid lock, silently doing nothing despite the 202
   * response. Leaving autoStatus at 'running' in that situation is
   * cosmetically stale but never actionably wrong -- it corrects itself
   * within the same bounded window once that other operation's own lock
   * releases or goes stale.
   *
   * Two earlier attempts at fencing the free/stale write were both found
   * racy (CodeRabbit/Codex): a plain read-then-write has an application-level
   * gap a concurrent acquireLock can land in, and folding the check into the
   * write's own WHERE clause (a relation filter reading Job) narrows that
   * gap but still doesn't take a row lock on Job -- a concurrent acquireLock
   * (itself a plain UPDATE) isn't blocked by a read-only subquery elsewhere.
   * This version takes a real row lock instead: `SELECT ... FOR UPDATE`
   * inside a transaction (same pattern as pdf-remediation.controller.ts's
   * quick-fix endpoint) blocks any concurrent acquireLock attempt on this
   * job until the transaction commits, so the two can never interleave.
   */
  async reconcileIfOrphaned(trialId: string): Promise<boolean> {
    const trial = await prisma.comparisonTrial.findUnique({
      where: { id: trialId },
      select: { autoStatus: true, ninjaJobId: true, autoRoundsCompleted: true },
    });
    if (trial?.autoStatus !== 'running' || !trial.ninjaJobId) return false;
    const jobId = trial.ninjaJobId;
    const roundsCompletedBeforeReconcile = trial.autoRoundsCompleted;

    // Fast-path: skip the transaction entirely when the loop is obviously
    // still alive, avoiding pointless lock contention on the hot path
    // (frequent status polls while a run is healthy).
    const lockStatus = await remediationCycleLockService.getLockStatus(jobId);
    if (lockStatus.inProgress) return false;

    let lockedAtForReason: Date | null = null;
    const reconciled = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ remediationCycleLockedAt: Date | null }>>`
        SELECT "remediationCycleLockedAt" FROM "Job" WHERE id = ${jobId} FOR UPDATE
      `;
      const lockedAt = rows[0]?.remediationCycleLockedAt ?? null;
      lockedAtForReason = lockedAt;
      const staleThreshold = new Date(Date.now() - STALE_LOCK_MS);
      const stillOrphaned = lockedAt === null || lockedAt < staleThreshold;
      if (!stillOrphaned) return false; // a concurrent run acquired it while we were waiting for the row lock

      const result = await tx.comparisonTrial.updateMany({
        where: { id: trialId, autoStatus: 'running' },
        data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: new Date() },
      });
      if (result.count > 0) {
        logger.warn(
          `[AutoRemediationLoop] Reconciled orphaned run for trial ${trialId} (job ${jobId}) -- its lock is free/stale, so whatever process was running it must have died without cleaning up (e.g. an ECS deploy mid-round)`
        );
      }
      return result.count > 0;
    });
    if (reconciled) {
      // Explicitly released (not left to passively age past staleness,
      // which by construction has already happened by the time we get
      // here) so the lock is unambiguously free rather than a client
      // retrying having to reason about relative lock timestamps.
      //
      // Conditioned on remediationCycleLockedAt still equalling
      // lockedAtForReason -- the exact value read inside the FOR UPDATE
      // transaction above. A tiny window exists between that transaction
      // committing and this running; an unconditional clear here was found
      // (CodeRabbit/Codex) to be a real race, not just a clarity nicety: if
      // a concurrent acquireLock lands IN that window, it stamps a fresh
      // non-stale lockedAt for its own new cycle, and an unconditional
      // write here would wipe that brand-new lock out from under it --
      // exactly the lost-update this service exists to prevent, just with
      // the orphan-reconcile path as the culprit instead of a stale
      // release. Same compare-before-clear shape as releaseLock's own
      // cycleNumber check, keyed on the timestamp we actually observed
      // instead (we never acquired this lock ourselves, so we have no
      // cycleNumber token for it). A 0-row result means someone else
      // already touched it -- harmless no-op, not an error.
      await prisma.job.updateMany({
        where: { id: jobId, remediationCycleLockedAt: lockedAtForReason },
        data: { remediationCycleLockedAt: null, remediationCycleLockedBy: null },
      }).catch((err) => {
        logger.warn(`[AutoRemediationLoop] Failed to explicitly clear the lock after reconciling trial ${trialId} (non-fatal, already stale): ${err instanceof Error ? err.message : String(err)}`);
      });
      const reason = await this.buildOrphanReconcileReason(jobId, lockedAtForReason);
      await this.logInterruption(jobId, roundsCompletedBeforeReconcile + 1, 'orphan_reconciled', 'watchdog', reason);
    }
    return reconciled;
  }

  /**
   * Same orphan-recovery as reconcileIfOrphaned above, targeting
   * PdfAutoRemediationRun instead of ComparisonTrial -- the production,
   * non-trial path's equivalent. See that method's own doc comment for the
   * full reasoning (liveness via the remediation-cycle lock, the row-lock
   * transaction, and why this is deliberately scoped to only the free/stale
   * case); this is a direct structural mirror, not a new design.
   */
  async reconcileIfOrphanedJobRun(runId: string): Promise<boolean> {
    const run = await prisma.pdfAutoRemediationRun.findUnique({
      where: { id: runId },
      select: { autoStatus: true, jobId: true, autoRoundsCompleted: true },
    });
    if (run?.autoStatus !== 'running') return false;
    const jobId = run.jobId;
    const roundsCompletedBeforeReconcile = run.autoRoundsCompleted;

    const lockStatus = await remediationCycleLockService.getLockStatus(jobId);
    if (lockStatus.inProgress) return false;

    let lockedAtForReason: Date | null = null;
    const reconciled = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ remediationCycleLockedAt: Date | null }>>`
        SELECT "remediationCycleLockedAt" FROM "Job" WHERE id = ${jobId} FOR UPDATE
      `;
      const lockedAt = rows[0]?.remediationCycleLockedAt ?? null;
      lockedAtForReason = lockedAt;
      const staleThreshold = new Date(Date.now() - STALE_LOCK_MS);
      const stillOrphaned = lockedAt === null || lockedAt < staleThreshold;
      if (!stillOrphaned) return false;

      const result = await tx.pdfAutoRemediationRun.updateMany({
        where: { id: runId, autoStatus: 'running' },
        data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: new Date() },
      });
      if (result.count > 0) {
        logger.warn(
          `[AutoRemediationLoop] Reconciled orphaned run for job-run ${runId} (job ${jobId}) -- its lock is free/stale, so whatever process was running it must have died without cleaning up (e.g. an ECS deploy mid-round)`
        );
      }
      return result.count > 0;
    });
    if (reconciled) {
      // See reconcileIfOrphaned's own comment above for the race this
      // guards against and why it's conditioned on the exact lockedAt we
      // observed rather than an unconditional clear.
      await prisma.job.updateMany({
        where: { id: jobId, remediationCycleLockedAt: lockedAtForReason },
        data: { remediationCycleLockedAt: null, remediationCycleLockedBy: null },
      }).catch((err) => {
        logger.warn(`[AutoRemediationLoop] Failed to explicitly clear the lock after reconciling job-run ${runId} (non-fatal, already stale): ${err instanceof Error ? err.message : String(err)}`);
      });
      const reason = await this.buildOrphanReconcileReason(jobId, lockedAtForReason);
      await this.logInterruption(jobId, roundsCompletedBeforeReconcile + 1, 'orphan_reconciled', 'watchdog', reason);
    }
    return reconciled;
  }

  /**
   * Called from the auto-remediation worker's SIGTERM handler, before
   * worker.close() -- see failActiveAutoRemediationBeforeShutdown() in
   * workers/index.ts, the direct structural mirror of
   * failActiveJobsBeforeShutdown() already used for the accessibility queue.
   *
   * Unlike reconcileIfOrphaned/reconcileIfOrphanedJobRun above, this does
   * NOT wait for the remediation-cycle lock to go stale (up to 20 min): a
   * deploy-triggered shutdown is a definite, immediate death of whatever
   * round this worker had active, not a maybe-still-alive case those two
   * exist to distinguish. Real incident, 2026-10-14: a deploy SIGKILLed the
   * worker task mid-round and autoStatus sat at 'running' for ~11 hours
   * because nothing happened to poll the one endpoint that lazily triggers
   * reconciliation -- see reconcileAllOrphanedRuns below for the periodic
   * sweep that closes that gap for crashes (OOM, no graceful SIGTERM at all)
   * this function can't catch.
   *
   * Deliberately does not touch remediationCycleLockService's own lock --
   * left to go stale on its existing 20-minute timer (acquireLock's own OR
   * clause already treats a stale lock as free), same as every other crash
   * path. The only thing this fixes is autoStatus being wrong for however
   * long it takes a client to poll next.
   */
  async forceStopForShutdown(kind: 'trial' | 'jobRun', id: string): Promise<void> {
    try {
      if (kind === 'trial') {
        const result = await prisma.comparisonTrial.updateMany({
          where: { id, autoStatus: 'running' },
          data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: new Date() },
        });
        if (result.count > 0) {
          logger.warn(`[AutoRemediationLoop] Force-stopped trial ${id} for worker shutdown (deploy mid-round)`);
          const trial = await prisma.comparisonTrial.findUnique({
            where: { id },
            select: { ninjaJobId: true, autoRoundsCompleted: true },
          });
          if (trial?.ninjaJobId) {
            await this.logInterruption(trial.ninjaJobId, trial.autoRoundsCompleted + 1, 'force_stopped', 'shutdown');
          }
        }
      } else {
        const result = await prisma.pdfAutoRemediationRun.updateMany({
          where: { id, autoStatus: 'running' },
          data: { autoStatus: 'stopped', autoStopReason: 'error', autoStopRequested: false, autoStoppedAt: new Date() },
        });
        if (result.count > 0) {
          logger.warn(`[AutoRemediationLoop] Force-stopped job-run ${id} for worker shutdown (deploy mid-round)`);
          const run = await prisma.pdfAutoRemediationRun.findUnique({
            where: { id },
            select: { jobId: true, autoRoundsCompleted: true },
          });
          if (run) {
            await this.logInterruption(run.jobId, run.autoRoundsCompleted + 1, 'force_stopped', 'shutdown');
          }
        }
      }
    } catch (err) {
      logger.warn(
        `[AutoRemediationLoop] Failed to force-stop ${kind} ${id} during shutdown (non-fatal -- will self-heal via lock staleness + reconcileIfOrphaned): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Operational Reports Group 4 (reliability) -- see
   * OPERATIONAL_REPORTS_DESIGN.md. Records a deploy/crash-caused
   * interruption into the same append-only RemediationCycleEvent history
   * everything else in this file already writes to, instead of only
   * logger.warn() (CloudWatch-only, not queryable) as before. cycleNumber is
   * a best-effort "the round that was active when this happened" --
   * autoRoundsCompleted + 1, since the actual in-progress cycle number isn't
   * persisted anywhere this function can read it from. logEvent itself is
   * already non-fatal by design (see remediation-cycle-history.service.ts),
   * so no extra try/catch needed here.
   */
  private async logInterruption(
    jobId: string,
    cycleNumber: number,
    action: 'force_stopped' | 'orphan_reconciled',
    source: 'shutdown' | 'watchdog',
    errorMessage?: string,
  ): Promise<void> {
    await remediationCycleHistoryService.logEvent({
      jobId,
      cycleNumber,
      action,
      source,
      status: 'failed',
      errorMessage,
      startedAt: new Date(),
    });
  }

  /**
   * Builds a human-readable reason for an orphan_reconciled event --
   * before this, that event carried no diagnostic detail at all (real
   * gap, found live investigating T2's own crash, 2026-11-28: with
   * nothing captured here, pinning down WHY a run was orphaned needed
   * direct AWS CloudWatch access every time). Cross-references the
   * lock's own staleness against the job's last memory heartbeat (stage +
   * age) -- the SAME heartbeat writeMemoryHeartbeat's own doc comment
   * describes as the only evidence of what the process was doing right
   * before it vanished. Best-effort: a job with no heartbeat at all
   * (crashed before the first 30s tick) still gets a reason naming the
   * lock's own staleness alone.
   */
  private async buildOrphanReconcileReason(jobId: string, lockedAt: Date | null): Promise<string> {
    const lockDesc = lockedAt
      ? `lock last touched ${new Date(lockedAt).toISOString()} (stale beyond the ${Math.round(STALE_LOCK_MS / 60000)}min threshold)`
      : 'lock was never set (died before acquiring, or an earlier release left it null)';
    try {
      const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
      const heartbeat = (job?.output as Record<string, unknown> | null)?.memoryHeartbeat as
        | { stage?: string; at?: string; rssBytes?: number; eventLoopLagMaxMs?: number | null }
        | undefined;
      if (!heartbeat?.at) return `Orphaned: ${lockDesc}; no memory heartbeat recorded`;
      const ageMs = Date.now() - new Date(heartbeat.at).getTime();
      const rssMb = typeof heartbeat.rssBytes === 'number' ? `${Math.round(heartbeat.rssBytes / 1024 / 1024)}MB` : 'unknown';
      const lagMs = typeof heartbeat.eventLoopLagMaxMs === 'number' ? `${heartbeat.eventLoopLagMaxMs}ms` : 'unknown';
      return `Orphaned: ${lockDesc}; last heartbeat ${Math.round(ageMs / 1000)}s ago (stage: ${heartbeat.stage ?? 'unknown'}, RSS: ${rssMb}, event-loop lag: ${lagMs})`;
    } catch {
      return `Orphaned: ${lockDesc}; failed to read last heartbeat`;
    }
  }

  /**
   * Writes process RSS + whatever stage `stageRef.current` holds right now
   * onto job.output.memoryHeartbeat, same read-merge-write shape as every
   * other small observability field here (see aiAnalysisStats's own write
   * site for the established convention). A hard container kill (the
   * documented OOM class on 377-544 page documents, pdf.config.ts's own
   * auditLaneConcurrency comment) can't log anything at the moment of
   * death -- this heartbeat's last write, cross-referenced against its own
   * `at` timestamp, is the only evidence of what the process was doing and
   * how much memory it was holding right before it vanished. Non-fatal: a
   * missed tick just means slightly stale evidence next time, never worth
   * failing the round over.
   */
  private async writeMemoryHeartbeat(jobId: string, stage: string, eventLoopDelay: ReturnType<typeof monitorEventLoopDelay>): Promise<void> {
    try {
      // Real incident, 2026-11-28: T2 (T2.pdf, 377 pages) was
      // killed by the ECS health check during cycle1_apply_fixes while a
      // SECOND worker reached Redis fine in the same window (CloudWatch-
      // confirmed) -- not Redis being down, THIS worker's own event loop
      // blocked long enough that the health check's Redis ping never got a
      // chance to run. max/100 (ms) over the interval since the last reset
      // is the actual evidence; reset after every read so each heartbeat
      // reports ITS OWN interval's peak, not a running max since loop start.
      const maxLagMs = eventLoopDelay.max / 1e6;
      eventLoopDelay.reset();
      const memoryHeartbeat = {
        stage,
        rssBytes: process.memoryUsage().rss,
        eventLoopLagMaxMs: Number.isFinite(maxLagMs) ? Math.round(maxLagMs) : null,
        at: new Date().toISOString(),
      };
      // Only this key, in one UPDATE: this runs on a timer while other code
      // (AI analysis among it) writes Job.output, so reading the whole object
      // and writing it back could undo a key written in between. updatedAt is
      // set too, as the Prisma update did: the stale-job watchdog
      // (cleanupStalePdfJobs) reads it as proof the job is still alive.
      await prisma.$executeRaw`
        UPDATE "Job"
        SET "output" = jsonb_set(
              CASE WHEN jsonb_typeof("output") = 'object' THEN "output" ELSE '{}'::jsonb END,
              '{memoryHeartbeat}',
              ${JSON.stringify(memoryHeartbeat)}::jsonb,
              true
            ),
            "updatedAt" = NOW()
        WHERE "id" = ${jobId}`;
    } catch (err) {
      logger.warn(
        `[AutoRemediationLoop] Failed to write memory heartbeat for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** `stageRef` is a plain mutable object (not a string param) so the SAME
   *  reference can be read by this interval's own closure while runRound
   *  mutates `.current` as it moves between ai_analysis/apply_fixes/reaudit
   *  -- the heartbeat always reports whatever stage is active right now,
   *  not whatever it was when the interval was started. Also owns the
   *  event-loop-delay histogram's own lifecycle (enable on start, read +
   *  reset on every tick, disable on stop) -- see writeMemoryHeartbeat's
   *  own doc comment for why this was added. */
  private startMemoryHeartbeat(jobId: string, stageRef: { current: string }, intervalMs = MEMORY_HEARTBEAT_INTERVAL_MS): MemoryHeartbeatHandle {
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    eventLoopDelay.enable();
    const interval = setInterval(() => {
      void this.writeMemoryHeartbeat(jobId, stageRef.current, eventLoopDelay);
    }, intervalMs);
    return { interval, eventLoopDelay };
  }

  private stopMemoryHeartbeat(handle: MemoryHeartbeatHandle): void {
    clearInterval(handle.interval);
    handle.eventLoopDelay.disable();
  }

  /**
   * Periodic runtime safety net, called from the worker's watchdog interval
   * (same cadence as cleanupStalePdfJobs in workers/index.ts). Sweeps every
   * ComparisonTrial/PdfAutoRemediationRun row currently reporting
   * autoStatus: 'running' through reconcileIfOrphaned/reconcileIfOrphanedJobRun,
   * instead of relying on a client happening to poll the one status/start/
   * stop endpoint that triggers reconciliation today.
   *
   * Real incident, 2026-10-14: a deploy killed an in-flight auto-mode round;
   * nothing polled the right endpoint for ~11 hours, so autoStatus stayed at
   * 'running' the whole time even though the remediation-cycle lock itself
   * had gone stale after 20 minutes. forceStopForShutdown above covers a
   * graceful SIGTERM; this covers everything else (OOM kill, a crash with no
   * signal at all) the same way cleanupStalePdfJobs backstops
   * failActiveJobsBeforeShutdown for the accessibility queue.
   *
   * Each reconcile call is already a no-op for a genuinely still-running
   * trial (its lock is still fresh) or an already-terminal one, so this is
   * safe to run unconditionally on every tick with no extra guarding.
   */
  async reconcileAllOrphanedRuns(): Promise<void> {
    try {
      const [trials, runs] = await Promise.all([
        prisma.comparisonTrial.findMany({
          where: { autoStatus: 'running' },
          select: { id: true, ninjaJobId: true, autoStopRequested: true },
        }),
        prisma.pdfAutoRemediationRun.findMany({
          where: { autoStatus: 'running' },
          select: { id: true, jobId: true, autoStopRequested: true },
        }),
      ]);
      for (const trial of trials) {
        const reconciled = await this.reconcileIfOrphaned(trial.id).catch((err) => {
          logger.warn(`[AutoRemediationLoop] Periodic reconcile failed for trial ${trial.id}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        });
        if (reconciled && trial.ninjaJobId) {
          await this.maybeAutoResume('trial', trial.id, trial.ninjaJobId, trial.autoStopRequested).catch((err) => {
            logger.warn(`[AutoRemediationLoop] Auto-resume check failed for trial ${trial.id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }
      for (const run of runs) {
        const reconciled = await this.reconcileIfOrphanedJobRun(run.id).catch((err) => {
          logger.warn(`[AutoRemediationLoop] Periodic reconcile failed for job-run ${run.id}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        });
        if (reconciled) {
          await this.maybeAutoResume('jobRun', run.id, run.jobId, run.autoStopRequested).catch((err) => {
            logger.warn(`[AutoRemediationLoop] Auto-resume check failed for job-run ${run.id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }
    } catch (err) {
      logger.warn(`[AutoRemediationLoop] Periodic orphan-reconcile sweep failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Self-heals a job whose job.output.postRemediationStatus was left at
   * 'pending' forever. Real, confirmed incident (2026-10-29): a job's
   * downloadable remediated PDF was 12.8MB while its own stored
   * auditReport (and the "Role mapping"/alt-text results built from it)
   * still reflected a 9.66MB file, because the process that applied those
   * fixes died between two steps that are NOT atomic: saving the modified
   * PDF to storage (AiAnalysisService.applyApprovedSuggestions sets
   * postRemediationStatus: 'pending' synchronously, right after that
   * save) and the follow-up re-audit that's supposed to flip it to
   * 'complete'/'failed' once it finishes. That follow-up is fire-and-
   * forget in the apply_all HTTP endpoint (pdf-ai-analysis.controller.ts)
   * and merely awaited-within-the-same-process in the auto_loop path
   * (runRound above) -- a full process death (deploy, OOM, crash) in that
   * window leaves the exact same symptom either way, with nothing left
   * running to ever notice or retry it.
   *
   * Reuses the SAME free-or-stale remediation-cycle-lock check
   * reconcileIfOrphaned/reconcileAllOrphanedRuns already use for the
   * identical reason: a lock this job's own cycle still legitimately
   * holds proves its re-audit genuinely hasn't finished yet, so this must
   * never race a cycle that's still in flight. Goes one step further than
   * those two (which only ever flip a status flag) by re-acquiring that
   * SAME lock itself (source 'watchdog') before doing any work -- if a
   * real new cycle grabs it first, this job is simply skipped this tick
   * and that cycle's own completion will resolve it normally.
   */
  async reconcileStalePostRemediation(): Promise<void> {
    const staleThreshold = new Date(Date.now() - STALE_LOCK_MS);
    const candidates = await prisma.job.findMany({
      where: {
        output: { path: ['postRemediationStatus'], equals: 'pending' },
        OR: [
          { remediationCycleLockedAt: null },
          { remediationCycleLockedAt: { lt: staleThreshold } },
        ],
      },
      select: { id: true },
    });

    for (const { id: jobId } of candidates) {
      const lock = await remediationCycleLockService.acquireLock(jobId, 'watchdog', 'watchdog');
      if (!lock.acquired) continue; // a legitimate cycle just grabbed it -- let it finish normally

      const startedAt = new Date();
      try {
        // Re-check under the lock: another cycle may have already
        // resolved this between the findMany above and acquiring the
        // lock just now.
        const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
        const output = (latestJob?.output ?? {}) as Record<string, unknown>;
        if (output.postRemediationStatus !== 'pending') continue;

        const fileName = output.fileName as string | undefined;
        const remediatedFileUrl = output.remediatedFileUrl as string | undefined;
        if (!fileName || !remediatedFileUrl) {
          logger.warn(`[AutoRemediationLoop] Job ${jobId} stuck at postRemediationStatus 'pending' but has no remediated file recorded -- cannot reconcile, leaving as-is`);
          continue;
        }

        await promotePendingRemediatedSave(jobId); // [atomic-save] re-audit the committed file
        const buffer = await fileStorageService.getRemediatedFile(jobId, fileName);
        if (!buffer) {
          logger.warn(`[AutoRemediationLoop] Job ${jobId} stuck at postRemediationStatus 'pending' but its remediated file is missing from storage -- cannot reconcile, leaving as-is`);
          continue;
        }

        logger.warn(`[AutoRemediationLoop] Reconciling orphaned post-remediation re-audit for job ${jobId} -- postRemediationStatus stuck at 'pending' with a free/stale lock (the process that applied these fixes must have died before its own re-audit finished)`);

        // Deliberately NOT wrapped in its own try/catch to mark 'failed' on
        // a throw here -- unlike runRound's own direct reaudit call above,
        // this is a repeating watchdog sweep: a THROWN exception (as
        // opposed to a returned comparison.success: false, handled by the
        // write below) is left to the outer catch's existing log-and-retry
        // behavior on purpose, since it may be transient (a storage
        // blip) and the next tick is expected to simply succeed. The
        // NUL-byte case this investigation started from is fixed at its
        // real source (lib/prisma.ts's sanitizer), not here.
        const watchdogReauditEventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
        watchdogReauditEventLoopDelay.enable();
        const comparison = await pdfReauditService.reauditAndCompare(jobId, buffer, fileName);
        watchdogReauditEventLoopDelay.disable();
        const watchdogReauditMaxEventLoopLagMs = Math.round(watchdogReauditEventLoopDelay.max / 1e6);
        const freshJob = await prisma.job.findUnique({ where: { id: jobId } });
        const freshOutput = (freshJob?.output ?? {}) as Record<string, unknown>;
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
          cycleNumber: lock.cycleNumber!,
          action: 'reaudit',
          source: 'watchdog',
          status: comparison.success ? 'completed' : 'failed',
          resolvedCount,
          remainingCount,
          regressionCount,
          // No resolvedHistory available for this one-shot watchdog
          // recovery (it isn't part of the round loop's own accumulator),
          // so compareAuditResults reports every regression as newly
          // revealed by default -- see its own doc comment.
          trueRegressionCount: comparison.metrics.trueRegressionCount ?? 0,
          newlyRevealedCount: comparison.metrics.newlyRevealedCount ?? regressionCount,
          resolutionRate,
          resolvedByCode: tallyByCode(comparison.comparison.resolved),
          regressionsByCode: tallyByCode(comparison.comparison.regressions),
          trueRegressionsByCode: tallyByCode(comparison.comparison.trueRegressions ?? []),
          newlyRevealedByCode: tallyByCode(comparison.comparison.newlyRevealed ?? comparison.comparison.regressions),
          regressionDetailsJson: buildRegressionDetailsJson(comparison.comparison, 'newly_revealed'),
          errorMessage: comparison.success ? undefined : comparison.error,
          triggeredBy: 'watchdog',
          startedAt,
          parseMs: comparison.parseMs,
          timingByValidatorLaneMs: comparison.timingByValidatorLaneMs,
          maxEventLoopLagMs: Number.isFinite(watchdogReauditMaxEventLoopLagMs) ? watchdogReauditMaxEventLoopLagMs : undefined,
          longestBlock: longestValidatorLane(comparison.timingByValidatorLaneMs) ?? undefined,
        });
        logger.info(`[AutoRemediationLoop] Reconciled stale post-remediation status for job ${jobId}: ${resolvedCount} resolved, ${regressionCount} regressions`);
      } catch (err) {
        logger.warn(`[AutoRemediationLoop] Failed to reconcile stale post-remediation status for job ${jobId} (non-fatal -- will retry next watchdog tick): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        await remediationCycleLockService.releaseLock(jobId, lock.cycleNumber!);
      }
    }
  }

  /**
   * Called from reconcileAllOrphanedRuns, only when reconcileIfOrphaned/
   * reconcileIfOrphanedJobRun just found and cleared a GENUINE orphan (the
   * lock-holder died with no signal at all -- OOM, host failure, anything
   * forceStopForShutdown's graceful-SIGTERM path doesn't catch). Turns that
   * into an automatic resume within one watchdog tick of the lock going
   * stale, instead of leaving autoStatus at 'stopped'/'error' until a human
   * (or a client re-polling /auto-mode/start) happens to notice. Real
   * incident, 2026-10-26: exactly this happened to a live production round
   * (worker task died unannounced mid-reaudit) and sat unresumed for 9+
   * hours with nothing to flag it until someone checked by hand.
   *
   * Three guards, all against data that already exists -- no schema change:
   *  - autoStopRequestedBeforeReconcile: honor an explicit user stop over
   *    "resume it anyway." Captured by the caller BEFORE reconcile's own
   *    write unconditionally resets this field to false, so it reflects
   *    what was true going into this crash, not after.
   *  - round/cost ceiling already hit -- the same ceiling startAutoLoop
   *    itself checks every iteration, re-read fresh here since a crashed
   *    round may leave stale counters.
   *  - a crash-recovery cap (MAX_AUTO_CRASH_RESUMES within
   *    CRASH_RECOVERY_LOOKBACK_MS, counted from this job's own
   *    'orphan_reconciled' RemediationCycleEvent rows) -- stops a
   *    deterministically-crashing document (e.g. one that OOMs on every
   *    attempt) from being resumed forever.
   *
   * Dispatches via a direct, un-awaited startAutoLoop call rather than the
   * BullMQ queue enqueueOrRunAutoLoop (pdf-auto-mode.controller.ts) uses for
   * a fresh /start request: reconcileAllOrphanedRuns already runs on the
   * worker process (the stale-job watchdog started in workers/index.ts),
   * which is the exact isolation the queue route exists to provide for a
   * request arriving on the web process -- there's no web-process hop to
   * avoid here, so routing through the queue would add nothing.
   */
  private async maybeAutoResume(
    kind: 'trial' | 'jobRun',
    id: string,
    jobId: string,
    autoStopRequestedBeforeReconcile: boolean
  ): Promise<void> {
    if (autoStopRequestedBeforeReconcile) {
      logger.info(`[AutoRemediationLoop] Not auto-resuming ${kind} ${id} (job ${jobId}) after crash-recovery -- a stop was requested`);
      return;
    }

    const state = kind === 'trial'
      ? await prisma.comparisonTrial.findUnique({
          where: { id },
          select: { autoMaxRounds: true, autoCostLimitUsd: true, autoRoundsCompleted: true, autoCostSpentUsd: true },
        })
      : await prisma.pdfAutoRemediationRun.findUnique({
          where: { id },
          select: { autoMaxRounds: true, autoCostLimitUsd: true, autoRoundsCompleted: true, autoCostSpentUsd: true },
        });
    if (!state) return; // deleted mid-reconcile -- nothing to resume

    if (state.autoRoundsCompleted >= state.autoMaxRounds) {
      logger.info(`[AutoRemediationLoop] Not auto-resuming ${kind} ${id} (job ${jobId}) after crash-recovery -- round limit already reached`);
      return;
    }
    if (state.autoCostSpentUsd >= state.autoCostLimitUsd) {
      logger.info(`[AutoRemediationLoop] Not auto-resuming ${kind} ${id} (job ${jobId}) after crash-recovery -- cost limit already reached`);
      return;
    }

    const history = await remediationCycleHistoryService.listForJob(jobId);
    const cutoff = Date.now() - CRASH_RECOVERY_LOOKBACK_MS;
    const recentCrashCount = history.filter(
      (e) => e.action === 'orphan_reconciled' && e.startedAt.getTime() >= cutoff
    ).length;
    if (recentCrashCount > MAX_AUTO_CRASH_RESUMES) {
      logger.warn(
        `[AutoRemediationLoop] Not auto-resuming ${kind} ${id} (job ${jobId}) -- ${recentCrashCount} crash-recoveries in the last ${CRASH_RECOVERY_LOOKBACK_MS / 60000}min, over the ${MAX_AUTO_CRASH_RESUMES} cap. Leaving for manual review.`
      );
      return;
    }

    logger.info(
      `[AutoRemediationLoop] Auto-resuming ${kind} ${id} (job ${jobId}) after crash-recovery (${recentCrashCount} of ${MAX_AUTO_CRASH_RESUMES} cap used)`
    );
    const driver = kind === 'trial' ? new ComparisonTrialAutoRemediationDriver(id) : new JobAutoRemediationDriver(id);
    this.startAutoLoop(driver).catch((err) => {
      logger.error(
        `[AutoRemediationLoop] Unexpected error auto-resuming ${kind} ${id} (job ${jobId}) after crash-recovery: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  /**
   * Starts (or resumes) an auto-mode run for whatever `driver` targets.
   * Intended to be called fire-and-forget from the /auto-mode/start endpoint
   * for a ComparisonTrialAutoRemediationDriver (today's only caller); all
   * progress and the terminal result are persisted via the driver, which
   * /auto-mode/status reads back for the Comparison Study case. A batch
   * orchestrator using a JobAutoRemediationDriver awaits this instead, since
   * it needs to know when the run finishes to release its concurrency lease.
   */
  async startAutoLoop(driver: AutoRemediationDriver, resume?: AutoLoopResume): Promise<void> {
    const config = await driver.getConfig();
    if (!config) {
      logger.warn(`[AutoRemediationLoop] ${driver.describe()}: not found, missing job, or not in auto mode -- refusing to start`);
      await resume?.notStarted('not_eligible'); // [resume]
      return;
    }
    const { jobId, tenantId } = config;

    // Resolved once, before the round loop starts -- same timing as the
    // Full Auto Mode trigger's own resolveFullAutoMode call -- rather than
    // re-fetching tenant config every round for a setting that can't change
    // mid-run anyway.
    const aiRemediationConfig = await getEffectiveAiRemediationConfig(tenantId);
    const escalateOnStallEnabled = resolveEscalateOnStall(config.autoEscalateOnStall, aiRemediationConfig.autoEscalateOnStallDefault);
    // No per-job override today (unlike autoEscalateOnStall) -- tenant-wide
    // only, until there's a real need for a per-job exception.
    const skipStuckSuggestionTypesEnabled = aiRemediationConfig.autoSkipStuckSuggestionTypesDefault;
    // Defensive fallback for the numeric default -- unlike the booleans
    // above, undefined here would poison the arithmetic below (NaN), not
    // just read as falsy. getEffectiveAiRemediationConfig's real merge
    // always supplies this, so the fallback only matters for a caller (or
    // test) that mocks it with a partial object.
    const stallMinProgressPercent = aiRemediationConfig.autoStallMinProgressPercentDefault
      ?? DEFAULT_AI_REMEDIATION_CONFIG.autoStallMinProgressPercentDefault;

    let lock;
    try {
      lock = await remediationCycleLockService.acquireLock(jobId, AUTO_MODE_ACTOR, 'auto_loop');
      if (!lock.acquired) {
        logger.warn(`[AutoRemediationLoop] Could not acquire remediation lock for job ${jobId} -- another cycle is already in progress`);
        await resume?.notStarted('lock_busy'); // [resume]
        return;
      }
    } catch (err) {
      // Nothing has been marked "running" yet at this point (no lock held),
      // so there's no lock to release and no in-progress run to mark as
      // errored -- just log. The /auto-mode/start caller also attaches its
      // own rejection handler as a second line of defense.
      logger.error(
        `[AutoRemediationLoop] Failed to start auto loop for ${driver.describe()} (job ${jobId}): ${err instanceof Error ? err.message : String(err)}`
      );
      await resume?.notStarted('lock_busy'); // [resume]
      return;
    }
    const cycleNumber = lock.cycleNumber!;
    // [resume] The claim may have been overtaken between the claim and the lock.
    if (resume && !(await resume.confirmClaim().catch(() => false))) {
      await remediationCycleLockService.releaseLock(jobId, cycleNumber);
      return;
    }
    const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);
    const stageRef: AutoLoopStageRef = {
      current: 'starting', drainStage: 'starting', applyStartedAt: null,
      unbilledAnalysisCostUsd: 0, abandonedAnalysisSpend: null, // [drain]
      analysisBudgetUsd: null, analysisBudgetStop: null,
    };
    // A value left by an earlier run that ended without clearing it.
    await clearLiveSpend(jobId);
    const memoryHeartbeat = this.startMemoryHeartbeat(jobId, stageRef);
    const loopStartedAt = new Date();
    // [drain] Registered so a SIGTERM can wait for this run's next safe point.
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const loopKey = driver.describe();
    const loopEntry: ActiveAutoLoop = {
      driver, jobId, cycleNumber, stageRef, heartbeat,
      roundsCompleted: resume?.roundsCompleted ?? 0, costSpentUsd: resume?.costSpentUsd ?? 0, // [resume]
      interruptPersisted: false, interruptRecordedAt: null, done, resolveDone,
    };
    let interruptedStage: AutoInterruptStage | null = null;
    // [/drain]

    // Fresh run -- reset the counters even if a previous run left them
    // populated, so a restarted auto-mode session reports its own totals.
    // [resume] A resumed run keeps its counters, start time and resume count.
    if (!resume) await driver.resetForNewRun(loopStartedAt);
    this.activeLoops.set(loopKey, loopEntry); // [drain]

    let stopReason: AutoStopReason = 'converged';
    let roundsCompleted = resume?.roundsCompleted ?? 0; // [resume]
    let costSpentUsd = resume?.costSpentUsd ?? 0; // [resume]
    let consecutiveStalls = 0;
    let stopErrorMessage: string | undefined;
    // Set when a round's analysis stopped at the budget (the stop message says how many issues were left).
    let budgetStopDetail: { notAnalysed: number; limitUsd: number } | undefined;
    let escalatedThisRun = false;
    // True for exactly the one loop iteration immediately after escalating
    // (the `continue` below) -- consumed unconditionally at the top of the
    // very next iteration, whether or not the round cap actually collides
    // with it that iteration. escalatedThisRun alone is NOT a safe gate
    // here: it stays true for the rest of the run, so using it directly
    // would grant a grace round at ANY later round-limit hit, not just the
    // one the escalation actually collided with. Real incident
    // (T1, 2026-11-16): escalation fired cleanly at round 8
    // with 2 rounds still left in a 10-round cap (rounds 7 & 8 both
    // resolved 0 -- a genuine stall, nothing to do with the cap), round 9
    // then made real progress (27 applied/25 resolved) -- and the run still
    // got an extra, unwarranted 11th round when the cap was hit normally 2
    // rounds later, purely because escalatedThisRun was still true from 3
    // rounds earlier.
    let justEscalated = false;
    // Figures (figureKey) that have already earned an extra round this run:
    // each one earns at most one, whatever happens to its draft.
    const extraRoundFigureKeys = new Set<string>();
    // Figures the last completed round's own fixes created that still have
    // no alt text. Only the NEXT round's analysis would draft them, so every
    // exit at the top of the loop (manual stop, round limit, budget) reads
    // this, not just the stall check right after the round.
    let pendingNewFigures: AuditIssue[] = [];
    // Set when the stall check grants pendingNewFigures their extra round;
    // consumed at the top of the very next pass, like justEscalated.
    let newFiguresRoundGranted = false;
    // Whether this run has already gone one round past its round limit for
    // new Figures: at most once per run, so an extra round whose own fixes
    // create Figures again cannot keep extending it.
    let pastCapFiguresRoundUsed = false;
    // Figures (figureKey) a round's analysis has run for since they were
    // created: drafted, though possibly declined or held. Not "left without
    // alt" when the run stops, even if they still show as new.
    const draftedFigureKeys = new Set<string>();
    // Every issue this run has resolved so far, across all its rounds --
    // used only to tell a true regression (a fix broke something this run
    // already fixed) apart from an issue the fixes merely revealed (see
    // runRound's own resolvedHistory param doc comment). In-memory, reset
    // on every call to startAutoLoop -- a [resume] after a process restart
    // starts this empty again, so a round right after a resume may
    // misclassify a genuine regression against pre-interruption work as
    // newly revealed instead; RemediationCycleEvent's persisted
    // resolvedByCode has no location/boundingBox to rebuild this from
    // exactly, and this run-scoped (not job-lifetime) semantics was the
    // ask, so this is accepted rather than engineered around.
    const resolvedHistoryThisRun: AuditIssue[] = [];

    try {
      // [atomic-save] Finish a previous run's committed-but-unpromoted save
      // before this run's first analysis reads the remediated file.
      await promotePendingRemediatedSave(jobId);
      // [resume] First step by stage (auto-mode-resume.service.ts). A drain
      // during it re-interrupts at the ORIGINAL stage, so the next resume
      // redoes it. A round it completes counts like any other round.
      if (resume) {
        stageRef.current = 'resume_first_step';
        stageRef.drainStage = resume.stage;
        stageRef.applyStartedAt = resume.applyStartedAt;
        const finished = await untilDrain(resume.firstStep(jobId, cycleNumber), resume.stage);
        if (finished) {
          roundsCompleted++; // its spend was billed at the interruption
          await driver.recordRoundProgress(roundsCompleted, costSpentUsd);
          loopEntry.roundsCompleted = roundsCompleted;
          loopEntry.costSpentUsd = costSpentUsd;
          // AutoResumeCompletedRound carries no remainingAtRoundStart (the
          // interruption/resume path never threaded that through), so only
          // the floor half of the magnitude-aware check applies here --
          // still strictly more conservative than the old `<= 0`, never less.
          if (finished.resolvedCount - finished.regressionCount < STALL_MIN_NET_PROGRESS_FLOOR) consecutiveStalls = 1;
        }
        await resume.clearInterruptFields();
      }
      // [/resume]
      while (true) {
        // [drain] Safe point: before a round.
        stageRef.drainStage = 'before_round';
        drainSafePoint('before_round');
        const state = await driver.getRoundState();
        if (!state) {
          // Real incident (2026-10-17, PdfBatch): fired with zero rounds
          // completed, moments after driver.getConfig() found this same
          // record -- root cause still unconfirmed (a genuine delete? a
          // Neon serverless connection-pooling read-after-write gap?).
          // This branch previously logged nothing at all, making it
          // indistinguishable from total log silence -- the exact signature
          // every other PDF-batch "hang" investigated this session turned
          // out NOT to be. Always log it now so a recurrence is diagnosable
          // without re-deriving this from code reading.
          logger.error(
            `[AutoRemediationLoop] ${driver.describe()}: getRoundState() returned null after getConfig() succeeded -- stopping with zero rounds`
          );
          stopReason = 'error';
          break;
        }
        // newFiguresRoundAvailable: same, for the stall check's extra round
        // for new Figures, which may also run past the cap (see below).
        // Consumed here, unconditionally, BEFORE the ceiling checks below --
        // so it only ever covers the one iteration immediately following an
        // escalation's own `continue`, never a later, unrelated round-limit
        // hit (see justEscalated's own doc comment above).
        const graceRoundAvailable = justEscalated;
        justEscalated = false;
        const newFiguresRoundAvailable = newFiguresRoundGranted;
        newFiguresRoundGranted = false;

        // All three checks happen before starting a round, never mid-round --
        // a round is always allowed to finish once started, so a stop
        // request/ceiling never leaves the PDF half-applied.
        if (state.autoStopRequested) {
          stopReason = 'manual_stop';
          break;
        }
        if (roundsCompleted >= state.autoMaxRounds) {
          // Without this carve-out, a stall detected on what's ALSO the last
          // round the cap allows would escalate (flipping colorContrastMode/
          // linkTextMode/bookmarkMode to apply-to-pdf and persisting
          // autoStallEscalated: true) and then immediately hit this same
          // check again on the very next iteration -- before a single round
          // ever ran under the escalated modes. Grant exactly one grace
          // round past the cap in that exact case, so the escalation this
          // run already paid STALL_ROUND_LIMIT stalled rounds to unlock
          // actually gets used before stopping for real.
          if (graceRoundAvailable || newFiguresRoundAvailable) {
            // proceed below -- this round runs despite being past the cap
          } else {
            // Figures the last round created, still without alt text: one
            // round past the cap drafts them, as a stall would (below) --
            // once per run, and never past the budget.
            const freshFigures = pendingNewFigures.filter((i) => !extraRoundFigureKeys.has(figureKey(i)));
            if (freshFigures.length > 0 && !pastCapFiguresRoundUsed && costSpentUsd < state.autoCostLimitUsd) {
              pastCapFiguresRoundUsed = true;
              await this.logNewFiguresRound(jobId, cycleNumber, driver, freshFigures, roundsCompleted, 'round_limit', extraRoundFigureKeys);
            } else {
              stopReason = 'round_limit';
              break;
            }
          }
        }
        if (costSpentUsd >= state.autoCostLimitUsd) {
          stopReason = 'budget_limit';
          break;
        }

        stageRef.current = `round_${roundsCompleted + 1}_starting`;
        // The cost guard for this round's analysis: what is left of the budget.
        stageRef.analysisBudgetUsd = Math.max(0, state.autoCostLimitUsd - costSpentUsd);
        stageRef.analysisBudgetStop = null;
        for (const f of pendingNewFigures) draftedFigureKeys.add(figureKey(f));
        const { actionableFound, resolvedCount, trueRegressionCount, remainingAtRoundStart, resolvedIssues, newFiguresWithoutAlt } = await this.runRound(
          jobId,
          cycleNumber,
          tenantId,
          resolveColorContrastMode(state.autoColorContrastMode),
          resolveAltTextMode(state.autoAltTextMode),
          resolveLinkTextMode(state.autoLinkTextMode),
          resolveBookmarkMode(state.autoBookmarkMode),
          stageRef,
          roundsCompleted === 0,
          skipStuckSuggestionTypesEnabled,
          resolvedHistoryThisRun,
        );
        // Accumulated regardless of this round's own stall outcome -- a
        // LATER round's regression is checked against everything resolved
        // so far this run, not just the immediately preceding round.
        resolvedHistoryThisRun.push(...resolvedIssues);
        pendingNewFigures = newFiguresWithoutAlt ?? [];

        // A fresh analysis pass (against whatever the *previous* round's
        // re-audit just produced, or the original audit on round 1) found
        // nothing left to auto-fix -- this is the real convergence signal.
        // Checking here (right after analyzeJob, before spending a round on
        // apply/reaudit) is deliberate: checking *after* applying this
        // round's own suggestions would always look empty (everything this
        // round found is now resolved) regardless of whether the fresh
        // re-audit it's about to produce still has actionable work the next
        // analysis pass hasn't looked at yet.
        // Set by runRound (read through a call: the reset above would
        // otherwise narrow it to null here).
        const budgetStop = analysisBudgetStopOf(stageRef);
        if (actionableFound === 0) {
          if (budgetStop) {
            // Stopped at the budget, not converged: issues were left unanalysed.
            // This round's analysis spend is billed before stopping.
            costSpentUsd += stageRef.unbilledAnalysisCostUsd;
            stageRef.unbilledAnalysisCostUsd = 0; // [drain]
            await clearLiveSpend(jobId);
            await driver.recordRoundProgress(roundsCompleted, costSpentUsd);
            loopEntry.costSpentUsd = costSpentUsd; // [drain]
            stopReason = 'budget_limit';
            budgetStopDetail = { notAnalysed: budgetStop.notAnalysed, limitUsd: state.autoCostLimitUsd };
            stopErrorMessage = `analysis stopped at the budget, ${budgetStopDetail.notAnalysed} issue(s) not analysed`;
            break;
          }
          stopReason = 'converged';
          break;
        }

        roundsCompleted++;

        const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
        const stats = (latestJob?.output as Record<string, unknown> | undefined)?.aiAnalysisStats as
          | { gemini?: { estimatedCostUsd?: number }; claude?: { estimatedCostUsd?: number } }
          | undefined;
        // Real bug, found while building the processing-log/cost-reporting
        // feature: this only ever summed Gemini spend, silently dropping
        // real Claude Haiku cost from suggestion types routed there in the
        // same round (ai-analysis.service.ts computes both).
        costSpentUsd += (stats?.gemini?.estimatedCostUsd ?? 0) + (stats?.claude?.estimatedCostUsd ?? 0);

        // Billed now, so the live value is no longer added on top (cleared first:
        // a status read in between shows a moment's under-count, never a double count).
        await clearLiveSpend(jobId);
        await driver.recordRoundProgress(roundsCompleted, costSpentUsd);
        loopEntry.roundsCompleted = roundsCompleted; // [drain]
        loopEntry.costSpentUsd = costSpentUsd; // [drain]
        stageRef.unbilledAnalysisCostUsd = 0; // [drain] billed just above

        // This round's analysis stopped at the budget: its analysed fixes were
        // applied and re-audited above; the run ends here.
        if (budgetStop) {
          stopReason = 'budget_limit';
          budgetStopDetail = { notAnalysed: budgetStop.notAnalysed, limitUsd: state.autoCostLimitUsd };
          stopErrorMessage = `analysis stopped at the budget, ${budgetStopDetail.notAnalysed} issue(s) not analysed`;
          break;
        }

        // Keyed on resolvedCount minus regressionCount (re-audit-confirmed
        // NET progress), not the raw applied count or resolvedCount alone --
        // a round can apply a handful of genuinely new, unrelated
        // suggestions (keeping `applied` non-zero) while the re-audit still
        // shows zero real progress, e.g. because most of what got "applied"
        // was actually re-approved, permanently-failing suggestions from an
        // earlier round net cancelling out against a small amount of real
        // work. Real incident (X1.pdf, 2026-10-20): rounds 2
        // and 3 each applied 2 (non-zero), so this check never fired under
        // the old `applied === 0` condition, even though the re-audit showed
        // resolvedCount: 0, remainingCount: 948 unchanged both times -- stop
        // distinctly rather than let the round/cost ceiling silently absorb
        // the real cause (see STALL_ROUND_LIMIT's doc comment above).
        //
        // Subtracting regressionCount matters just as much as resolvedCount
        // itself -- a bare `resolvedCount <= 0` check still misses a round
        // that resolves one issue and regresses a different one, which looks
        // identical to real progress by that check alone even though
        // remainingCount hasn't moved. Real incident (X7,
        // 2026-11-20): 7 consecutive rounds each resolved exactly 1 issue and
        // regressed exactly 1 issue (remainingCount pinned at 290 throughout),
        // but resolvedCount was 1 (never 0) every round, so consecutiveStalls
        // kept resetting via the `else` branch below and never reached
        // STALL_ROUND_LIMIT -- auto-escalate-on-stall never got a chance to
        // fire before the run eventually hit its cost ceiling instead.
        //
        // Uses trueRegressionCount (this round's regressions that match
        // something this run already resolved earlier), not the raw
        // regressionCount -- a round whose "regressions" are actually a
        // deeper, previously-masked problem the fixes exposed on the same
        // elements isn't a fix that broke something, and charging it
        // against net progress the same way made a textbook-clean round
        // (e.g. resolved 369, regressionCount 527, net -158) look like a
        // catastrophic regression when the very next round resolved
        // exactly those 527 with zero regressions of its own.
        //
        // Below a magnitude floor, not just a sign check -- any positive
        // net, however small relative to the document, used to reset
        // consecutiveStalls outright. A run netting +1 or +2 a round
        // against thousands remaining kept going for many rounds (and
        // most of a budget) on trickle progress the old check couldn't
        // tell apart from real convergence. See STALL_MIN_NET_PROGRESS_FLOOR's
        // own doc comment for the incident this fixes.
        const minNetProgress = Math.max(
          STALL_MIN_NET_PROGRESS_FLOOR,
          remainingAtRoundStart * (stallMinProgressPercent / 100)
        );
        if (resolvedCount - trueRegressionCount < minNetProgress) {
          consecutiveStalls++;
          if (consecutiveStalls >= STALL_ROUND_LIMIT) {
            // One escalation attempt per run: if enabled and not already
            // tried, force colorContrastMode/linkTextMode to apply-to-pdf
            // and give it one more round before actually stopping. `state`
            // here is this iteration's own getRoundState() read, taken
            // before this round ran -- any earlier round's own escalation
            // would already show up in it.
            if (escalateOnStallEnabled && !state.autoStallEscalated) {
              const escalated = await driver.escalateStalledModes(jobId);
              if (escalated) {
                escalatedThisRun = true;
                justEscalated = true;
                logger.info(`[AutoRemediationLoop] ${driver.describe()}: stalled after ${roundsCompleted} round(s) -- auto-escalating guidance-only color-contrast/link-text to apply-to-pdf, and giving any permanently-failed suggestions one fresh retry, for one more pass`);
                consecutiveStalls = 0;
                continue;
              }
            }
            // Figures this round's own fixes created, still without alt
            // text: the next round's analysis would draft them, so a stall
            // here would leave them undrafted. One more round, only for
            // Figures not seen before this run. A declined or held Figure
            // was already in this round's starting audit, so the re-audit
            // never reports it as newly revealed. The stall count is left as
            // it is: if that round stalls too and creates no new Figures,
            // the run stops. In the run's last allowed round, that one round
            // may go past the cap -- once per run, and never past the budget
            // (the round-limit check at the top of the loop does the same).
            const freshFigures = pendingNewFigures.filter((i) => !extraRoundFigureKeys.has(figureKey(i)));
            const withinCap = roundsCompleted < state.autoMaxRounds;
            if (freshFigures.length > 0 && (withinCap || (!pastCapFiguresRoundUsed && costSpentUsd < state.autoCostLimitUsd))) {
              if (!withinCap) pastCapFiguresRoundUsed = true;
              newFiguresRoundGranted = true;
              await this.logNewFiguresRound(jobId, cycleNumber, driver, freshFigures, roundsCompleted, 'stalled', extraRoundFigureKeys);
              continue;
            }
            stopReason = 'stalled';
            break;
          }
        } else {
          consecutiveStalls = 0;
        }
      }
    } catch (err) {
      // [drain] Stopped at a safe point by a worker shutdown: not an error.
      if (err instanceof AutoLoopDrainInterrupt) {
        interruptedStage = err.stage;
      } else {
        stopReason = 'error';
        // Real incident (2026-11-27): the ONLY place this exception's real
        // text ever ended up was logger.error below (CloudWatch) -- nothing
        // queryable through this API persisted it, so diagnosing a real
        // crash always needed AWS log access. The first real stack frame
        // (not the error's own message line, which stack[0] duplicates) is
        // included because it pinpoints WHERE the exception originated --
        // often enough on its own to root-cause without a stack trace at
        // all, as this exact incident (a Postgres 22P05 from a NUL byte
        // reaching job.output) confirmed.
        const message = err instanceof Error ? err.message : String(err);
        const firstStackFrame = err instanceof Error ? err.stack?.split('\n')[1]?.trim() : undefined;
        stopErrorMessage = firstStackFrame ? `${message} | ${firstStackFrame}` : message;
        logger.error(
          `[AutoRemediationLoop] Job ${jobId} (${driver.describe()}) stopped on error after ${roundsCompleted} round(s): ${stopErrorMessage}`
        );
      } // [/drain]
    } finally {
      remediationCycleLockService.stopHeartbeat(heartbeat);
      this.stopMemoryHeartbeat(memoryHeartbeat);
      // Terminal state is written BEFORE the lock is released (not after) --
      // otherwise there's a window where the lock reads as free while
      // autoStatus still says 'running', during which a status/stop request
      // could wrongly think this run was orphaned (reconcileIfOrphaned
      // above, Comparison Study only), or a brand new run could start and
      // then have ITS OWN 'running' status clobbered by this write landing
      // late (CodeRabbit/Codex finding). Writing first closes both: by the
      // time the lock is actually free, this run's true terminal state is
      // already committed.
      //
      // The write is wrapped in its own try/finally so a failure here (a
      // transient DB error, or the underlying record being deleted
      // concurrently) still releases the lock -- otherwise, with the
      // heartbeat already stopped, the job would stay locked for the full
      // 20-minute staleness window with nothing left to renew it. If the
      // write does fail, the driver's own state is left at 'running' with a
      // now-free lock -- exactly the state reconcileIfOrphaned exists to
      // detect and correct later (Comparison Study only, for now).
      // [drain] Interrupted at a safe point (or already recorded as
      // interrupted by the shutdown waiter and then failing as the process
      // tears down): persist 'interrupted', never a terminal stop.
      const interrupted = interruptedStage !== null || (loopEntry.interruptPersisted && stopReason === 'error');
      try {
        if (interrupted) {
          await this.persistInterruption(loopEntry, interruptedStage ?? stageRef.drainStage);
        } else {
          await driver.markStopped(stopReason, new Date());
        }
      } finally {
        await remediationCycleLockService.releaseLock(jobId, cycleNumber);
        this.activeLoops.delete(loopKey);
        resolveDone();
      }
      if (interrupted) {
        this.billAbandonedAnalysis(loopEntry);
        await this.logInterruption(jobId, roundsCompleted + 1, 'force_stopped', 'shutdown',
          `Interrupted by worker shutdown at '${interruptedStage ?? stageRef.drainStage}' after ${roundsCompleted} round(s)`);
      }
      // [/drain]
      // RemediationCycleEvent has no dedicated rounds/cost columns -- the
      // authoritative numbers live wherever the driver persists them (read
      // by GET /auto-mode/status for Comparison Study). This is just a
      // marker entry in the same append-only history the manual flow uses,
      // summarized into errorMessage regardless of outcome since that's the
      // only free-text field available on the event. When stopReason is
      // 'error', stopErrorMessage (the real err.message + its first stack
      // frame, set in the catch block above) is appended -- without this,
      // the only place a real exception's text ever ended up was
      // logger.error (CloudWatch), unqueryable through this API (real
      // incident, 2026-11-27).
      // Figures the last round created that no round will now draft: the
      // run stopped (by request, at its budget, or at its round limit or a
      // stall once the one extra round was used) before the next analysis.
      // Recorded where the reviewer reads the run, and on its summary.
      const undraftedFigures = !interrupted && stopReason !== 'error' && stopReason !== 'converged'
        ? pendingNewFigures.filter((f) => !draftedFigureKeys.has(figureKey(f)))
        : [];
      const undraftedNote = undraftedFigures.length > 0
        ? `${undraftedFigures.length} Figure(s) created by round ${roundsCompleted} have no alt text and were not drafted ` +
          `before the run stopped (${stopReason}): ${undraftedFigures.slice(0, 10).map((f) => f.id).join(', ')}${undraftedFigures.length > 10 ? ', ...' : ''}`
        : null;
      if (undraftedNote) {
        logger.info(`[AutoRemediationLoop] ${driver.describe()}: ${undraftedNote}`);
        await remediationCycleHistoryService.logEvent({
          jobId,
          cycleNumber,
          action: 'figures_left_without_alt',
          source: 'auto_loop',
          status: 'completed',
          errorMessage: undraftedNote,
          newlyRevealedByCode: tallyByCode(undraftedFigures),
          triggeredBy: AUTO_MODE_ACTOR,
          startedAt: new Date(),
        }); // logEvent never throws: a failed write is logged and dropped
      }
      const summaryErrorMessage = `${roundsCompleted} round(s), $${costSpentUsd.toFixed(4)} spent, stopped: ${stopReason}` +
        (stopErrorMessage ? ` -- ${stopErrorMessage}` : '') +
        (undraftedNote ? `; ${undraftedNote}` : '');
      if (!interrupted) await remediationCycleHistoryService.logEvent({ // [drain] not over yet if interrupted
        jobId,
        cycleNumber,
        action: 'auto_loop_summary',
        source: 'auto_loop',
        status: stopReason === 'error' ? 'failed' : 'completed',
        errorMessage: summaryErrorMessage,
        triggeredBy: AUTO_MODE_ACTOR,
        startedAt: loopStartedAt,
      });
      // Also onto job.output, read-only exposed via GET /pdf/:jobId/audit/result
      // and GET /pdf/:jobId/auto-mode/status -- same reasoning as the
      // memory heartbeat above: a human (or run-corpus.ts) diagnosing a
      // failed job shouldn't need CloudWatch access for either piece of
      // evidence. Only written on the 'error' path; a clean stop has
      // nothing worth persisting here.
      if (stopReason === 'error' && !interrupted) { // [drain]
        await prisma.job.findUnique({ where: { id: jobId } }).then(async (latestJob) => {
          const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
          await prisma.job.update({
            where: { id: jobId },
            data: {
              output: {
                ...latestOutput,
                autoLoopLastError: { message: stopErrorMessage ?? 'unknown error', at: new Date().toISOString(), roundsCompleted, costSpentUsd },
              } as unknown as Prisma.InputJsonObject,
            },
          });
        }).catch((updateErr) => {
          logger.warn(
            `[AutoRemediationLoop] Failed to persist autoLoopLastError for job ${jobId} (non-fatal): ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`
          );
        });
      }
      logger.info(
        `[AutoRemediationLoop] Job ${jobId} (${driver.describe()}) finished: ${roundsCompleted} round(s), $${costSpentUsd.toFixed(4)} spent, stopped: ${interrupted ? 'interrupted' : stopReason}`
      );

      // Operator notification -- the whole point of autonomous rounds is
      // that nobody has to watch them; this is the "come back, a decision
      // is needed" signal. 'manual_stop' is deliberately excluded: the
      // operator just stopped it themselves, so telling them it stopped
      // would be pure noise. Fire-and-forget, same convention
      // workflow.queue.ts's own notification calls already use -- never
      // worth blocking or failing this method over a notification-write
      // hiccup, after the lock is already released and the real history
      // event already logged above.
      if (stopReason !== 'manual_stop' && !interrupted) { // [drain] no notification: the run is resumable
        // Narrowed into its own const: `stopReason` is a mutable outer `let`,
        // so TS can't carry the `!== 'manual_stop'` narrowing through into
        // the .then() closure below on its own.
        const notifiableStopReason = stopReason;
        const wasEscalated = escalatedThisRun;
        Promise.all([
          prisma.job.findUnique({ where: { id: jobId }, select: { userId: true, input: true } }),
          // Only worth the extra query for a genuine stall -- every other
          // stop reason's message is already specific enough without it.
          notifiableStopReason === 'stalled' ? this.getStuckCategorySummary(jobId) : Promise.resolve(undefined),
          // QC brief Theme B3 (internal 2026-11-23 QC brief):
          // only worth the query on a genuine convergence -- every other
          // stop reason's message doesn't claim "nothing left to fix", so
          // there's nothing to qualify.
          notifiableStopReason === 'converged'
            ? prisma.aiAnalysis.count({ where: { jobId, requiresManualReview: true, manualReviewCompletedAt: null } })
            : Promise.resolve(undefined),
        ])
          .then(([jobRow, stuckCategorySummary, unresolvedManualReviewCount]) => {
            if (!jobRow) return;
            const fileName = (jobRow.input as Record<string, unknown> | null)?.fileName as string | undefined;
            const label = fileName ? `"${fileName}"` : 'Your document';
            const { type, title, message } = describeAutoLoopStop(notifiableStopReason, label, roundsCompleted, costSpentUsd, stopErrorMessage, wasEscalated, stuckCategorySummary, unresolvedManualReviewCount, budgetStopDetail);
            return notificationService.createNotification({
              userId: jobRow.userId,
              tenantId,
              type,
              title,
              message,
              link: `/pdf/audit/${jobId}`,
            });
          })
          .catch((notifyErr) => {
            logger.error(`[AutoRemediationLoop] Failed to create stop notification for job ${jobId}: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`);
          });
      }
    }
  }

  /**
   * This round's AI spend, read off job.output.aiAnalysisStats right after
   * analyzeJob writes it fresh for the round (overwritten each round, never
   * accumulated -- see the real Gemini-only-summed cost bug this exact shape
   * caused elsewhere in this file, line ~570). Non-fatal: a missing/odd
   * output shouldn't block logging the round's other history fields.
   */
  /** The upload-time analysis's cost per issue, the cost guard's first estimate; undefined when not recorded. */
  private async getUploadPerIssueCostUsd(jobId: string): Promise<number | undefined> {
    try {
      const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
      const stats = (job?.output as Record<string, unknown> | undefined)?.aiAnalysisStats as
        | { uploadAnalysisCostUsd?: number; uploadAnalysisIssueCount?: number }
        | undefined;
      const cost = stats?.uploadAnalysisCostUsd;
      const count = stats?.uploadAnalysisIssueCount;
      return typeof cost === 'number' && typeof count === 'number' && cost > 0 && count > 0 ? cost / count : undefined;
    } catch {
      return undefined;
    }
  }

  private async getRoundAiCostUsd(jobId: string): Promise<number> {
    try {
      const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
      const stats = (job?.output as Record<string, unknown> | undefined)?.aiAnalysisStats as
        | { gemini?: { estimatedCostUsd?: number }; claude?: { estimatedCostUsd?: number } }
        | undefined;
      return (stats?.gemini?.estimatedCostUsd ?? 0) + (stats?.claude?.estimatedCostUsd ?? 0);
    } catch (err) {
      logger.warn(`[AutoRemediationLoop] Failed to read round AI cost for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }

  /**
   * Grants Figures the last round created, still without alt text, their one
   * extra drafting round (each Figure earns at most one: their keys are
   * added to `grantedKeys`), and records it in the run's history -- in place
   * of stopping 'stalled' or at the round limit (`instead`).
   */
  private async logNewFiguresRound(
    jobId: string,
    cycleNumber: number,
    driver: AutoRemediationDriver,
    freshFigures: AuditIssue[],
    roundsCompleted: number,
    instead: 'stalled' | 'round_limit',
    grantedKeys: Set<string>,
  ): Promise<void> {
    for (const f of freshFigures) grantedKeys.add(figureKey(f));
    const ids = freshFigures.slice(0, 10).map((f) => f.id).join(', ');
    const reason =
      `${freshFigures.length} Figure(s) created by round ${roundsCompleted} have no alt text; ` +
      `one more drafting round instead of stopping '${instead}' (${ids}${freshFigures.length > 10 ? ', ...' : ''})`;
    logger.info(`[AutoRemediationLoop] ${driver.describe()}: ${reason}`);
    await remediationCycleHistoryService.logEvent({
      jobId,
      cycleNumber,
      action: 'extra_round_new_figures',
      source: 'auto_loop',
      status: 'completed',
      errorMessage: reason,
      newlyRevealedByCode: tallyByCode(freshFigures),
      triggeredBy: AUTO_MODE_ACTOR,
      startedAt: new Date(),
    });
  }

  /**
   * Best-effort, for the 'stalled' stop notification only: names the top 1-2
   * suggestionTypes still sitting pending/approved but NOT apply-to-pdf
   * (guidance-only or disabled) -- the categories a fresh round can never
   * resolve regardless of how many more it runs, since nothing dispatches
   * them for apply. Returns undefined (not thrown) on any failure, or when
   * nothing matches -- this is diagnostic color for a notification message,
   * never allowed to affect whether the loop itself stops cleanly.
   */
  private async getStuckCategorySummary(jobId: string): Promise<string | undefined> {
    try {
      const rows = await prisma.aiAnalysis.findMany({
        where: { jobId, status: { in: ['pending', 'approved'] }, applyMode: { not: 'apply-to-pdf' } },
        select: { suggestionType: true },
      });
      if (rows.length === 0) return undefined;
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.suggestionType, (counts.get(row.suggestionType) ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
      return top.map(([type, count]) => `${type} (${count})`).join(', ');
    } catch (err) {
      logger.warn(`[AutoRemediationLoop] Failed to summarize stuck categories for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * One analyze -> [auto-approve -> apply -> re-audit] pass. The apply/
   * reaudit steps are skipped entirely when the fresh analysis finds
   * nothing actionable -- that's the caller's convergence signal, checked
   * via `actionableFound` rather than post-apply state (see the call site's
   * comment for why). Throws on a genuine failure in any step -- the
   * caller's loop treats that as a terminal 'error' stop rather than
   * retrying indefinitely.
   */
  private async runRound(
    jobId: string,
    cycleNumber: number,
    tenantId: string,
    colorContrastModeOverride: ColorContrastMode | undefined,
    altTextModeOverride: AltTextMode | undefined,
    linkTextModeOverride: LinkTextMode | undefined,
    bookmarkModeOverride: BookmarkMode | undefined,
    stageRef: AutoLoopStageRef,
    isFirstRound: boolean,
    skipStuckSuggestionTypesEnabled: boolean,
    /** Issues this run has resolved in earlier rounds -- forwarded to
     *  pdfReauditService.reauditAndCompare to split this round's own
     *  regressions into trueRegressions/newlyRevealed. See
     *  resolvedHistoryThisRun's doc comment at the call site. */
    resolvedHistory: AuditIssue[],
  ): Promise<{
    actionableFound: number;
    applied: number;
    resolvedCount: number;
    regressionCount: number;
    /** This round's regressionCount that matches resolvedHistory -- falls
     *  back to the full regressionCount when a caller's mock predates this
     *  field, reproducing the old stall formula exactly for it. */
    trueRegressionCount: number;
    /** comparison.metrics.totalOriginal -- "remaining" as of the start of
     *  this round, before its own fixes were applied. 0 on every early
     *  return below (no re-audit ran), which is fine: those returns are
     *  net <= 0 regardless of the magnitude floor. */
    remainingAtRoundStart: number;
    /** This round's own resolved AuditIssue[] -- for the caller to append
     *  onto its cross-round resolvedHistory accumulator. Empty on every
     *  early return below (no re-audit ran, nothing resolved). */
    resolvedIssues: AuditIssue[];
    /** This round's re-audit issues for a Figure with no alt text
     *  (FIGURE_NO_ALT_CODES) that are newly revealed: absent from the
     *  round's starting audit and not something this run resolved earlier,
     *  so Figures this round's fixes created. Empty on every early return.
     *  Optional for older test mocks. */
    newFiguresWithoutAlt?: AuditIssue[];
  }> {
    const roundStartedAt = new Date();
    stageRef.current = `cycle${cycleNumber}_ai_analysis`;
    stageRef.drainStage = 'ai_analysis'; // [drain]
    stageRef.applyStartedAt = null; // [drain]
    stageRef.unbilledAnalysisCostUsd = 0; // [drain]
    // Scoped to exactly this call -- independent of the separate continuous
    // job.output.memoryHeartbeat sampler, which only ever retains its
    // latest tick. See RemediationCycleEvent.maxEventLoopLagMs's own doc
    // comment.
    const aiAnalysisEventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    aiAnalysisEventLoopDelay.enable();
    const sessionOverrides = {
      ...(colorContrastModeOverride !== undefined && { colorContrastMode: colorContrastModeOverride }),
      ...(altTextModeOverride !== undefined && { altTextMode: altTextModeOverride }),
      ...(linkTextModeOverride !== undefined && { linkTextMode: linkTextModeOverride }),
      ...(bookmarkModeOverride !== undefined && { bookmarkMode: bookmarkModeOverride }),
    };
    // Round 1 only -- see tryReuseFreshAnalysis's own doc comment (the T6
    // run-corpus incident this closes the cost side of). Every later round
    // has a genuine reason to re-analyze (this round's own apply+reaudit
    // changed the issue set), so this is never even attempted past round 1.
    // A partial reuse (some issues have no usable stored row) analyses only
    // those issues; the stored rows for the rest are kept as they are.
    // [drain] Safe point: the analysis is abandoned if the drain starts (it
    // commits nothing the next round relies on; a resume re-analyzes).
    // The budget, checked during the analysis (analysis-cost-guard.ts), and
    // its spend so far shown while it runs (live-spend.ts).
    const liveSpend = new LiveSpendRecorder(jobId, cycleNumber);
    const costGuard: AnalysisCostGuard | undefined = stageRef.analysisBudgetUsd != null
      ? { remainingUsd: stageRef.analysisBudgetUsd, fallbackPerIssueUsd: await this.getUploadPerIssueCostUsd(jobId), onSpend: liveSpend.record }
      : undefined;
    let analysis: Awaited<ReturnType<typeof aiAnalysisService.analyzeJob>>;
    const analysisWork = (async () => {
      const reused = isFirstRound ? await aiAnalysisService.tryReuseFreshAnalysis(jobId, tenantId, sessionOverrides) : null;
      if (isRound1PartialReuse(reused)) {
        return aiAnalysisService.analyzeJob(jobId, tenantId, sessionOverrides, { reuseIssueIds: reused.reuseIssueIds, ...(costGuard && { costGuard }) });
      }
      if (reused) return reused;
      return costGuard
        ? aiAnalysisService.analyzeJob(jobId, tenantId, sessionOverrides, { costGuard })
        : aiAnalysisService.analyzeJob(jobId, tenantId, sessionOverrides);
    })();
    try {
      analysis = await untilDrain(analysisWork, 'ai_analysis');
    } catch (err) {
      aiAnalysisEventLoopDelay.disable();
      // Abandoned, but still spending: its cost is billed if it finishes
      // in this process (billAbandonedAnalysis).
      if (err instanceof AutoLoopDrainInterrupt) {
        stageRef.abandonedAnalysisSpend = analysisWork.then(() => this.getRoundAiCostUsd(jobId), () => null);
      }
      throw err;
    }
    // [/drain]
    aiAnalysisEventLoopDelay.disable();
    const aiAnalysisMaxEventLoopLagMs = Math.round(aiAnalysisEventLoopDelay.max / 1e6);
    // This round's AI spend (Operational Reports Group 2 -- see
    // OPERATIONAL_REPORTS_DESIGN.md's costUsd field). analyzeJob just wrote
    // job.output.aiAnalysisStats fresh for THIS round (overwritten, not
    // accumulated -- same read pattern the outer loop below already uses to
    // build its own cumulative costSpentUsd, duplicated here deliberately
    // rather than threaded through a shared helper, so the outer loop's
    // existing, already-correct accumulation logic stays untouched).
    const roundCostUsd = await this.getRoundAiCostUsd(jobId);
    stageRef.unbilledAnalysisCostUsd = roundCostUsd; // [drain] billed by the caller, or by an interruption
    // Shown until the caller bills it (apply and re-audit still to come).
    await liveSpend.flush(roundCostUsd);
    stageRef.analysisBudgetStop = analysis.budgetStopped ?? null;
    await remediationCycleHistoryService.logEvent({
      jobId,
      cycleNumber,
      action: 'ai_analysis',
      source: 'auto_loop',
      status: 'completed',
      costUsd: roundCostUsd,
      reviewItemsJson: analysis.reviewItemsJson,
      triggeredBy: AUTO_MODE_ACTOR,
      startedAt: roundStartedAt,
      maxEventLoopLagMs: Number.isFinite(aiAnalysisMaxEventLoopLagMs) ? aiAnalysisMaxEventLoopLagMs : undefined,
    });

    // analyzeJob only touches an AiAnalysis row for an issue it currently
    // produces a suggestion for -- when the *effective* colorContrastMode
    // (analysis.colorContrastMode -- resolved by analyzeJob itself from
    // DEFAULT_CONFIG + tenant settings + this call's own override, so it's
    // accurate even when colorContrastModeOverride above is undefined and
    // the trial is inheriting a tenant-level setting) isn't 'apply-to-pdf',
    // color-contrast issues never go through that path at all this round, so
    // a pending/approved color-contrast-fix row left over from an earlier
    // round (or a manual pass) when the mode *was* 'apply-to-pdf' stays
    // untouched. Left alone, the actionable-count/auto-approve queries below
    // don't discriminate by suggestionType (only alt-text-decorative is
    // excluded), so that stale row would still get auto-approved and applied
    // -- silently overriding an operator switching colorContrastMode away
    // from 'apply-to-pdf', whether by an explicit override or by clearing
    // one back to inheriting a tenant setting that isn't 'apply-to-pdf'
    // either (Codex finding: reconciling against colorContrastModeOverride
    // instead of the resolved effective mode missed exactly this transition).
    const effectiveColorContrastMode = analysis.colorContrastMode;
    if (effectiveColorContrastMode === 'guidance-only') {
      await prisma.aiAnalysis.updateMany({
        where: {
          jobId,
          suggestionType: 'color-contrast-fix',
          applyMode: 'apply-to-pdf',
          status: { in: ['pending', 'approved'] },
        },
        data: { applyMode: 'guidance-only' },
      });
    } else if (effectiveColorContrastMode === 'disabled') {
      // 'disabled' means fully suppressed, not just "not auto-applied" --
      // downgrading to guidance-only would still leave the row visible via
      // GET /pdf/:jobId/ai-analysis and counted toward the guidance-
      // acknowledgment flow, contradicting what "disabled" is supposed to
      // mean. Delete outright instead, matching analyzeJob's own pruning
      // semantics for an issue it no longer produces a suggestion for.
      await prisma.aiAnalysis.deleteMany({
        where: {
          jobId,
          suggestionType: 'color-contrast-fix',
          status: { in: ['pending', 'approved'] },
        },
      });
    }

    // Same stale-row reconciliation as colorContrastMode above, for
    // altTextMode -- a prior round (or a manual pass) run while the
    // effective mode was 'apply-to-pdf' can leave pending/approved alt-text
    // rows sitting at applyMode 'apply-to-pdf' even after the mode flips to
    // 'guidance-only' (e.g. an operator setting a per-job "client supplies
    // their own alt text" override mid-run). altTextMode has no 'disabled'
    // state, so there's only one branch here, unlike colorContrastMode's
    // two. alt-text-decorative is deliberately excluded -- marking an image
    // decorative always needs a person, regardless of altTextMode, same as
    // the comment on ALT_TEXT_MISSING_CODES' dispatch already establishes.
    const effectiveAltTextMode = analysis.altTextMode;
    if (effectiveAltTextMode === 'guidance-only') {
      await prisma.aiAnalysis.updateMany({
        where: {
          jobId,
          suggestionType: { in: ['alt-text', 'alt-text-glyph', 'alt-text-formula-transcript', 'alt-text-grounded-text-only', 'alt-text-grounded-text-only-literal', 'alt-text-improvement'] },
          applyMode: 'apply-to-pdf',
          status: { in: ['pending', 'approved'] },
        },
        data: { applyMode: 'guidance-only' },
      });
    }

    // Same stale-row reconciliation as colorContrastMode above, for
    // linkTextMode -- two branches (guidance-only downgrade, disabled
    // delete) since linkTextMode has the same 3-value range as
    // colorContrastMode, unlike altTextMode's 2. Only the 'link-text'
    // suggestionType is gated by this mode -- 'link-missing-annotation-fix'
    // is unconditionally rule-based apply-to-pdf (see ai-analysis.service.ts)
    // and needs no reconciliation here.
    const effectiveLinkTextMode = analysis.linkTextMode;
    if (effectiveLinkTextMode === 'guidance-only') {
      await prisma.aiAnalysis.updateMany({
        where: {
          jobId,
          suggestionType: 'link-text',
          applyMode: 'apply-to-pdf',
          status: { in: ['pending', 'approved'] },
        },
        data: { applyMode: 'guidance-only' },
      });
    } else if (effectiveLinkTextMode === 'disabled') {
      await prisma.aiAnalysis.deleteMany({
        where: {
          jobId,
          suggestionType: 'link-text',
          status: { in: ['pending', 'approved'] },
        },
      });
    }

    // Same stale-row reconciliation as colorContrastMode/linkTextMode above,
    // for bookmarkMode. Three suggestion types can carry applyMode
    // 'apply-to-pdf' when bookmarkMode is: 'bookmark-title-regenerate' (the
    // deterministic, no-AI-call writer -- regenerateGenericBookmarkTitles),
    // its AI-guess fallback 'bookmark-title', and 'bookmark-generate' (the
    // deterministic from-headings writer). 'bookmark-missing' is excluded --
    // its own applyMode is hardcoded 'guidance-only' always, regardless of
    // bookmarkMode, so it never needs reconciliation.
    const effectiveBookmarkMode = analysis.bookmarkMode;
    const BOOKMARK_RECONCILE_TYPES = ['bookmark-title-regenerate', 'bookmark-title', 'bookmark-generate'];
    if (effectiveBookmarkMode === 'guidance-only') {
      await prisma.aiAnalysis.updateMany({
        where: {
          jobId,
          suggestionType: { in: BOOKMARK_RECONCILE_TYPES },
          applyMode: 'apply-to-pdf',
          status: { in: ['pending', 'approved'] },
        },
        data: { applyMode: 'guidance-only' },
      });
    } else if (effectiveBookmarkMode === 'disabled') {
      await prisma.aiAnalysis.deleteMany({
        where: {
          jobId,
          suggestionType: { in: BOOKMARK_RECONCILE_TYPES },
          status: { in: ['pending', 'approved'] },
        },
      });
    }

    // Same stale-row reconciliation, for the alt-text auto-apply threshold
    // this round's analysis ran under (the job's own override, else the
    // tenant's): a draft kept from an earlier pass, or decided before the
    // threshold changed, is held or released before anything is approved.
    // Releases only under the alt-text mode this round resolved to (after
    // the untagged-PDF downgrade), so the guidance-only downgrade above is
    // never undone. Skipped when the analysis reports no threshold.
    if (analysis.altTextAutoApplyThreshold) {
      await reconcileAltTextAutoApplyThreshold(jobId, analysis.altTextAutoApplyThreshold, {
        trigger: 'auto-mode-round',
        thresholdChanged: false,
        altTextMode: analysis.altTextMode,
      });
    }

    // Counts 'pending' AND 'approved' rows, not just this round's fresh
    // 'pending' ones -- a row that got approved and then failed to apply in
    // an earlier round (partial apply failure: some suggestions in that
    // batch succeeded, so the round wasn't a full stall, but this one
    // didn't) stays sitting at 'approved' with nothing forcing it back to
    // 'pending'. Counting updateMany's return value alone would miss it and
    // wrongly report convergence with real unapplied work still pending.
    // appliedButUnresolved rows (QC brief Theme B) are excluded here the
    // same way ALWAYS_MANUAL_SUGGESTION_TYPE already is -- a prior apply
    // already proved itself insufficient for this exact finding, so letting
    // Auto Mode keep re-applying it every round would spin forever on
    // something already known not to work. Human Apply (applyApprovedSuggestions
    // with source 'apply_all') is deliberately NOT filtered this way -- see
    // that method's own conditional exclusion, gated on source === 'auto_loop'.
    //
    // stuckSuggestionTypesToSkip is the type-level sibling of
    // appliedButUnresolved (see computeStuckSuggestionTypes' own doc
    // comment for why a type can be stuck here even when no single row
    // ever repeats), applied the same way -- but only when
    // skipStuckSuggestionTypesEnabled, since detection (the round-report
    // field + log line in applyApprovedSuggestions) always runs regardless
    // of this setting, and this is the only place that ACTS on it. Reads
    // only the rounds strictly before this one -- this round hasn't
    // applied anything yet, so it can't already be part of its own streak.
    const stuckSuggestionTypesToSkip = skipStuckSuggestionTypesEnabled
      ? await computeStuckSuggestionTypes(jobId)
      : [];
    if (stuckSuggestionTypesToSkip.length > 0) {
      logger.info(
        `[AutoRemediationLoop] Job ${jobId}: skipping retry this round for stuck suggestion type(s) -- ` +
        `${stuckSuggestionTypesToSkip.join(', ')} (autoSkipStuckSuggestionTypesDefault enabled)`
      );
    }
    const excludedSuggestionTypes = [ALWAYS_MANUAL_SUGGESTION_TYPE, ...stuckSuggestionTypesToSkip];
    const actionableFound = await prisma.aiAnalysis.count({
      where: {
        jobId,
        applyMode: 'apply-to-pdf',
        status: { in: ['pending', 'approved'] },
        suggestionType: { notIn: excludedSuggestionTypes },
        appliedButUnresolved: { not: true },
      },
    });
    if (actionableFound === 0) {
      return { actionableFound: 0, applied: 0, resolvedCount: 0, regressionCount: 0, trueRegressionCount: 0, remainingAtRoundStart: 0, resolvedIssues: [] };
    }

    // Only flips 'pending' -> 'approved'; any leftover 'approved' row from a
    // prior round's partial failure is already eligible and picked up by
    // applyApprovedSuggestions below without needing to be re-approved here.
    await prisma.aiAnalysis.updateMany({
      where: {
        jobId,
        applyMode: 'apply-to-pdf',
        status: 'pending',
        suggestionType: { notIn: excludedSuggestionTypes },
        appliedButUnresolved: { not: true },
      },
      data: { status: 'approved', approvedBy: AUTO_MODE_ACTOR },
    });

    // Captured BEFORE applyApprovedSuggestions, which commits each
    // suggestion's 'applied' status immediately and durably -- see
    // pdfReauditService.revertUnpersistedApplies's own doc comment for why
    // this timestamp is what lets the revert below scope itself to exactly
    // this apply pass's own rows.
    // [drain] Safe point: before apply. The apply itself is never abandoned
    // (it ends in the committed save; see remediated-save.ts).
    stageRef.drainStage = 'before_apply';
    drainSafePoint('before_apply');
    // [/drain]
    const applyStartedAt = new Date();
    stageRef.current = `cycle${cycleNumber}_apply_fixes`;
    stageRef.drainStage = 'apply_fixes'; // [drain]
    stageRef.applyStartedAt = applyStartedAt; // [drain]
    const result = await aiAnalysisService.applyApprovedSuggestions(jobId, cycleNumber, AUTO_MODE_ACTOR, 'auto_loop');
    // Captured now, before the reaudit call below, and used at every return
    // point in this function from here on -- `result.applied` is the only
    // field this function still needs after this point, but reading it from
    // `result` itself (rather than this local) at the final `return` would
    // keep the whole `result` object, including its potentially
    // hundreds-of-MB `modifiedBuffer`, referenced for the entire reaudit
    // call and everything after it. Real finding from the 2026-10-26 X4
    // OOM investigation: that buffer has no reason to outlive this point.
    const appliedCount = result.applied;
    if (appliedCount === 0 || !result.modifiedBuffer || !result.fileName) {
      return { actionableFound, applied: appliedCount, resolvedCount: 0, regressionCount: 0, trueRegressionCount: 0, remainingAtRoundStart: 0, resolvedIssues: [] };
    }
    const { modifiedBuffer, fileName } = result;

    // [drain] Safe point: after the save (committed, postRemediationStatus 'pending').
    stageRef.drainStage = 'after_save';
    drainSafePoint('after_save');
    // [/drain]

    const reauditStartedAt = new Date();
    stageRef.current = `cycle${cycleNumber}_reaudit`;
    // Scoped to exactly this call -- see RemediationCycleEvent.
    // maxEventLoopLagMs's own doc comment. Disabled in both the success
    // and thrown-exception paths below, not just one, so a reaudit that
    // throws still reports what it measured up to that point.
    const reauditEventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    reauditEventLoopDelay.enable();
    let comparison: Awaited<ReturnType<typeof pdfReauditService.reauditAndCompare>>;
    stageRef.drainStage = 'reaudit'; // [drain]
    try {
      // [drain] Safe point: the re-audit is abandoned if the drain starts;
      // the save stays committed with postRemediationStatus 'pending'.
      comparison = await untilDrain(pdfReauditService.reauditAndCompare(jobId, modifiedBuffer, fileName, resolvedHistory), 'reaudit');
    } catch (err) {
      reauditEventLoopDelay.disable();
      if (err instanceof AutoLoopDrainInterrupt) throw err; // [drain] not a re-audit failure: leave 'pending'
      // Real incident (2026-11-27, T2.pdf): a THROWN exception
      // here (distinct from the comparison.success: false RETURN case
      // handled by the write below) left postRemediationStatus stuck at
      // 'pending' forever -- applyApprovedSuggestions sets it to 'pending'
      // right before this call, expecting this call to flip it to
      // 'complete'/'failed' once it returns; an exception means it never
      // does. reconcileStalePostRemediation's own watchdog sweep exists
      // specifically to recover a job stuck this way, but it re-runs the
      // IDENTICAL reaudit against the IDENTICAL buffer -- a deterministic
      // failure (e.g. the NUL-byte Postgres rejection this incident turned
      // out to be, now fixed at the source in lib/prisma.ts, but any OTHER
      // deterministic failure would hit the same loop) keeps failing it
      // forever, silently, on every sweep. Marking 'failed' here, before
      // re-throwing, lets a deterministic failure surface once instead of
      // looping invisibly; the re-throw preserves every bit of the outer
      // catch's existing stopReason/stopErrorMessage/lock-release/history
      // logging, unchanged.
      const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
      const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
      await prisma.job.update({
        where: { id: jobId },
        data: { output: { ...latestOutput, postRemediationStatus: 'failed' } as unknown as Prisma.InputJsonObject },
      }).catch((updateErr) => {
        logger.warn(
          `[AutoRemediationLoop] Failed to mark postRemediationStatus 'failed' for job ${jobId} after a reaudit exception (non-fatal): ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`
        );
      });
      throw err;
    }
    reauditEventLoopDelay.disable();
    const reauditMaxEventLoopLagMs = Math.round(reauditEventLoopDelay.max / 1e6);
    const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
    const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
    const { resolvedCount, remainingCount, regressionCount, resolutionRate, totalOriginal } = comparison.metrics;
    // Falls back to the full regressionCount when comparison.metrics predates
    // this field (an older test mock's literal) -- reproduces the pre-
    // existing sign-only stall formula exactly for any such caller. See
    // runRound's own return-type doc comment.
    const trueRegressionCount = comparison.metrics.trueRegressionCount ?? regressionCount;
    const newlyRevealedCount = comparison.metrics.newlyRevealedCount ?? (regressionCount - trueRegressionCount);

    await prisma.job.update({
      where: { id: jobId },
      data: {
        output: {
          ...latestOutput,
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
      trueRegressionCount,
      newlyRevealedCount,
      resolutionRate,
      resolvedByCode: tallyByCode(comparison.comparison.resolved),
      regressionsByCode: tallyByCode(comparison.comparison.regressions),
      trueRegressionsByCode: tallyByCode(comparison.comparison.trueRegressions ?? comparison.comparison.regressions),
      newlyRevealedByCode: tallyByCode(comparison.comparison.newlyRevealed ?? []),
      // Unsplit regressions count as true ones here, as in the tallies above.
      regressionDetailsJson: buildRegressionDetailsJson(comparison.comparison, 'true_regression'),
      errorMessage: comparison.success ? undefined : comparison.error,
      triggeredBy: AUTO_MODE_ACTOR,
      startedAt: reauditStartedAt,
      parseMs: comparison.parseMs,
      timingByValidatorLaneMs: comparison.timingByValidatorLaneMs,
      maxEventLoopLagMs: Number.isFinite(reauditMaxEventLoopLagMs) ? reauditMaxEventLoopLagMs : undefined,
      longestBlock: longestValidatorLane(comparison.timingByValidatorLaneMs) ?? undefined,
    });

    if (!comparison.success) {
      // The file this round's fixes were applied to never actually made it
      // to persistent storage -- reauditAndCompare's own Step 5 (the save)
      // only runs once the fresh audit itself has already succeeded, and
      // it never got that far here. See
      // pdfReauditService.revertUnpersistedApplies's own doc comment for
      // the full incident this fixes. Reverting BEFORE throwing so a
      // resumed/next round correctly retries these against the file that's
      // actually in storage, instead of skipping them as already-done.
      await pdfReauditService.revertUnpersistedApplies(jobId, applyStartedAt);
      throw new Error(comparison.error ?? 'Re-audit failed during auto-remediation round');
    }

    return {
      actionableFound,
      applied: appliedCount,
      resolvedCount,
      regressionCount,
      trueRegressionCount,
      remainingAtRoundStart: totalOriginal,
      resolvedIssues: comparison.comparison.resolved,
      newFiguresWithoutAlt: (comparison.comparison.newlyRevealed ?? []).filter((i) => FIGURE_NO_ALT_CODES.has(i.code)),
    };
  }
}

export const autoRemediationLoopService = new AutoRemediationLoopService();

/**
 * Routes a run through the auto-remediation BullMQ queue (worker process --
 * isolated from the ALB health checks that evicted the web task mid-round on
 * 2026-10-13, see auto-remediation.processor.ts) when queues are available,
 * falling back to the original direct in-process call otherwise -- keeps
 * local dev without Redis configured working exactly as before this change.
 *
 * Moved here from pdf-auto-mode.controller.ts (originally private to that
 * file) so pdf-audit.worker.ts's Full Auto Mode trigger can call the exact
 * same dispatch the manual "Start Auto Remediation" button already uses,
 * without a worker importing a controller module. Zero behavior change for
 * the controller's own start() endpoint, which now imports this instead.
 *
 * Dispatch id is `${id}-${Date.now()}`, NOT the bare trial/run id. Real
 * incident, 2026-10-14: a worker-service deploy SIGKILLed the task mid-round,
 * which never let BullMQ observe a clean complete/fail for that job -- so
 * its entry under jobId `id` stayed stuck, and every subsequent start click
 * silently re-added/re-used that same wedged entry (202 response, but the
 * worker never logged picking it up again). The "free dedup against a
 * second concurrent start" a stable jobId was meant to buy is already fully
 * covered, correctly, by the autoStatus === 'running' check in both callers
 * plus remediationCycleLockService's own atomic lock -- so there is no
 * actual loss from making the BullMQ id unique per attempt instead.
 */
export function enqueueOrRunAutoLoop(kind: 'trial' | 'jobRun', id: string, driver: AutoRemediationDriver): void {
  if (areQueuesAvailable()) {
    const queue = getAutoRemediationQueue();
    if (queue) {
      queue.add(`auto-remediation-${id}`, { kind, id }, { jobId: `${id}-${Date.now()}` }).catch((err) => {
        logger.error(
          `[AutoRemediationLoop] Failed to enqueue auto loop for ${kind} ${id}, falling back to in-process: ${err instanceof Error ? err.message : String(err)}`
        );
        autoRemediationLoopService.startAutoLoop(driver).catch((err2) => {
          logger.error(
            `[AutoRemediationLoop] Unexpected error starting auto loop for ${kind} ${id}: ${err2 instanceof Error ? err2.message : String(err2)}`
          );
        });
      });
      return;
    }
  }
  autoRemediationLoopService.startAutoLoop(driver).catch((err) => {
    logger.error(
      `[AutoRemediationLoop] Unexpected error starting auto loop for ${kind} ${id}: ${err instanceof Error ? err.message : String(err)}`
    );
  });
}
