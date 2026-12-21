import { PDFDocument, PDFName, PDFDict, PDFArray, PDFString, PDFRef } from 'pdf-lib';
import { pdfParserService, ParsedPDF } from './pdf-parser.service';
import { textExtractorService, TextLine, TextBlock, TextItem, DocumentText } from './text-extractor.service';
import { getTableTextAttribute } from './table-attributes';
import { buildTableRowContext, collectRows, logicalWidth, type Ctx as TableRowCtx } from './table-struct-check';

// detectTabularContent's minimum bar for a second (and beyond) column to
// count as "genuinely part of the table" rather than rare incidental
// spillover -- see isGenuinelyTabular's doc comment for the real,
// previously-undiscovered false-positive class this guards against.
const MIN_COLUMN_POPULATION_FRACTION = 0.3;
// How many columns must each clear that population bar before a
// layout-detected grid is trusted as a real table.
const MIN_TABULAR_COLUMNS = 2;
// Recognized bullet/ordered-list marker syntax -- a bare bullet glyph, or a
// number/letter/roman-numeral immediately followed by a list delimiter
// (., ), or :). A column where EVERY populated cell matches this is treated
// as a list-marker column, not real tabular data -- see isGenuinelyTabular's
// doc comment. Deliberately does NOT match a bare number/letter alone (e.g.
// "5", "a", or a repeated categorical value like "Yes") -- those are real
// short/categorical data until unambiguously formatted as a list marker; a
// dominance-based check (an earlier version of this fix) wrongly rejected a
// repeated "Yes"/"No" column and wrongly accepted a "1.", "2.", "3." ordered
// list (no single distinct value dominates) -- both real CodeRabbit review
// findings on this fix, fixed by matching marker SYNTAX instead of relying
// on how often a value repeats.
const LIST_MARKER_PATTERN = /^(?:[•◦▪▫■□●○‣∙·\-*]|[0-9]{1,3}[.):]|[a-zA-Z][.):]|[ivxlcdmIVXLCDM]{1,6}[.):])$/;

// Real OOM contributor (2026-11-27): analyzeStructure's own
// textExtractorService.extractText() call -- itself a per-page
// pdfjsDoc.getPage() loop -- fires again on EVERY call to analyzeStructure
// for the SAME parsedPdf. Within one comprehensive audit pass that's at
// least 4 times (pdf-comprehensive-parser.service.ts's own initial call,
// then pdf-structure.validator.ts, pdf-table.validator.ts, and
// pdfua-validator.service.ts/pdf-structure-validator.service.ts's own
// callers each calling it again with different analyze*/pageRange options).
// No caller anywhere in this codebase ever passes a `pageRange` to
// analyzeStructure (confirmed via grep) -- extractText's own call here is
// ALWAYS `{ pageRange: undefined, groupIntoLines: true, groupIntoBlocks:
// true }`, a fixed, caller-independent set of options, so the extracted
// text is identical every time for the same parsedPdf. Keyed by object
// identity (WeakMap, not a parsedPdf field) so this cache can never leak
// across documents and needs no explicit invalidation -- it's garbage
// collected the moment parsedPdf itself is.
const documentTextCache = new WeakMap<ParsedPDF, Promise<DocumentText>>();

async function extractDocumentTextCached(parsedPdf: ParsedPDF): Promise<DocumentText> {
  let cached = documentTextCache.get(parsedPdf);
  if (!cached) {
    cached = textExtractorService.extractText(parsedPdf, {
      groupIntoLines: true,
      groupIntoBlocks: true,
    });
    documentTextCache.set(parsedPdf, cached);
  }
  return cached;
}

export interface HeadingInfo {
  id: string;
  level: number;
  text: string;
  pageNumber: number;
  position: { x: number; y: number };
  isFromTags: boolean;
  isProperlyNested: boolean;
  /**
   * The literal resolved tag ('H', 'H1', ..., 'H9'), set only for tagged
   * headings (isFromTags). Needed because `level` coerces bare /H to 1,
   * indistinguishable from a real /H1 -- Matterhorn 14-002 ("the first
   * heading tag is not H1") means the literal tag, not the coerced level,
   * so a document opening on bare /H must still fail 14-002 even though
   * its level reads as 1.
   */
  rawTag?: string;
}

/**
 * Accumulated during traverseStructureTree's single walk, alongside the
 * flattened HeadingInfo[] -- both feed Matterhorn 14-006/14-007, which need
 * information the flattened list alone can't express (parent/child
 * relationships, and which literal tag spelling -- bare /H vs numbered
 * /H1-/H9 -- each heading actually used).
 */
interface HeadingTagState {
  usesBareH: boolean;
  usesNumberedH: boolean;
  /** One page number per structure element found to have >1 direct heading child. */
  multiHeadingParentPages: number[];
}

interface TaggedHeadingExtraction extends HeadingTagState {
  headings: HeadingInfo[];
}

export interface HeadingHierarchy {
  headings: HeadingInfo[];
  hasProperHierarchy: boolean;
  hasH1: boolean;
  multipleH1: boolean;
  skippedLevels: Array<{ from: number; to: number; location: string }>;
  issues: Array<{
    type:
      | 'missing-h1'
      | 'multiple-h1'
      | 'skipped-level'
      | 'improper-nesting'
      | 'first-heading-not-h1'
      | 'multiple-headings-one-node'
      | 'mixed-heading-tag-types';
    severity: 'critical' | 'major' | 'minor';
    description: string;
    location: string;
    pageNumber?: number;
    wcagCriterion: string;
  }>;
}

export interface TableCell {
  row: number;
  column: number;
  text: string;
  isHeader: boolean;
  rowSpan: number;
  colSpan: number;
  /**
   * Position anchor of the cell's first text item, in the same
   * {x, baselineY} convention pdf-contrast-writer.service.ts's
   * locateTextRun expects: baselineY is the item's raw PDF-space
   * (bottom-up) baseline -- i.e. its own transform[5], NOT
   * TextItem.position.y, which this module deliberately flips to
   * top-down for its own consumers (see processTextItem in
   * text-extractor.service.ts). Populated by buildTableCells; undefined
   * only if a cell somehow has no source TextItem (shouldn't happen in
   * practice, since a cell is only ever pushed when at least one item
   * was assigned to it).
   */
  anchor?: { x: number; baselineY: number };
  /**
   * Every TextItem assigned to this cell (not just the first, which
   * `anchor` alone captures) -- added for the MATTERHORN-15-001
   * from-scratch retagger's Slice 2b: `cell.text` is often joined from
   * MULTIPLE items (buildTableCells already does this), and each one can
   * live in its own separate content-stream run (line wraps, a fraction's
   * numerator/denominator, trailing punctuation on its own positioning-
   * delimited run -- confirmed live via Slice 2a's diagnostic: only 45.7%
   * of cells' full text was captured by matching the single item `anchor`
   * points at). table-content-tagger.ts's matchCellRanges consumes this
   * to match every item individually rather than assuming one run covers
   * the whole cell. Same undefined-only-if-no-source-item caveat as
   * `anchor`.
   */
  sourceItems?: TextItem[];
}

/**
 * The note validateTableAccessibility adds to a table over 5 rows with no
 * summary. pdf-table.validator.ts reports a missing summary as
 * TABLE-MISSING-SUMMARY itself, so it skips this note rather than
 * re-reporting it (it is not a structural defect).
 */
export const TABLE_SUMMARY_NOTE = 'Complex table should have a summary describing its structure.';

export interface TableInfo {
  id: string;
  pageNumber: number;
  position: { x: number; y: number; width: number; height: number };
  rowCount: number;
  columnCount: number;
  hasHeaderRow: boolean;
  hasHeaderColumn: boolean;
  hasSummary: boolean;
  summary?: string;
  caption?: string;
  cells: TableCell[];
  issues: string[];
  isAccessible: boolean;
  /** True when this table was matched to a /Table structure tree element */
  structureMatched?: boolean;
  /**
   * 0-based index among /Table structure elements on this page, in
   * document order — set only when structureMatched. Lets a later
   * apply-time step re-locate the exact same StructElem positionally
   * (pdfModifierService.setActualText's elementsOnPage[index] matching),
   * since Table elements are containers with no MCID of their own to
   * match by, unlike Formula/Figure leaves.
   */
  structureElementIndex?: number;
  /**
   * True when this table was paired with its /Table structure element via
   * the global-queue fallback (no layout-detected candidate was left queued
   * for the element's own resolved page) -- pageNumber was reassigned to
   * that element's real page, but cells/rowCount/columnCount/position still
   * reflect the ORIGINAL (different) page's text-layout content. Safe for
   * consumers that only touch the struct element itself (e.g.
   * table-header-fix's mechanical TD->TH promotion), not for anything that
   * drafts content FROM cells and writes it back (e.g. table-summary) --
   * such consumers should downgrade to guidance-only / human review rather
   * than auto-apply text that may describe a different page's content.
   */
  pageReassigned?: boolean;
  /**
   * Total count of /Table structure elements resolved to this table's real
   * page (pageNumber), matched or not -- set only when structureMatched.
   * Lets a pageReassigned consumer (e.g. table-summary drafting, which must
   * render the whole real page rather than a per-table region since
   * position/cells are stale) tell an unambiguous single-table page (safe to
   * auto-apply the drafted summary to) from a genuinely multi-table one
   * (can't confirm which table the render described -- stays guidance-only).
   */
  tablesOnRealPage?: number;
  /**
   * Total TR count and total cell (TH+TD) count found by walking the REAL
   * matched /Table structure element itself (checkTableHeaders/
   * checkRowForHeaders) -- set only when structureMatched. Deliberately
   * distinct from rowCount/columnCount, which come from LAYOUT-detected
   * page content and can badly overstate a real struct element that's
   * actually a trivial single-cell decorative box: X2 has ~66 tables
   * where layout clustering sees a multi-row/multi-column shape (a caption
   * plus nearby prose/data merged by spatial proximity) but the struct
   * tree's own /Table is genuinely just one TR with one cell wrapping the
   * caption text alone -- a bordered box used for visual styling, not a
   * real data table. detectLayoutTable (pdf-table.validator.ts) uses this
   * signal to route such tables to the existing "should be Artifact"
   * moderate path instead of flagging a serious MATTERHORN-15-002 that
   * doesn't apply to a table with no real column grid at all.
   */
  structureRowCount?: number;
  structureCellCount?: number;
  /**
   * The table's TRUE row/column shape, reusing table-struct-check.ts's own
   * ColSpan-aware collectRows/logicalWidth (not reimplemented here) --
   * structureRowCount/structureCellCount above are a running TOTAL across
   * all rows and don't expose per-row width, so they can't tell "every row
   * is really 5 columns wide once RowSpan from an earlier row is counted"
   * from "this table really only has 3 columns". detectLayoutTable
   * (pdf-table.validator.ts) uses these in place of the LAYOUT-detected
   * rowCount/columnCount for a structureMatched table, since the layout
   * clustering those come from can badly undercount a table whose body
   * cells are mostly empty (sparse visible text) or whose columns are
   * mostly RowSpan cells defined once in an earlier row. Set only when
   * structureMatched and the struct tree has at least one real row.
   */
  structureEffectiveRowCount?: number;
  structureEffectiveColumnCount?: number;
  /**
   * Set only when structureRowCount/structureCellCount indicate a trivial
   * (<=1 row, <=1 cell) real match: whether the LAYOUT-detected content
   * (cells/rowCount/columnCount) itself looks genuinely tabular by the same
   * content-based check the untagged branch already uses (isGenuinelyTabular).
   * A trivial real match provides zero corroboration either way (unlike a
   * genuine multi-row match, which is trusted unconditionally — see
   * enhanceTablesFromTags' own doc comment), so this distinguishes two very
   * different defects that both produce a trivial match: a real decorative
   * caption box (isGenuinelyTabular false) vs. genuinely tabular content
   * that's spuriously paired with an unrelated decorative box and is
   * therefore effectively untagged as a table (isGenuinelyTabular true) —
   * pdf-table.validator.ts routes each to different guidance. Left
   * undefined for a pageReassigned match — its cells/rowCount/columnCount
   * describe a different page's content (see pageReassigned's own doc
   * comment), so classifying them here would be judging unrelated content.
   */
  isGenuinelyTabularDespiteTrivialMatch?: boolean;
}

