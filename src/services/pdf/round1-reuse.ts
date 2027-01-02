/**
 * Round 1 of an Auto Mode run reusing the upload-time analysis
 * (aiAnalysisService.tryReuseFreshAnalysis). Kept apart from
 * ai-analysis.service.ts so the loop can tell the outcomes apart even where
 * that service is mocked.
 */

import { createHash } from 'crypto';

/**
 * Job.output.analysisBudgetRefused: the findings the last analysis pass
 * refused for budget. Their rows (if any) were not made under the modes
 * that pass stored, so round 1 of a later run must analyse them rather than
 * reuse them. Rewritten by every pass that refuses or clears it, so it holds
 * only that pass's refusals: a finding drops off once analysed. Stored as
 * short hashes of the fingerprints to stay small on a large book.
 */
export interface AnalysisBudgetRefusedRecord {
  version: 1;
  at: string;
  fingerprintHashes: string[];
}

/** Hex characters kept per hash (64 bits): collisions are negligible at any book's issue count. */
const FINGERPRINT_HASH_LENGTH = 16;

export function hashIssueFingerprint(fingerprint: string): string {
  return createHash('sha256').update(fingerprint).digest('hex').slice(0, FINGERPRINT_HASH_LENGTH);
}

/** The refused hashes stored on a job's output (empty when none, or malformed). */
export function budgetRefusedHashes(output: Record<string, unknown> | null | undefined): Set<string> {
  const record = output?.analysisBudgetRefused as Partial<AnalysisBudgetRefusedRecord> | null | undefined;
  const hashes = record && Array.isArray(record.fingerprintHashes) ? record.fingerprintHashes : [];
  return new Set(hashes.filter((h): h is string => typeof h === 'string'));
}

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
