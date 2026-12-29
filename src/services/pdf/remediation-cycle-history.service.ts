/**
 * Remediation Cycle History Service
 *
 * Append-only log of every completed (or failed) apply-fixes, re-audit, or
 * AI-re-analysis action, grouped by cycleNumber (see
 * remediation-cycle-lock.service.ts) so the guided-remediation checklist can
 * render "Run 1 / Run 2 / ..." instead of a single overwritten summary that
 * can't be reconciled after repeated apply/re-audit/re-analyze loops.
 */

import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import type { RemediationCycleEvent } from '@prisma/client';
import type { RegressionDetailsJson } from './regression-details';

/** RemediationCycleEvent.pathOnlyArtifactsByKind's shape. */
export type PathOnlyArtifactsJson = { // a type, not an interface, so Prisma takes it as a JSON value
  /** count per kind (rule, banner, frame-image, backdrop-text, icon); only kinds with a count. */
  byKind: Record<string, number>;
  /** the Figures the path-only sweep retagged as Artifact, at most PATH_ONLY_FIGURES_CAP. */
  figures: Array<{ page: number; kind: string; elementId: string }>;
  /** how many Figures the sweep retagged, listed or not. */
  total: number;
  /** the list was cut at the cap. */
  truncated: boolean;
};

export interface LogCycleEventInput {
  jobId: string;
  cycleNumber: number;
  action: 'apply_fixes' | 'reaudit' | 'ai_analysis' | 'auto_loop_summary' | 'force_stopped' | 'orphan_reconciled' | 'extra_round_new_figures' | 'figures_left_without_alt';
  source: 'apply_all' | 'reaudit_pdf_upload' | 'reaudit_current_file' | 'analyze_job' | 'auto_loop' | 'shutdown' | 'watchdog';
  status: 'completed' | 'failed';
  appliedCount?: number;
  failedCount?: number;
  resolvedCount?: number;
  remainingCount?: number;
  regressionCount?: number;
  /** Split of regressionCount -- see trueRegressionsByCode/
   *  newlyRevealedByCode's own doc comment below. Only ever populated on
   *  the 'reaudit' action. */
  trueRegressionCount?: number;
  newlyRevealedCount?: number;
  resolutionRate?: number;
  errorMessage?: string;
  triggeredBy?: string;
  startedAt: Date;
  /** This round's AI spend -- see the Prisma field's own doc comment for
   * why it's only ever populated on the 'ai_analysis' action. */
  costUsd?: number;
  /** Per-suggestion-type applied/failed counts -- only ever populated on
   * the 'apply_fixes' action. See the Prisma field's own doc comment. */
  suggestionTypeBreakdown?: Record<string, { applied: number; failed: number }>;
  /** Capped failure detail -- only ever populated on the 'apply_fixes'
   * action, and only when there were failures. See the Prisma field's own
   * doc comment. */
  applyErrorsJson?: {
    errors: Array<{ issueId: string; suggestionType: string; reason: string }>;
    totalErrors: number;
    truncated: boolean;
  };
  /** Capped per-issue decline detail for this apply_fixes event -- same
   * cap/shape convention as applyErrorsJson above, covering the issues that
   * declined (contrast-held-for-review, or the general
   * declinedExistingContentByType/table-decline paths) rather than failed
   * outright. Only ever populated on 'apply_fixes', and only when there
   * were declines. See the job's remediation-history endpoint, which
   * exposes this directly since it returns raw RemediationCycleEvent rows. */
  declinedIssuesJson?: {
    issues: Array<{ issueId: string; suggestionType: string; reason: string; page?: number }>;
    totalDeclined: number;
    truncated: boolean;
  };
  /** Capped per-issue applied detail for this apply_fixes event -- same
   * cap/shape convention as declinedIssuesJson above, covering the issues
   * that successfully applied this round. No `reason` per entry (nothing to
   * explain about a success). Only ever populated on 'apply_fixes', and
   * only when applied > 0. */
  appliedIssuesJson?: {
    issues: Array<{ issueId: string; suggestionType: string; page?: number }>;
    totalApplied: number;
    truncated: boolean;
  };
  /** The alt-text items an analysis held for a person ({ issueId, code,
   * page, element, suggestionType, reviewCause, applied }), capped like
   * declinedIssuesJson. Only ever populated on 'ai_analysis', and only when
   * something was held. Column added by migration 20261228010000 (PR M). */
  reviewItemsJson?: {
    items: Array<{
      issueId: string; code: string; page?: number; element?: string;
      suggestionType: string; reviewCause: string; applied: boolean;
    }>;
    totalItems: number;
    truncated: boolean;
  };
  /** Per-issue-code counts behind resolvedCount/regressionCount -- the
   * breakdown previously only ever visible in a log line. Only ever
   * populated on the 'reaudit' action. See the Prisma field's own doc
   * comment. */
  resolvedByCode?: Record<string, number>;
  regressionsByCode?: Record<string, number>;
  /** Same breakdown, split into "this regression matches something
   *  already resolved earlier this run" (trueRegressionsByCode) vs "a
   *  different problem these fixes exposed" (newlyRevealedByCode) --
   *  together they add up to regressionsByCode. Only ever populated on
   *  the 'reaudit' action. See IssueComparison.trueRegressions/
   *  newlyRevealed's own doc comments. */
  trueRegressionsByCode?: Record<string, number>;
  newlyRevealedByCode?: Record<string, number>;
  /** Page-level detail behind the byCode tallies, capped -- only ever
   * populated on the 'reaudit' action, and only when there were
   * regressions. See buildRegressionDetailsJson and the Prisma field's own
   * doc comment. */
  regressionDetailsJson?: RegressionDetailsJson;
  /** Per-suggestion-type { count, totalMs } apply timing, and milliseconds
   * spent in pdfModifierService.savePDF(doc) -- only ever populated on the
   * 'apply_fixes' action. See the Prisma fields' own doc comments for the
   * real incident (T2's ECS health-check kill) this exists to diagnose. */
  timingBySuggestionTypeMs?: Record<string, { count: number; totalMs: number }>;
  saveMs?: number;
  /** Wall-clock ms spent in this round's own re-audit parseBuffer call,
   * and ms per validator lane label -- only ever populated on the
   * 'reaudit' action. See the Prisma fields' own doc comments for the
   * real incident (T2's 81.5s max event-loop lag) this exists to
   * diagnose. */
  parseMs?: number;
  timingByValidatorLaneMs?: Record<string, number>;
  /** Peak event-loop delay for exactly this event's own stage work --
   * populated on all three actions. See the Prisma field's own doc
   * comment. */
  maxEventLoopLagMs?: number;
  /** The single slowest unit of work inside this event (name + ms) --
   * populated on 'apply_fixes'/'reaudit' only. See the Prisma field's own
   * doc comment. */
  longestBlock?: { name: string; durationMs: number };
  /** Per-batch-eligible-suggestionType stale-skip count, always present
   * (zeros included) -- only ever populated on 'apply_fixes'. See the
   * Prisma field's own doc comment. */
  staleSkippedByType?: Record<string, number>;
  /** Suggestion types this apply_fixes round ran under real concurrency --
   * only ever populated on 'apply_fixes'. See the Prisma field's own doc
   * comment. */
  concurrentSuggestionTypes?: string[];
  /** Per-suggestion-type count of a setAltText/setLinkAltText decline
   * (a real existing alt/link description the never-replace-existing-
   * content guard correctly refused to overwrite) -- only ever populated
   * on 'apply_fixes'. See the Prisma field's own doc comment. */
  declinedExistingContentByType?: Record<string, number>;
  /** Per-suggestion-type count of the QC Theme E item 7 no-op skip (image
   * already inside tagged content) -- only ever populated on
   * 'apply_fixes'. See the Prisma field's own doc comment. */
  alreadyTaggedSkippedByType?: Record<string, number>;
  /** suggestionTypes whose applied count has been identical and non-zero
   * for STUCK_SUGGESTION_TYPE_ROUND_LIMIT consecutive apply_fixes rounds
   * (see computeStuckSuggestionTypes below) -- only ever populated on
   * 'apply_fixes'. */
  stuckSuggestionTypes?: string[];
  /** Path-only content marked as Artifacts this round: per-kind counts
   * (path-only Figures the sweep retagged, and decorative /PlacedPDF blocks)
   * plus the sweep's retagged Figures, each by page, kind and element id --
   * only ever populated on 'apply_fixes'. See the Prisma field's own doc
   * comment. */
  pathOnlyArtifactsByKind?: PathOnlyArtifactsJson;
}