/**
 * Suggestion-time confidence gate mirroring fixSimpleTableHeaders' own
 * apply-time row-finding logic (pdf-structure-writer.service.ts) -- "would
 * that writer actually find a real header row for this table?" Uses
 * `TableInfo.cells`/`columnCount` (the layout/pdfjs-derived data available
 * at suggestion time) rather than struct-tree cell counts (only available
 * at apply time), but asks the identical question: does one of the first
 * `maxRowsToSkip` rows have exactly `columnCount` populated cells?
 *
 * Exists because row 0 is NOT reliably the real header row on real data --
 * confirmed on X2: many tables have one or more LEADING rows that are
 * a running page header or a table caption/title merged into a single
 * spanning cell (e.g. "Table 3.1.1. Math Navigation Chart for Equivalent
 * Fractions", occupying only one column bucket), pushing the genuine header
 * row (e.g. "Steps" | "New Problem") down to index 1, 2, or 3. Confirmed via
 * direct measurement: 65/101 (64%) of X2's real MATTERHORN-15-002
 * tables have a fully-populated row within the first 4 (row-index
 * distribution: 56 at index 1, 5 at index 2, 4 at index 3) -- a table whose
 * row 0 already happens to be the real header (columnCount is unusually
 * simple/caption-free) is naturally included too, at index 0.
 *
 * Only used to decide WHETHER to offer the apply-to-pdf suggestion, not
 * WHICH row to promote -- the writer re-derives that independently from the
 * real struct tree at apply time (its own mode-based cell-count check),
 * deliberately not threaded through from here, to avoid the same class of
 * suggestion-time/apply-time positional drift this codebase has hit before
 * (e.g. the cross-batch drift bug fixed in Slice 2f).
 */
export function findRegularHeaderRowIndex(table: TableInfo, maxRowsToSkip = 4): number | null {
  if (table.pageReassigned) return null;
  for (let r = 0; r < Math.min(table.rowCount, maxRowsToSkip); r++) {
    const cellsInRow = table.cells.filter(c => c.row === r).length;
    if (cellsInRow === table.columnCount) return r;
  }
  return null;
}

/**
 * Classifies whether a structure-matched table's real header signal lives in
 * the first COLUMN (the classic key-value/label-value shape), using the same
 * real pdfjs font-weight data (`cell.sourceItems[].font.isBold`)
 * `detectTabularContent`'s own untagged-PDF heuristic already uses for
 * exactly this purpose (see its `hasHeaderColumn` derivation) -- applied
 * here to structure-MATCHED tables, which currently have NO equivalent
 * signal at all (checkTableHeaders/checkRowForHeaders only ever derive
 * `hasHeaderRow` from a real `/TH`, and never derive `hasHeaderColumn`
 * structurally).
 *
 * Row-orientation is handled separately by findRegularHeaderRowIndex above
 * (a general structural check, no typographic evidence needed) -- the
 * caller (ai-analysis.service.ts's dispatch) tries THIS function's column
 * case FIRST, since a fully-populated table (every row has exactly
 * columnCount cells -- the common case) always satisfies
 * findRegularHeaderRowIndex regardless of real orientation, so only this
 * function's real bold evidence can tell a genuine column-headered table
 * apart from an ordinary row-headered one. Confirmed empirically that
 * X2 itself has zero cells anywhere with real bold-formatted text
 * (0/1719 table cells, generic/subset font names with no "-Bold" suffix and
 * no bold descriptor flag), so this specific check adds no measured value
 * on X2's own data -- kept because it's a real, distinct table shape
 * (genuine column headers) that OTHER documents with real bold-styled
 * headers can still benefit from, and because it's independently tested
 * and correct.
 *
 * A header COLUMN needs a column-0 cell for EVERY real row (not just "more
 * than one"), ALL bold (`.every`, a strong bar appropriate for a less
 * common orientation that must not be guessed at) -- a sparse table where
 * some rows have no column-0 cell at all (their real first cell sits in
 * column 1) must not qualify, since fixSimpleTableColumnHeaders promotes
 * whichever cell sits first in EVERY row. Excludes the corner cell (row 0,
 * column 0) from ever counting as row-header evidence on its own, since
 * it's a member of both groups.
 *
 * Returns `'ambiguous'` (distinct from `null`) when BOTH signals fire --
 * a genuine corner-header table, real bold evidence for both orientations
 * at once -- so the caller can bail entirely rather than falling through
 * to findRegularHeaderRowIndex, which has no way to see this table's real
 * column evidence and would otherwise confidently apply a row-only fix
 * that leaves the also-real column headers untagged. `null` means neither
 * signal fires (genuinely no bold evidence either way), which the caller
 * SHOULD still try findRegularHeaderRowIndex for.
 *
 * Deliberately returns null (not `'ambiguous'`) for `pageReassigned` tables
 * without inspecting cells at all: their `cells`/`sourceItems` describe a
 * DIFFERENT page's content (see `TableInfo.pageReassigned`'s own doc
 * comment), so a bold signal read from them is not evidence about this
 * table's real headers -- unlike fixSimpleTableHeaders' own mechanical
 * TD->TH rename (safe for pageReassigned since it only retags existing
 * struct elements, never reads cell content), a WRONG orientation decision
 * here would produce a confidently-wrong accessibility tag, not just a
 * missed opportunity.
 */
export function classifyTableHeaderOrientation(table: TableInfo): 'row' | 'column' | 'ambiguous' | null {
  if (table.pageReassigned) return null;

  const isCellBold = (cell: TableCell): boolean =>
    !!cell.sourceItems?.some(item => item.font.isBold);

  const row0Cells = table.cells.filter(c => c.row === 0);
  const col0Cells = table.cells.filter(c => c.column === 0);

  // The corner cell (row 0, column 0) belongs to both row0Cells and
  // col0Cells -- if it alone is bold, that's real evidence FOR a column
  // header (the label above the label column), not evidence that the whole
  // first row is a header. Excluding it from the row-signal check avoids
  // a genuine column-headered table falsely also triggering the row signal
  // through nothing but corner-cell bleed-through (caught by this
  // function's own test suite: a 2-column key-value table with only its
  // first column bold otherwise resolved to null -- both signals firing --
  // instead of the correct 'column').
  const rowHeaderSignal = row0Cells.filter(c => c.column !== 0).some(isCellBold);
  // Requires a column-0 cell for EVERY real row, not just "more than one
  // and all bold" -- CodeRabbit finding on PR #560, confirmed real: a
  // sparse table where only 2 of 5 rows even HAVE a column-0 cell (the
  // other 3 rows' real first cell sits in column 1, e.g. because column 0
  // is empty for those rows) would previously pass this check if those 2
  // happened to be bold, then fixSimpleTableColumnHeaders' "promote every
  // row's first real cell" would wrongly promote a genuine column-1 VALUE
  // cell on the other 3 rows.
  const columnHeaderSignal = col0Cells.length === table.rowCount && col0Cells.length > 1 && col0Cells.every(isCellBold);

  // Both signals firing is a genuine corner-header table (real bold
  // evidence for BOTH orientations), not "no evidence either way" --
  // CodeRabbit finding on PR #560, confirmed real: collapsing this into
  // the same null as "neither signal fires" let the caller's OWN
  // structural-regularity fallback (findRegularHeaderRowIndex, which has
  // no bold requirement at all) silently pick 'row' for a table that
  // genuinely also needs its first column tagged -- a confidently wrong,
  // half-correct fix, not a safe non-decision. Distinguishing 'ambiguous'
  // from null lets the caller bail entirely rather than falling through to
  // a check that can't see this table's real column evidence at all.
  if (rowHeaderSignal && columnHeaderSignal) return 'ambiguous';
  if (rowHeaderSignal) return 'row';
  if (columnHeaderSignal) return 'column';
  return null;
}

export interface ListInfo {
  id: string;
  pageNumber: number;
  type: 'ordered' | 'unordered' | 'definition';
  itemCount: number;
  items: Array<{
    text: string;
    marker?: string;
    nested?: ListInfo;
  }>;
  position: { x: number; y: number };
  isProperlyTagged: boolean;
}

export interface LinkInfo {
  id: string;
  pageNumber: number;
  text: string;
  url?: string;
  destination?: number;
  position: { x: number; y: number; width: number; height: number };
  hasDescriptiveText: boolean;
  issues: string[];
}

export interface ReadingOrderInfo {
  isLogical: boolean;
  hasStructureTree: boolean;
  issues: Array<{
    type: 'visual-order' | 'column-confusion' | 'float-interruption' | 'table-reading';
    description: string;
    pageNumber: number;
    location?: string;
  }>;
  confidence: number;
}

export interface LanguageInfo {
  documentLanguage?: string;
  hasDocumentLanguage: boolean;
  languageChanges: Array<{
    language: string;
    pageNumber: number;
    text: string;
  }>;
  issues: string[];
}

export interface DocumentStructure {
  isTaggedPDF: boolean;
  headings: HeadingHierarchy;
  tables: TableInfo[];
  lists: ListInfo[];
  links: LinkInfo[];
  readingOrder: ReadingOrderInfo;
  language: LanguageInfo;
  bookmarks: Array<{ title: string; page?: number; level: number }>;
  formFields: Array<{ name: string; type: string; hasLabel: boolean }>;
  accessibilityScore: number;
  summary: {
    totalHeadings: number;
    totalTables: number;
    totalLists: number;
    totalLinks: number;
    totalImages: number;
    totalFormFields: number;
    criticalIssues: number;
    majorIssues: number;
    minorIssues: number;
  };
}

export interface AnalysisOptions {
  analyzeHeadings?: boolean;
  analyzeTables?: boolean;
  analyzeLists?: boolean;
  analyzeLinks?: boolean;
  analyzeReadingOrder?: boolean;
  analyzeLanguage?: boolean;
  pageRange?: { start: number; end: number };
}

