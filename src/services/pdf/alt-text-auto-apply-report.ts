/**
 * The alt-text auto-apply threshold as the downloadable audit report shows
 * it (GET /pdf/:jobId/audit-result), so a run can be checked from the report
 * file alone.
 *
 * Recorded, not read back from live rows: a draft's AiAnalysis row is pruned
 * once a later pass finds its issue resolved, so after a full run the live
 * rows no longer show the drafts that were applied. Each analysis pass
 * therefore records every AI alt draft's threshold decision in Job.output
 * (altTextAutoApplyLog, merged by fingerprint: the latest pass wins, earlier
 * decisions are kept) plus that pass's own summary. Jobs analysed before the
 * log existed fall back to their live rows.
 *
 * Built to be extended: a draft record or a pass summary can gain optional
 * fields (for example confidenceSignals and confidenceReason) and they pass
 * through to the report unchanged.
 *
 * No imports from ai-analysis.service.ts, which uses this module.
 */
import { confidenceReasonOf, type AltConfidenceSignals } from './alt-confidence-score';

/**
 * What the threshold did with a draft:
 * - 'applied': it cleared the threshold and was set to apply;
 * - 'held': the threshold held it (its review cause is LOW_CONFIDENCE);
 * - 'held-other': it was held for another reason before the threshold
 *   applied (reviewCause says which), so the threshold had no say.
 */
export type AltTextThresholdDecision = 'applied' | 'held' | 'held-other';

export function altTextThresholdDecision(row: { applyMode: string; altReviewCause: string | null }): AltTextThresholdDecision {
  if (row.altReviewCause === 'LOW_CONFIDENCE') return 'held';
  return row.applyMode === 'apply-to-pdf' ? 'applied' : 'held-other';
}

/** One pass's decision on one draft. */
export interface AltTextDraftDecision {
  pass: number;
  suggestionType: string;
  model: string;
  confidence: number;
  decision: AltTextThresholdDecision;
  /** Why it was held (AltTextReviewCause), or null when it was not held. */
  reviewCause: string | null;
  /**
   * The breakdown behind `confidence` (alt-confidence-score.ts): each signal,
   * the caps applied, the raw and final score, the band, the model's own
   * score and the reason. Present only on a scored draft's latest decision;
   * dropped from `earlier`, which keeps the reason only.
   */
  confidenceSignals?: AltConfidenceSignals;
  /** The short reason the score was pulled down, or null when nothing did. Present only on a scored draft. */
  confidenceReason?: string | null;
  [extra: string]: unknown;
}

/** A draft's latest decision, with the earlier passes' decisions on it. */
export interface AltTextDraftRecord extends AltTextDraftDecision {
  fingerprint: string;
  issueId: string;
  /** Earlier passes' decisions, oldest first (at most MAX_EARLIER_DECISIONS). */
  earlier: AltTextDraftDecision[];
}

/** One pass's summary. */
export interface AltTextAutoApplyPass {
  pass: number;
  at: string;
  /** OFF | HIGH | HIGH_MEDIUM | NEVER */
  threshold: string;
  cutoff: number | null;
  /** Drafts this pass's threshold held. */
  lowConfidenceHeld: number;
  /** AI alt drafts this pass decided. */
  drafts: number;
  [extra: string]: unknown;
}

/** Job.output.altTextAutoApplyLog. */
export interface AltTextAutoApplyLog {
  passes: AltTextAutoApplyPass[];
  /** By issue fingerprint. */
  drafts: Record<string, AltTextDraftRecord>;
}

/** What one pass records for one draft (its pass number is added on merge). */
export interface AltTextDraftDecisionInput {
  fingerprint: string;
  issueId: string;
  suggestionType: string;
  model: string;
  confidence: number;
  decision: AltTextThresholdDecision;
  reviewCause: string | null;
  [extra: string]: unknown;
}

/** One pass's summary as the pass gives it (its number and draft count are added on merge). */
export interface AltTextAutoApplyPassInput {
  at: string;
  threshold: string;
  cutoff: number | null;
  lowConfidenceHeld: number;
  [extra: string]: unknown;
}

