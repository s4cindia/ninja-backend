/**
 * The table header fixers' deliberate decline (pdf-structure-writer.service.ts
 * fixSimpleTableHeaders / fixSimpleTableColumnHeaders): promoting would leave
 * the table with no TD at all -- every cell a header, nothing for the headers
 * to label (a one-cell table, the header-row fix on a single-row table, the
 * header-column fix on a single-column table). Left for manual tagging.
 *
 * Kept in its own module, outside the writer, so both apply paths
 * (pdf-ai-analysis.controller.ts applySuggestion, ai-analysis.service.ts
 * applyApprovedSuggestions) can recognise it even where a test mocks the
 * writer module.
 */
export const NO_DATA_CELLS_ERROR =
  'Promoting the header cells would leave the table with no data cells (every cell a header): its rows and cells must be tagged by hand (manual)';

/**
 * True for the decline above. Not a failure: both apply paths end the
 * suggestion not-applicable with this reason (manual), never count it toward
 * the retry cap or mark it failed.
 */
export const isNoDataCellsDecline = (reason: string | undefined): boolean => reason === NO_DATA_CELLS_ERROR;