class StructureAnalyzerService {
  async analyzeStructure(
    parsedPdf: ParsedPDF,
    options: AnalysisOptions = {}
  ): Promise<DocumentStructure> {
    const {
      analyzeHeadings = true,
      analyzeTables = true,
      analyzeLists = true,
      analyzeLinks = true,
      analyzeReadingOrder = true,
      analyzeLanguage = true,
      pageRange,
    } = options;

    const isTaggedPDF = parsedPdf.structure.metadata.isTagged;

    // Only the no-pageRange shape is cached (see extractDocumentTextCached's
    // own doc comment) -- a caller that ever does pass one (none does today)
    // falls back to a fresh, uncached extraction rather than silently
    // ignoring its own pageRange.
    const documentText = pageRange
      ? await textExtractorService.extractText(parsedPdf, { pageRange, groupIntoLines: true, groupIntoBlocks: true })
      : await extractDocumentTextCached(parsedPdf);

    const headings = analyzeHeadings
      ? await this.analyzeHeadings(parsedPdf, documentText, isTaggedPDF)
      : this.emptyHeadingHierarchy();

    const tables = analyzeTables
      ? await this.analyzeTables(parsedPdf, documentText, isTaggedPDF)
      : [];

    const lists = analyzeLists
      ? await this.analyzeLists(parsedPdf, documentText, isTaggedPDF)
      : [];

    const links = analyzeLinks
      ? await this.analyzeLinks(parsedPdf)
      : [];

    const readingOrder = analyzeReadingOrder
      ? await this.analyzeReadingOrder(parsedPdf, documentText, isTaggedPDF)
      : { isLogical: true, hasStructureTree: isTaggedPDF, issues: [], confidence: isTaggedPDF ? 0.9 : 0.5 };

    const language = analyzeLanguage
      ? this.analyzeLanguage(parsedPdf, documentText)
      : { hasDocumentLanguage: false, languageChanges: [], issues: [] };

    const bookmarks = this.extractBookmarks(parsedPdf);
    const formFields = await this.analyzeFormFields(parsedPdf);
    const summary = this.calculateSummary(headings, tables, lists, links, formFields);
    const accessibilityScore = this.calculateAccessibilityScore(
      isTaggedPDF,
      headings,
      tables,
      lists,
      links,
      readingOrder,
      language,
      summary,
      analyzeReadingOrder
    );

    return {
      isTaggedPDF,
      headings,
      tables,
      lists,
      links,
      readingOrder,
      language,
      bookmarks,
      formFields,
      accessibilityScore,
      summary,
    };
  }

  private async analyzeHeadings(
    parsedPdf: ParsedPDF,
    documentText: DocumentText,
    isTaggedPDF: boolean
  ): Promise<HeadingHierarchy> {
    const headings: HeadingInfo[] = [];
    const issues: HeadingHierarchy['issues'] = [];

    for (const page of documentText.pages) {
      for (const line of page.lines) {
        if (line.isHeading && line.headingLevel) {
          headings.push({
            id: `h_p${page.pageNumber}_${headings.length}`,
            level: line.headingLevel,
            text: line.text.substring(0, 200),
            pageNumber: page.pageNumber,
            position: { x: line.boundingBox.x, y: line.boundingBox.y },
            isFromTags: false,
            isProperlyNested: true,
          });
        }
      }
    }

    // Matterhorn 14-002/14-006/14-007 are all specifically about STRUCTURE
    // TREE tag usage (the literal /H vs /H1-/H9 tags and how they're
    // nested) -- meaningless against the font-size/text heuristic path,
    // which has no real tags to inspect at all. Only set when the tagged
    // extraction actually ran and produced real headings.
    let taggedExtraction: TaggedHeadingExtraction | null = null;
    if (isTaggedPDF) {
      const extraction = await this.extractTaggedHeadings(parsedPdf);
      if (extraction.headings.length > 0) {
        headings.length = 0;
        headings.push(...extraction.headings);
        taggedExtraction = extraction;
      }
    }

    // Only the font-size/text heuristic path (no real tags, headings pushed
    // in raw page-scan order) needs a position-based sort to establish
    // reading order. Tag-tree-derived headings (taggedExtraction) are
    // already in the struct tree's own K-array order -- the authoritative
    // reading order per PDF/UA -- and re-sorting them by pageNumber can only
    // ever scramble that, never improve it, whenever /Pg resolution silently
    // defaults a node to the traversal's seed page instead of its true page.
    // Root cause of a real false-positive HEADING-SKIP bug (T5
    // trial, 2026-09-24): two headings on genuinely DIFFERENT real pages both
    // had their pageNumber wrongly default to 1 (a separate, still-open /Pg
    // resolution gap), and this sort then grouped those two page-1-tagged
    // entries adjacent to each other -- severing them from the correctly-
    // resolved headings that sat between them in true reading order and
    // fabricating an H3-to-H6 "skip" that the tag tree never actually has
    // (confirmed: the writer's own traversal, which never sorts, finds zero
    // real skips in the same 84-heading sequence). Every position.y is also
    // hardcoded to 0 for tag-tree headings (extractTaggedHeadings never
    // populates it), so this sort's secondary key was already a no-op there.
    if (!taggedExtraction) {
      headings.sort((a, b) => {
        if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
        return a.position.y - b.position.y;
      });
    }

    const hasH1 = headings.some(h => h.level === 1);
    const h1Count = headings.filter(h => h.level === 1).length;
    const multipleH1 = h1Count > 1;
    const skippedLevels: HeadingHierarchy['skippedLevels'] = [];

    if (!hasH1 && headings.length > 0) {
      issues.push({
        type: 'missing-h1',
        severity: 'major',
        description: 'Document has no H1 heading. Every document should have a main heading.',
        location: 'Document',
        pageNumber: 1,
        wcagCriterion: '1.3.1',
      });
    }

    // No "multiple H1s" issue: one H1 per chapter is the policy (QC Theme
    // C2, heading-plan.ts), and neither PDF/UA-1 nor WCAG limits a document
    // to one H1. multipleH1 is still reported as a fact in the result.

    let previousLevel = 0;
    for (let i = 0; i < headings.length; i++) {
      const heading = headings[i];

      if (previousLevel > 0 && heading.level > previousLevel + 1) {
        const skip = { from: previousLevel, to: heading.level, location: `Page ${heading.pageNumber}` };
        skippedLevels.push(skip);
        headings[i].isProperlyNested = false;

        issues.push({
          type: 'skipped-level',
          severity: 'major',
          description: `Heading level skipped from H${previousLevel} to H${heading.level}: "${heading.text.substring(0, 50)}..."`,
          location: `Page ${heading.pageNumber}`,
          pageNumber: heading.pageNumber,
          wcagCriterion: '1.3.1',
        });
      }

      previousLevel = heading.level;
    }

    // Matterhorn 14-002: "Does use numbered headings, but the first heading
    // tag is not H1." Distinct from hasH1/missing-h1 above (no H1 ANYWHERE)
    // -- a document can have H1 later while still opening on H2, which only
    // this check catches. Two CodeRabbit review findings on this fix's
    // first version, both fixed here:
    //  1. Reads taggedExtraction.headings[0] (the tag tree's own reading-
    //     order first heading), not the later position-sorted headings[0]
    //     -- distinct arrays (headings.sort() reorders the copy pushed into
    //     `headings`, never taggedExtraction's own), but relying on that
    //     without comment invites exactly this confusion, which is why the
    //     sorted `headings` array must never be read here.
    //  2. Compares the literal rawTag against 'H1', not the coerced level
    //     -- level coerces bare /H to 1, indistinguishable from a real
    //     /H1, but "the first heading tag is not H1" means the literal
    //     tag: a document opening on bare /H must still fail this (its
    //     first tag genuinely isn't "H1") even though its level reads as 1.
    //     Gated on usesNumberedH, matching the condition's own "Does use
    //     numbered headings" framing -- a document using ONLY bare /H
    //     throughout never triggers this at all.
    const firstTaggedHeading = taggedExtraction?.headings[0];
    if (taggedExtraction?.usesNumberedH && firstTaggedHeading && firstTaggedHeading.rawTag !== 'H1') {
      issues.push({
        type: 'first-heading-not-h1',
        severity: 'major',
        description: `Document uses numbered headings, but the first heading tag is ${firstTaggedHeading.rawTag}, not H1.`,
        location: `Page ${firstTaggedHeading.pageNumber}`,
        pageNumber: firstTaggedHeading.pageNumber,
        wcagCriterion: '1.3.1',
      });
    }

    // Matterhorn 14-006: "A node contains more than one H tag." A single
    // structure element with two-or-more DIRECT heading children -- distinct
    // from multiple-h1 above, which only looks at the flattened, order-only
    // heading list and can't see parent/child relationships at all.
    if (taggedExtraction) {
      for (const pageNumber of taggedExtraction.multiHeadingParentPages) {
        issues.push({
          type: 'multiple-headings-one-node',
          severity: 'minor',
          description: 'A structure element directly contains more than one heading (H) tag.',
          location: `Page ${pageNumber}`,
          pageNumber,
          wcagCriterion: '1.3.1',
        });
      }
    }

    // Matterhorn 14-007: "Document uses both H and H# tags." The generic
    // bare /H and numbered /H1-/H9 are two different, mutually-exclusive
    // heading styles per the spec; mixing them within one document is itself
    // the violation, regardless of whether either style's own hierarchy is
    // otherwise correct.
    if (taggedExtraction?.usesBareH && taggedExtraction?.usesNumberedH) {
      issues.push({
        type: 'mixed-heading-tag-types',
        severity: 'minor',
        description: 'Document uses both the generic H tag and numbered heading tags (H1-H9). Use one heading tag style consistently.',
        location: 'Document',
        pageNumber: 1,
        wcagCriterion: '1.3.1',
      });
    }

    const hasProperHierarchy = issues.filter(i => i.severity !== 'minor').length === 0;

    return {
      headings,
      hasProperHierarchy,
      hasH1,
      multipleH1,
      skippedLevels,
      issues,
    };
  }