/** Bounds a draft's history across a long Auto Mode run. */
export const MAX_EARLIER_DECISIONS = 20;

function readLog(stored: unknown): AltTextAutoApplyLog {
  const o = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const passes = Array.isArray(o.passes) ? (o.passes as AltTextAutoApplyPass[]) : [];
  const drafts = o.drafts && typeof o.drafts === 'object' && !Array.isArray(o.drafts)
    ? (o.drafts as Record<string, AltTextDraftRecord>)
    : {};
  return { passes, drafts };
}

/**
 * The log with one more pass merged in: its summary appended, and each of
 * its drafts' decisions made the latest for that fingerprint, the previous
 * latest moved into `earlier`. Drafts this pass did not see keep their
 * record. The pass number is one more than the last recorded pass.
 */
export function mergeAltTextAutoApplyLog(
  stored: unknown,
  pass: AltTextAutoApplyPassInput,
  decisions: readonly AltTextDraftDecisionInput[],
): AltTextAutoApplyLog {
  const prev = readLog(stored);
  const passNo = prev.passes.reduce((m, p) => Math.max(m, typeof p.pass === 'number' ? p.pass : 0), 0) + 1;
  const drafts: Record<string, AltTextDraftRecord> = { ...prev.drafts };
  for (const d of decisions) {
    const before = drafts[d.fingerprint];
    let earlier: AltTextDraftDecision[] = [];
    if (before) {
      const decision: Record<string, unknown> = { ...before };
      delete decision.fingerprint;
      delete decision.issueId;
      delete decision.earlier;
      // The reason stays; the full breakdown is kept for the latest
      // decision only, which bounds the log's size over a long run.
      delete decision.confidenceSignals;
      const older = Array.isArray(before.earlier) ? before.earlier : [];
      earlier = [...older, decision as AltTextDraftDecision].slice(-MAX_EARLIER_DECISIONS);
    }
    drafts[d.fingerprint] = { ...d, pass: passNo, earlier };
  }
  return { passes: [...prev.passes, { ...pass, pass: passNo, drafts: decisions.length }], drafts };
}

/** A draft as the report shows it. */
export interface AltTextDraftReportEntry {
  issueId: string;
  issueFingerprint: string | null;
  suggestionType: string;
  model: string;
  confidence: number;
  decision: AltTextThresholdDecision;
  reviewCause: string | null;
  /** The pass that made this decision; null for a live-row fallback. */
  pass: number | null;
  /** Earlier passes' decisions, oldest first. */
  earlier: AltTextDraftDecision[];
  /** The live suggestion's status, or null once its row was pruned (its issue resolved). */
  status: string | null;
  /**
   * True when the draft was already applied when the job's threshold
   * changed to one that would have held it: it stays in the PDF, listed as
   * applied before the threshold change. Set by the reconcile step
   * (alt-text-threshold-reconcile.ts) on its decision, and kept here when a
   * later pass has since moved that decision into `earlier`.
   */
  appliedBeforeThresholdChange?: boolean;
  [extra: string]: unknown;
}

export interface AltTextAutoApplyReport {
  /** The latest pass's threshold, or null when none is recorded. */
  threshold: string | null;
  cutoff: number | null;
  /** The latest pass's held count, or null when none is recorded. */
  lowConfidenceHeld: number | null;
  /** Every recorded pass, oldest first. */
  passes: AltTextAutoApplyPass[];
  drafts: AltTextDraftReportEntry[];
  /** 'recorded': from the log; 'live-rows': a job analysed before the log existed. */
  source: 'recorded' | 'live-rows';
  /** How many drafts were applied before the threshold change (appliedBeforeThresholdChange). */
  appliedBeforeThresholdChange: number;
  [extra: string]: unknown;
}

/** The AiAnalysis columns the report reads. */
export interface AltTextDraftRow {
  issueId: string;
  issueFingerprint: string | null;
  suggestionType: string;
  model: string;
  confidence: number;
  applyMode: string;
  status: string;
  altReviewCause: string | null;
  /** AiAnalysis.confidenceSignals: null for a rule-based, held or pre-scoring draft. */
  confidenceSignals?: unknown;
}

