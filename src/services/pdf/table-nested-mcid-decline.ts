/**
 * buildTableFromLayout's deliberate decline (QC D-24): building the table
 * would nest one MCID marked-content sequence inside another (the cell's
 * text is already tagged in a way the rebuild cannot reuse), so the page is
 * left unchanged for that table. Left for manual tagging. Also used when a
 * cell with text would be built empty (emptyCellDeclineError).
 *
 * Kept in its own module, outside the writer, so both apply paths
 * (pdf-ai-analysis.controller.ts applySuggestion, ai-analysis.service.ts
 * applyApprovedSuggestions) can recognise it even where a test mocks the
 * writer module -- same arrangement as table-header-decline.ts.
 */
export const NESTED_MCID_DECLINE_PREFIX = 'Table rebuild declined (manual):';

/** FixResult.declineKind on every decline above: the typed signal the apply paths check first. */
export const TABLE_REBUILD_DECLINE_KIND = 'table-rebuild-manual' as const;

/** Every FixResult.declineKind value (one so far). */
export type DeclineKind = typeof TABLE_REBUILD_DECLINE_KIND;

/**
 * Suggestion types whose applied table rebuild can hand text it left outside
 * the cells to a reviewer (requiresManualReview + the run list as guidance).
 */
export const TABLE_REVIEW_HANDOFF_TYPES: readonly string[] = ['table-from-layout-fix'];

export function isTableReviewHandoffType(suggestionType: string): boolean {
  return TABLE_REVIEW_HANDOFF_TYPES.includes(suggestionType);
}

/** Cell text a table rebuild could not place: page, cell and a short sample of each run. */
export interface TableManualReview {
  reason: string;
  runs: Array<{ page: number; row: number; column: number; sample: string }>;
}

/** The manual-review instruction stored on the suggestion (its guidance). */
export const formatTableManualReview = (review: TableManualReview): string =>
  `Manual review: ${review.reason}.` +
  (review.runs.length > 0
    ? ` Runs: ${review.runs.map(r => `"${r.sample}" (page ${r.page}, row ${r.row + 1}, column ${r.column + 1})`).join('; ')}.`
    : '');

/** The decline's error text, with the specific reason. */
export const nestedMcidDeclineError = (reason: string): string =>
  `${NESTED_MCID_DECLINE_PREFIX} ${reason}. Building this table would nest marked content (one MCID inside another), so the page is left unchanged for it; tag its rows and cells by hand`;

/**
 * The same deliberate decline when a cell with text would be built empty:
 * none of its text was located in the content stream, so the rebuilt table
 * would read that cell as blank with its text outside the table.
 */
export const emptyCellDeclineError = (reason: string): string =>
  `${NESTED_MCID_DECLINE_PREFIX} ${reason}. Building it would leave that text outside the table, so the page is left unchanged for it; tag its rows and cells by hand`;

/** The same deliberate decline for any other reason the page can't be rebuilt safely. */
export const tableRebuildDeclineError = (reason: string): string =>
  `${NESTED_MCID_DECLINE_PREFIX} ${reason}, so the page is left unchanged for it; tag its rows and cells by hand`;

/**
 * True for the declines above. Not a failure: both apply paths end the
 * suggestion not-applicable with this reason (manual), never count it toward
 * the retry cap or mark it failed.
 */
export const isNestedMcidDecline = (reason: string | undefined, declineKind?: DeclineKind): boolean =>
  declineKind === TABLE_REBUILD_DECLINE_KIND || (reason?.startsWith(NESTED_MCID_DECLINE_PREFIX) ?? false);