  /**
   * Reads /StructTreeRoot's own /RoleMap, if any: a dict of custom tag name
   * -> standard tag name (PDF32000-1:2008 §14.7.4.3). Real T2.pdf
   * incident: its headings are tagged with the publisher's own custom role
   * names (/a, /b, /c, /cn, /ct, /cptitle, /fmbmct), mapped to /H1-/H4 via a
   * RoleMap -- traverseStructureTree's own /^\/H[1-6]?$/ test only ever
   * matched a literal /S value, so it saw zero tagged headings on a document
   * that actually has hundreds of correctly-tagged ones under non-standard
   * names, silently falling back to the font-size/text heuristic for every
   * heading instead. Small and duplicated locally rather than imported from
   * pdf-structure-writer.service.ts's own identical helper (added for the
   * same real incident, on the mutation side) -- this codebase's own
   * established convention (see that file's own doc comment) is keeping
   * structure-tree-walking helpers isolated per-feature over cross-module
   * coupling.
   */
  private buildRoleMap(doc: PDFDocument, structTreeRoot: PDFDict): Map<string, string> {
    const roleMap = new Map<string, string>();
    const rmRaw = structTreeRoot.get(PDFName.of('RoleMap'));
    const rm = rmRaw instanceof PDFRef ? doc.context.lookup(rmRaw) : rmRaw;
    if (!(rm instanceof PDFDict)) return roleMap;

    for (const [key, value] of rm.entries()) {
      const customTag = key.toString().replace(/^\//, '');
      const stdTag = value instanceof PDFName ? value.toString().replace(/^\//, '') : null;
      if (stdTag) roleMap.set(customTag, stdTag);
    }
    return roleMap;
  }

  /**
   * Follows a /RoleMap mapping to its end, not just one hop -- PDF32000-1:2008
   * §14.7.4.3 permits a custom role to map to ANOTHER custom role rather than
   * a standard type directly (customA -> customB -> H2). A single
   * roleMap.get() lookup (this function's own first version, caught by
   * CodeRabbit review) only resolves one hop, silently failing to recognize a
   * transitively-mapped heading. Tracks visited names to terminate a
   * malformed cyclic mapping rather than looping forever.
   */
  private resolveRoleMapChain(roleMap: Map<string, string>, rawType: string): string {
    const visited = new Set<string>();
    let current = rawType;
    while (roleMap.has(current) && !visited.has(current)) {
      visited.add(current);
      current = roleMap.get(current)!;
    }
    return current;
  }

  private async extractTaggedHeadings(parsedPdf: ParsedPDF): Promise<TaggedHeadingExtraction> {
    const headings: HeadingInfo[] = [];
    const tagState: HeadingTagState = { usesBareH: false, usesNumberedH: false, multiHeadingParentPages: [] };
    const pageMap = this.buildPageRefMap(parsedPdf.pdfLibDoc);

    try {
      const catalog = parsedPdf.pdfLibDoc.context.lookup(
        parsedPdf.pdfLibDoc.context.trailerInfo.Root
      );

      if (catalog instanceof PDFDict) {
        const structTreeRootRef = catalog.get(PDFName.of('StructTreeRoot'));
        if (structTreeRootRef) {
          const structTreeRoot = parsedPdf.pdfLibDoc.context.lookup(structTreeRootRef);
          if (structTreeRoot instanceof PDFDict) {
            const roleMap = this.buildRoleMap(parsedPdf.pdfLibDoc, structTreeRoot);
            await this.traverseStructureTree(
              structTreeRoot,
              parsedPdf.pdfLibDoc,
              headings,
              1,
              pageMap,
              roleMap,
              tagState
            );
          }
        }
      }
    } catch (err) {
      console.warn('Failed to extract tagged headings:', err instanceof Error ? err.message : 'Unknown error');
    }

    return { headings, ...tagState };
  }

  private buildPageRefMap(pdfDoc: PDFDocument): Map<string, number> {
    const pageMap = new Map<string, number>();
    try {
      const pages = pdfDoc.getPages();
      for (let i = 0; i < pages.length; i++) {
        const pageRef = pages[i].ref;
        if (pageRef) {
          pageMap.set(pageRef.toString(), i + 1);
        }
      }
    } catch (err) {
      console.warn('Failed to build page reference map:', err instanceof Error ? err.message : 'Unknown error');
    }
    return pageMap;
  }

  /**
   * currentPage/return type is `number | null` so findTaggedTables's walk can
   * thread a genuine "not yet known" through non-/Table ancestors (Document,
   * StructTreeRoot, etc.) without this method silently manufacturing a page
   * for them -- coercing to a default here would re-poison resolveTablePageNumber's
   * own null result for any /Table nested under such an ancestor (i.e. nearly
   * all of them), defeating that fix entirely. traverseStructureTree (headings)
   * always seeds a real number, so it never observes a null here and its
   * behavior is unchanged.
   */
  private resolvePageNumber(
    node: PDFDict,
    pdfDoc: PDFDocument,
    currentPage: number | null,
    pageMap: Map<string, number>
  ): number | null {
    try {
      const pgRef = node.get(PDFName.of('Pg'));
      if (pgRef) {
        const refStr = pgRef.toString();
        if (pageMap.has(refStr)) {
          return pageMap.get(refStr)!;
        }
        const pgObj = pdfDoc.context.lookup(pgRef);
        if (pgObj instanceof PDFDict) {
          const pgObjRef = pgRef.toString();
          if (pageMap.has(pgObjRef)) {
            return pageMap.get(pgObjRef)!;
          }
        }
      }
    } catch (err) {
      console.warn('Failed to resolve page number:', err instanceof Error ? err.message : 'Unknown error');
    }
    return currentPage;
  }

  /**
   * resolvePageNumber, plus a descendant search for taggers (e.g. Seam C)
   * that never put /Pg on the /Table node or any ancestor -- only on leaf
   * row/cell descendants. Falls back to the ancestor-inherited currentPage
   * only once both the node's own /Pg and its subtree are exhausted.
   *
   * currentPage (and the return value) is `number | null`: null means no
   * real /Pg has ever been resolved anywhere in this element's ancestor
   * chain either -- it must NOT be defaulted to a fabricated page (the
   * findTaggedTables walk seeds the root as null, not 1, for exactly this
   * reason). A /Table whose own /Pg, subtree, AND ancestor chain all lack
   * /Pg (root-caused live: 14 tables on an 805-page document all silently
   * collapsing onto a fictional "page 1", corrupting pageNumber/pageReassigned
   * and permanently failing table-header-fix apply with "No Table element
   * found" for that fake page) must stay unresolved so the caller can skip
   * pairing it, instead of inheriting a placeholder that was never actually
   * observed on any ancestor.
   */
  private resolveTablePageNumber(
    node: PDFDict,
    pdfDoc: PDFDocument,
    pageMap: Map<string, number>,
    currentPage: number | null
  ): number | null {
    const direct = this.resolveDirectPageNumber(node, pdfDoc, pageMap);
    if (direct !== null) return direct;

    const fromDescendants = this.findPageNumberInSubtree(node, pdfDoc, pageMap, 6);
    if (fromDescendants !== null) return fromDescendants;

    return currentPage;
  }

  private resolveDirectPageNumber(
    node: PDFDict,
    pdfDoc: PDFDocument,
    pageMap: Map<string, number>
  ): number | null {
    try {
      const pgRef = node.get(PDFName.of('Pg'));
      if (!pgRef) return null;
      const refStr = pgRef.toString();
      if (pageMap.has(refStr)) return pageMap.get(refStr)!;
    } catch (err) {
      console.warn('Failed to resolve direct page number:', err instanceof Error ? err.message : 'Unknown error');
    }
    return null;
  }

  private findPageNumberInSubtree(
    node: PDFDict,
    pdfDoc: PDFDocument,
    pageMap: Map<string, number>,
    maxDepth: number
  ): number | null {
    if (maxDepth <= 0) return null;

    try {
      const kids = node.get(PDFName.of('K'));
      const children: PDFDict[] = [];
      if (kids instanceof PDFArray) {
        for (let i = 0; i < kids.size(); i++) {
          const kid = kids.get(i);
          const resolved = kid instanceof PDFDict ? kid : pdfDoc.context.lookup(kid);
          if (resolved instanceof PDFDict) children.push(resolved);
        }
      } else if (kids instanceof PDFDict) {
        children.push(kids);
      } else if (kids) {
        const resolved = pdfDoc.context.lookup(kids);
        if (resolved instanceof PDFDict) children.push(resolved);
      }

      for (const child of children) {
        const direct = this.resolveDirectPageNumber(child, pdfDoc, pageMap);
        if (direct !== null) return direct;
      }
      for (const child of children) {
        const nested = this.findPageNumberInSubtree(child, pdfDoc, pageMap, maxDepth - 1);
        if (nested !== null) return nested;
      }
    } catch (err) {
      console.warn('Failed to search subtree for page number:', err instanceof Error ? err.message : 'Unknown error');
    }
    return null;
  }

  /**
   * Like findPageNumberInSubtree, but collects EVERY distinct page found
   * (including the node's own direct /Pg) instead of stopping at the first
   * one -- used by consumeNextTable's cross-page fallback to tell a struct
   * element whose content genuinely straddles a page break (more than one
   * distinct page turns up somewhere in its own subtree) from one that
   * simply has no same-page LAYOUT candidate available for an unrelated
   * reason. A size-1 (or empty) result is NOT by itself proof the element
   * is single-page -- a sparse tagger (Seam C: /Pg only on one leaf, see
   * resolveTablePageNumber's own doc comment) would under-report a real
   * straddle the same way it would a real single-page table -- so callers
   * must not treat this as the only signal; see consumeNextTable's adjacency
   * check for the other half.
   */
  private findDistinctPageNumbersInSubtree(
    node: PDFDict,
    pdfDoc: PDFDocument,
    pageMap: Map<string, number>,
    maxDepth: number
  ): Set<number> {
    const pages = new Set<number>();
    const visit = (current: PDFDict, depth: number): void => {
      const own = this.resolveDirectPageNumber(current, pdfDoc, pageMap);
      if (own !== null) pages.add(own);
      if (depth <= 0) return;
      try {
        const kids = current.get(PDFName.of('K'));
        const children: PDFDict[] = [];
        if (kids instanceof PDFArray) {
          for (let i = 0; i < kids.size(); i++) {
            const kid = kids.get(i);
            const resolved = kid instanceof PDFDict ? kid : pdfDoc.context.lookup(kid);
            if (resolved instanceof PDFDict) children.push(resolved);
          }
        } else if (kids instanceof PDFDict) {
          children.push(kids);
        } else if (kids) {
          const resolved = pdfDoc.context.lookup(kids);
          if (resolved instanceof PDFDict) children.push(resolved);
        }
        for (const child of children) visit(child, depth - 1);
      } catch (err) {
        console.warn('Failed to collect distinct page numbers from subtree:', err instanceof Error ? err.message : 'Unknown error');
      }
    };
    visit(node, maxDepth);
    return pages;
  }

  /**
   * Recognizes a resolved (RoleMap-followed) type string as a heading tag:
   * the bare generic /H, or a numbered /H1-/H9. PDF/UA permits heading
   * levels up to H9 (Matterhorn 14-005 explicitly tests "7th level or
   * higher"), so this (unlike an earlier version of this file, and unlike
   * a couple of other heading regexes elsewhere in this codebase that were
   * never audited as part of this fix) intentionally does not cap at H6.
   */
  private isHeadingTagType(resolvedType: string): boolean {
    return /^H[1-9]?$/.test(resolvedType);
  }

  private async traverseStructureTree(
    node: PDFDict,
    pdfDoc: PDFDocument,
    headings: HeadingInfo[],
    currentPage: number,
    pageMap: Map<string, number>,
    roleMap: Map<string, string>,
    tagState: HeadingTagState
  ): Promise<void> {
    try {
      // This walk always seeds/threads a real number (unlike findTaggedTables,
      // which intentionally threads null) -- the `?? currentPage` here is a
      // type-level safety net only, never a real fallback in practice.
      const pageNumber = this.resolvePageNumber(node, pdfDoc, currentPage, pageMap) ?? currentPage;
      const typeRef = node.get(PDFName.of('S'));
      const rawType = typeRef?.toString().replace(/^\//, '');
      const resolvedType = rawType ? this.resolveRoleMapChain(roleMap, rawType) : undefined;

      if (resolvedType && this.isHeadingTagType(resolvedType)) {
        const isBare = resolvedType === 'H';
        const level = isBare ? 1 : parseInt(resolvedType.replace('H', ''), 10);
        if (isBare) tagState.usesBareH = true;
        else tagState.usesNumberedH = true;

        let text = '';
        const kidsForText = node.get(PDFName.of('K'));
        if (kidsForText instanceof PDFString) {
          text = kidsForText.decodeText();
        }

        headings.push({
          id: `h_tagged_${headings.length}`,
          level,
          text: text || `Heading ${headings.length + 1}`,
          pageNumber,
          position: { x: 0, y: 0 },
          isFromTags: true,
          isProperlyNested: true,
          rawTag: resolvedType,
        });
      }

      // /K is an array only when a node has more than one child -- a node
      // with exactly one child legally (and commonly, per PDF32000-1:2008
      // §14.7.2) stores it bare, not wrapped in a 1-element array. Real
      // incident on T2.pdf: /StructTreeRoot's own /K is a bare
      // ref (not an array), so this traversal previously stopped at the
      // ROOT and never found a single heading anywhere, tagged or not --
      // 79% of the tree's 33,724 elements use this same bare-child
      // encoding, so this wasn't a root-only edge case.
      const kids = node.get(PDFName.of('K'));
      const children = kids instanceof PDFArray ? kids.asArray() : (kids ? [kids] : []);

      // Matterhorn 14-006: does THIS node (as a parent) have more than one
      // DIRECT child tagged with the generic bare /H specifically -- NOT
      // any numbered H1-H9 child. Confirmed against veraPDF's own real
      // implementation of this rule (a CodeRabbit review finding on this
      // fix's first version, which counted any Hn): "Each node in the tag
      // tree shall contain at most one child H tag," tested as
      // `kidsStandardTypes.filter(t => t === 'H').length <= 1`. This
      // constraint is specific to PDF/UA's "weakly structured" heading
      // style (bare /H, where NESTING DEPTH implies level) -- a node with
      // two sibling /H children would make that depth-to-level mapping
      // ambiguous; numbered Hn siblings carry their own explicit level and
      // have no such ambiguity, so they're excluded. Checked here, before
      // recursing, since once we recurse a child heading becomes
      // indistinguishable from a grandchild heading in the flattened list.
      let directBareHChildCount = 0;
      for (const kid of children) {
        const kidDict = kid instanceof PDFDict ? kid : pdfDoc.context.lookup(kid);
        if (!(kidDict instanceof PDFDict)) continue;
        const kidRawType = kidDict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (!kidRawType) continue;
        if (this.resolveRoleMapChain(roleMap, kidRawType) === 'H') directBareHChildCount++;
      }
      if (directBareHChildCount > 1) {
        tagState.multiHeadingParentPages.push(pageNumber);
      }

      for (const kid of children) {
        if (kid instanceof PDFDict) {
          await this.traverseStructureTree(kid, pdfDoc, headings, pageNumber, pageMap, roleMap, tagState);
        } else {
          const resolved = pdfDoc.context.lookup(kid);
          if (resolved instanceof PDFDict) {
            await this.traverseStructureTree(resolved, pdfDoc, headings, pageNumber, pageMap, roleMap, tagState);
          }
        }
      }
    } catch (err) {
      console.warn('Structure tree traversal error:', err instanceof Error ? err.message : 'Unknown error');
    }
  }

  private async analyzeTables(
    parsedPdf: ParsedPDF,
    documentText: DocumentText,
    isTaggedPDF: boolean
  ): Promise<TableInfo[]> {
    const tables: TableInfo[] = [];

    for (const page of documentText.pages) {
      const potentialTables = this.detectTabularContent(page.blocks, page.pageNumber);
      tables.push(...potentialTables);
    }

    if (isTaggedPDF) {
      await this.enhanceTablesFromTags(parsedPdf, tables);
      // For tagged PDFs, discard text-layout "tables" that have no matching /Table
      // structure element — they are false positives from the content detector.
      //
      // Deliberately does NOT also apply isGenuinelyTabular here (a real
      // finding from PR #542's review): enhanceTablesFromTags does
      // POSITIONAL matching against every candidate in `tables` -- removing
      // one beforehand doesn't remove the real /Table struct element it
      // would have paired with, it just leaves that element to be force-
      // paired with a DIFFERENT, unrelated candidate via consumeNextTable's
      // global-queue fallback, corrupting that pairing instead. A confirmed
      // structural /Table match is trusted over the layout-only heuristic
      // unconditionally; isGenuinelyTabular only ever filters the untagged
      // branch below, where no struct tree exists to corroborate at all.
      const matched = tables.filter(t => t.structureMatched);
      for (const table of matched) {
        // enhanceTablesFromTags may have flipped hasHeaderRow/hasHeaderColumn
        // from tag data (/THead, /TH) after cells were built from the bold
        // heuristic alone — resync so cell.isHeader reflects the final flags.
        this.syncCellHeaderFlags(table);
        this.validateTableAccessibility(table);

        // Re-key the id onto structureElementIndex (the Nth /Table on this
        // page in structure-tree document order) instead of the layout
        // detector's incidental per-page push order. pdfModifierService
        // writers (setTableSummary et al.) parse this same "table_p{page}_{n}"
        // id back into a page+index and use it to index into the structure
        // tree's own per-page /Table list -- if n were left as the detection
        // order, it would almost never line up with that list's order,
        // silently writing to the wrong /Table element (e.g. a page with
        // >1 table, or a document-tree walk that doesn't visit tables in
        // detection order at all).
        table.id = `table_p${table.pageNumber}_${table.structureElementIndex}`;
      }

      // A table whose tagged rows straddle a page boundary can make
      // consumeNextTable's per-page queue come up short, falling back to the
      // global queue and pairing a /Table node resolved to page N with a
      // TableInfo whose own (layout-detected) pageNumber isn't N -- rare, but
      // when two such mismatches land on the same resolved page they can
      // collide on the same structureElementIndex, producing a duplicate id.
      // Left alone, a duplicate silently overwrites a distinct table in any
      // Map keyed by id downstream (ai-analysis.service.ts's tableById) --
      // disambiguate here so every matched table keeps a unique identity,
      // even though the id no longer perfectly encodes its true structural
      // position in that rare case.
      const seenIds = new Map<string, number>();
      for (const table of matched) {
        const seenCount = seenIds.get(table.id) ?? 0;
        seenIds.set(table.id, seenCount + 1);
        if (seenCount > 0) {
          table.id = `${table.id}_dup${seenCount}`;
        }
      }

      return matched;
    }

    // Untagged PDFs have no struct tree to corroborate a layout candidate --
    // detectTabularContent's own heuristic is the only signal available, so
    // this is the one place isGenuinelyTabular actually filters anything.
    const genuinelyTabular = tables.filter(t => this.isGenuinelyTabular(t.cells, t.rowCount, t.columnCount));
    for (const table of genuinelyTabular) {
      this.validateTableAccessibility(table);
    }

    return genuinelyTabular;
  }

  private syncCellHeaderFlags(table: TableInfo): void {
    for (const cell of table.cells) {
      cell.isHeader = (table.hasHeaderRow && cell.row === 0) || (table.hasHeaderColumn && cell.column === 0);
    }
  }

  private detectTabularContent(blocks: TextBlock[], pageNumber: number): TableInfo[] {
    const tables: TableInfo[] = [];

    for (const block of blocks) {
      if (block.lines.length >= 2) {
        const columnPositions = this.detectColumnPositions(block.lines);

        if (columnPositions.length >= 2) {
          const table: TableInfo = {
            id: `table_p${pageNumber}_${tables.length}`,
            pageNumber,
            position: block.boundingBox,
            rowCount: block.lines.length,
            columnCount: columnPositions.length,
            hasHeaderRow: false,
            hasHeaderColumn: false,
            hasSummary: false,
            cells: [],
            issues: [],
            isAccessible: false,
          };

          if (block.lines[0]?.items.some(i => i.font.isBold)) {
            table.hasHeaderRow = true;
          }

          const firstItemsBold = block.lines.every(line =>
            line.items[0]?.font.isBold === true
          );
          if (firstItemsBold && block.lines.length > 1) {
            table.hasHeaderColumn = true;
          }

          table.cells = this.buildTableCells(
            block.lines,
            columnPositions,
            table.hasHeaderRow,
            table.hasHeaderColumn
          );

          // Every layout candidate is kept here, even a false-positive one --
          // see analyzeTables' own isGenuinelyTabular filtering (applied
          // only to the FINAL untagged-document result) for why this can't
          // filter before enhanceTablesFromTags's positional matching runs.
          tables.push(table);
        }
      }
    }

    return tables;
  }

  /**
   * Root-caused live on a real math-workbook-style document: detectColumnPositions
   * only requires TWO x-positions to each recur in >=50% of a block's lines --
   * satisfied trivially by ordinary body text, since the left margin alone is
   * one such position for any paragraph, and a second, rarer recurring
   * indent (a hanging continuation line, a bullet/number column, an inline
   * citation) is enough to trip columnPositions.length >= 2. This
   * misclassified chapter headings and numbered-problem instructions as
   * "tables" -- confirmed directly: 135 of 136 flagged tables had a
   * first-row cell count of 1 against a claimed columnCount of 2-5, with
   * row-0 text like "CHAPTER 1 Introduction: Preventing Exclusion..." and
   * "Read the problems carefully and solve as many as you can." -- prose,
   * not headers. The existing merge-safety gate (PR #529) already refuses
   * to auto-fix these (correctly), but the audit still COUNTED every one as
   * a real, open accessibility issue -- pure noise inflating the issue
   * count with nothing an operator could act on.
   *
   * First guard -- column POPULATION, not just position recurrence: real
   * tabular data has multiple columns each consistently populated across
   * rows (a name/age/city table has real text in every column, every row).
   * Misdetected prose funnels almost all of a line's text into whichever
   * detected column is nearest -- overwhelmingly one dominant column, with
   * the others populated by rare accidental spillover only. Requiring at
   * least MIN_TABULAR_COLUMNS columns to each appear in at least
   * MIN_COLUMN_POPULATION_FRACTION of rows catches exactly that signature
   * while still accepting a genuinely sparse real table (an occasional
   * blank "notes" column doesn't stop its OTHER columns from clearing the
   * bar).
   *
   * Second guard -- excludes list-marker columns from counting toward that
   * population bar. A bulleted/numbered list is a SEPARATE false-positive
   * class the population check alone doesn't catch: both its "marker"
   * column (bullet glyphs, item numbers) and its "text" column are
   * genuinely populated in nearly every row, since a marker and a line of
   * text both appear on every list item -- e.g. a real live sample: column
   * 0 = "•" in every single row, column 1 = the actual (long) item text. A
   * column is a marker column when EVERY one of its populated cells matches
   * LIST_MARKER_PATTERN (a real CodeRabbit review finding on this fix: an
   * earlier dominance-based version -- "does one value cover most of the
   * column?" -- both false-positived on a real, repeated categorical column
   * like Yes/Yes/No, hitting the dominance bar exactly at 2/2, and false-
   * negatived on a real ordered list like "1.", "2.", "3.", where no single
   * distinct value ever dominates at all. Matching marker SYNTAX instead of
   * relying on repetition gets both right).
   *
   * Only ever applied to the FINAL untagged-document result (see
   * analyzeTables) -- another real review finding: filtering inside
   * detectTabularContent, before enhanceTablesFromTags's positional
   * matching runs, doesn't remove the real /Table struct element a
   * rejected candidate would have paired with; it just leaves that element
   * to be force-paired with a different, unrelated candidate via
   * consumeNextTable's global-queue fallback. A confirmed structural match
   * is trusted unconditionally; this heuristic only ever prunes layout-only
   * detections where no struct tree exists to corroborate at all.
   *
   * Known, deliberately out-of-scope residual: a genuine Table of Contents
   * (chapter title | page number) is NOT caught by either guard -- both
   * columns are consistently populated, and page numbers are short but
   * highly varied text that never matches LIST_MARKER_PATTERN (no trailing
   * delimiter), so a TOC still measures as "genuinely tabular" here. Left
   * as a separate, not-yet-attempted follow-up (the codebase already has
   * TOC-page detection elsewhere, e.g. TocDetector, not currently wired
   * into table detection) rather than folded into this fix's
   * already-broader-than-planned scope.
   */
  private isGenuinelyTabular(cells: TableCell[], rowCount: number, columnCount: number): boolean {
    const textsByColumn: string[][] = Array.from({ length: columnCount }, () => []);
    for (const cell of cells) {
      const text = cell.text.trim();
      if (text.length > 0) {
        textsByColumn[cell.column].push(text);
      }
    }

    const isMarkerColumn = (texts: string[]): boolean => texts.every(text => LIST_MARKER_PATTERN.test(text));

    const columnsWithMeaningfulPopulation = textsByColumn.filter(
      texts => texts.length >= rowCount * MIN_COLUMN_POPULATION_FRACTION && !isMarkerColumn(texts)
    ).length;
    return columnsWithMeaningfulPopulation >= MIN_TABULAR_COLUMNS;
  }

  private detectColumnPositions(lines: TextLine[]): number[] {
    const allXPositions: number[] = [];

    for (const line of lines) {
      for (const item of line.items) {
        allXPositions.push(Math.round(item.position.x / 10) * 10);
      }
    }

    const positionCounts = new Map<number, number>();
    for (const x of allXPositions) {
      positionCounts.set(x, (positionCounts.get(x) || 0) + 1);
    }

    const threshold = lines.length * 0.5;
    const columns = Array.from(positionCounts.entries())
      .filter(([_, count]) => count >= threshold)
      .map(([pos]) => pos)
      .sort((a, b) => a - b);

    return columns;
  }

  private buildTableCells(
    lines: TextLine[],
    columnPositions: number[],
    hasHeaderRow: boolean,
    hasHeaderColumn: boolean
  ): TableCell[] {
    const cells: TableCell[] = [];

    lines.forEach((line, rowIndex) => {
      const rowText: string[][] = columnPositions.map(() => []);
      // Tracks every TextItem assigned to each column in this row, so a
      // cell's anchor (first item) and full source-item list can both be
      // recovered without re-deriving them from the already-joined text.
      const rowItems: TextItem[][] = columnPositions.map(() => []);

      for (const item of line.items) {
        const roundedX = Math.round(item.position.x / 10) * 10;
        let columnIndex = 0;
        let closestDistance = Infinity;
        for (let i = 0; i < columnPositions.length; i++) {
          const distance = Math.abs(columnPositions[i] - roundedX);
          if (distance < closestDistance) {
            closestDistance = distance;
            columnIndex = i;
          }
        }
        rowText[columnIndex].push(item.text);
        rowItems[columnIndex].push(item);
      }

      rowText.forEach((texts, columnIndex) => {
        if (texts.length === 0) return;
        const items = rowItems[columnIndex];
        const firstItem = items[0];
        cells.push({
          row: rowIndex,
          column: columnIndex,
          text: texts.join(' ').trim(),
          isHeader: (hasHeaderRow && rowIndex === 0) || (hasHeaderColumn && columnIndex === 0),
          rowSpan: 1,
          colSpan: 1,
          anchor: firstItem ? { x: firstItem.position.x, baselineY: firstItem.transform[5] } : undefined,
          sourceItems: items.length > 0 ? items : undefined,
        });
      });
    });

    return cells;
  }

  private async enhanceTablesFromTags(parsedPdf: ParsedPDF, tables: TableInfo[]): Promise<void> {
    const pageMap = this.buildPageRefMap(parsedPdf.pdfLibDoc);
    // Built once (RoleMap + page-ref lookups are whole-document, read-only
    // data), then reused for every /Table match below -- see
    // TableInfo.structureEffectiveRowCount/ColumnCount's own doc comment.
    const rowCtx = buildTableRowContext(parsedPdf.pdfLibDoc);
    const unmatchedTableQueues = new Map<number, TableInfo[]>();
    
    for (const table of tables) {
      if (!unmatchedTableQueues.has(table.pageNumber)) {
        unmatchedTableQueues.set(table.pageNumber, []);
      }
      unmatchedTableQueues.get(table.pageNumber)!.push(table);
    }
    
    const globalQueue = [...tables];
    // Counts /Table structure elements per page, in the same pre-order
    // document-tree walk that pdfModifierService.findStructureElementsByType
    // uses — so the stamped index reliably identifies "the Nth /Table
    // element on this page" for positional re-targeting at apply time.
    const perPageTableIndex = new Map<number, number>();

    try {
      const catalog = parsedPdf.pdfLibDoc.context.lookup(
        parsedPdf.pdfLibDoc.context.trailerInfo.Root
      );

      if (catalog instanceof PDFDict) {
        const structTreeRootRef = catalog.get(PDFName.of('StructTreeRoot'));
        if (structTreeRootRef) {
          const structTreeRoot = parsedPdf.pdfLibDoc.context.lookup(structTreeRootRef);
          if (structTreeRoot instanceof PDFDict) {
            // Seeded null, not 1: no real /Pg has been observed yet at the
            // tree root, and a fabricated "page 1" default is exactly the
            // bug resolveTablePageNumber's currentPage fallback exists to
            // avoid for /Table elements (see its doc comment).
            await this.findTaggedTables(structTreeRoot, parsedPdf.pdfLibDoc, pageMap, unmatchedTableQueues, globalQueue, perPageTableIndex, null, rowCtx);
          }
        }
      }
    } catch (err) {
      console.warn('Failed to enhance tables from tags:', err instanceof Error ? err.message : 'Unknown error');
    }

    // perPageTableIndex now holds the FINAL count of /Table structure
    // elements resolved to each page (every element increments it, matched
    // or not) -- stamp each matched table with its real page's total so
    // downstream consumers can tell an unambiguous single-table page from a
    // genuinely multi-table one, notably for a pageReassigned table whose own
    // stale position can't be used for that (see TableInfo.tablesOnRealPage).
    for (const table of tables) {
      if (table.structureMatched) {
        table.tablesOnRealPage = perPageTableIndex.get(table.pageNumber) ?? 1;
      }
    }
  }

  private async findTaggedTables(
    node: PDFDict,
    pdfDoc: PDFDocument,
    pageMap: Map<string, number>,
    unmatchedTableQueues: Map<number, TableInfo[]>,
    globalQueue: TableInfo[],
    perPageTableIndex: Map<number, number>,
    currentPage: number | null,
    rowCtx: TableRowCtx
  ): Promise<void> {
    try {
      const typeRef = node.get(PDFName.of('S'));
      const type = typeRef?.toString();
      // Resolved once per node and threaded to children below (mirroring
      // traverseStructureTree's heading walk), so a node without its own
      // /Pg at least inherits whatever page an ancestor resolved. That's not
      // enough for /Table specifically: Seam C's tagging puts /Pg on neither
      // the /Table node nor any ancestor up to /Document -- only on leaf row/
      // cell descendants (e.g. the first /TH) -- so /Table needs its own
      // subtree search instead of (or in addition to) ancestor inheritance.
      // Non-table nodes also stay null-tolerant here (resolvePageNumber never
      // coerces to a default) so a genuinely /Pg-less ancestor chain (e.g.
      // /Document, /StructTreeRoot with no /Pg of their own) threads "not yet
      // known" all the way down to a nested /Table, rather than silently
      // resolving to a fabricated page one level up and re-poisoning
      // resolveTablePageNumber's own null result for every /Table beneath it.
      const pageNumber = type === '/Table'
        ? this.resolveTablePageNumber(node, pdfDoc, pageMap, currentPage)
        : this.resolvePageNumber(node, pdfDoc, currentPage, pageMap);

      if (type === '/Table') {
        if (pageNumber === null) {
          console.warn('Skipping /Table struct element with no resolvable page (no /Pg on itself, its subtree, or any ancestor) -- leaving it unmatched rather than defaulting to a fabricated page.');
        } else {
          // Stamp the index before consuming — every /Table element on the
          // page counts, matched or not, to mirror findStructureElementsByType.
          const elementIndex = perPageTableIndex.get(pageNumber) ?? 0;
          perPageTableIndex.set(pageNumber, elementIndex + 1);

          // Collected regardless of whether a same-page candidate exists --
          // consumeNextTable only consults this when it actually needs the
          // cross-page fallback, but it's cheap and keeps the call site
          // simple (one straddle-evidence set per /Table, not computed
          // conditionally in two different places).
          const straddlePages = this.findDistinctPageNumbersInSubtree(node, pdfDoc, pageMap, 6);
          const matchingTable = this.consumeNextTable(pageNumber, unmatchedTableQueues, globalQueue, straddlePages);

          if (matchingTable) {
            matchingTable.structureElementIndex = elementIndex;

            // Read from the /Table-owner attribute, where checkers read it. A
            // legacy direct /Summary key (older Ninja output) deliberately
            // doesn't count, so the table is re-flagged and setTableSummary
            // migrates it into the attribute.
            const summaryText = getTableTextAttribute(pdfDoc, node, 'Summary');
            if (summaryText) {
              matchingTable.hasSummary = true;
              matchingTable.summary = summaryText;
            }

            const captionRef = node.get(PDFName.of('Caption'));
            if (captionRef instanceof PDFString) {
              matchingTable.caption = captionRef.decodeText();
            }

            await this.checkTableHeaders(node, pdfDoc, matchingTable);

            // Reuses table-struct-check.ts's own ColSpan-aware row collection
            // and width computation (not reimplemented here) -- see
            // TableInfo.structureEffectiveRowCount/ColumnCount's doc comment.
            try {
              const structRows = collectRows(rowCtx, node, pageNumber);
              const nonEmptyRows = structRows.filter(r => r.length > 0);
              if (nonEmptyRows.length > 0) {
                matchingTable.structureEffectiveRowCount = nonEmptyRows.length;
                matchingTable.structureEffectiveColumnCount = Math.max(...nonEmptyRows.map(logicalWidth));
              }
            } catch (err) {
              console.warn('Failed to compute effective table shape:', err instanceof Error ? err.message : 'Unknown error');
            }

            // See isGenuinelyTabularDespiteTrivialMatch's own doc comment:
            // only meaningful (and only worth the extra pass) when the real
            // match itself turned out trivial. Skipped for a pageReassigned
            // match (CodeRabbit/Codex finding on PR #546) -- consumeNextTable's
            // cross-page fallback means cells/rowCount/columnCount still
            // describe the candidate's ORIGINAL (different) page, not this
            // element's real one, so isGenuinelyTabular would be classifying
            // unrelated content and could emit a critical "not tagged" (or an
            // artifact) finding with a bounding box copied from another page.
            if (
              !matchingTable.pageReassigned &&
              (matchingTable.structureRowCount ?? Infinity) <= 1 &&
              (matchingTable.structureCellCount ?? Infinity) <= 1
            ) {
              matchingTable.isGenuinelyTabularDespiteTrivialMatch = this.isGenuinelyTabular(
                matchingTable.cells, matchingTable.rowCount, matchingTable.columnCount
              );
            }
          }
        }
      }

      const kids = node.get(PDFName.of('K'));
      if (kids instanceof PDFArray) {
        for (let i = 0; i < kids.size(); i++) {
          const kid = kids.get(i);
          if (kid instanceof PDFDict) {
            await this.findTaggedTables(kid, pdfDoc, pageMap, unmatchedTableQueues, globalQueue, perPageTableIndex, pageNumber, rowCtx);
          } else {
            const resolved = pdfDoc.context.lookup(kid);
            if (resolved instanceof PDFDict) {
              await this.findTaggedTables(resolved, pdfDoc, pageMap, unmatchedTableQueues, globalQueue, perPageTableIndex, pageNumber, rowCtx);
            }
          }
        }
      } else if (kids instanceof PDFRef || kids instanceof PDFDict) {
        // A single struct child stored directly (not in an array) -- e.g. an
        // InDesign paragraph tag wrapping exactly one /Table (all three of
        // T1's tables). Skipping it hid the table from every check here and
        // shifted this page's table indices out of step with findTargetTable,
        // which does count it.
        const resolved = kids instanceof PDFRef ? pdfDoc.context.lookup(kids) : kids;
        if (resolved instanceof PDFDict) {
          await this.findTaggedTables(resolved, pdfDoc, pageMap, unmatchedTableQueues, globalQueue, perPageTableIndex, pageNumber, rowCtx);
        }
      }
    } catch (err) {
      console.warn('Failed to find tagged tables:', err instanceof Error ? err.message : 'Unknown error');
    }
  }

  /**
   * Cross-page fallback eligibility: a candidate's own (stale) page must
   * either be immediately adjacent to the struct element's resolved page, or
   * explicitly corroborated by real /Pg evidence found somewhere in the
   * struct element's own subtree (straddlePages). Neither signal alone is
   * reliable enough on its own to be the ONLY gate:
   *  - adjacency alone would still let a struct element on a page with a
   *    genuinely unrelated neighbor (different content, coincidentally one
   *    page apart) borrow it -- rare, but not impossible on a dense
   *    multi-table page.
   *  - subtree evidence alone would miss the dominant real-world case in
   *    this codebase: Seam C (and likely other taggers) puts /Pg on only a
   *    single leaf, so a genuinely page-spanning table's own subtree often
   *    resolves to exactly ONE distinct page regardless of how many pages
   *    its content really spans (see findDistinctPageNumbersInSubtree's own
   *    doc comment) -- requiring explicit multi-page evidence would reject
   *    the legitimate "long table's next-page overflow chunk" case this
   *    fallback exists for in the first place.
   * Combined with OR, either signal alone is enough to authorize a specific
   * candidate page -- but a page that is NEITHER adjacent NOR corroborated
   * is never eligible, which is what closes the real bug: on an 805-page
   * real document, 39 real data tables whose own page simply never got a
   * same-page LAYOUT candidate (a separate, unrelated detection shortfall)
   * were being paired via the unconditional old fallback with whatever
   * candidate happened to be earliest in the global queue -- often a page
   * dozens or hundreds of pages away, with completely unrelated content.
   */
  private isEligibleCrossPageCandidate(
    candidatePage: number,
    structPage: number,
    straddlePages: ReadonlySet<number>
  ): boolean {
    if (Math.abs(candidatePage - structPage) === 1) return true;
    return straddlePages.size > 1 && straddlePages.has(candidatePage);
  }

  private consumeNextTable(
    pageNumber: number,
    unmatchedTableQueues: Map<number, TableInfo[]>,
    globalQueue: TableInfo[],
    straddlePages: ReadonlySet<number>
  ): TableInfo | null {
    const pageQueue = unmatchedTableQueues.get(pageNumber);
    if (pageQueue && pageQueue.length > 0) {
      const table = pageQueue.shift()!;
      const globalIndex = globalQueue.indexOf(table);
      if (globalIndex !== -1) {
        globalQueue.splice(globalIndex, 1);
      }
      table.structureMatched = true;
      return table;
    }

    if (globalQueue.length === 0) return null;

    // Unlike the old unconditional `globalQueue.shift()`, this only takes
    // the earliest queue entry that's actually eligible (see
    // isEligibleCrossPageCandidate) -- an ineligible entry is left in the
    // queue for whatever element it's actually meant for, rather than being
    // consumed by the first unrelated element that happens to ask first.
    const candidateIndex = globalQueue.findIndex(t =>
      this.isEligibleCrossPageCandidate(t.pageNumber, pageNumber, straddlePages)
    );
    if (candidateIndex === -1) {
      // No safe candidate exists for this /Table element. It stays
      // unmatched: structureMatched is never set, so it never becomes an
      // entry in pdf-table.validator.ts's structure.tables (no LAYOUT-level
      // classification is attempted for it at all, correctly -- there is no
      // trustworthy LAYOUT content to classify). It remains fully covered by
      // the independent, LAYOUT-agnostic struct-tree-native path
      // (table-struct-check.ts's findStructTables / pdf-table-struct.
      // validator.ts), which walks the real struct tree directly and does
      // not depend on this pairing at all.
      return null;
    }

    const table = globalQueue[candidateIndex];
    globalQueue.splice(candidateIndex, 1);
    // Remove it from its own (stale) per-page queue BEFORE reassigning
    // pageNumber below -- this lookup must use the table's original page.
    const tablePageQueue = unmatchedTableQueues.get(table.pageNumber);
    if (tablePageQueue) {
      const pageIndex = tablePageQueue.indexOf(table);
      if (pageIndex !== -1) {
        tablePageQueue.splice(pageIndex, 1);
      }
    }
    // This table's own layout-detected page had no more unmatched
    // candidates, so it's being paired with a /Table element that actually
    // lives on `pageNumber` -- a different page (the well-known "row(s)
    // straddle a page boundary" case). Re-home it to the element's real
    // page: `structureElementIndex` (stamped by the caller right after this
    // returns) is computed relative to `pageNumber`, not table.pageNumber,
    // so leaving the stale value here would make `table.id` encode a
    // (page, index) pair that no real struct element ever occupies --
    // permanently unfindable by findTargetTable, and wrong in every
    // page-referencing message pdf-table.validator.ts emits for this table
    // (location strings, issue.pageNumber, pageDims lookups). Cell content
    // (rowCount/columnCount/cells) still reflects the original page's
    // text-layout, not pageNumber's -- fine for table-header-fix's
    // mechanical TD->TH promotion, but a known residual gap for anything
    // that reads cell text (e.g. table-summary's AI-drafted guidance).
    table.pageNumber = pageNumber;
    table.pageReassigned = true;
    table.structureMatched = true;
    return table;
  }

  private async checkTableHeaders(
    tableNode: PDFDict,
    pdfDoc: PDFDocument,
    table: TableInfo
  ): Promise<void> {
    try {
      for (const resolved of this.resolveChildDicts(tableNode, pdfDoc)) {
        const typeRef = resolved.get(PDFName.of('S'));
        const type = typeRef?.toString();

        if (type === '/TH') {
          table.hasHeaderRow = true;
        } else if (type === '/TR') {
          table.structureRowCount = (table.structureRowCount ?? 0) + 1;
          await this.checkRowForHeaders(resolved, pdfDoc, table);
        } else if (type === '/THead' || type === '/TBody' || type === '/TFoot') {
          // /THead also sets hasHeaderRow (its own TH descendants confirm
          // that via checkRowForHeaders, but a /THead wrapping the header
          // row is itself already a reliable signal) -- recurse the same as
          // /TBody/TFoot so THead's own TR/cell children are counted too,
          // instead of being silently skipped (CodeRabbit/Codex finding on
          // PR #546: a real multi-cell THead + a trivial one-row TBody was
          // undercounted to structureRowCount=1, wrongly tripping the
          // trivial-table rule on a correctly-tagged table).
          if (type === '/THead') table.hasHeaderRow = true;
          await this.checkTableHeaders(resolved, pdfDoc, table);
        }
      }
    } catch (err) {
      console.warn('Failed to check table headers:', err instanceof Error ? err.message : 'Unknown error');
    }
  }

  /**
   * Normalizes a structure element's `/K` entry into resolved child dicts,
   * whether it's the common array form or the equally valid PDF32000
   * singleton form (a lone dict/ref standing in for a one-element array) --
   * CodeRabbit/Codex finding on PR #546: the previous `kids instanceof
   * PDFArray` guard silently skipped every child of a table using the
   * singleton form, leaving hasHeaderRow/structureRowCount/
   * structureCellCount all unset (not merely undercounted) for such a table.
   */
  private resolveChildDicts(node: PDFDict, pdfDoc: PDFDocument): PDFDict[] {
    const kids = node.get(PDFName.of('K'));
    const raw = kids instanceof PDFArray ? kids.asArray() : kids ? [kids] : [];
    const dicts: PDFDict[] = [];
    for (const kid of raw) {
      const resolved = kid instanceof PDFDict ? kid : pdfDoc.context.lookup(kid);
      if (resolved instanceof PDFDict) dicts.push(resolved);
    }
    return dicts;
  }

  private async checkRowForHeaders(
    rowNode: PDFDict,
    pdfDoc: PDFDocument,
    table: TableInfo
  ): Promise<void> {
    try {
      for (const resolved of this.resolveChildDicts(rowNode, pdfDoc)) {
        const typeRef = resolved.get(PDFName.of('S'));
        const type = typeRef?.toString();
        // No early return on the first /TH -- structureCellCount needs
        // every cell in the row counted, not just enough to confirm
        // hasHeaderRow (see TableInfo.structureCellCount's doc comment).
        if (type === '/TH' || type === '/TD') {
          table.structureCellCount = (table.structureCellCount ?? 0) + 1;
        }
        if (type === '/TH') {
          table.hasHeaderRow = true;
        }
      }
    } catch (err) {
      console.warn('Failed to check row for headers:', err instanceof Error ? err.message : 'Unknown error');
    }
  }

  private validateTableAccessibility(table: TableInfo): void {
    if (!table.hasHeaderRow && !table.hasHeaderColumn) {
      table.issues.push('Table has no header cells (TH). Add row or column headers.');
    }

    if (table.rowCount > 5 && !table.hasSummary) {
      table.issues.push(TABLE_SUMMARY_NOTE);
    }

    table.isAccessible = table.issues.length === 0 && (table.hasHeaderRow || table.hasHeaderColumn);
  }

  private async analyzeLists(
    parsedPdf: ParsedPDF,
    documentText: DocumentText,
    isTaggedPDF: boolean
  ): Promise<ListInfo[]> {
    const lists: ListInfo[] = [];
    const bulletPatterns = /^[\u2022\u2023\u25E6\u2043\u2219•◦‣⁃○●\-\*]\s/;
    const numberPatterns = /^(\d+[\.\)]\s|[a-z][\.\)]\s|[ivxlcdm]+[\.\)]\s)/i;

    for (const page of documentText.pages) {
      for (const block of page.blocks) {
        if (block.type === 'list') {
          const listItems: ListInfo['items'] = [];
          let listType: ListInfo['type'] = 'unordered';

          for (const line of block.lines) {
            const text = line.text.trim();
            let marker = '';
            let itemText = text;

            if (bulletPatterns.test(text)) {
              marker = text.match(bulletPatterns)?.[0] || '';
              itemText = text.replace(bulletPatterns, '');
              listType = 'unordered';
            } else if (numberPatterns.test(text)) {
              marker = text.match(numberPatterns)?.[0] || '';
              itemText = text.replace(numberPatterns, '');
              listType = 'ordered';
            }

            listItems.push({ text: itemText, marker });
          }

          if (listItems.length > 0) {
            lists.push({
              id: `list_p${page.pageNumber}_${lists.length}`,
              pageNumber: page.pageNumber,
              type: listType,
              itemCount: listItems.length,
              items: listItems,
              position: { x: block.boundingBox.x, y: block.boundingBox.y },
              isProperlyTagged: isTaggedPDF,
            });
          }
        }
      }
    }

    return lists;
  }