class RemediationCycleHistoryService {
  /** Non-fatal by design -- a logging failure must never fail the parent
   * request that already did the real work (matches the stale-suggestion-
   * pruning precedent in ai-analysis.service.ts's analyzeJob). */
  async logEvent(input: LogCycleEventInput): Promise<void> {
    try {
      await prisma.remediationCycleEvent.create({ data: { ...input, completedAt: new Date() } });
    } catch (err) {
      logger.warn(
        `[RemediationCycleHistory] Failed to log ${input.action} event for job ${input.jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async listForJob(jobId: string): Promise<RemediationCycleEvent[]> {
    return prisma.remediationCycleEvent.findMany({
      where: { jobId },
      orderBy: { startedAt: 'asc' },
    });
  }
}

export const remediationCycleHistoryService = new RemediationCycleHistoryService();

/** A suggestionType's applied count must repeat, unchanged and non-zero,
 * across this many consecutive apply_fixes rounds before it counts as
 * "stuck" -- see computeStuckSuggestionTypes below. */
export const STUCK_SUGGESTION_TYPE_ROUND_LIMIT = 3;

/**
 * Finds suggestionTypes whose apply_fixes `applied` count has stayed
 * identical and non-zero for STUCK_SUGGESTION_TYPE_ROUND_LIMIT consecutive
 * rounds -- real T4 QC-regression evidence, 2026-12: a structural
 * fix (placedpdf-retag-fix) applied the exact same count every round from
 * round 4 onward through the end of both an 8-round and a 10-round run,
 * never once resolving, while an unrelated type (color-contrast-fix) kept
 * making just enough real net progress each round to keep the EXISTING
 * round-level stall check (auto-remediation-loop.service.ts's net-progress
 * formula, `resolvedCount - regressionCount` at the time -- since refined
 * to be magnitude- and true-regression-aware, see STALL_MIN_NET_PROGRESS_
 * FLOOR's own doc comment there) from ever tripping.
 *
 * Deliberately NOT the same signal as `appliedButUnresolved`
 * (ai-analysis.service.ts's resolveSuggestionStatus): that flag is scoped
 * to one AiAnalysis row's own issueFingerprint persisting unchanged across
 * a re-audit, so it never fires when the *specific* stuck items differ
 * round to round (a fresh set of rows, same type, same total count) --
 * exactly the shape this type-level, count-only check is for.
 *
 * `currentBreakdown`, when given, is this round's own in-memory
 * suggestionTypeBreakdown, used before it has been persisted as this
 * round's own apply_fixes event (so only the 2 prior *persisted* rounds
 * are read from history); omitted, this checks whether the last
 * STUCK_SUGGESTION_TYPE_ROUND_LIMIT *persisted* rounds alone already show
 * the pattern (used by the pre-round skip-retry gate, which runs before
 * the round it's deciding for has applied anything).
 */
export async function computeStuckSuggestionTypes(
  jobId: string,
  currentBreakdown?: Record<string, { applied: number; failed: number }>
): Promise<string[]> {
  const events = await remediationCycleHistoryService.listForJob(jobId);
  const priorApplyEvents = events.filter((e) => e.action === 'apply_fixes' && e.status === 'completed');
  const priorNeeded = currentBreakdown ? STUCK_SUGGESTION_TYPE_ROUND_LIMIT - 1 : STUCK_SUGGESTION_TYPE_ROUND_LIMIT;
  const recent = priorApplyEvents.slice(-priorNeeded);
  if (recent.length < priorNeeded) return [];

  const windows: Array<Record<string, { applied: number }> | null> = recent.map(
    (e) => e.suggestionTypeBreakdown as Record<string, { applied: number }> | null
  );
  if (currentBreakdown) windows.push(currentBreakdown);

  const latest = windows[windows.length - 1];
  const earlierWindows = windows.slice(0, -1);
  const stuck: string[] = [];
  for (const [type, counts] of Object.entries(latest ?? {})) {
    const applied = counts?.applied ?? 0;
    if (applied <= 0) continue;
    if (earlierWindows.every((w) => w?.[type]?.applied === applied)) stuck.push(type);
  }
  return stuck.sort();
}

/**
 * Derives a job's real cumulative auto-fix counts from its remediation
 * history -- the single source of truth both pdf-batch-orchestrator.service
 * .ts's one-time PdfBatchItem write and pdf-batch.controller.ts's live
 * GET /pdf-batches/:batchId read now share, so they can never drift apart
 * the way the original issuesAutoFixed bug (PR #708) did.
 *
 * resolvedCount is inherently per-round (how many issues THAT round's
 * reaudit resolved), never cumulative, so only the gap between the
 * original audit's issue count and the LATEST reaudit's own remainingCount
 * is actually cumulative by construction -- see PR #708's own doc comment
 * for the incident this fixed. Safe to call at any point mid-round: the
 * latest *completed* reaudit is always a consistent, final snapshot of
 * where things stood as of that reaudit, never a partial/torn read.
 *
 * Returns null when no reaudit has ever completed for this job -- nothing
 * to report yet, caller decides the fallback (e.g. keep showing whatever
 * it already has).
 */
export async function computeRemediationCounts(
  jobId: string,
  issuesFound: number | null
): Promise<{ issuesAutoFixed: number; issuesGuidanceOnly: number } | null> {
  const events = await remediationCycleHistoryService.listForJob(jobId);
  const lastReaudit = [...events].reverse().find(
    (e) => e.action === 'reaudit' && e.status === 'completed' && e.resolvedCount != null
  );
  if (!lastReaudit) return null;

  const issuesGuidanceOnly = lastReaudit.remainingCount ?? 0;
  const issuesAutoFixed = Math.max(0, (issuesFound ?? 0) - issuesGuidanceOnly);
  return { issuesAutoFixed, issuesGuidanceOnly };
}