/**
 * A scored draft's breakdown and reason, for its recorded decision and its
 * report entry; nothing when it was not scored.
 */
export function altConfidenceReportFields(stored: unknown): Pick<AltTextDraftDecision, 'confidenceSignals' | 'confidenceReason'> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  return { confidenceSignals: stored as AltConfidenceSignals, confidenceReason: confidenceReasonOf(stored) };
}

/**
 * The report entry. Each recorded draft (joined to its live row, if any, for
 * its current status), plus every live AI draft with no recorded decision
 * (pass: null): a job analysed before the log existed, or a draft whose
 * re-analysis failed while others were recorded. Rule-based drafts are never
 * thresholded and are left out. Threshold, cutoff and held count come from
 * one source: the latest recorded pass, else the stored summary; a null
 * cutoff (OFF, NEVER) stays null. Null when the job has neither a stored
 * summary, a log, nor AI alt drafts.
 */
export function buildAltTextAutoApplyReport(
  storedSummary: unknown,
  storedLog: unknown,
  rows: readonly AltTextDraftRow[],
): AltTextAutoApplyReport | null {
  const summary = storedSummary && typeof storedSummary === 'object' && !Array.isArray(storedSummary)
    ? (storedSummary as Record<string, unknown>)
    : null;
  const log = readLog(storedLog);
  const recorded = Object.values(log.drafts);
  const aiRows = rows.filter((r) => r.model !== 'rule-based');
  const latest = log.passes.length > 0 ? log.passes[log.passes.length - 1] : null;

  const statusByFingerprint = new Map(aiRows.filter((r) => r.issueFingerprint).map((r) => [r.issueFingerprint!, r.status]));
  const fromLog: AltTextDraftReportEntry[] = recorded.map(({ fingerprint, earlier, ...rest }) => {
    const history = Array.isArray(earlier) ? earlier : [];
    const appliedBefore = rest.appliedBeforeThresholdChange === true || history.some((e) => e?.appliedBeforeThresholdChange === true);
    return {
      ...rest,
      issueFingerprint: fingerprint,
      earlier: history,
      status: statusByFingerprint.get(fingerprint) ?? null,
      ...(appliedBefore ? { appliedBeforeThresholdChange: true } : {}),
    } as AltTextDraftReportEntry;
  });
  const fromRows: AltTextDraftReportEntry[] = aiRows
    .filter((r) => !r.issueFingerprint || !(r.issueFingerprint in log.drafts))
    .map((r) => ({
      issueId: r.issueId,
      issueFingerprint: r.issueFingerprint,
      suggestionType: r.suggestionType,
      model: r.model,
      confidence: r.confidence,
      decision: altTextThresholdDecision(r),
      reviewCause: r.altReviewCause,
      pass: null,
      earlier: [],
      status: r.status,
      ...altConfidenceReportFields(r.confidenceSignals),
    }));
  const drafts = [...fromLog, ...fromRows].sort((a, b) => (a.issueFingerprint ?? '').localeCompare(b.issueFingerprint ?? ''));
  const source: AltTextAutoApplyReport['source'] = recorded.length > 0 ? 'recorded' : 'live-rows';
  if (!summary && !latest && drafts.length === 0) return null;

  // One source for all three, so a threshold is never paired with another
  // pass's cutoff.
  const from: Record<string, unknown> | null = latest ?? summary;
  const threshold = typeof from?.threshold === 'string' ? from.threshold : null;
  const cutoff = typeof from?.cutoff === 'number' ? from.cutoff : null;
  const lowConfidenceHeld = typeof from?.lowConfidenceHeld === 'number' ? from.lowConfidenceHeld : null;
  return {
    ...summary,
    threshold,
    cutoff,
    lowConfidenceHeld,
    passes: log.passes,
    drafts,
    source,
    appliedBeforeThresholdChange: drafts.filter((d) => d.appliedBeforeThresholdChange === true).length,
  };
}