  private async analyzeLinks(parsedPdf: ParsedPDF): Promise<LinkInfo[]> {
    const LINK_BATCH_SIZE = 10;
    const nonDescriptivePattern = /^(click|here|link|more|read|download|learn|info)$/i;
    const nonDescriptivePhrases = /^(click here|read more|learn more|more info|download here)$/i;
    const shortAcronymPattern = /^[A-Z0-9]{2,5}$/;
    const whitelist = ['FAQ', 'PDF', 'API', 'URL', 'RSS', 'XML', 'CSV', 'HOME', 'HELP'];

    const allPageLinks: LinkInfo[][] = [];

    for (let i = 1; i <= parsedPdf.structure.pageCount; i += LINK_BATCH_SIZE) {
      const batchEnd = Math.min(i + LINK_BATCH_SIZE - 1, parsedPdf.structure.pageCount);
      const batchNums = Array.from({ length: batchEnd - i + 1 }, (_, k) => i + k);

      const batchResults = await Promise.all(
        batchNums.map(async (pageNum) => {
          const pageLinks: LinkInfo[] = [];
          // Hoisted so it's cleaned up on every exit path -- see
          // text-extractor.service.ts's own fix comment for why
          // (uncleaned pdfjs page data is a real, confirmed OOM
          // contributor).
          let page: Awaited<ReturnType<typeof parsedPdf.pdfjsDoc.getPage>> | undefined;
          try {
            page = await parsedPdf.pdfjsDoc.getPage(pageNum);
            const annotations = await page.getAnnotations();
            const viewport = page.getViewport({ scale: 1 });

            let annotIndex = 0;
            for (const annot of annotations) {
              if (annot.subtype === 'Link') {
                const rect = annot.rect || [0, 0, 0, 0];
                const link: LinkInfo = {
                  id: `link_p${pageNum}_${annotIndex}`,
                  pageNumber: pageNum,
                  text: annot.contents || '',
                  url: annot.url || undefined,
                  destination: typeof annot.dest === 'number' ? annot.dest : undefined,
                  position: {
                    x: rect[0],
                    y: viewport.height - rect[3],
                    width: rect[2] - rect[0],
                    height: rect[3] - rect[1],
                  },
                  hasDescriptiveText: false,
                  issues: [],
                };

                const text = (link.text || '').trim();
                const isNonDescriptive = nonDescriptivePattern.test(text) || nonDescriptivePhrases.test(text);
                const isWhitelisted = whitelist.includes(text.toUpperCase());
                const isValidAcronym = shortAcronymPattern.test(text) && text === text.toUpperCase();

                if (text && !isNonDescriptive && (text.length > 3 || isWhitelisted || isValidAcronym)) {
                  link.hasDescriptiveText = true;
                } else {
                  link.issues.push('Link text is not descriptive (WCAG 2.4.4)');
                }

                pageLinks.push(link);
                annotIndex++;
              }
            }
          } catch (err) {
            console.warn(`Failed to extract links from page ${pageNum}:`, err instanceof Error ? err.message : 'Unknown error');
          } finally {
            page?.cleanup();
          }
          return pageLinks;
        })
      );

      allPageLinks.push(...batchResults);
    }

    return allPageLinks.flat();
  }

