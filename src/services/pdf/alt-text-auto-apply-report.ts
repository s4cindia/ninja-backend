/**
 * The alt-text auto-apply threshold as the downloadable audit report shows
 * it (GET /pdf/:jobId/audit-result): the last analysis pass's summary
 * (Job.output.altTextAutoApply, written by ai-analysis.service.ts) plus one
 * entry per AI alt draft on the job, with its confidence and what the
 * threshold did with it. Lets a run be checked from the report file alone.
 *
 * Built to be extended: fields added to the stored summary pass through
 * unchanged, and a draft entry can gain optional fields (for example the
 * signals and reason behind its confidence) without changing the rest.
 */
import { AUTO_APPLY_THRESHOLD_TYPES } from './ai-analysis.service';
import { confidenceReasonOf, type AltConfidenceSignals } from './alt-confidence-score';

/**
 * What the threshold did with a draft:
 * - 'applied': it cleared the threshold and was set to apply;
 * - 'held': the threshold held it (its review cause is LOW_CONFIDENCE);
 * - 'held-other': it was held for another reason before the threshold
 *   applied (reviewCause says which), so the threshold had no say.
 */
export type AltTextThresholdDecision = 'applied' | 'held' | 'held-other';

export interface AltTextDraftReportEntry {
  issueId: string;
  issueFingerprint: string | null;
  suggestionType: string;
  model: string;
  confidence: number;
  decision: AltTextThresholdDecision;
  /** Why it was held (AltTextReviewCause), or null when it was not held. */
  reviewCause: string | null;
  /** The suggestion's own status: pending, approved, applied, failed, ... */
  status: string;
  /**
   * The breakdown behind `confidence` (alt-confidence-score.ts): each
   * signal, the caps applied, the raw and final score, the band, the
   * model's own score and the reason. Present only on a scored draft.
   */
  confidenceSignals?: AltConfidenceSignals;
  /** The short reason the score was pulled down, or null when nothing did. Present only on a scored draft. */
  confidenceReason?: string | null;
}

export interface AltTextAutoApplyReport {
  /** OFF | HIGH | HIGH_MEDIUM | NEVER, or null when no pass has recorded one. */
  threshold: string | null;
  /** The confidence a draft needs to apply; null for OFF, NEVER or unrecorded. */
  cutoff: number | null;
  /** Drafts the last analysis pass held; null when unrecorded. */
  lowConfidenceHeld: number | null;
  /** Every AI alt draft on the job (rule-based drafts are never thresholded). */
  drafts: AltTextDraftReportEntry[];
  [extra: string]: unknown;
}

/** The AiAnalysis columns buildAltTextAutoApplyReport reads. */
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

/** The suggestion types the report lists: the ones the threshold can hold. */
export const ALT_TEXT_REPORT_SUGGESTION_TYPES: readonly string[] = [...AUTO_APPLY_THRESHOLD_TYPES];

export function altTextThresholdDecision(row: Pick<AltTextDraftRow, 'applyMode' | 'altReviewCause'>): AltTextThresholdDecision {
  if (row.altReviewCause === 'LOW_CONFIDENCE') return 'held';
  return row.applyMode === 'apply-to-pdf' ? 'applied' : 'held-other';
}

/** A scored draft's breakdown and reason, or nothing when it was not scored. */
function scoredFields(stored: unknown): Pick<AltTextDraftReportEntry, 'confidenceSignals' | 'confidenceReason'> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  return { confidenceSignals: stored as AltConfidenceSignals, confidenceReason: confidenceReasonOf(stored) };
}

/**
 * The report entry, or null when the job has no stored summary and no AI
 * alt drafts (a job analysed before the threshold existed, with no figures).
 */
export function buildAltTextAutoApplyReport(
  stored: unknown,
  rows: readonly AltTextDraftRow[],
): AltTextAutoApplyReport | null {
  const summary = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : null;
  const drafts = rows
    .filter((r) => r.model !== 'rule-based' && AUTO_APPLY_THRESHOLD_TYPES.has(r.suggestionType))
    .map((r): AltTextDraftReportEntry => ({
      issueId: r.issueId,
      issueFingerprint: r.issueFingerprint,
      suggestionType: r.suggestionType,
      model: r.model,
      confidence: r.confidence,
      decision: altTextThresholdDecision(r),
      reviewCause: r.altReviewCause,
      status: r.status,
      ...scoredFields(r.confidenceSignals),
    }));
  if (!summary && drafts.length === 0) return null;
  return {
    ...summary,
    threshold: typeof summary?.threshold === 'string' ? summary.threshold : null,
    cutoff: typeof summary?.cutoff === 'number' ? summary.cutoff : null,
    lowConfidenceHeld: typeof summary?.lowConfidenceHeld === 'number' ? summary.lowConfidenceHeld : null,
    drafts,
  };
}
