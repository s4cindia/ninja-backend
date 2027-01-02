/**
 * Round 1 of an Auto Mode run reusing the upload-time analysis
 * (aiAnalysisService.tryReuseFreshAnalysis). Kept apart from
 * ai-analysis.service.ts so the loop can tell the outcomes apart even where
 * that service is mocked.
 */

/**
 * Round 1 can reuse some stored rows but not all: analyzeJob analyses only
 * the issues not in reuseIssueIds and leaves the reused rows as they are.
 */
export interface Round1PartialReuse {
  kind: 'partial-reuse';
  reuseIssueIds: ReadonlySet<string>;
  /** Issues on the audit report. */
  total: number;
}

export function isRound1PartialReuse(value: unknown): value is Round1PartialReuse {
  return !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'partial-reuse';
}

/**
 * Job.output.analysisReuse: how round 1 of the last Auto Mode run used the
 * upload-time analysis. reused + analysed = total. refusedReason says why
 * nothing was reused (null when something was): file-missing, parse-failed,
 * mode-mismatch:<setting>, no-reusable-rows, or
 * analysis-mode-mismatch:<setting> when analyzeJob's own check refused.
 */
export interface AnalysisReuseRecord {
  round: 1;
  at: string;
  total: number;
  reused: number;
  analysed: number;
  refusedReason: string | null;
}