  private async analyzeReadingOrder(
    parsedPdf: ParsedPDF,
    documentText: DocumentText,
    isTaggedPDF: boolean
  ): Promise<ReadingOrderInfo> {
    const issues: ReadingOrderInfo['issues'] = [];
    let confidence = 0.5;

    if (isTaggedPDF) {
      confidence = 0.9;
    }

    for (const page of documentText.pages) {
      const columnGroups = this.detectColumns(page.lines);

      if (columnGroups.length > 1 && !isTaggedPDF) {
        issues.push({
          type: 'column-confusion',
          description: 'Multi-column layout detected without proper tagging. Reading order may be incorrect.',
          pageNumber: page.pageNumber,
        });
        confidence -= 0.2;
      }
    }

    return {
      isLogical: issues.length === 0 && (isTaggedPDF || documentText.readingOrder === 'left-to-right'),
      hasStructureTree: isTaggedPDF,
      issues,
      confidence: Math.max(0, Math.min(1, confidence)),
    };
  }

  private detectColumns(lines: TextLine[]): number[][] {
    if (lines.length === 0) return [];

    const xRanges: Array<{ minX: number; maxX: number; lines: TextLine[] }> = [];

    for (const line of lines) {
      const lineMinX = line.boundingBox.x;
      const lineMaxX = line.boundingBox.x + line.boundingBox.width;

      let foundGroup = false;
      for (const range of xRanges) {
        if (lineMinX < range.maxX + 50 && lineMaxX > range.minX - 50) {
          range.minX = Math.min(range.minX, lineMinX);
          range.maxX = Math.max(range.maxX, lineMaxX);
          range.lines.push(line);
          foundGroup = true;
          break;
        }
      }

      if (!foundGroup) {
        xRanges.push({ minX: lineMinX, maxX: lineMaxX, lines: [line] });
      }
    }

    const significantRanges = xRanges.filter(r => r.lines.length >= 3);
    return significantRanges.map(r => r.lines.map(l => lines.indexOf(l)));
  }

