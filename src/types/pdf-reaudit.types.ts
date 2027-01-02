/**
 * PDF Re-Audit Types
 *
 * Type definitions for PDF re-audit and comparison functionality.
 * Implements Phase 3 BE-T1 requirements for before/after comparison.
 */

import { AuditIssue, AuditReport } from '../services/audit/base-audit.service';

/**
 * Result of re-auditing and comparing a remediated PDF
 */
export interface ReauditComparisonResult {
  success: boolean;
  jobId: string;
  originalAuditId: string;
  reauditId: string;
  fileName: string;
  comparison: IssueComparison;
  metrics: SuccessMetrics;
  remediatedFileUrl?: string;
  /** The fresh audit report the comparison was computed from — callers should persist this as the job's new auditReport so score/Matterhorn/issues reflect the current document, not just the diff counts. Absent on failure. */
  reauditReport?: AuditReport;
  error?: string;
  /** Wall-clock ms spent in the re-audit's own parseBuffer call -- see
   *  pdfReauditService's own onParseComplete comment for the incident this
   *  diagnoses (T2's 81.5s max event-loop lag with no visibility into
   *  which part was responsible). Absent on failure. */
  parseMs?: number;
  /** Wall-clock ms per validator lane label (e.g. "Structure & Tags",
   *  "Alt Text", "Color Contrast") -- same incident as parseMs. Absent on
   *  failure. */
  timingByValidatorLaneMs?: Record<string, number>;
}

/**
 * Categorized comparison of issues before and after remediation
 */
export interface IssueComparison {
  /** Issues that were in original audit but not in re-audit (fixed) */
  resolved: AuditIssue[];

  /** Issues that appear in both original and re-audit (not fixed) */
  remaining: AuditIssue[];

  /** Issues that were NOT in original but appear in re-audit (new problems).
   *  @deprecated kept for backward compatibility -- equals
   *  `trueRegressions` concatenated with `newlyRevealed`. New code should
   *  read those two instead: this combined field conflates "the fixes
   *  broke something that used to work" with "the fixes revealed a
   *  different, previously-hidden problem," which auto-mode's stall
   *  detection needs to tell apart (see AutoRemediationLoopService's own
   *  `resolvedCount - trueRegressionCount` stall check). */
  regressions: AuditIssue[];

  /** The `regressions` subset that matches (by the same code+location/
   *  bounding-box rules used for resolved/remaining above) an issue this
   *  run already resolved in an earlier round -- i.e. a fix likely broke
   *  something that used to work. Optional: only populated when the
   *  caller passes `resolvedHistory` into compareAuditResults/
   *  reauditAndCompare; absent (not just empty) when it wasn't. */
  trueRegressions?: AuditIssue[];

  /** The `regressions` subset with no match in this run's own resolved
   *  history -- a different problem this round's fixes exposed (e.g. a
   *  validator that only sees a deeper structural issue once an outer one
   *  is fixed), not something the fixes broke. Optional, same caveat as
   *  trueRegressions. */
  newlyRevealed?: AuditIssue[];

  /** For each of `trueRegressions`, in the same order, the earlier-resolved
   *  issue it matched (message and page only). Optional, same caveat as
   *  trueRegressions. */
  trueRegressionPriors?: Array<{ message: string; pageNumber: number | null }>;

  /** Issues pulled out of BOTH `resolved` and `regressions` (see
   *  compareAuditResults' RELABEL_SOURCE_CODE_BY_TARGET): a new-code issue
   *  at the same figure as an old-code issue that disappeared, where the
   *  two codes are a known relabel pair (e.g. ALT-TEXT-QUALITY ->
   *  ALT-TEXT-REVIEW-PENDING) -- nothing in the PDF changed, a validator
   *  just reported the same figure differently. Neither a fix nor a
   *  regression. Optional, same caveat as trueRegressions. */
  movedToReview?: AuditIssue[];

  /** For each of `movedToReview`, in the same order, the old-code issue it
   *  replaced (message and page only). Optional, same caveat as
   *  trueRegressions. */
  movedToReviewFrom?: Array<{ message: string; pageNumber: number | null }>;
}

/**
 * Success metrics for remediation effectiveness
 */
export interface SuccessMetrics {
  /** Total issues in original audit */
  totalOriginal: number;

  /** Total issues in re-audit */
  totalNew: number;

  /** Number of resolved issues */
  resolvedCount: number;

  /** Number of issues still open this round: matched-to-original
   *  (IssueComparison.remaining) PLUS newly-revealed ones found this same
   *  round (IssueComparison.newlyRevealed) -- a newly-revealed issue is
   *  already open the moment it's found, not just once it becomes part of
   *  the NEXT round's "original" set. newlyRevealedCount still reports
   *  that subset on its own below. */
  remainingCount: number;

  /** Number of regression issues.
   *  @deprecated kept for backward compatibility -- equals
   *  trueRegressionCount + newlyRevealedCount. See IssueComparison.
   *  regressions' own doc comment. */
  regressionCount: number;

  /** Count of IssueComparison.trueRegressions. Optional, same caveat. */
  trueRegressionCount?: number;

  /** Count of IssueComparison.newlyRevealed. Optional, same caveat. */
  newlyRevealedCount?: number;

  /** Count of IssueComparison.movedToReview -- a relabel, counted as
   *  neither resolved nor a regression. Optional, same caveat. */
  movedToReviewCount?: number;

  /** Percentage of issues resolved (0-100) */
  resolutionRate: number;

  /** Number of critical issues resolved */
  criticalResolved: number;

  /** Number of critical issues remaining */
  criticalRemaining: number;

  /** Breakdown of issues by severity */
  severityBreakdown: {
    critical: { resolved: number; remaining: number };
    serious: { resolved: number; remaining: number };
    moderate: { resolved: number; remaining: number };
    minor: { resolved: number; remaining: number };
  };
}

/**
 * Request payload for re-audit endpoint
 */
export interface ReauditRequest {
  jobId: string;
  file: Express.Multer.File;
}
