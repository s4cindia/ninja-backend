/**
 * Page-level regression detail for a re-audit's RemediationCycleEvent
 * (R02-F01): which issues came back or newly appeared, not just how many
 * per code. Capped like apply_fixes's applyErrorsJson, so a round with
 * thousands of regressions doesn't blow up the history row;
 * totalRegressions keeps the real count when the list is cut. Key names
 * match the frontend's RegressionDetails type. Type aliases, not interfaces,
 * so Prisma accepts them as JSON input.
 */
import type { AuditIssue } from '../audit/base-audit.service';
import type { IssueComparison } from '../../types/pdf-reaudit.types';

export const REGRESSION_DETAILS_CAP = 50;
/** Longest message kept per item; longer ones are cut and end in an ellipsis. */
export const REGRESSION_DETAIL_MESSAGE_MAX = 500;

export type RegressionDetailItem = {
  code: string;
  matterhornCheckpoint: string | null;
  page: number | null;
  message: string;
  kind: 'true_regression' | 'newly_revealed';
  before: { message: string; page: number | null } | null;
};

export type RegressionDetailsJson = {
  regressions: RegressionDetailItem[];
  totalRegressions: number;
  truncated: boolean;
};

const clip = (message: string): string =>
  message.length > REGRESSION_DETAIL_MESSAGE_MAX ? `${message.slice(0, REGRESSION_DETAIL_MESSAGE_MAX - 1)}…` : message;

/**
 * The detail for `comparison.regressions`, or undefined when there were
 * none. An issue is a true regression when it is in `trueRegressions`, and
 * newly revealed when it is in `newlyRevealed`; when the comparison carries
 * neither split, every regression gets `kindWhenUnsplit`, so the detail
 * agrees with the caller's own byCode tallies.
 */
export function buildRegressionDetailsJson(
  comparison: Pick<IssueComparison, 'regressions' | 'trueRegressions' | 'newlyRevealed' | 'trueRegressionPriors'> | undefined,
  kindWhenUnsplit: RegressionDetailItem['kind'] = 'newly_revealed',
): RegressionDetailsJson | undefined {
  const regressions = comparison?.regressions ?? [];
  if (regressions.length === 0) return undefined;
  const truePriors = new Map<AuditIssue, { message: string; pageNumber: number | null } | undefined>();
  (comparison?.trueRegressions ?? []).forEach((issue, i) => truePriors.set(issue, comparison?.trueRegressionPriors?.[i]));
  const newly = new Set(comparison?.newlyRevealed ?? []);
  const split = comparison?.trueRegressions !== undefined || comparison?.newlyRevealed !== undefined;

  const items = regressions.slice(0, REGRESSION_DETAILS_CAP).map((issue): RegressionDetailItem => {
    const kind = truePriors.has(issue) ? 'true_regression'
      : newly.has(issue) || split ? 'newly_revealed'
      : kindWhenUnsplit;
    const prior = kind === 'true_regression' ? truePriors.get(issue) : undefined;
    return {
      code: issue.code,
      matterhornCheckpoint: issue.matterhornCheckpoint ?? null,
      page: issue.pageNumber ?? null,
      message: clip(issue.message ?? ''),
      kind,
      before: prior ? { message: clip(prior.message ?? ''), page: prior.pageNumber } : null,
    };
  });
  return { regressions: items, totalRegressions: regressions.length, truncated: regressions.length > REGRESSION_DETAILS_CAP };
}

const COMPARISON_LISTS = ['resolved', 'remaining', 'regressions', 'trueRegressions', 'newlyRevealed', 'trueRegressionPriors'] as const;

/**
 * The stored manual re-audit comparison, trimmed for /auto-tag/status, which
 * clients poll: each list in `comparison` keeps at most REGRESSION_DETAILS_CAP
 * entries, `truncated` says whether any was cut (the full counts stay in
 * `metrics`), and the full re-audit report is dropped (the job keeps it as
 * its audit report). trueRegressions and trueRegressionPriors are cut at the
 * same length, so they stay paired by index. Null when nothing is stored.
 */
export function capReauditComparisonForStatus(stored: unknown): Record<string, unknown> | null {
  if (!stored || typeof stored !== 'object') return null;
  const rest: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  delete rest.reauditReport;
  const comparison = rest.comparison;
  let truncated = false;
  if (comparison && typeof comparison === 'object') {
    const capped: Record<string, unknown> = { ...(comparison as Record<string, unknown>) };
    for (const key of COMPARISON_LISTS) {
      const list = capped[key];
      if (!Array.isArray(list)) continue;
      if (list.length > REGRESSION_DETAILS_CAP) truncated = true;
      capped[key] = list.slice(0, REGRESSION_DETAILS_CAP);
    }
    rest.comparison = capped;
  }
  return { ...rest, truncated };
}