  private analyzeLanguage(
    parsedPdf: ParsedPDF,
    documentText: DocumentText
  ): LanguageInfo {
    const issues: string[] = [];
    const documentLanguage = parsedPdf.structure.metadata.language;
    const hasDocumentLanguage = !!documentLanguage;

    if (!hasDocumentLanguage) {
      issues.push('Document language is not specified (WCAG 3.1.1). Specify the primary language.');
    }

    const languageChanges: LanguageInfo['languageChanges'] = [];
    const detectedLanguages = documentText.languages || [];

    if (detectedLanguages.length > 1 && !parsedPdf.structure.metadata.isTagged) {
      issues.push('Multiple languages detected but document is not tagged. Language changes may not be marked (WCAG 3.1.2).');
    }

    return {
      documentLanguage,
      hasDocumentLanguage,
      // TODO: Populate languageChanges when per-page/per-region language detection is implemented
      // This would require analyzing text patterns or relying on tagged PDF Lang attributes
      languageChanges,
      issues,
    };
  }

  private extractBookmarks(parsedPdf: ParsedPDF): Array<{ title: string; page?: number; level: number }> {
    const bookmarks: Array<{ title: string; page?: number; level: number }> = [];

    if (parsedPdf.structure.outline) {
      const extractFromOutline = (items: typeof parsedPdf.structure.outline, level: number) => {
        if (!items) return;
        for (const item of items) {
          bookmarks.push({
            title: item.title,
            page: item.destination,
            level,
          });
          if (item.children) {
            extractFromOutline(item.children, level + 1);
          }
        }
      };
      extractFromOutline(parsedPdf.structure.outline, 1);
    }

    return bookmarks;
  }

