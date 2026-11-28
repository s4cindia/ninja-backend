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

  /** Issues that were NOT in original but appear in re-audit (new problems) */
  regressions: AuditIssue[];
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

  /** Number of remaining issues */
  remainingCount: number;

  /** Number of regression issues */
  regressionCount: number;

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
