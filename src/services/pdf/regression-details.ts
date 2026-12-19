/**
 * Page-level regression detail for a re-audit's RemediationCycleEvent
 * (R02-F01): which issues came back or newly appeared, not just how many
 * per code. Capped like apply_fixes's applyErrorsJson, so a round with
 * thousands of regressions doesn't blow up the history row; totalCount
 * keeps the real count when the list is cut. Type aliases, not interfaces,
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
  items: RegressionDetailItem[];
  totalCount: number;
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
  return { items, totalCount: regressions.length, truncated: regressions.length > REGRESSION_DETAILS_CAP };
}
