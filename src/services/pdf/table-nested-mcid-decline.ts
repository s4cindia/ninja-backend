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

/**
 * True for the declines above. Not a failure: both apply paths end the
 * suggestion not-applicable with this reason (manual), never count it toward
 * the retry cap or mark it failed.
 */
export const isNestedMcidDecline = (reason: string | undefined): boolean =>
  reason?.startsWith(NESTED_MCID_DECLINE_PREFIX) ?? false;