  private async analyzeFormFields(
    parsedPdf: ParsedPDF
  ): Promise<Array<{ name: string; type: string; hasLabel: boolean }>> {
    const formFields: Array<{ name: string; type: string; hasLabel: boolean }> = [];

    if (!parsedPdf.structure.metadata.hasAcroForm) {
      return formFields;
    }

    try {
      const catalog = parsedPdf.pdfLibDoc.context.lookup(
        parsedPdf.pdfLibDoc.context.trailerInfo.Root
      );

      if (catalog instanceof PDFDict) {
        const acroFormRef = catalog.get(PDFName.of('AcroForm'));
        if (acroFormRef) {
          const acroForm = parsedPdf.pdfLibDoc.context.lookup(acroFormRef);
          if (acroForm instanceof PDFDict) {
            const fieldsRef = acroForm.get(PDFName.of('Fields'));
            if (fieldsRef instanceof PDFArray) {
              for (let i = 0; i < fieldsRef.size(); i++) {
                const fieldRef = fieldsRef.get(i);
                const field = parsedPdf.pdfLibDoc.context.lookup(fieldRef);
                if (field instanceof PDFDict) {
                  const name = field.get(PDFName.of('T'));
                  const fieldType = field.get(PDFName.of('FT'));
                  const tooltip = field.get(PDFName.of('TU'));

                  let type = 'unknown';
                  if (fieldType?.toString() === '/Tx') type = 'text';
                  else if (fieldType?.toString() === '/Btn') type = 'button';
                  else if (fieldType?.toString() === '/Ch') type = 'choice';
                  else if (fieldType?.toString() === '/Sig') type = 'signature';

                  formFields.push({
                    name: name instanceof PDFString ? name.decodeText() : `field_${i}`,
                    type,
                    hasLabel: !!tooltip,
                  });
                }
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn('Failed to extract form fields:', err instanceof Error ? err.message : 'Unknown error');
    }

    return formFields;
  }

  private calculateSummary(
    headings: HeadingHierarchy,
    tables: TableInfo[],
    lists: ListInfo[],
    links: LinkInfo[],
    formFields: Array<{ name: string; type: string; hasLabel: boolean }>
  ): DocumentStructure['summary'] {
    let criticalIssues = 0;
    let majorIssues = 0;
    let minorIssues = 0;

    for (const issue of headings.issues) {
      if (issue.severity === 'critical') criticalIssues++;
      else if (issue.severity === 'major') majorIssues++;
      else minorIssues++;
    }

    for (const table of tables) {
      majorIssues += table.issues.length;
    }

    for (const link of links) {
      minorIssues += link.issues.length;
    }

    return {
      totalHeadings: headings.headings.length,
      totalTables: tables.length,
      totalLists: lists.length,
      totalLinks: links.length,
      totalImages: 0,
      totalFormFields: formFields.length,
      criticalIssues,
      majorIssues,
      minorIssues,
    };
  }

  private calculateAccessibilityScore(
    isTaggedPDF: boolean,
    headings: HeadingHierarchy,
    tables: TableInfo[],
    lists: ListInfo[],
    links: LinkInfo[],
    readingOrder: ReadingOrderInfo,
    language: LanguageInfo,
    summary: DocumentStructure['summary'],
    includeReadingOrder: boolean = true
  ): number {
    let score = 100;

    if (!isTaggedPDF) {
      score -= 30;
    }

    if (!language.hasDocumentLanguage) {
      score -= 10;
    }

    if (!headings.hasH1 && headings.headings.length > 0) {
      score -= 10;
    }

    score -= summary.criticalIssues * 15;
    score -= summary.majorIssues * 5;
    score -= summary.minorIssues * 2;

    const inaccessibleTables = tables.filter(t => !t.isAccessible).length;
    score -= inaccessibleTables * 5;

    if (includeReadingOrder) {
      score -= readingOrder.issues.length * 5;

      if (!readingOrder.isLogical) {
        score -= 10;
      }
    }

    const linksWithoutDescriptive = links.filter(l => !l.hasDescriptiveText).length;
    score -= Math.min(linksWithoutDescriptive, 5) * 2;

    return Math.max(0, Math.min(100, score));
  }

  private emptyHeadingHierarchy(): HeadingHierarchy {
    return {
      headings: [],
      hasProperHierarchy: true,
      hasH1: false,
      multipleH1: false,
      skippedLevels: [],
      issues: [],
    };
  }

  async analyzeFromFile(
    filePath: string,
    options: AnalysisOptions = {}
  ): Promise<DocumentStructure> {
    const parsedPdf = await pdfParserService.parse(filePath);
    try {
      return await this.analyzeStructure(parsedPdf, options);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  }

  async getHeadingsOnly(parsedPdf: ParsedPDF): Promise<HeadingHierarchy> {
    const documentText = await textExtractorService.extractText(parsedPdf, {
      groupIntoLines: true,
      groupIntoBlocks: false,
    });
    return this.analyzeHeadings(parsedPdf, documentText, parsedPdf.structure.metadata.isTagged);
  }

  async getTablesOnly(parsedPdf: ParsedPDF): Promise<TableInfo[]> {
    const documentText = await textExtractorService.extractText(parsedPdf, {
      groupIntoLines: true,
      groupIntoBlocks: true,
    });
    return this.analyzeTables(parsedPdf, documentText, parsedPdf.structure.metadata.isTagged);
  }

  async getLinksOnly(parsedPdf: ParsedPDF): Promise<LinkInfo[]> {
    return this.analyzeLinks(parsedPdf);
  }
}

export const structureAnalyzerService = new StructureAnalyzerService();
