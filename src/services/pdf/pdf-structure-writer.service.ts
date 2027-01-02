/**
 * PDF Structure Writer Service
 *
 * Provides MCID-safe mutations of a PDF structure tree using pdf-lib's low-level
 * context API. All public methods operate on an in-memory PDFDocument; the caller
 * is responsible for saving the modified document to a buffer.
 *
 * MCID safety guarantees:
 *   - renameElement: changes only /S — existing MCID bindings unaffected
 *   - rewrapListItems: creates a new L container; LI children (with MCIDs) are reparented
 *   - fixSimpleTableHeaders: renames TD → TH; MCID bindings on cell content unaffected
 *   - generateBookmarksFromHeadings: adds a new /Outlines entry; no MCID interaction
 *
 * PAC 2024 validation checkpoint:
 *   After implementing createElement / renameElement / reparentElement, validate
 *   a test PDF in PAC 2024 before shipping composite operations (Steps 6 & 7).
 */

import {
  PDFDocument,
  PDFName,
  PDFDict,
  PDFArray,
  PDFRef,
  PDFString,
  PDFHexString,
  PDFNumber,
  PDFNull,
  PDFObject,
  PDFRawStream,
  PDFBool,
  type PDFPage,
  decodePDFRawStream,
} from 'pdf-lib';
import { AuditIssue } from '../audit/base-audit.service';
import { logger } from '../../lib/logger';
import { pdfModifierService, isFilenameLikeTitle } from './pdf-modifier.service';
import { imageExtractorService } from './image-extractor.service';
import { buildTableRowContext, collectRows, pickHeaderRowIndex, pickHeaderColumn, logicalWidth, resolveRole, parseTableStructElementId, isRegularGridWithLabelledFirstRow, type StructTableCell, type Ctx as TableRowCtx } from './table-struct-check';
import { NO_DATA_CELLS_ERROR } from './table-header-decline';
import { nestedMcidDeclineError, emptyCellDeclineError, tableRebuildDeclineError, TABLE_REBUILD_DECLINE_KIND, type DeclineKind, type TableManualReview } from './table-nested-mcid-decline';
import { PdfReferenceIndex } from './pdf-reference-index';
import { resolveTableRetagTarget, detectTableRetagPlan, type TableRetagTarget } from './table-prose-list-retag';
import { MAX_PAGES_BEFORE_FIRST_BOOKMARK } from './validators/pdf-bookmark.validator';
import {
  pageContentMcids, orderedPageContentMcids, findBdcTagSpanForMcid, decodePageContent, writePageContent,
  mcidHasImageOrVectorContent, extractMcidText, retagMcidToArtifact, mcidSpanFingerprints, findMcidContentSpan, joinShownText,
  pageHasNamedPropertyListBdc,
  pageContentDecodeIncomplete,
} from './pdf-content-stream-io';
import { mcidOwnContentKinds, formDrawsRaster, type OwnContentKinds, type OwnContentLookup, type OwnContentXObject } from './figure-own-content';
import { looksLikeProductionSlug } from './alt-text-furniture';
import { MarkedContentImbalanceError } from './marked-content-balance';
import { locateMcidBoundingBoxes, locateByteRangeBoundingBox, locateMcidRasterPlacements, locateTaggedPlacements, tokenizeSkippingInlineImageData, type DeviceBoundingBox, type FormXObjectInfo, type TaggedPlacement } from './mcid-bounding-box';
import { findMcidPageMismatches } from './mcid-page-mismatch';
import { findFloatInterruptions } from './reading-order-float';
import { floatInsertionAnchor, staleFloatReason, type FloatInterruptionBatch } from './reading-order-float-batch';
import { declaredPdfUaPart, retargetFootnotesToNote } from './footnote-note-target';
import { findVaryingHeaderFooterCandidates, occurrenceWithinBand, type VaryingHeaderFooterCandidate } from './header-footer-varying-content';
import { normalizeForComparison } from './validators/pdf-header-footer-content.validator';
import { findStructureParentMismatches } from './structure-parent-mismatch';
import { findSpanIllegalNestingViolations } from './span-illegal-nesting';
import { findTablesInParagraphs, type TableInParagraph } from './table-in-paragraph';
import { findHeadingsInParagraphs, type HeadingInParagraph } from './heading-in-paragraph';
import { findDuplicateFigureTiles, type DuplicateFigureTileGroup } from './duplicate-figure-tiles';
import { extractTocRowCandidates, extractTocSpans, trailingLabelInText, type TocRowCandidate } from './toc-entry-extractor';
import { buildContentIdBBoxMap, type ContentIdMaps } from '../zone-extractor/tagged-pdf-extractor';
import { parseIssueElement as parseHeadingStyleMismatchIssueElement } from './heading-style-classifier';
import { buildFormXObjectResolver } from './validators/pdf-figure-structtree.validator';
import {
  tagUntaggedPaintedPaths,
  splitArtifactAroundTaggedContent,
  findOversizedArtifactSpans,
  nestedSpanContent,
  pageFormPaints,
  extractArtifactTextRuns,
  applyArtifactUnwrap,
  findRealTextSegmentsInSpan,
  isPaginationOnlySpan,
  buildArtifactSplitEdits,
  findPlacedPdfSpans,
  buildPlacedPdfRetagEdit,
  buildPlacedPdfArtifactEdit,
  buildComplexArtifactFigureRetagEdit,
  findArtifactWrappedActualTextSiblings,
  findActualTextRunsMissingMcid,
  collectTopLevelMarkedContentSpans,
  type TopLevelMarkedContentSpan,
} from './pdf-artifact-tagger';
import {
  matchCellRanges,
  insertMarkedContentSpans,
  pagePropertyMcids,
  rangeEnclosures,
  type RangeInsertionRequest,
  type InsertedSpan,
  type CellCoverageResult,
} from './table-content-tagger';
import { placedPdfSpanContent } from './placed-pdf-content';
import { paginationShowStarts } from './artifact-pagination';
import type { TableCell, TableInfo } from './structure-analyzer.service';
import { planLayoutTableRows } from './layout-table-rows';
import {
  locateXObjectInvocation, findNearestMcidCandidatesForPosition,
  xObjectInvocationStacks, markedContentStackAt, innermostMcid, markedContentOpenings, effectiveMcid, type OpenMarkedContent,
} from './figure-content-tagger';
import { locateTextRun, locateEnclosingTextObject, computeCtmAt, findPrecedingColor, textShowOpStarts, type TextRunMatch } from './contrast-content-stream';
import { operatorListOf } from './contrast-solid-background';
import { placeholderOfIssue, planPlaceholderSplit, rewriteForPlan, verifyRewrite, prepareStructSplit, nextFreeMcid, type PlaceholderKind } from './invisible-placeholder-artifact';
import { MIN_APPLY_CONFIDENCE, resolveSourceColor } from './pdf-contrast-writer.service';
import { verifyStillNoDetectableInk } from './color-contrast-verification';
import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { baseEncodingTable } from './font-encodings';
import type { ParsedPDF } from './pdf-parser.service';
import { pdfParserService } from './pdf-parser.service';
import { classifyDegenerateRoleMapEntry } from './validators/pdf-rolemap-integrity.validator';
import { applyTableGrid as applyTableGridToDoc } from './tables/table-grid-writer';
import { planSequenceSplit, type GridCell, type ShowPlacement } from './tables/table-grid-split';
import { decodePdfStringLiteralBytes } from './pdf-link-completeness-writer';
import type { TableStructFixOutcome } from './table-struct-check';
import { GENERIC_TITLE_RE } from './validators/pdf-bookmark.validator';
import { parentTreePageArray } from './struct-parent-tree';
import { findHiddenDrawings, matchHiddenDrawing, type HiddenDrawingKey } from './hidden-drawing';
import { contentOrderAnchorForFigure, figureMcidsOnPage, reachableFromStructRoot, type ContentOrderAnchor } from './disconnected-figure-anchor';
import { classifyPathOnlyContentRange, classifyPathOnlyFigure, countPathOnlyKinds as countKinds, readPathOnlyPage, type PathOnlyFigureKind, type PathOnlyPage } from './path-only-figure-classifier';
import {
  findUrlOperatorRun,
  buildLinkCompletenessSplice,
  findUrlSubstringRun,
  buildUrlSubstringSplice,
  findAllTextRuns,
  findEnclosingTagSpan,
  extractDecodedTextInRange,
  type GlyphTextResolver,
  type LinkCompletenessSplice,
  type UrlSubstringSplice,
  type UrlOperatorRun,
} from './pdf-link-completeness-writer';

export { NO_DATA_CELLS_ERROR };

/** Share of another element's image a Figure's box must cover to count as lying over it. */
export const FIGURE_OVER_IMAGE_MIN_SHARE = 0.1;
/** Text runs of other elements that must start inside a Figure's box for it to count as lying over text. */
export const FIGURE_OVER_TEXT_MIN_RUNS = 2;

/**
 * Whether a page renders in the same frame as its unrotated MediaBox from
 * (0,0): no /Rotate, and a CropBox that is the whole MediaBox.
 */
function pageIsPlainViewport(page: PDFPage, width: number, height: number): boolean {
  if (page.getRotation().angle % 360 !== 0) return false;
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
  return near(media.x, 0) && near(media.y, 0) && near(crop.x, 0) && near(crop.y, 0) && near(crop.width, width) && near(crop.height, height);
}

/** What lies under a Figure's box (see PdfStructureWriterService.figureOverlap). */
export interface FigureOverlap {
  /** It lies over another element's content: coversImage, or at least FIGURE_OVER_TEXT_MIN_RUNS text runs. */
  covers: boolean;
  /** It covers at least FIGURE_OVER_IMAGE_MIN_SHARE of another element's image. */
  coversImage: boolean;
  /** Text runs of other elements starting inside the box (inset by FIGURE_OVER_INSET_PT). */
  textRuns: number;
  /** There is such text, and every element owning it has all its text on the page inside the box and none on another page: the Figure's own panel's text. */
  textWhollyInside: boolean;
}
/** How far inside a Figure's box edge another element's text must start, in points. */
export const FIGURE_OVER_INSET_PT = 2;

// ─── Public Types ─────────────────────────────────────────────────────────────

export interface FixResult {
  issueId: string;
  success: boolean;
  /**
   * True for a deliberate no-op (always with success: true): nothing was
   * wrong to fix, so nothing changed. Callers must count it as neither an
   * applied fix nor a failure -- e.g. buildFigureFromImage for an image that
   * is already inside tagged content.
   */
  skipped?: boolean;
  /**
   * True for a deliberate, permanent no-op this fix won't retry on its own
   * (always with success: false): the shape is understood but unsafe to
   * auto-apply (e.g. fixHeadingInParagraph declining to split a /P that
   * carries its own /Alt, /ActualText, or /ID). Distinct from a plain
   * failure (stale state, a malformed tree) that a later round might
   * resolve on its own -- this one needs a human.
   */
  declined?: boolean;
  /** Which deliberate decline this is, when a caller must tell it apart without parsing `error` (TABLE_REBUILD_DECLINE_KIND). */
  declineKind?: DeclineKind;
  before: string;
  after: string;
  error?: string;
  /**
   * Set on a success that still needs a person (QC D-24: a rebuilt table
   * whose cell text was partly not located in the content stream, so those
   * runs stayed with their original element outside the table).
   */
  manualReview?: TableManualReview;
  /**
   * Path-only content this fix marked as an Artifact because the path-only
   * classifier called it decorative, counted by kind (per-job QC count).
   */
  pathOnlyArtifacts?: Partial<Record<PathOnlyFigureKind, number>>;
}

export type { TableManualReview };

/**
 * Prefix on every deliberate decline from the link fixers (fixUriLinkFromFragments,
 * fixLinkAnnotPlacement): the text moved, sits in more than one element, is in
 * Artifact content, or cannot be cut safely. A decline is a correct outcome, not
 * a failure -- the issue stays as guidance -- so the apply loop must not count it
 * toward the circuit breaker or the retry cap. Thrown errors never carry it.
 */
export const LINK_FIX_DECLINED_MARKER = 'Link fix declined, left as guidance';
/** A split applied by splitMultiCellSequences (QC D-24); `restore` undoes it. */
interface SplitSequencesApplied {
  content: string;
  original: string;
  entries: Set<number>;
  newMcidsByEntry: Map<number, number>;
  /** Entries whose sequences kept text no cell range holds (left with the old owner): operator count. */
  leftoverByEntry: Map<number, number>;
  /** Per entry, the cells' unmatched runs whose nearest match lies in that left-over text. */
  leftoverRunsByEntry: Map<number, Array<{ row: number; column: number; sample: string }>>;
  restore: () => void;
}

/**
 * A detected table's extent in native PDF space (bottom-left origin):
 * the box around its cells' source text, from each item's text matrix
 * (transform[4..5]) and width/height. Null when no cell has text.
 */
export function tableLayoutBBox(table: TableInfo): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (const cell of table.cells) {
    for (const it of cell.sourceItems ?? []) {
      const x = it.transform?.[4];
      const y = it.transform?.[5];
      if (typeof x !== 'number' || typeof y !== 'number') continue;
      const w = Math.max(0, it.position?.width ?? 0);
      const h = Math.max(0, it.position?.height || it.font?.size || 0);
      const b: [number, number, number, number] = [x, y, x + w, y + h];
      box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b;
    }
  }
  return box && box.map(v => Math.round(v * 100) / 100) as [number, number, number, number];
}

export const isLinkFixDeclined = (reason: string | undefined): boolean =>
  reason?.startsWith(LINK_FIX_DECLINED_MARKER) ?? false;

// Shared return contract for reattachFigureCaption's two per-neighbor
// attempt helpers (tryAttachCaptionAsGrandparentSibling /
// tryAttachCaptionInsideFigureGroup) -- 'soft-decline' means "this
// candidate's shape just doesn't match this convention, try something
// else", distinct from a definitive 'success'/'hard-decline' once a shape
// match is confirmed (trying a different candidate can't fix a problem
// with the shared /Story object's own state).
type CaptionAttachOutcome =
  | { kind: 'success'; result: Omit<FixResult, 'issueId'> }
  | { kind: 'hard-decline'; result: Omit<FixResult, 'issueId'> }
  | { kind: 'soft-decline'; reason: string };

// Extracts an index-entry nesting level from a RAW (pre-RoleMap) /S value --
// level 1 for IDX1/IDX1F, 2 for IDX2, 3 for IDX3. Same INDEX_PATTERN
// convention as pdf-rolemap-integrity.validator.ts's own
// classifyDegenerateRoleMapEntry, just with the digit captured so
// fixIndexStructure can tell nesting levels apart -- that validator only
// ever needs to know "is this an index-shaped custom tag at all".
//
// `[-_]?` between "IDX" and the digit -- confirmed real on
// X7's own /RoleMap: its real index entries are
// named /IDX-1, /IDX-2, /IDX-3 (374 elements total: 103+198+73), a hyphen
// variant the original digit-immediately-after-IDX pattern (built against
// T1's own un-hyphenated /IDX1 convention)
// never matched -- ROLEMAP-INDEX-FLATTENED correctly DETECTED all 374 as
// degenerate (pdf-rolemap-integrity.validator.ts's own INDEX_PATTERN,
// /^IDX/i, is prefix-only and already tolerant of this), but
// fixIndexStructure found zero contiguous runs to fix, every time, on this
// document. Doesn't match /IDX-ALPHA (this same document's own alphabetical
// section-divider style, 20 elements) -- that's correctly left as a
// non-member, breaking a run exactly the way any other non-IDX sibling
// does, not a numbered level this method's leveled nesting applies to.
const INDEX_LEVEL_PATTERN = /^IDX[-_]?([1-3])/i;

// A footnote struct element's own leading content run qualifies as an
// /Lbl candidate only if it decodes to NOTHING but a bare number plus an
// optional trailing '.' or ')' -- e.g. "3", "3.", "12)" -- see
// fixFootnoteStructure/attemptFootnoteLblSplit. Deliberately strict: any
// extra character (a following space, the start of the body sentence)
// fails the match, which is exactly the desired "bail rather than guess"
// outcome rather than a wrong split.
const FOOTNOTE_LABEL_PATTERN = /^\d+[.)]?$/;

/** Marks an /Outlines tree Ninja generated, so a later round can tell it
 *  from a publisher's own outline (QC Theme C3). A private key, not a
 *  registered developer-prefixed name: PDF readers ignore dictionary keys
 *  they do not know. regenerateGenericBookmarkTitles edits titles in place
 *  and keeps it; generateBookmarksFromHeadings is the only writer that
 *  replaces /Outlines. */
export const NINJA_OUTLINE_MARK = PDFName.of('NinjaGenerated');

/** retagDecorativeFigureAsArtifact's error prefix when the Figure's own
 *  marked content carries text. Callers check it so they don't fall back to
 *  an empty /Alt, which hides the same text just as an Artifact would. */
export const DECORATIVE_FIGURE_HAS_TEXT = 'Figure has text of its own';
export const isDecorativeFigureHasText = (error: string | undefined): boolean =>
  error?.startsWith(DECORATIVE_FIGURE_HAS_TEXT) ?? false;

/** Marks a Figure retagPlacedPdfAsFigure created from a /PlacedPDF span, so
 *  retagDecorativeFigureAsArtifact can tell it apart from an ordinary
 *  image-based Figure and decline to revert it back to /Artifact on a
 *  decorative verdict -- a /PlacedPDF span has no image XObject an AI
 *  decorative check can actually see, so that verdict is judging content the
 *  model never looked at, and reverting would make the span invisible to the
 *  structure tree again exactly the way it was before the fix that exposed
 *  it. A private key, not a registered developer-prefixed name: PDF readers
 *  ignore dictionary keys they do not know. */
export const NINJA_PLACEDPDF_FIGURE_MARK = PDFName.of('NinjaPlacedPdfFigure');

/** Where fixComplexArtifactAsFigure keeps a host Figure's /Alt when a drawing fragment joins it: the /Alt is taken
 *  off so the alt-text audit reports the enlarged Figure as missing its alternate (it is drafted and reviewed again),
 *  and the author's text stays in the file for the reviewer. A private key, as NINJA_PLACEDPDF_FIGURE_MARK. */
export const NINJA_ALT_BEFORE_JOIN = PDFName.of('NinjaAltBeforeJoin');

/** Set by fixComplexArtifactAsFigure on a Figure a drawing fragment joined. The fragment can lie wholly over the
 *  Figure's image, so neither the Figure's box nor its area changes: drafting reads this mark to describe a render of
 *  the whole Figure (figureCropPlan), never its image alone, and sends the Figure to manual review when that render
 *  fails. A private key, as NINJA_PLACEDPDF_FIGURE_MARK. */
export const NINJA_FRAGMENT_JOINED = PDFName.of('NinjaFragmentJoined');

/** Whether a drawing fragment joined this Figure (NINJA_FRAGMENT_JOINED). */
export function figureHasJoinedFragment(figure: PDFDict): boolean {
  const mark = figure.get(NINJA_FRAGMENT_JOINED);
  return mark instanceof PDFBool && mark.asBoolean();
}

/**
 * Whether a host Figure must not take a drawing fragment (fixComplexArtifactAsFigure): it is decorative by the image
 * extractor's own reading of it (an /A attribute, or one in an /A array, with /Placement /Artifact; or an alternate
 * that reads as empty), it has an explicitly empty /Alt, or it has any /ActualText (its replacement text stands for
 * the Figure's whole content and would not cover the fragment; only /Alt is sent back to review on a join). No /Alt
 * at all is a Figure still waiting for its draft: it may take the fragment.
 */
export function hostDeclinesFragmentJoin(figure: PDFDict): boolean {
  const info = imageExtractorService['extractFigureInfo'](figure);
  if (info.isDecorative) return true;
  if (info.altText !== undefined && info.altText.trim() === '') return true;
  // lookup, not get: an indirect empty /Alt is as deliberate as a direct one.
  const alt = figure.lookup(PDFName.of('Alt'));
  if ((alt instanceof PDFString || alt instanceof PDFHexString) && alt.decodeText().trim() === '') return true;
  return figure.get(PDFName.of('ActualText')) !== undefined;
}

/** retagDecorativeFigureAsArtifact's error prefix for the PlacedPDF-origin
 *  decline above. Callers check it the same way as isDecorativeFigureHasText,
 *  so this falls through to the same "leave it tagged, let the alt-text
 *  pipeline judge it" outcome rather than applySuggestion's generic
 *  empty-/Alt fallback for an ordinary decorative-retag failure -- an empty
 *  /Alt marks a Figure decorative just as surely as an /Artifact would, which
 *  is exactly the outcome this fix exists to avoid for this shape. */
export const DECORATIVE_FIGURE_PLACEDPDF_ORIGIN = 'Figure came from a /PlacedPDF span';
export const isDecorativeFigurePlacedPdfOrigin = (error: string | undefined): boolean =>
  error?.startsWith(DECORATIVE_FIGURE_PLACEDPDF_ORIGIN) ?? false;
/** Title of the bookmark that covers front matter before the first heading,
 *  when the document has no real title of its own. */
const FRONT_MATTER_TITLE = 'Front Matter';

export interface HeadingTextSegment {
  parts: string[];
  /** Parallel to parts: true where that part ends a line. */
  eols?: boolean[];
  /** Top of the run's box and its height, when known. */
  top: number | null;
  height: number | null;
}

/**
 * A heading's text from its content runs, in order (QC F-03): a space at
 * each line end, and between runs that sit on different lines, unless the
 * text already has one there or the line ends in a hyphen. Whitespace is
 * collapsed.
 */
export function joinHeadingText(segments: HeadingTextSegment[]): string {
  let out = '';
  let prev: HeadingTextSegment | null = null;
  const addBreak = () => {
    if (out && !/[\s\-\u00ad]$/.test(out)) out += ' ';
  };
  for (const seg of segments) {
    if (prev && prev.top !== null && seg.top !== null) {
      const lineHeight = Math.min(prev.height ?? 0, seg.height ?? 0) || Math.max(prev.height ?? 0, seg.height ?? 0);
      if (lineHeight > 0 && Math.abs(seg.top - prev.top) > lineHeight * 0.5) addBreak();
    }
    seg.parts.forEach((part, i) => {
      out += part;
      if (seg.eols?.[i]) addBreak();
    });
    prev = seg;
  }
  // A soft hyphen only marks where a word may break; it is never shown in a title.
  return out.replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
}

// One raw-tagged IDX1/IDX1F/IDX2/IDX3 struct element within a contiguous
// run -- see fixIndexStructure/findIndexRuns.
interface IndexRunItem {
  ref: PDFRef;
  dict: PDFDict;
  level: number;
  rawTag: string;
}

// One maximal contiguous run of IndexRunItems sharing a common parent --
// see fixIndexStructure/findIndexRuns.
interface IndexRun {
  parentRef: PDFRef;
  parentDict: PDFDict;
  items: IndexRunItem[];
}

// One TOC row's own existing struct element, already resolved (see
// resolveTocRowElements) to a confirmed, unambiguous match for a specific
// TocRowCandidate -- see fixTocStructure/findTocRuns/applyTocRunFix.
// rawTag is captured up front (not re-read at rollback time) since
// different rows on one page routinely carry different raw custom tags
// (e.g. /CFM vs /CCT vs /CBM, all RoleMap-resolving to /P) -- unlike
// IndexRunItem, there's no `level` here: unlike nested /L/LI/LBody, a
// /TOCI has no nesting level of its own to track.
interface TocRunItem {
  ref: PDFRef;
  dict: PDFDict;
  rawTag: string;
}

// One maximal contiguous run of TocRunItems sharing a common parent -- see
// fixTocStructure/findTocRuns.
interface TocRun {
  parentRef: PDFRef;
  parentDict: PDFDict;
  items: TocRunItem[];
}

// One whole-document struct-tree walk's worth of lookups, built once per
// fixTocStructure call and threaded through resolveTocRowElements/
// explainGapWithOtherElements/findParentStructElement/findTocRuns instead of
// each of those re-walking the tree from structRoot on every row/gap-entry --
// see buildTocStructIndex's own doc comment for the real incident (T2's
// apply_fixes event-loop lag, up to 68s on one re-audit and 60s+ repeated in
// apply_fixes) this exists to fix.
interface TocStructIndex {
  // Every indirect struct element in the tree, in traversal (document) order
  // -- mirrors what a single traverseStructTree pass would visit.
  allNodes: Array<{ ref: PDFRef; dict: PDFDict }>;
  // mcid -> every node whose own /K DIRECTLY contains that mcid (same match
  // rule as structElemHasMcid, collected for every mcid in one pass instead
  // of one traverseStructTree call per row per candidate mcid).
  byDirectMcid: Map<number, Array<{ ref: PDFRef; dict: PDFDict }>>;
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * TD cells left after fixSimpleTableHeaders, counted before it changes
 * anything and over BOTH of its steps, with the same cells and the same
 * tests it uses: every TD (with a ref) in row `headerRowIndex` becomes TH,
 * then -- when pickHeaderColumn accepts a label column -- each data row's
 * first cell, if it is a TD at column 0 with a ref. Zero means the fix
 * would make every cell a header: it declines (NO_DATA_CELLS_ERROR).
 */
function tdsLeftAfterRowFix(rows: StructTableCell[][], headerRowIndex: number): number {
  const promoted = new Set<StructTableCell>(rows[headerRowIndex].filter((c) => c.role === 'TD' && c.ref));
  const columnPlan = pickHeaderColumn(rows, headerRowIndex);
  if (columnPlan.headerColumn) {
    for (const row of columnPlan.dataRows) {
      const first = row[0];
      if (first && first.colIndex === 0 && first.ref && first.role === 'TD') promoted.add(first);
    }
  }
  return rows.reduce((n, row) => n + row.filter((c) => c.role === 'TD' && !promoted.has(c)).length, 0);
}

/** One row holding one cell: the whole table in a single TD. */
function isOneCellRows(rows: StructTableCell[][]): boolean {
  return rows.length === 1 && rows[0].length === 1;
}

export class PdfStructureWriterService {

  /**
   * Per-document cache of findHeadingPageMatches' own document-wide heading
   * walk (struct-tree traversal + resolveRealHeadingInfo's pdfjs text
   * resolution for every H1-H9). fixDeadLinkRetarget calls
   * resolveTocRowDestination once per LINK-ANNOTATION-EXTERNAL-FILE-TARGET/
   * LINK-ANNOTATION-NO-TARGET issue -- hundreds of times in one apply batch
   * on a real corpus document -- so recomputing this document-wide walk on
   * every single call (the first version of this cache-free code did) means
   * a 805-page document with a few hundred real headings gets that same
   * pdfjs-backed resolution repeated hundreds of times over, by far the
   * slowest part of this fix. Keyed by the PDFDocument instance itself
   * (WeakMap, so it's naturally released once that document is): safe
   * because resolveTocRowDestination/findHeadingPageMatches never run
   * concurrently with a structural edit that would change this document's
   * OWN headings mid-batch (dead-link retargeting never touches heading
   * text or structure).
   */
  private headingMatchCache = new WeakMap<PDFDocument, Array<{ pageIndex: number; full: string; stripped: string }>>();

  /**
   * Per-document cache of getFileOffsetAnchors' own document-wide scan for
   * each distinct GoToR target file's "anchor" -- the PRINTED page number
   * on that file's own /D=0 row, read directly off that row's own label
   * text (never resolveTocRowDestination's heading/PageLabels heuristic,
   * which answers a different question: "what PHYSICAL page does this
   * printed label correspond to"). Same amortization reason as
   * headingMatchCache above: resolveGoToROffsetDestination needs this for
   * every GoToR issue, and the scan itself walks every Link annotation on
   * every page.
   */
  private fileOffsetAnchorCache = new WeakMap<PDFDocument, Map<string, number>>();

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 1 — Foundation: Structure Tree Access
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Retrieve the /StructTreeRoot PDFDict from the document catalog.
   * Returns null if the document has no structure tree.
   */
  private getStructTreeRoot(doc: PDFDocument): PDFDict | null {
    try {
      const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
      if (!(catalog instanceof PDFDict)) return null;
      const rawRef = catalog.get(PDFName.of('StructTreeRoot'));
      if (!rawRef) return null;
      const obj = doc.context.lookup(rawRef);
      return obj instanceof PDFDict ? obj : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads /StructTreeRoot's own /RoleMap, if any: a dict of custom tag name
   * -> standard tag name (PDF32000-1:2008 §14.7.4.3). Confirmed live on a
   * real T2.pdf incident: its headings are tagged with the
   * publisher's own custom role names (/a, /b, /c, /cn, /ct, /cptitle,
   * /fmbmct -- 290 elements total), mapped to /H1-/H4 via a RoleMap --
   * fixHeadingHierarchy/fixMultipleH1 matched raw /S values only and so saw
   * zero headings, honestly bailing on a document that actually has real,
   * correctly-tagged heading structure under non-standard names. Custom
   * RoleMaps are a routine InDesign/publisher-production pattern, not a
   * one-document quirk, so this generalizes.
   *
   * Small and duplicated locally rather than imported from
   * structure-tree-completeness.ts's own buildRoleMap (which resolves this
   * same RoleMap for a read-only completeness check, not a mutation) --
   * that module's own header already establishes the project's preference
   * for keeping structure-tree-walking helpers isolated per-feature over
   * cross-module coupling.
   */
  /** An element's standard role: its /S, followed through the RoleMap (a few hops at most). */
  private resolvedRole(doc: PDFDocument, ref: PDFRef, roleMap: ReadonlyMap<string, string>): string | null {
    const dict = doc.context.lookup(ref);
    const s = dict instanceof PDFDict ? dict.get(PDFName.of('S')) : undefined;
    if (!(s instanceof PDFName)) return null;
    let role = s.decodeText();
    for (let hop = 0; hop < 8 && roleMap.has(role); hop++) role = roleMap.get(role)!;
    return role;
  }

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
   * a standard type directly (customA -> customB -> H2), and a reader is
   * expected to keep following the chain. A single roleMap.get() lookup (this
   * function's own first version, caught by CodeRabbit review) only resolves
   * one hop, silently failing to recognize a transitively-mapped heading.
   * Tracks visited names to terminate a malformed cyclic mapping (customA ->
   * customB -> customA) rather than looping forever -- returns wherever the
   * cycle was first re-entered rather than crashing or hanging.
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

  /**
   * Pre-order depth-first traversal of the structure tree — i.e. document
   * reading order: visit a node, then walk each of its children (and their
   * full subtrees) before moving on to the next sibling.
   *
   * Was breadth-first (level-by-level) until this was found to be a real bug:
   * every caller below either needs true reading order (fixHeadingHierarchy's
   * "skip a level" detection, generateBookmarksFromHeadings's bookmark
   * ordering, extractFirstH1Text's "first" H1) or is order-agnostic, so
   * nothing depends on the old level-order behavior. BFS interleaves
   * unrelated sections at the same tree depth — e.g. it would visit every
   * chapter's top-level heading across an entire multi-section document
   * before descending into any one chapter's own nested sub-headings —
   * which silently desyncs a "previous heading level" walk like
   * fixHeadingHierarchy's from the structurally-correct sequence the
   * validator that raised the original issue uses to detect it, so a
   * "successful" rename can land on the wrong element relative to reading
   * order and never actually resolve the flagged issue.
   *
   * Calls visitor(node, ref) for every PDFDict encountered.
   * If visitor returns true, traversal stops immediately.
   *
   * Uses an explicit stack rather than recursion: a deeply-nested structure
   * tree (long chains of indirect Sect/Div elements are common in
   * real-world tagged PDFs) could otherwise exhaust the call stack.
   */
  private traverseStructTree(
    doc: PDFDocument,
    root: PDFDict,
    visitor: (node: PDFDict, ref: PDFRef | null) => boolean | void,
  ): void {
    type Entry = { dict: PDFDict; ref: PDFRef | null };
    const stack: Entry[] = [{ dict: root, ref: null }];

    while (stack.length > 0) {
      const { dict: node, ref } = stack.pop()!;
      if (visitor(node, ref) === true) return;

      const kids = node.get(PDFName.of('K'));
      const resolved: Entry[] = [];
      const resolveChild = (raw: PDFObject): void => {
        const obj = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
        if (obj instanceof PDFDict) {
          resolved.push({ dict: obj, ref: raw instanceof PDFRef ? raw : null });
        }
      };
      if (kids instanceof PDFArray) {
        for (const kid of kids.asArray()) {
          resolveChild(kid);
        }
      } else if (kids instanceof PDFRef || kids instanceof PDFDict) {
        resolveChild(kids as PDFObject);
      }
      // Push in reverse so the first child is popped (and visited) first,
      // preserving pre-order (document reading) order.
      for (let i = resolved.length - 1; i >= 0; i--) {
        stack.push(resolved[i]);
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 2 — Foundation: K-Array Helpers
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * True if `k` (a struct element's own /K value) legitimately contains
   * targetRef as a child -- either as a member of an array, or as the
   * sole SCALAR child itself (a single-child struct element legitimately
   * has a bare /K per spec, not wrapped in an array). Shared by
   * insertIntoKidsAfter/insertIntoKidsBefore's own "is this shape even
   * insertable" gate and buildFigureFromImage's own preflight, which must
   * agree exactly with what those two methods will actually accept --
   * previously buildFigureFromImage's preflight required /K to ALREADY be
   * an array, strictly more restrictive than necessary once those two
   * methods learned to promote a matching scalar (see their own doc
   * comments for the real, confirmed-live gap this closes: 6 of
   * T1's own 156 real actualtext-missing-
   * mcid-fix candidates permanently declined on exactly this shape).
   */
  private kContainsChild(k: PDFObject | undefined, targetRef: PDFRef): boolean {
    if (k instanceof PDFArray) {
      return k.asArray().some(item => item instanceof PDFRef && item.objectNumber === targetRef.objectNumber);
    }
    return k instanceof PDFRef && k.objectNumber === targetRef.objectNumber;
  }

  /**
   * Same as kContainsChild, but also resolves an INDIRECT /K (a reference
   * to a registered array, rather than either a bare scalar or an inline
   * array) before checking membership -- the one shape kContainsChild
   * itself can't see, since a ref whose object number differs from
   * targetRef's own just fails its scalar fallback silently. Kept
   * separate from kContainsChild itself (rather than folded in) because
   * that would make an indirect ref matching targetRef's OWN object
   * number ambiguous: is it the array, or the single child? Callers
   * needing the resolved form always know which one they mean.
   */
  private kContainsChildResolved(doc: PDFDocument, k: PDFObject | undefined, targetRef: PDFRef): boolean {
    if (this.kContainsChild(k, targetRef)) return true;
    if (k instanceof PDFRef) {
      const resolved = doc.context.lookup(k);
      if (resolved instanceof PDFArray) {
        return resolved.asArray().some(item => item instanceof PDFRef && item.objectNumber === targetRef.objectNumber);
      }
    }
    return false;
  }

  /** Append childRef to the /K array of the element at parentRef. */
  private appendToKids(doc: PDFDocument, parentRef: PDFRef, childRef: PDFRef): void {
    const parent = doc.context.lookup(parentRef);
    if (!(parent instanceof PDFDict)) return;

    const k = parent.get(PDFName.of('K'));
    if (k instanceof PDFArray) {
      k.push(childRef);
    } else if (k instanceof PDFRef || k instanceof PDFDict || k instanceof PDFNumber) {
      // Existing single child — promote to array
      parent.set(PDFName.of('K'), doc.context.obj([k as PDFObject, childRef]));
    } else {
      parent.set(PDFName.of('K'), doc.context.obj([childRef]));
    }
  }

  /**
   * Insert newRef into parentRef's /K array immediately after afterRef.
   * Unlike appendToKids (which always appends at the very end), this
   * preserves reading-order proximity to a specific existing sibling --
   * needed when a document's whole body sits under one flat root container
   * rather than nested per-page/per-section containers (Slice 2d finding,
   * confirmed live: X2's /Document node has 2000+ direct children
   * spanning the entire book; appendToKids there would place new content
   * at the very end of the WHOLE DOCUMENT's reading order regardless of
   * which page it's actually on). Throws rather than guessing when afterRef
   * isn't found in parentRef's /K at all -- matches this file's established
   * "bail rather than guess" convention.
   *
   * A SCALAR /K equal to afterRef (a single-child struct element,
   * legitimate per spec, not wrapped in an array) is promoted to a real
   * array with newRef appended -- exactly as safe as appendToKids already
   * does for its own "no array yet" case, since afterRef is, by
   * construction, this parent's one and only child. Previously declined
   * outright; real, confirmed-live gap (6 of T1's
   * own 156 real actualtext-missing-mcid-fix candidates, all this exact
   * shape) -- see kContainsChild's own doc comment.
   */
  private insertIntoKidsAfter(doc: PDFDocument, parentRef: PDFRef, afterRef: PDFRef, newRef: PDFRef): void {
    const parent = doc.context.lookup(parentRef);
    if (!(parent instanceof PDFDict)) {
      throw new Error('insertIntoKidsAfter: parent does not resolve to a dictionary');
    }
    const k = parent.get(PDFName.of('K'));
    if (k instanceof PDFRef && k.objectNumber === afterRef.objectNumber) {
      parent.set(PDFName.of('K'), doc.context.obj([afterRef, newRef]));
      return;
    }
    // An indirect /K (a reference to a registered array, rather than an
    // inline array) resolves to the same underlying PDFArray object --
    // mutating it in place via .insert updates what /K already points
    // at, with no need to re-point /K itself.
    const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
    if (!(kResolved instanceof PDFArray)) {
      throw new Error('insertIntoKidsAfter: parent /K is not an array -- cannot position relative to a sibling');
    }
    const arr = kResolved.asArray();
    const idx = arr.findIndex(item => item instanceof PDFRef && item.objectNumber === afterRef.objectNumber);
    if (idx === -1) {
      throw new Error('insertIntoKidsAfter: afterRef not found in parent /K array');
    }
    kResolved.insert(idx + 1, newRef);
  }

  /**
   * Same as insertIntoKidsAfter, anchored on the sibling AFTER which
   * `newRef` should NOT go -- i.e. splices immediately BEFORE `beforeRef`'s
   * own position. Needed (not just insertIntoKidsAfter with a different
   * anchor) when the orphan's confirmed LEFT neighbor isn't its true
   * adjacent sibling in `parentRef`'s own /K array -- e.g. an /Artifact
   * with no own MCID can sit between a real left MCID-neighbor and the
   * gap, so anchoring on the left neighbor alone would insert one slot
   * too early. Anchoring on a confirmed RIGHT neighbor's own position is
   * correct regardless of what sits between it and the left neighbor.
   *
   * Same scalar-/K promotion as insertIntoKidsAfter -- see that method's
   * own doc comment.
   */
  private insertIntoKidsBefore(doc: PDFDocument, parentRef: PDFRef, beforeRef: PDFRef, newRef: PDFRef): void {
    const parent = doc.context.lookup(parentRef);
    if (!(parent instanceof PDFDict)) {
      throw new Error('insertIntoKidsBefore: parent does not resolve to a dictionary');
    }
    const k = parent.get(PDFName.of('K'));
    if (k instanceof PDFRef && k.objectNumber === beforeRef.objectNumber) {
      parent.set(PDFName.of('K'), doc.context.obj([newRef, beforeRef]));
      return;
    }
    // See insertIntoKidsAfter's own comment on resolving an indirect /K.
    const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
    if (!(kResolved instanceof PDFArray)) {
      throw new Error('insertIntoKidsBefore: parent /K is not an array -- cannot position relative to a sibling');
    }
    const arr = kResolved.asArray();
    const idx = arr.findIndex(item => item instanceof PDFRef && item.objectNumber === beforeRef.objectNumber);
    if (idx === -1) {
      throw new Error('insertIntoKidsBefore: beforeRef not found in parent /K array');
    }
    kResolved.insert(idx, newRef);
  }

  /** Remove targetRef from the /K array of the element at parentRef. */
  private removeFromKids(doc: PDFDocument, parentRef: PDFRef, targetRef: PDFRef): void {
    const parent = doc.context.lookup(parentRef);
    if (!(parent instanceof PDFDict)) return;

    const k = parent.get(PDFName.of('K'));
    if (!(k instanceof PDFArray)) return;

    const filtered = k.asArray().filter(item => {
      if (item instanceof PDFRef) {
        return item.objectNumber !== targetRef.objectNumber;
      }
      return true;
    });
    parent.set(PDFName.of('K'), doc.context.obj(filtered));
  }

  /** Find the first direct child of parent with the given tag type. */
  private findFirstChild(
    doc: PDFDocument,
    parent: PDFDict,
    tagType: string,
  ): { dict: PDFDict; ref: PDFRef } | null {
    const k = parent.get(PDFName.of('K'));
    const check = (raw: PDFObject): { dict: PDFDict; ref: PDFRef } | null => {
      if (!(raw instanceof PDFRef)) return null;
      const obj = doc.context.lookup(raw);
      if (!(obj instanceof PDFDict)) return null;
      const s = obj.get(PDFName.of('S'));
      if (s && s.toString().replace(/^\//, '') === tagType) return { dict: obj, ref: raw };
      return null;
    };
    if (k instanceof PDFArray) {
      for (const item of k.asArray()) {
        const found = check(item);
        if (found) return found;
      }
    } else if (k) {
      return check(k as PDFObject);
    }
    return null;
  }

  /**
   * The direct child at K-array position 0, regardless of its tag type --
   * unlike findFirstChild(parent, tagType), which searches by TYPE and can
   * return a LATER child (e.g. the second cell in a [TH, TD] row) if it
   * happens to be the first one matching that type. Needed wherever
   * POSITION itself is the signal (e.g. fixSimpleTableColumnHeaders: "is
   * THIS row's first cell a TD that needs promoting"), not "does a TD
   * exist somewhere in this row".
   */
  private firstKidOfAnyType(
    doc: PDFDocument,
    parent: PDFDict,
  ): { dict: PDFDict; ref: PDFRef } | null {
    const k = parent.get(PDFName.of('K'));
    const first = k instanceof PDFArray ? k.get(0) : k;
    if (!(first instanceof PDFRef)) return null;
    const obj = doc.context.lookup(first);
    return obj instanceof PDFDict ? { dict: obj, ref: first } : null;
  }

  /**
   * Every real TR under a table, in true document order -- a single
   * traversal of the table's own `/K` array, recursing into THead/TBody/
   * TFoot children exactly where they appear rather than grouping all rows
   * of one wrapper type before another. CodeRabbit finding on PR #560,
   * confirmed real: the first version concatenated
   * `[...direct TRs, ...all TBody rows, ...all THead rows, ...all TFoot
   * rows]` -- for the common `Table -> [THead, TBody]` shape this put every
   * body row BEFORE the real header rows in the search order, so
   * fixSimpleTableHeaders' mode-based row-skip could promote a body row
   * instead of the genuine header sitting inside THead.
   */
  private collectAllRows(doc: PDFDocument, table: PDFDict): Array<{ dict: PDFDict; ref: PDFRef }> {
    const rows: Array<{ dict: PDFDict; ref: PDFRef }> = [];
    const k = table.get(PDFName.of('K'));
    const children = k instanceof PDFArray ? k.asArray() : k ? [k as PDFObject] : [];
    for (const child of children) {
      if (!(child instanceof PDFRef)) continue;
      const resolved = doc.context.lookup(child);
      if (!(resolved instanceof PDFDict)) continue;
      const tag = resolved.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (tag === 'TR') {
        rows.push({ dict: resolved, ref: child });
      } else if (tag === 'THead' || tag === 'TBody' || tag === 'TFoot') {
        rows.push(...this.findAllChildren(doc, resolved, 'TR'));
      }
    }
    return rows;
  }

  /**
   * Read-only core of fixSimpleTableHeaders' own row-finding logic: which
   * of the first `maxLeadingRowsToSkip` TR rows has the table's full
   * span-adjusted (ColSpan-aware) width? Reuses table-struct-check.ts's
   * own row-collection and picking logic (collectRows/pickHeaderRowIndex)
   * instead of a second, independent implementation -- a raw per-row
   * cell-count MODE (the previous approach here) picks the WRONG row
   * whenever an earlier row holds RowSpan cells a later row doesn't
   * repeat (real repro: a table where row 0 has 5 real cells, 2 of them
   * RowSpan=4, and every body row has only 3 -- the mode is 3, matching a
   * body row, not row 0). Extracted so both the writer (mutation) and
   * canFixSimpleTableHeaders (suggestion-time eligibility probe,
   * read-only) ask the SAME question against the SAME struct-tree data.
   * Never throws.
   */
  private detectTableHeaderRow(
    doc: PDFDocument,
    table: PDFDict,
    rowCtx: TableRowCtx,
    maxLeadingRowsToSkip = 4,
  ):
    | { ok: true; headerRowIndex: number; rows: StructTableCell[][]; width: number }
    | { ok: false; reason: 'no-rows' | 'no-regular-row'; rows: StructTableCell[][] } {
    const pageRef = this.resolveElementPageRef(doc, table);
    const page = pageRef ? rowCtx.pageByRef.get(pageRef.toString()) ?? null : null;
    const rows = collectRows(rowCtx, table, page);
    if (rows.length === 0 || rows.every(r => r.length === 0)) {
      return { ok: false, reason: 'no-rows', rows };
    }

    const headerRowIndex = pickHeaderRowIndex(rows, maxLeadingRowsToSkip);
    if (headerRowIndex === null) {
      return { ok: false, reason: 'no-regular-row', rows };
    }
    return { ok: true, headerRowIndex, rows, width: logicalWidth(rows[headerRowIndex]) };
  }

  /**
   * Suggestion-time eligibility probe, mirroring fixSimpleTableHeaders'
   * apply-time logic exactly (same detectTableHeaderRow call) instead of
   * ai-analysis.service.ts's own findRegularHeaderRowIndex, which judges
   * eligibility from TableInfo's pdfjs/layout-derived cell counts -- a
   * DIFFERENT data source than the real struct tree this writer actually
   * mutates, and one that can disagree with it (this codebase's own
   * pre-existing, documented architectural gap, issue #561).
   *
   * Real incident, T5.pdf (2026-09-25): 2 of 3 real
   * MATTERHORN-15-002 tables (12x5 and 53x3) were routed to AI-guidance-only
   * because findRegularHeaderRowIndex said "not eligible", even though this
   * exact struct-tree check finds a clean, regular header row and the
   * writer, when called directly, successfully fixes both -- confirmed via
   * a genuine re-audit round trip. Callers should treat EITHER signal
   * (the cheap layout-based check OR this one) as sufficient, since this
   * probe requires loading the real doc and locating the target table
   * (findTargetTable's own page/element-id matching), work the cheap check
   * skips entirely when it already agrees.
   *
   * `maxColumns` enforces the SAME simple-table size boundary the caller
   * already applies against TableInfo.columnCount, but re-checked against
   * the struct tree's OWN span-adjusted header-row width -- CodeRabbit
   * finding on this same PR, confirmed real: layout extraction
   * undercounting a wide table (e.g. TableInfo says 5 columns when the
   * struct tree's real header row is 8 wide) would otherwise let this
   * probe wrongly approve a table above the intended complexity ceiling,
   * since detectTableHeaderRow alone only asks "is there a regular row",
   * never "how wide is it".
   *
   * Never mutates the document. Returns false for anything
   * fixSimpleTableHeaders would itself refuse to guess on (no structure
   * tree, no matching table, no regular row shape) -- exactly the same
   * refusals, since it calls the identical detection core.
   */
  canFixSimpleTableHeaders(doc: PDFDocument, elementId: string | undefined, maxColumns: number): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;
    const target = this.findTargetTable(doc, structRoot, elementId);
    if (!target) return false;
    const detection = this.detectTableHeaderRow(doc, target.dict, buildTableRowContext(doc));
    return detection.ok && detection.width <= maxColumns && tdsLeftAfterRowFix(detection.rows, detection.headerRowIndex) > 0;
  }

  /**
   * True when the tagged table has no TH and is a regular grid (same cells
   * in every row, no spans) with a labelled first row: fixSimpleTableHeaders
   * then promotes row 0, since in a regular grid row 0 is the first
   * full-width row it picks. No column limit: a regular grid is not the
   * case the simple-table limit guards against. Read-only.
   */
  regularGridFirstRowFixable(doc: PDFDocument, elementId: string | undefined): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;
    const target = this.findTargetTable(doc, structRoot, elementId);
    if (!target) return false;
    const detection = this.detectTableHeaderRow(doc, target.dict, buildTableRowContext(doc));
    return detection.ok
      && detection.headerRowIndex === 0
      && isRegularGridWithLabelledFirstRow(doc, detection.rows)
      && tdsLeftAfterRowFix(detection.rows, 0) > 0;
  }

  /**
   * True when the header-row fix ('row') or the header-column fix ('column')
   * would leave the table with no TD cell -- the fixers decline it
   * (NO_DATA_CELLS_ERROR). Read-only.
   */
  headerFixLeavesNoDataCells(doc: PDFDocument, elementId: string | undefined, axis: 'row' | 'column'): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;
    const target = this.findTargetTable(doc, structRoot, elementId);
    if (!target) return false;
    if (axis === 'column') return this.columnFixLeavesNoDataCells(doc, target.dict);
    const detection = this.detectTableHeaderRow(doc, target.dict, buildTableRowContext(doc));
    return detection.ok && tdsLeftAfterRowFix(detection.rows, detection.headerRowIndex) === 0;
  }

  /**
   * True when the table element is tagged as ONE cell holding the whole
   * table (one TR, one TD) -- the shape the struct tree builder writes for
   * every detected table zone before its grid is known. There is no header
   * row or column to promote in it: promoting that cell would make the whole
   * table one header. The header fixers below decline it.
   */
  isOneCellTable(doc: PDFDocument, elementId: string | undefined): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;
    const target = this.findTargetTable(doc, structRoot, elementId);
    if (!target) return false;
    return isOneCellRows(this.detectTableHeaderRow(doc, target.dict, buildTableRowContext(doc)).rows);
  }

  /**
   * True when fixSimpleTableColumnHeaders would leave the table with no TD.
   * Counted before it changes anything, over the SAME rows and the same
   * first-cell test it uses (collectAllRows; a row's K[0] is promoted only
   * when its raw tag is TD), so the guard and the fixer can never disagree:
   * every TH/TD cell (RoleMap-resolved) that is a TD and is not the cell
   * the fixer promotes stays a data cell. A table with no cells at all is
   * left to the fixer's own errors.
   */
  private columnFixLeavesNoDataCells(doc: PDFDocument, table: PDFDict): boolean {
    const ctx = buildTableRowContext(doc);
    let cells = 0;
    let tdsLeft = 0;
    for (const row of this.collectAllRows(doc, table)) {
      const first = this.firstKidOfAnyType(doc, row.dict);
      const promotedRef = first && first.dict.get(PDFName.of('S'))?.toString() === '/TD' ? first.ref.toString() : null;
      const k = row.dict.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : k ? [k] : [];
      for (const kid of kids) {
        const cell = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
        if (!(cell instanceof PDFDict)) continue;
        const raw = cell.get(PDFName.of('S'));
        if (!(raw instanceof PDFName)) continue;
        const cellRole = resolveRole(ctx, raw.toString().replace(/^\//, ''));
        if (cellRole !== 'TD' && cellRole !== 'TH') continue;
        cells++;
        if (cellRole === 'TD' && !(kid instanceof PDFRef && kid.toString() === promotedRef)) tdsLeft++;
      }
    }
    return cells > 0 && tdsLeft === 0;
  }

  /** Find all direct children of parent with the given tag type. */
  private findAllChildren(
    doc: PDFDocument,
    parent: PDFDict,
    tagType: string,
  ): Array<{ dict: PDFDict; ref: PDFRef }> {
    const results: Array<{ dict: PDFDict; ref: PDFRef }> = [];
    const k = parent.get(PDFName.of('K'));
    const collect = (raw: PDFObject) => {
      if (!(raw instanceof PDFRef)) return;
      const obj = doc.context.lookup(raw);
      if (!(obj instanceof PDFDict)) return;
      const s = obj.get(PDFName.of('S'));
      if (s && s.toString().replace(/^\//, '') === tagType) results.push({ dict: obj, ref: raw });
    };
    if (k instanceof PDFArray) {
      k.asArray().forEach(collect);
    } else if (k) {
      collect(k as PDFObject);
    }
    return results;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 3 — Foundation: Public Mutation Operations
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Create a new structure element and append it to the parent's K array.
   * Returns a PDFRef to the newly created element.
   */
  createElement(
    doc: PDFDocument,
    tagType: string,
    parentRef: PDFRef,
    pageRef?: PDFRef,
  ): PDFRef {
    const entries: Record<string, PDFObject> = {
      Type: PDFName.of('StructElem'),
      S: PDFName.of(tagType),
      P: parentRef,
    };
    if (pageRef) entries['Pg'] = pageRef;

    const elemObj = doc.context.obj(entries);
    const elemRef = doc.context.register(elemObj as PDFDict);
    this.appendToKids(doc, parentRef, elemRef);
    return elemRef;
  }

  /**
   * Change the /S (tag type) of an existing element.
   * MCID bindings on children are untouched — safe for heading / table header fixes.
   */
  renameElement(doc: PDFDocument, elementRef: PDFRef, newTagType: string): void {
    const elem = doc.context.lookup(elementRef);
    if (elem instanceof PDFDict) {
      elem.set(PDFName.of('S'), PDFName.of(newTagType));
    }
  }

  /**
   * Move element from its current parent to newParent.
   * Updates /P on the element and fixes both K arrays.
   */
  reparentElement(doc: PDFDocument, elementRef: PDFRef, newParentRef: PDFRef): void {
    const elem = doc.context.lookup(elementRef);
    if (!(elem instanceof PDFDict)) return;

    const oldParentRaw = elem.get(PDFName.of('P'));
    if (oldParentRaw instanceof PDFRef) {
      this.removeFromKids(doc, oldParentRaw, elementRef);
    }
    elem.set(PDFName.of('P'), newParentRef);
    this.appendToKids(doc, newParentRef, elementRef);
  }

  /**
   * Moves all of `sourceRef`'s content to the front of `targetRef`'s /K, then
   * removes the source element: a chapter-number label joining its title's
   * heading. Both must be on `pageNumber`. Each moved MCID's /ParentTree slot
   * is pointed at the target, and moved child elements get the target as /P.
   * Returns false, changing nothing, when either element or the page's
   * /ParentTree array can't be resolved, or the source holds an MCID on
   * another page.
   */
  mergeElementInto(doc: PDFDocument, sourceRef: PDFRef, targetRef: PDFRef, pageNumber: number): boolean {
    const source = doc.context.lookup(sourceRef);
    const target = doc.context.lookup(targetRef);
    if (!(source instanceof PDFDict) || !(target instanceof PDFDict) || sourceRef === targetRef) return false;
    let pageRef: PDFRef;
    try { pageRef = doc.getPage(pageNumber - 1).ref; } catch { return false; }

    const asArray = (raw: PDFObject | undefined): PDFObject[] => {
      if (raw === undefined) return [];
      const r = raw instanceof PDFRef && !(doc.context.lookup(raw) instanceof PDFDict) ? doc.context.lookup(raw) : raw;
      return r instanceof PDFArray ? r.asArray() : r ? [r] : [];
    };
    const samePageRef = (raw: PDFObject | undefined): boolean => raw instanceof PDFRef && raw.objectNumber === pageRef.objectNumber;
    const sourcePgOk = !source.get(PDFName.of('Pg')) || samePageRef(source.get(PDFName.of('Pg')));
    const targetPgOk = samePageRef(target.get(PDFName.of('Pg')));

    // What moves, and which MCIDs on this page it carries.
    const moved: PDFObject[] = [];
    const mcids: number[] = [];
    const children: PDFDict[] = [];
    for (const item of asArray(source.get(PDFName.of('K')))) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (resolved instanceof PDFNumber) {
        if (!sourcePgOk) return false;
        mcids.push(resolved.asNumber());
        // A bare MCID takes its page from the element's /Pg; the target's may differ.
        moved.push(targetPgOk ? resolved : doc.context.obj({ Type: 'MCR', Pg: pageRef, MCID: resolved.asNumber() }));
      } else if (resolved instanceof PDFDict && resolved.get(PDFName.of('MCID')) instanceof PDFNumber) {
        const pg = resolved.get(PDFName.of('Pg'));
        if (pg ? !samePageRef(pg) : !sourcePgOk) return false;
        mcids.push((resolved.get(PDFName.of('MCID')) as PDFNumber).asNumber());
        moved.push(pg ? item : doc.context.obj({ Type: 'MCR', Pg: pageRef, MCID: resolved.get(PDFName.of('MCID')) as PDFNumber }));
      } else if (resolved instanceof PDFDict) {
        children.push(resolved);
        moved.push(item);
      } else {
        moved.push(item);
      }
    }

    // The page's /ParentTree array, before anything changes.
    const page = doc.getPage(pageNumber - 1);
    const spRaw = page.node.get(PDFName.of('StructParents'));
    const sp = spRaw instanceof PDFRef ? doc.context.lookup(spRaw) : spRaw;
    let slots: PDFArray | null = null;
    if (mcids.length > 0) {
      if (!(sp instanceof PDFNumber)) return false;
      const ptRaw = this.getStructTreeRoot(doc)?.get(PDFName.of('ParentTree'));
      const pt = ptRaw instanceof PDFRef ? doc.context.lookup(ptRaw) : ptRaw;
      if (!(pt instanceof PDFDict)) return false;
      try {
        const leaf = this.findParentTreeLeafNums(doc, pt, sp.asNumber());
        const raw = leaf.asArray();
        for (let i = 0; i < raw.length; i += 2) {
          const k = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
          if (k instanceof PDFNumber && k.asNumber() === sp.asNumber()) {
            const v = raw[i + 1] instanceof PDFRef ? doc.context.lookup(raw[i + 1] as PDFRef) : raw[i + 1];
            if (v instanceof PDFArray) slots = v;
            break;
          }
        }
      } catch {
        return false;
      }
      if (!slots || mcids.some((m) => m >= slots!.size())) return false;
    }

    // Commit.
    for (const m of mcids) slots!.set(m, targetRef);
    for (const c of children) c.set(PDFName.of('P'), targetRef);
    const targetKids = asArray(target.get(PDFName.of('K')));
    target.set(PDFName.of('K'), doc.context.obj([...moved, ...targetKids]));
    const parentRaw = source.get(PDFName.of('P'));
    if (parentRaw instanceof PDFRef) this.removeFromKids(doc, parentRaw, sourceRef);
    source.delete(PDFName.of('K'));
    source.delete(PDFName.of('P'));
    return true;
  }

  /**
   * Detach an element from its parent and clear its K array.
   * Descendants remain in the PDF context but are unreachable.
   */
  deleteElement(doc: PDFDocument, elementRef: PDFRef): void {
    const elem = doc.context.lookup(elementRef);
    if (!(elem instanceof PDFDict)) return;

    const parentRaw = elem.get(PDFName.of('P'));
    if (parentRaw instanceof PDFRef) {
      this.removeFromKids(doc, parentRaw, elementRef);
    }
    elem.delete(PDFName.of('K'));
    elem.delete(PDFName.of('P'));
  }

  /**
   * Clears each DIRECT child's own /P before a caller drops its /K array
   * (e.g. retagging a decorative Table to /Artifact, where any former
   * TR/TD children no longer make sense under the new role). Without this,
   * a child's /P keeps pointing at an object that still exists but is no
   * longer a structure element at all -- not a dangling reference in the
   * sense STRUCTURE-DANGLING-REFERENCE checks for (the ref still resolves),
   * but the same orphaning shape identified during this incident's own
   * broader code survey, and a real inconsistency a careful conformance
   * checker could reasonably still flag. Only goes one level deep -- a
   * grandchild (e.g. a TD under a TR) is left alone, since its own /P
   * still correctly points at the still-existing TR, which is now simply
   * unreachable from the root rather than invalid (the same accepted
   * "orphaned, not dangling" semantics deleteElement's own doc comment
   * already documents).
   */
  private detachDirectChildrenParentPointers(doc: PDFDocument, kRaw: PDFObject | undefined): void {
    if (kRaw === undefined) return;
    const context = doc.context;
    const resolved = kRaw instanceof PDFRef ? context.lookup(kRaw) : kRaw;
    const entries = resolved instanceof PDFArray
      ? Array.from({ length: resolved.size() }, (_, i) => resolved.get(i))
      : [kRaw];
    for (const entry of entries) {
      if (!(entry instanceof PDFRef)) continue; // bare MCID integers have no /P to clear
      const child = context.lookup(entry);
      if (child instanceof PDFDict) child.delete(PDFName.of('P'));
    }
  }

  /**
   * Recursively walks every descendant of kRaw, all the way down -- not
   * just the direct children detachDirectChildrenParentPointers already
   * covers one level deep -- and for each one, either REHOMES it (if it
   * directly owns real, painted content: a bare MCID or MCR dict in its
   * own /K) or NEUTERS it (clears /P and /S, same as before, if it's a
   * pure structural container with no content of its own once its own
   * children have been handled). Needed specifically for
   * buildTableFromLayout's own deletion of the trivial box it replaces:
   * unlike markTableAsArtifact's outwardly-identical deletion (which first
   * declines outright via tableSubtreeHasRealContent whenever any
   * descendant carries a real MCID, so it only ever has to clean up an
   * always-empty, content-free subtree -- see that method's own doc
   * comment), buildTableFromLayout can't decline the same way: the whole
   * point of the fix is to replace a box that's spuriously paired with
   * genuinely tabular LAYOUT content, and a real, live case (job
   * 3xmmA5hVcFNlUYpEFTTdg, 2026-11-18) confirmed the trivial box being
   * replaced can itself carry a real MCID on its own leftover TD.
   *
   * NEUTERING alone (this method's first version) stops
   * pdf-table-cell-tree.validator.ts's two disconnected-row/cell passes
   * (one walks /ParentTree directly by MCID, the other enumerates every
   * indirect /StructElem with /S TR, neither looks at /P or top-down
   * reachability) from re-flagging the leftover TR/TD as a fresh
   * regression -- but it does so by stripping /S from a node that still
   * owns a real MCID /ParentTree still points at, leaving that specific
   * piece of real content with NO owning struct element at all. Confirmed
   * live on job oxs0RDh-mI5XfubDGuqpW (the X13 re-run after this
   * method's first version shipped): 97 citation/cross-reference-link
   * fixes declined with "Enclosing struct element is no longer reachable
   * from the structure tree root after splicing" -- every one of them
   * resolved to exactly this shape, a /ParentTree entry pointing at a
   * node this method had stripped to bare {Type, Pg, K} with no /S.
   *
   * REHOMING fixes that: retag the content-owning node to /P (the generic
   * fallback this codebase uses elsewhere for real content with no
   * stronger semantic signal) and splice it in as a plain sibling right
   * after wherever this subtree's caller last placed something (initially
   * the new Table buildTableFromLayout just inserted, then each
   * successively rehomed leaf) -- keeps it in roughly its original
   * reading-order position and, critically, genuinely reachable again, so
   * /ParentTree's existing entry for its MCID keeps pointing at something
   * real. A node with BOTH nested struct-element children AND its own
   * direct content has its /K rewritten to just the content entries
   * before being rehomed -- the struct-element children were already
   * independently recursed into and rehomed/neutered on their own, so
   * leaving their refs behind here would make them reachable through TWO
   * parents at once.
   *
   * Known boundary: only rehomes content found via a descendant's own
   * /K, not a bare MCID sitting directly in the TOP-level kRaw passed by
   * the caller (i.e. the deleted element itself directly owning content,
   * with no intervening TR/TD) -- no live case has shown that shape, and
   * handling it would mean the caller deciding NOT to delete the element
   * at all. Confirmed live on job 3xmmA5hVcFNlUYpEFTTdg: 139 leftover
   * TR/TD pairs, each with a real MCID, were the root cause of that job's
   * Auto Mode run oscillating for 10 rounds without net progress -- the
   * row/cell-reconnect fixer kept reattaching these zombies, re-triggering
   * MATTERHORN-15-001 on the same tables, which buildTableFromLayout then
   * deleted again, leaving a smaller zombie behind, round after round,
   * instead of ever converging.
   */
  private detachDescendantsRecursively(
    doc: PDFDocument,
    kRaw: PDFObject | undefined,
    rehome: { parentRef: PDFRef; afterRef: PDFRef },
    seen = new Set<string>(),
  ): void {
    if (kRaw === undefined) return;
    const context = doc.context;
    const resolved = kRaw instanceof PDFRef ? context.lookup(kRaw) : kRaw;
    const entries = resolved instanceof PDFArray
      ? Array.from({ length: resolved.size() }, (_, i) => resolved.get(i))
      : [kRaw];
    for (const entry of entries) {
      if (!(entry instanceof PDFRef)) continue; // bare MCID integers have no further structure to clean up
      const key = entry.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      const child = context.lookup(entry);
      if (!(child instanceof PDFDict)) continue;

      const childKRaw = child.get(PDFName.of('K'));
      const childEntries = childKRaw instanceof PDFArray
        ? Array.from({ length: childKRaw.size() }, (_, i) => childKRaw.get(i))
        : childKRaw !== undefined ? [childKRaw] : [];

      const contentEntries: PDFObject[] = [];
      const nestedStructRefs: PDFRef[] = [];
      for (const ce of childEntries) {
        const resolvedCe = ce instanceof PDFRef ? context.lookup(ce) : ce;
        if (resolvedCe instanceof PDFNumber) {
          contentEntries.push(ce);
        } else if (resolvedCe instanceof PDFDict && resolvedCe.get(PDFName.of('MCID')) !== undefined) {
          contentEntries.push(ce); // MCR (Marked Content Reference) dict -- also real content
        } else if (ce instanceof PDFRef && resolvedCe instanceof PDFDict) {
          nestedStructRefs.push(ce);
        }
      }

      // Recurse into nested struct-element children first -- each is
      // independently rehomed or neutered before this node's own fate is
      // decided, so a node with mixed content+children never leaves a
      // stale ref to an already-rehomed child in its own /K below.
      for (const nestedRef of nestedStructRefs) {
        this.detachDescendantsRecursively(doc, nestedRef, rehome, seen);
      }

      if (contentEntries.length > 0) {
        // Its bare MCIDs name content on the element's page, which it may
        // only inherit from the table being retired: write that page on the
        // element itself before it moves (QC D-24 review).
        if (!(child.get(PDFName.of('Pg')) instanceof PDFRef)) {
          const page = this.effectivePage(doc, child);
          if (page) child.set(PDFName.of('Pg'), page);
        }
        child.set(PDFName.of('K'), contentEntries.length === 1 ? contentEntries[0] : doc.context.obj(contentEntries));
        this.renameElement(doc, entry, 'P');
        this.insertIntoKidsAfter(doc, rehome.parentRef, rehome.afterRef, entry);
        child.set(PDFName.of('P'), rehome.parentRef);
        rehome.afterRef = entry;
      } else {
        child.delete(PDFName.of('P'));
        child.delete(PDFName.of('S'));
      }
    }
  }

  /**
   * True if ANY descendant of `node` carries a real MCID (a bare integer,
   * an MCR dict's /MCID, or any entry inside a /K array holding either) --
   * i.e. genuine painted content exists somewhere under this subtree, not
   * just an empty structural shell. Used by markTableAsArtifact to verify
   * its own documented safety assumption (every confirmed-decorative target
   * has a /K-less TD) before trusting it -- see that method's own doc
   * comment for the real incident this guards against.
   */
  private tableSubtreeHasRealContent(doc: PDFDocument, node: PDFDict, seen = new Set<string>()): boolean {
    const kRaw = node.get(PDFName.of('K'));
    const k = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    if (k === undefined) return false;
    if (k instanceof PDFNumber) return true;
    const entries = k instanceof PDFArray ? Array.from({ length: k.size() }, (_, i) => k.get(i)) : [k];
    for (const entry of entries) {
      const resolved = entry instanceof PDFRef ? doc.context.lookup(entry) : entry;
      if (resolved instanceof PDFNumber) return true;
      if (resolved instanceof PDFDict) {
        if (resolved.get(PDFName.of('MCID')) !== undefined) return true;
        if (entry instanceof PDFRef) {
          const key = entry.toString();
          if (seen.has(key)) continue;
          seen.add(key);
        }
        if (this.tableSubtreeHasRealContent(doc, resolved, seen)) return true;
      }
    }
    return false;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 4 — Scope Attribute (Required for TH elements)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Write /Scope to the element's /A (attributes) array.
   *
   * The scope lives in a Table-owner attribute object:
   *   { /O: /Table, /Scope: /Column | /Row | /Both }
   *
   * Per Matterhorn Protocol 15-003: TH elements MUST have a /Scope attribute
   * (mismapped as "07-002" — the real 07-002 is an unrelated ViewerPreferences/
   * DisplayDocTitle condition — in this comment and three others in this file
   * until corrected alongside pdf-table-header-scope.validator.ts, which
   * closes the standalone detection gap for an already-tagged TH with no
   * /Scope at all).
   * PAC 2024 validates this independently of the TH tag rename.
   */
  writeScopeAttribute(
    doc: PDFDocument,
    elementRef: PDFRef,
    scope: 'Column' | 'Row' | 'Both',
  ): void {
    const elem = doc.context.lookup(elementRef);
    if (!(elem instanceof PDFDict)) return;

    const aRaw = elem.get(PDFName.of('A'));

    if (!aRaw) {
      // No /A yet — create a new Table attribute dict and wrap in array
      const attrRef = this.makeTableAttrDict(doc, scope);
      elem.set(PDFName.of('A'), doc.context.obj([attrRef]));
      return;
    }

    // /A exists — find or replace the Table-owner dict
    if (aRaw instanceof PDFArray) {
      let replaced = false;
      for (const item of aRaw.asArray()) {
        const obj = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (obj instanceof PDFDict && obj.get(PDFName.of('O'))?.toString() === '/Table') {
          obj.set(PDFName.of('Scope'), PDFName.of(scope));
          replaced = true;
          break;
        }
      }
      if (!replaced) {
        aRaw.push(this.makeTableAttrDict(doc, scope));
      }
      return;
    }

    if (aRaw instanceof PDFRef) {
      const aObj = doc.context.lookup(aRaw);
      if (aObj instanceof PDFDict && aObj.get(PDFName.of('O'))?.toString() === '/Table') {
        aObj.set(PDFName.of('Scope'), PDFName.of(scope));
        return;
      }
      // Existing /A ref is a different owner — wrap with the Table attr
      elem.set(PDFName.of('A'), doc.context.obj([aRaw, this.makeTableAttrDict(doc, scope)]));
      return;
    }

    // Fallback: replace /A with a new array
    elem.set(PDFName.of('A'), doc.context.obj([this.makeTableAttrDict(doc, scope)]));
  }

  private makeTableAttrDict(doc: PDFDocument, scope: 'Column' | 'Row' | 'Both'): PDFRef {
    const dict = doc.context.obj({ O: PDFName.of('Table'), Scope: PDFName.of(scope) });
    return doc.context.register(dict as PDFDict);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 5 — Composite: Heading Hierarchy Fix
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Fix heading hierarchy by renaming H elements to eliminate skipped levels.
   * Algorithm: walk headings in document order; if Hn jumps more than one level
   * above the previous heading, rename it to (previous + 1).
   *
   * Recognizes a heading whether it's tagged with a literal /H1-/H9 or with a
   * custom role name the document's own /RoleMap maps to one (see
   * buildRoleMap's doc comment for the real incident this fixes) -- either
   * way, the actual RENAME always writes a literal /H<n> onto that one
   * element (renameElement), never touching the RoleMap or any other
   * same-role-tagged element, so this stays exactly as MCID-safe and
   * single-element-scoped as before.
   *
   * MCID-safe: only /S is modified, MCID bindings remain on child elements.
   *
   * @param issues - HEADING-SKIP AuditIssues (used for FixResult reporting only)
   */
  fixHeadingHierarchy(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const roleMap = this.buildRoleMap(doc, structRoot);

    // Collect all Hn elements in document (reading) order
    const headingRefs: Array<{ ref: PDFRef; level: number }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sTag = node.get(PDFName.of('S'));
      if (!sTag) return;
      const rawType = sTag.toString().replace(/^\//, '');
      const resolvedType = this.resolveRoleMapChain(roleMap, rawType);
      const m = /^H([1-9])$/.exec(resolvedType);
      if (m) headingRefs.push({ ref, level: parseInt(m[1], 10) });
    });

    // A structure tree with zero Hn elements (literal or RoleMap-resolved)
    // means there is nothing this method can ever fix, no matter how many
    // HEADING-SKIP issues detection reports — detection uses a separate
    // text/font-size heuristic that scans visible content directly, entirely
    // independent of the tag tree (see structure-tree-completeness.ts's
    // isHeadingShell, which exists to catch and retag exactly this case
    // upstream). Bailing to failure here too, rather than reporting success,
    // is a deliberate second line of defense: it stays honest even if that
    // upstream check didn't run, was bypassed, or the tree became
    // heading-empty some other way. Reporting success on a 0-Hn tree
    // previously meant every one of these issues got silently marked
    // resolved every round on documents whose headings were simply never
    // tagged in the first place.
    if (headingRefs.length === 0) {
      logger.info('[StructureWriter] fixHeadingHierarchy: 0 heading(s) renamed (0 Hn elements found in structure tree)');
      return issues.map(i => ({
        issueId: i.id,
        success: false,
        before: 'Heading hierarchy with skipped levels',
        after: 'unknown',
        error: 'Structure tree has no heading (H1-H9) elements to fix — likely a sparse/incomplete tagging pass',
      }));
    }

    let currentLevel = 0;
    let fixCount = 0;
    for (const h of headingRefs) {
      if (h.level > currentLevel + 1) {
        const corrected = currentLevel + 1;
        logger.debug(`[StructureWriter] Renaming H${h.level} → H${corrected}`);
        this.renameElement(doc, h.ref, `H${corrected}`);
        currentLevel = corrected;
        fixCount++;
      } else {
        currentLevel = h.level;
      }
    }

    // fixCount can legitimately be 0 here even though headingRefs.length > 0
    // (this call's own document-wide pass found nothing left to fix) — every
    // caller invokes this with a single-issue array and no per-issue
    // correlation (see @param below), so a batch apply over many
    // HEADING-SKIP issues calls this once per issue; the first call resolves
    // every real skip in one pass, and every subsequent call in the same
    // batch correctly finds the tree already normalized. That is still a
    // genuine success (the hierarchy IS correct after this call), unlike the
    // headingRefs.length === 0 case above.
    logger.info(`[StructureWriter] fixHeadingHierarchy: ${fixCount} heading(s) renamed (${headingRefs.length} Hn elements in structure tree)`);
    return issues.map(i => ({
      issueId: i.id,
      success: true,
      before: 'Heading hierarchy with skipped levels',
      after: fixCount > 0
        ? `Fixed ${fixCount} heading level(s) by renaming`
        : 'No headings required renaming',
    }));
  }

  /**
   * Fix multiple H1s: keep the first H1, demote all subsequent H1 elements to H2,
   * and cascade the shift to all headings within each demoted section so that the
   * logical hierarchy is preserved (e.g. H2 under a demoted H1 becomes H3).
   *
   * Algorithm:
   *   1. Collect all Hn elements in document (reading) order.
   *   2. For each H1 after the first:
   *      a. Rename it to H2.
   *      b. For every heading between it and the next H1 (exclusive), increment
   *         the level by 1 (capped at H6).
   *   3. Run fixHeadingHierarchy() as a cleanup pass to close any remaining gaps.
   */
  fixMultipleH1(doc: PDFDocument, issue: AuditIssue): FixResult {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No structure tree root found' };
    }

    const roleMap = this.buildRoleMap(doc, structRoot);

    // Collect all heading elements in document (reading) order -- resolves
    // custom role-mapped heading tags too, see buildRoleMap's doc comment.
    const allHeadings: Array<{ ref: PDFRef; level: number }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sTag = node.get(PDFName.of('S'));
      if (!sTag) return;
      const rawType = sTag.toString().replace(/^\//, '');
      const resolvedType = this.resolveRoleMapChain(roleMap, rawType);
      const m = /^H([1-9])$/.exec(resolvedType);
      if (m) allHeadings.push({ ref, level: parseInt(m[1], 10) });
    });

    const h1Indices = allHeadings
      .map((h, i) => (h.level === 1 ? i : -1))
      .filter(i => i >= 0);

    if (h1Indices.length <= 1) {
      return { issueId: issue.id, success: true, before: `${h1Indices.length} H1`, after: 'No change needed' };
    }

    let demoted = 0;
    let cascaded = 0;

    for (let k = 1; k < h1Indices.length; k++) {
      const sectionStart = h1Indices[k];
      const sectionEnd = k + 1 < h1Indices.length ? h1Indices[k + 1] : allHeadings.length;

      // Demote this H1 → H2
      this.renameElement(doc, allHeadings[sectionStart].ref, 'H2');
      allHeadings[sectionStart].level = 2;
      demoted++;

      // Cascade: shift all headings within this section down by one level
      for (let j = sectionStart + 1; j < sectionEnd; j++) {
        const h = allHeadings[j];
        const newLevel = Math.min(h.level + 1, 6);
        if (newLevel !== h.level) {
          this.renameElement(doc, h.ref, `H${newLevel}`);
          allHeadings[j].level = newLevel;
          cascaded++;
        }
      }
    }

    // Final cleanup pass: close any level-skip gaps left over from the cascade
    this.fixHeadingHierarchy(doc, [issue]);

    logger.info(`[StructureWriter] fixMultipleH1: demoted ${demoted} H1(s) to H2, cascaded ${cascaded} sub-heading(s)`);
    return {
      issueId: issue.id,
      success: true,
      before: `${h1Indices.length} H1 headings`,
      after: `Demoted ${demoted} H1(s) to H2; shifted ${cascaded} sub-heading(s) down by one level`,
    };
  }

  /**
   * Resolves a struct element by (page, MCID) using only the REAL, current
   * forward /K structure -- never any element's own /P back-pointer. That
   * distinction matters here specifically: this codebase already shipped a
   * real bug (STRUCTURE-ELEMENT-WRONG-PARENT, see structure-parent-mismatch.ts's
   * own header comment) where a /P back-pointer went stale after a
   * relocation, so trusting /P here would risk repeating that exact class
   * of mistake for a brand-new feature. A top-down walk, by construction,
   * can never be wrong about the tree's own current shape.
   *
   * Finds the nearest ancestor whose RoleMap-resolved role is 'P' such that
   * ITS OWN subtree reaches the target (page, mcid) -- i.e. the real /P
   * struct element analyzeHeadingStyleMismatch's caller flagged, whether
   * the MCID sits directly under it or nested beneath an inline Span-like
   * child (collectContentIds in heading-style-classifier.ts already handles
   * that same nesting at detection time).
   *
   * Returns null (decline) rather than guessing when no match is found --
   * same "refuse to guess" discipline as findUrlOperatorRun/
   * locateXObjectInvocation elsewhere in this file.
   */
  resolveParagraphElementForMcid(doc: PDFDocument, pageNumber: number, mcid: number): PDFRef | null {
    return this.resolveStructElementForMcid(doc, pageNumber, mcid, (role) => role === 'P')?.ref ?? null;
  }

  /**
   * resolveParagraphElementForMcid for any role: the first element, in
   * structure-tree order, whose RoleMap-resolved role passes `acceptRole`
   * and whose own subtree reaches (page, mcid). Used by the heading plan
   * (heading-plan-writer.ts) to find a heading or /P again from a pdfjs
   * walk of the same bytes.
   */
  resolveStructElementForMcid(
    doc: PDFDocument,
    pageNumber: number,
    mcid: number,
    acceptRole: (role: string) => boolean,
  ): { ref: PDFRef; role: string } | null {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return null;
    let page;
    try {
      page = doc.getPage(pageNumber - 1);
    } catch {
      return null;
    }
    const pageRef = page.ref;
    const roleMap = this.buildRoleMap(doc, structRoot);

    let found: { ref: PDFRef; role: string } | null = null;
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (found || !ref) return;
      const sTag = node.get(PDFName.of('S'));
      if (!sTag) return;
      const rawType = sTag.toString().replace(/^\//, '');
      const resolvedType = this.resolveRoleMapChain(roleMap, rawType);
      if (!acceptRole(resolvedType)) return;
      if (this.subtreeContainsMcid(doc, node, pageRef, mcid, undefined)) {
        found = { ref, role: resolvedType };
        return true;
      }
    });
    return found;
  }

  /**
   * Recursively checks whether `dict`'s own /K subtree reaches the target
   * (page, mcid) -- a bare PDFNumber in /K inherits whichever page the
   * nearest ancestor's own /Pg resolved to (tracked via `inheritedPageRef`,
   * updated whenever a dict along the way declares its own /Pg), an MCR
   * dict carries its page explicitly. MCIDs restart per page, so matching
   * the bare-number case WITHOUT this page tracking would risk matching the
   * same-numbered MCID on a completely different page.
   */
  private subtreeContainsMcid(
    doc: PDFDocument,
    dict: PDFDict,
    targetPageRef: PDFRef,
    targetMcid: number,
    inheritedPageRef: PDFRef | undefined,
    depth = 0,
  ): boolean {
    if (depth > 30) return false;
    const ownPgRaw = dict.get(PDFName.of('Pg'));
    const ownPageRef = ownPgRaw instanceof PDFRef ? ownPgRaw : inheritedPageRef;

    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const items: PDFObject[] = kResolved instanceof PDFArray ? kResolved.asArray() : kResolved !== undefined ? [kResolved] : [];

    for (const item of items) {
      if (item instanceof PDFNumber) {
        if (item.asNumber() === targetMcid && ownPageRef?.objectNumber === targetPageRef.objectNumber) return true;
        continue;
      }
      if (item instanceof PDFRef) {
        const childDict = doc.context.lookup(item);
        if (!(childDict instanceof PDFDict)) continue;
        // An MCR dict (Type /MCR, /Pg, /MCID) -- a marked-content reference,
        // not a nested struct element. Checked by shape (own /MCID entry),
        // not by requiring a literal /Type, since /Type is optional on MCR
        // per PDF32000-1:2008 §14.7.5.3 and this codebase's own writers
        // don't always set it (see this file's own createElement usage).
        const mcidVal = childDict.get(PDFName.of('MCID'));
        if (mcidVal instanceof PDFNumber) {
          const pgVal = childDict.get(PDFName.of('Pg'));
          const effectivePageRef = pgVal instanceof PDFRef ? pgVal : ownPageRef;
          if (mcidVal.asNumber() === targetMcid && effectivePageRef?.objectNumber === targetPageRef.objectNumber) return true;
          continue;
        }
        // A nested struct element (has its own /S) -- recurse.
        if (childDict.get(PDFName.of('S')) !== undefined) {
          if (this.subtreeContainsMcid(doc, childDict, targetPageRef, targetMcid, ownPageRef, depth + 1)) return true;
        }
      }
    }
    return false;
  }

  /**
   * HEADING-STYLE-MISMATCH auto-fix ("heading-promote-fix" suggestionType,
   * dispatched from ai-analysis.service.ts's analyzeHeadingStyleMismatch --
   * see heading-style-classifier.ts and the "Heading-Style-Mismatch
   * Classifier Design" doc, https://claude.ai/artifact/4CwarLbLEjpTgALdFgnUBD).
   *
   * Promotes a /P to the AI-suggested /Hn level via the existing MCID-safe
   * renameElement primitive -- the retag itself is mechanically identical to
   * fixHeadingHierarchy/fixMultipleH1's own renames; what's new here is
   * ONLY resolveParagraphElementForMcid, re-locating the real struct
   * element from the issue's (page, mcid) encoding.
   *
   * Declines (no mutation) when the element can't be re-confirmed --
   * e.g. an earlier round's own fix already changed the structure tree
   * enough that this MCID no longer resolves to a /P -- rather than
   * retagging a different, unintended element.
   */
  fixHeadingPromoteFix(doc: PDFDocument, issue: AuditIssue, level: number): FixResult {
    const target = parseHeadingStyleMismatchIssueElement(issue.element);
    if (!target) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id: ${issue.element}` };
    }
    if (!Number.isInteger(level) || level < 1 || level > 6) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Invalid heading level: ${level}` };
    }

    const ref = this.resolveParagraphElementForMcid(doc, target.pageNumber, target.mcid);
    if (!ref) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a /P element at page ${target.pageNumber}, MCID ${target.mcid} -- already fixed, or the structure changed since detection`,
      };
    }

    const before = (doc.context.lookup(ref) as PDFDict).get(PDFName.of('S'))?.toString() ?? '/P';
    this.renameElement(doc, ref, `H${level}`);

    logger.info(`[StructureWriter] fixHeadingPromoteFix: page ${target.pageNumber} MCID ${target.mcid} ${before} -> /H${level}`);
    return { issueId: issue.id, success: true, before, after: `/H${level}` };
  }

  /**
   * Set a page's own /Tabs entry to /S (structure order) -- Matterhorn
   * 28-008/28-009 (PDF32000-1:2008 §12.5, §14.8.4.2). A page with any
   * /Annots but no /Tabs=/S leaves keyboard/screen-reader tab order
   * undefined or viewer-dependent instead of following the structure tree's
   * reading order. Purely mechanical: a single key set with no MCID/struct-
   * tree interaction and no failure mode once the page itself resolves.
   */
  fixTabOrder(doc: PDFDocument, issue: AuditIssue): FixResult {
    if (!issue.pageNumber) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue is missing pageNumber' };
    }
    let page;
    try {
      page = doc.getPage(issue.pageNumber - 1);
    } catch {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${issue.pageNumber} not found` };
    }

    const before = page.node.get(PDFName.of('Tabs'))?.toString() ?? 'missing';
    page.node.set(PDFName.of('Tabs'), PDFName.of('S'));

    logger.info(`[StructureWriter] fixTabOrder: page ${issue.pageNumber} /Tabs ${before} -> /S`);
    return { issueId: issue.id, success: true, before: `/Tabs ${before}`, after: '/Tabs /S' };
  }

  /**
   * Retargets a single /RoleMap entry (e.g. /H1A -> /P becomes /H1A -> /H1).
   * Document-wide by nature: every element tagged with this custom style was
   * deliberately applied by the original author, so correcting the ONE
   * RoleMap entry fixes every instance at once for any RoleMap-resolving
   * consumer (NVDA included). Only ever called for 'heading'/'caption'
   * categories from pdf-rolemap-integrity.validator.ts's
   * classifyDegenerateRoleMapEntry -- those are the only two with one
   * unambiguous correct target; 'index'/'footnote' are detect-only and have
   * no dispatch routing here (see that validator's own header comment for
   * why).
   */
  fixDegenerateRoleMapEntry(doc: PDFDocument, issue: AuditIssue): FixResult {
    const customTag = issue.element;
    if (!customTag) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue is missing element (the custom tag name)' };
    }

    const classification = classifyDegenerateRoleMapEntry(customTag);
    if (!classification || (classification.category !== 'heading' && classification.category !== 'caption')) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `No safe, unambiguous RoleMap retarget for "${customTag}" (category: ${classification?.category ?? 'unrecognized'})`,
      };
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No structure tree root found' };
    }

    const rmRaw = structRoot.get(PDFName.of('RoleMap'));
    const rm = rmRaw instanceof PDFRef ? doc.context.lookup(rmRaw) : rmRaw;
    if (!(rm instanceof PDFDict)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /RoleMap dict found on StructTreeRoot' };
    }

    const before = rm.get(PDFName.of(customTag))?.toString() ?? 'missing';
    const targetType = classification.category === 'heading' ? `H${classification.headingLevel}` : 'Caption';
    rm.set(PDFName.of(customTag), PDFName.of(targetType));

    logger.info(`[StructureWriter] fixDegenerateRoleMapEntry: /RoleMap "/${customTag}" ${before} -> /${targetType}`);
    return { issueId: issue.id, success: true, before: `/${customTag} -> ${before}`, after: `/${customTag} -> /${targetType}` };
  }

  /**
   * ROLEMAP-INDEX-FLATTENED fix. Builds a real PDF/UA-shaped index container
   * where pdf-rolemap-integrity.validator.ts's own header comment explains
   * fixDegenerateRoleMapEntry's heading/caption retarget can't help: an
   * index entry's defect isn't just the wrong /S value, it's the complete
   * ABSENCE of any list/container structure around a whole run of
   * InDesign's own custom /IDX1-/IDX3 paragraph styles -- a single /RoleMap
   * entry change still leaves every entry a flat, unrelated paragraph with
   * no index semantics at all. ISO 32000-2 publishes /Index as a real
   * grouping structure type ("lists terms or topics along with references
   * to their occurrences") but -- confirmed via this session's own prior
   * research against the PDF Association's Tagged PDF School reference and
   * veraPDF's real rule source, not re-run here -- publishes NO normative
   * required internal shape for it, and veraPDF enforces ZERO rules against
   * /Index across PDF/UA-1, PDF/UA-2, or WTPDF-1.0. This ships a reasonable,
   * spec-consistent v1 shape rather than a canonically "correct" one --
   * hence this suggestion's own 0.9 (not 1.0) confidence at the
   * ai-analysis.service.ts dispatch layer: mechanically deterministic, but
   * the interpretation itself isn't normatively guaranteed to satisfy every
   * human QC reviewer.
   *
   * Scans the WHOLE document for every MAXIMAL CONTIGUOUS run of raw-tagged
   * /IDX1(F)?, /IDX2, /IDX3 siblings under one parent (findIndexRuns) and
   * fixes each run independently:
   *
   *   - Extracts each item's nesting level via INDEX_LEVEL_PATTERN (1 for
   *     IDX1/IDX1F, 2 for IDX2, 3 for IDX3).
   *   - Walks the flat, level-annotated sequence with a level-tracking
   *     stack -- the SAME shape as buildOutlineTree's own heading-nesting
   *     stack (pop until an ancestor with a strictly lower level is found),
   *     adapted to build real /L/LI/LBody structure elements instead of
   *     /Outlines dict entries. A nested /L is created LAZILY, the first
   *     time a level actually needs one under a given parent entry, and
   *     reused for every later sibling at that same level under that same
   *     parent. It goes INSIDE the parent entry's /LBody, after the body's
   *     own content: an /LI may hold only /Lbl and /LBody (ISO 32000-1
   *     14.8.4.3.3; Acrobat's "List items" rule), so an /L directly in the
   *     /LI is illegal (QC Theme E item 5, measure.py li_illegal_children).
   *     Reading order is unchanged: the entry's own text, then its sub-entries.
   *   - Each item's own struct element dict is renamed /S -> /LBody
   *     (renameElement -- this file's own MCID-safe guarantee: only /S
   *     changes) and reparented (reparentElement) to be the new /LI's SOLE
   *     child. Deliberately NO /Lbl sibling: there's no natural index
   *     numbering to attach, and adding an unused /Lbl would trip
   *     Matterhorn/veraPDF rule 8.2.5.25-1 (an /Lbl requires its owning
   *     /L's own /ListNumbering attribute) for no real benefit -- simplest
   *     honest way to avoid that trap is to just not use /Lbl where nothing
   *     needs it.
   *   - No new MCIDs are ever fabricated and no content-stream byte is ever
   *     touched: each item keeps its EXACT existing dict object (same
   *     object number), so /ParentTree's own MCID -> struct-element mapping
   *     stays automatically correct with zero extra bookkeeping -- the same
   *     physical object simply ends up with a different /S and /P.
   *   - The whole new /Index -> /L -> ... subtree is built WITHOUT touching
   *     the original parent's own /K until it's complete, then spliced in
   *     at exactly the position the run itself occupied (anchored on the
   *     run's own immediate next sibling, if any) -- a deliberate
   *     improvement over rewrapListItems' own simpler end-of-parent append,
   *     since this file's own fixArtifactSwallowsContent/Slice-2d lineage
   *     already established that "appended at the very end" can silently
   *     wreck reading order on a document whose body sits under one large,
   *     flat container. The parent's /K is then rewritten authoritatively
   *     from its OWN CURRENT state (filtering out every run item by object
   *     number) rather than trusting reparentElement's own removeFromKids
   *     side effect alone -- that shared helper only clears an
   *     ARRAY-shaped /K (see its own doc comment), so a parent whose /K was
   *     a bare scalar pointing at a single-item run would otherwise be left
   *     with a stale, now-duplicated reference to it.
   *
   * Declines (bail rather than guess, same convention as this file's other
   * composite fixers -- see locateXObjectInvocation's and
   * findPrecedingColor's own doc comments): a run whose first level-2+ item
   * has no immediate level-(n-1) ancestor earlier in THIS SAME run (e.g. an
   * IDX2 with no preceding IDX1, or an IDX3 with no preceding IDX2) is
   * genuinely ambiguous nesting. Validated up front for the WHOLE run
   * (validateIndexRunLevels), in a separate, non-mutating pass before that
   * run's own build begins -- so a decline never requires unwinding a
   * partially-built subtree.
   *
   * Every run is fixed independently (its own try/catch, its own rollback
   * restoring the affected parent's /K and every mutated item's /S + /P,
   * deleting every newly created element -- same "orphaned, not dangling"
   * deleteElement discipline fixLinkMissingAnnotation/
   * buildLinkAnnotationFix already use) -- one run's unexpected failure
   * never blocks fixing the others. Aggregated into a SINGLE FixResult per
   * this method's own signature (mirroring fixDegenerateRoleMapEntry, one
   * call for one document-wide issue): success only if at least one run
   * was fixed and none declined or errored.
   */
  fixIndexStructure(doc: PDFDocument, issue: AuditIssue): FixResult {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No structure tree root found' };
    }

    const catalogStructTreeRootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
    const structRootRef = catalogStructTreeRootRaw instanceof PDFRef ? catalogStructTreeRootRaw : null;

    const runs = this.findIndexRuns(doc, structRoot, structRootRef);
    if (runs.length === 0) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: 'No contiguous run of raw /IDX1, /IDX1F, /IDX2, or /IDX3-tagged elements found in the structure tree -- ' +
          'already fixed, or the flagged custom tag is declared in /RoleMap but never actually used',
      };
    }

    let runsFixed = 0;
    let itemsFixed = 0;
    const declines: string[] = [];

    for (const run of runs) {
      const result = this.applyIndexRunFix(doc, run);
      if (result.ok) {
        runsFixed++;
        itemsFixed += run.items.length;
      } else {
        declines.push(`run of ${run.items.length} starting with /${run.items[0].rawTag}: ${result.reason}`);
      }
    }

    const totalItems = runs.reduce((sum, r) => sum + r.items.length, 0);
    const success = runsFixed > 0 && declines.length === 0;

    return {
      issueId: issue.id,
      success,
      before: `${totalItems} /RoleMap-flattened index entr${totalItems === 1 ? 'y' : 'ies'} across ${runs.length} ` +
        'contiguous run(s), with no real list/Index structure',
      after: success
        ? `Built ${runsFixed} new /Index > /L > /LI > /LBody container(s) covering ${itemsFixed} entries`
        : `${runsFixed}/${runs.length} run(s) fixed (${itemsFixed} entries); ${declines.length} run(s) declined`,
      error: declines.length > 0 ? declines.join('; ') : undefined,
    };
  }

  /** One maximal contiguous run of raw IDX-tagged siblings under one parent -- see findIndexRuns. */
  private findIndexRunItemLevel(dict: PDFDict): { level: number; rawTag: string } | null {
    const sRaw = dict.get(PDFName.of('S'));
    if (!sRaw) return null;
    const rawTag = sRaw.toString().replace(/^\//, '');
    const m = INDEX_LEVEL_PATTERN.exec(rawTag);
    if (!m) return null;
    return { level: Number(m[1]), rawTag };
  }

  /**
   * Normalizes a struct element's own /K into a flat list for run-scanning
   * purposes: an array stays as-is, a bare scalar becomes its own
   * single-entry list, and anything that isn't a resolvable PDFDict (a bare
   * MCID integer, an unresolvable ref, an inline non-dict value) becomes
   * `null` -- a deliberate run BREAK, never crashes, same "bail rather than
   * guess" posture as the rest of this file.
   */
  private normalizeKidsForIndexScan(doc: PDFDocument, kRaw: PDFObject | undefined): Array<{ ref: PDFRef; dict: PDFDict } | null> {
    if (kRaw === undefined) return [];
    const arr = kRaw instanceof PDFArray ? kRaw.asArray() : [kRaw as PDFObject];
    return arr.map((item) => {
      if (!(item instanceof PDFRef)) return null;
      const obj = doc.context.lookup(item);
      return obj instanceof PDFDict ? { ref: item, dict: obj } : null;
    });
  }

  /**
   * Finds every maximal contiguous run of raw /IDX1(F)?, /IDX2, /IDX3-
   * tagged direct children, under ANY parent anywhere in the structure
   * tree -- a document-wide scan, matching pdf-rolemap-integrity.
   * validator.ts's own document-wide detection (a single real index
   * section can legitimately span more than one parent container, e.g. one
   * per page or per column, each becoming its own run with its own /Index
   * wrapper). A non-IDX sibling (any other tag, a bare MCID integer, an
   * unresolvable ref) breaks a run. Read-only -- never mutates the
   * document.
   */
  private findIndexRuns(
    doc: PDFDocument,
    structRoot: PDFDict,
    structRootRef: PDFRef | null,
  ): IndexRun[] {
    const runs: IndexRun[] = [];

    this.traverseStructTree(doc, structRoot, (node, ref) => {
      const parentRef = ref ?? structRootRef;
      if (!parentRef) return; // structure-tree root itself with no own addressable ref -- nothing to splice an /Index into, skip

      const kids = this.normalizeKidsForIndexScan(doc, node.get(PDFName.of('K')));
      let current: IndexRunItem[] = [];
      const flush = () => {
        if (current.length > 0) {
          runs.push({ parentRef, parentDict: node, items: current });
        }
        current = [];
      };

      for (const kid of kids) {
        const classified = kid ? this.findIndexRunItemLevel(kid.dict) : null;
        if (kid && classified) {
          current.push({ ref: kid.ref, dict: kid.dict, level: classified.level, rawTag: classified.rawTag });
        } else {
          flush();
        }
      }
      flush();
    });

    return runs;
  }

  /**
   * Pure, non-mutating dry run of fixIndexStructure's own level-tracking
   * stack (same pop-until-lower-level shape as buildOutlineTree): confirms
   * every item in a run has an immediate level-(n-1) ancestor earlier in
   * THIS SAME run before applyIndexRunFix creates or renames a single
   * element. Guarantees a decline is always detected before any mutation,
   * so applyIndexRunFix's own build loop never needs to unwind a partially
   * built subtree for an ambiguous-nesting decline specifically (only for
   * a genuinely unexpected failure, e.g. the final reachability check).
   */
  private validateIndexRunLevels(items: IndexRunItem[]): { ok: true } | { ok: false; reason: string } {
    const stackLevels: number[] = [0];
    for (const item of items) {
      while (stackLevels.length > 1 && stackLevels[stackLevels.length - 1] >= item.level) stackLevels.pop();
      const parentLevel = stackLevels[stackLevels.length - 1];
      if (parentLevel !== item.level - 1) {
        return {
          ok: false,
          reason: `"/${item.rawTag}" (level ${item.level}) has no immediate level-${item.level - 1} ancestor earlier ` +
            'in this same run -- ambiguous nesting, declining rather than guessing',
        };
      }
      stackLevels.push(item.level);
    }
    return { ok: true };
  }

  /**
   * Builds one run's own /Index > /L > /LI > /LBody subtree and splices it
   * into the run's original parent, replacing the run in place. See
   * fixIndexStructure's own doc comment for the full algorithm and why each
   * step is shaped the way it is; this is the composable per-run unit that
   * method loops over.
   */
  private applyIndexRunFix(doc: PDFDocument, run: IndexRun): { ok: true } | { ok: false; reason: string } {
    const { parentRef, parentDict, items } = run;

    const validation = this.validateIndexRunLevels(items);
    if (!validation.ok) return { ok: false, reason: validation.reason };

    const originalParentK = parentDict.get(PDFName.of('K'));
    const originalEntries = originalParentK instanceof PDFArray
      ? originalParentK.asArray()
      : originalParentK !== undefined ? [originalParentK as PDFObject] : [];
    const lastItemRef = items[items.length - 1].ref;
    const lastIdx = originalEntries.findIndex((e) => e instanceof PDFRef && e.objectNumber === lastItemRef.objectNumber);
    const afterRefRaw = lastIdx !== -1 && lastIdx + 1 < originalEntries.length ? originalEntries[lastIdx + 1] : undefined;
    const afterRef = afterRefRaw instanceof PDFRef ? afterRefRaw : undefined;

    const pageRef = this.resolveElementPageRef(doc, items[0].dict);

    const createdRefs: PDFRef[] = [];
    const mutatedItems: IndexRunItem[] = [];
    // Each /LBody that receives a nested /L, with a snapshot of its /K
    // taken before the append (appendToKids pushes into an existing array
    // in place, so the original array object can't serve as the backup).
    const bodyKSnapshots: Array<{ dict: PDFDict; k: PDFObject[] | PDFObject | undefined }> = [];

    try {
      const indexDict = doc.context.obj({
        Type: PDFName.of('StructElem'),
        S: PDFName.of('Index'),
        P: parentRef,
        ...(pageRef ? { Pg: pageRef } : {}),
      }) as PDFDict;
      const indexRef = doc.context.register(indexDict);
      createdRefs.push(indexRef);

      const topLRef = this.createElement(doc, 'L', indexRef, pageRef);
      createdRefs.push(topLRef);

      // Stack entry per open nesting level: `lRef` is the /L new /LI
      // siblings at THIS level get appended into (null until the first
      // child at the NEXT level forces one into existence inside `body`,
      // that entry's own /LBody); level 0 is the root sentinel, whose /L
      // is always topLRef.
      type StackEntry = { level: number; body: IndexRunItem | null; lRef: PDFRef | null };
      const stack: StackEntry[] = [{ level: 0, body: null, lRef: topLRef }];

      for (const item of items) {
        while (stack.length > 1 && stack[stack.length - 1].level >= item.level) stack.pop();
        const parentEntry = stack[stack.length - 1];
        // validateIndexRunLevels already proved parentEntry.level === item.level - 1 for every item in this run.

        let lRef = parentEntry.lRef;
        if (lRef === null) {
          const body = parentEntry.body as IndexRunItem;
          const k = body.dict.get(PDFName.of('K'));
          bodyKSnapshots.push({ dict: body.dict, k: k instanceof PDFArray ? k.asArray().slice() : k });
          lRef = this.createElement(doc, 'L', body.ref, pageRef);
          createdRefs.push(lRef);
          parentEntry.lRef = lRef;
        }

        const liRef = this.createElement(doc, 'LI', lRef, pageRef);
        createdRefs.push(liRef);

        this.renameElement(doc, item.ref, 'LBody');
        this.reparentElement(doc, item.ref, liRef);
        mutatedItems.push(item);

        stack.push({ level: item.level, body: item, lRef: null });
      }

      // Authoritative rewrite of the ORIGINAL parent's own /K -- see this
      // method's own doc comment (fixIndexStructure) for why this doesn't
      // just trust reparentElement's own removeFromKids side effect.
      const runRefNumbers = new Set(items.map((i) => i.ref.objectNumber));
      const currentKRaw = parentDict.get(PDFName.of('K'));
      const currentEntries = currentKRaw instanceof PDFArray
        ? currentKRaw.asArray()
        : currentKRaw !== undefined ? [currentKRaw as PDFObject] : [];
      const withoutRunItems = currentEntries.filter((e) => !(e instanceof PDFRef && runRefNumbers.has(e.objectNumber)));
      let spliceIdx = withoutRunItems.length;
      if (afterRef) {
        const idx = withoutRunItems.findIndex((e) => e instanceof PDFRef && e.objectNumber === afterRef.objectNumber);
        if (idx !== -1) spliceIdx = idx;
      }
      withoutRunItems.splice(spliceIdx, 0, indexRef);
      parentDict.set(PDFName.of('K'), doc.context.obj(withoutRunItems));

      if (!this.isReachableFromRoot(doc, indexRef)) {
        throw new Error('New /Index element is not reachable from the structure tree root after splicing -- not committing');
      }

      return { ok: true };
    } catch (err) {
      for (const item of mutatedItems) {
        item.dict.set(PDFName.of('S'), PDFName.of(item.rawTag));
        item.dict.set(PDFName.of('P'), parentRef);
      }
      if (originalParentK !== undefined) parentDict.set(PDFName.of('K'), originalParentK);
      else parentDict.delete(PDFName.of('K'));
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      // After deleteElement (which edits each nested /L's parent body): put
      // every body's /K back exactly as it was before the nested /L was added.
      for (const { dict, k } of bodyKSnapshots) {
        if (k === undefined) dict.delete(PDFName.of('K'));
        else dict.set(PDFName.of('K'), Array.isArray(k) ? doc.context.obj(k) : k);
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * TOC-STRUCTURE-MISSING fix -- S4 Carlisle manual QC, Round 2, item #4
   * ("The TOC structure was not generated correctly"), Matterhorn checkpoint
   * 09-006. See pdf-toc.validator.ts's own header comment for the full
   * defect and why TOC-LINK-MISSING (the sibling issue -- building the
   * actual /Link from a row's label to its target page, via
   * fixTocEntryLink) is explicitly out of scope here: this fix is
   * structure-only, retagging a TOC page's rows into real /TOC > /TOCI
   * structure (ISO 32000-1 Table 333).
   *
   * One level shallower than fixIndexStructure's /Index > /L > /LI > /LBody
   * build, because -- confirmed real on T1.pdf,
   * both of its real TOC pages -- a TOC row is already exactly ONE existing
   * struct element: its own /K already bundles title + dot-leader + label
   * MCIDs together (e.g. one /CFM element with /K [36,37,38] for a row
   * whose label span alone is MCID 38). No splitting and no new nesting
   * level is needed, only a rename (/CFM -> /TOCI, same MCID-safe-only-
   * changes-/S guarantee renameElement already provides) and regrouping
   * under one new /TOC per contiguous run -- reusing findIndexRuns'
   * contiguous-run-over-a-parent's-/K shape (see findTocRuns) and
   * applyIndexRunFix's splice-at-original-position mechanics (see
   * applyTocRunFix), just without the level-tracking stack that method
   * needs and this one doesn't.
   *
   * Three phases, same shape as fixIndexStructure's own run-finding ->
   * per-run-fix split:
   *   A. resolveTocRowElements -- read-only. For each row extractTocRowCandidates
   *      found on this page, locate its own existing struct element and
   *      verify it's a safe, unambiguous match (see that method's own doc
   *      comment for the exact-vs-suffix matching rule). Declines a row
   *      independently of its siblings -- one bad row never blocks the
   *      others.
   *   B. findTocRuns -- read-only. Groups the resolved rows' own struct
   *      elements into maximal contiguous runs per shared parent. A non-row
   *      sibling (the page's own /FRMH heading, an /H1A sub-heading like
   *      page 9's "List of Figures" / "List of Tables" split) breaks a run,
   *      the same way a non-IDX sibling breaks an Index run -- this is what
   *      correctly produces TWO separate /TOC elements on page 9 rather
   *      than requiring a page-wide decline.
   *   C. applyTocRunFix -- mutates, with per-run independent try/catch +
   *      rollback (its own method, not reused wholesale from
   *      applyIndexRunFix -- no level stack, no /LBody rename, no lazily-
   *      created intermediate /L levels).
   *
   * Aggregated into one FixResult per this file's own established
   * convention (fixIndexStructure, fixDegenerateRoleMapEntry): success only
   * when at least one row was fixed and zero rows/runs declined, even
   * though a safely-fixed subset stays committed either way.
   */
  fixTocStructure(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return fail('No structure tree root found');

    const content = decodePageContent(doc, pageNumber);
    if (!content) return fail(`Page ${pageNumber} has no content stream`);

    const rows = extractTocRowCandidates(content);
    if (rows.length === 0) return fail(`No TOC row candidates found on page ${pageNumber}`);

    // Built once per call (not once per row/gap-entry) -- see
    // TocStructIndex's own doc comment for the incident this fixes. Rebuilt
    // fresh on every fixTocStructure call rather than cached across a whole
    // apply_fixes round: a round can interleave OTHER suggestion types
    // (e.g. fixTocEntryLink) between two toc-structure-fix calls, and those
    // splice new /Link wrappers into the very elements this index would
    // otherwise serve stale -- see resolveTocRowElements' own doc comment on
    // the /Link-wrapper walk-up for a confirmed real case of exactly that
    // shape. Rebuilding per call keeps every lookup correct against the
    // live tree while still cutting a single page's own N-row,
    // N+1-whole-tree-walk cost down to one.
    const index = this.buildTocStructIndex(doc, structRoot);

    const { resolved, declined } = this.resolveTocRowElements(doc, index, pageNumber, rows);
    if (resolved.length === 0) {
      return fail(
        `Found ${rows.length} TOC row candidate(s) on page ${pageNumber}, but none resolved to a safe, ` +
        `unambiguous struct element (${declined.map(d => d.reason).join('; ')})`
      );
    }

    const catalogStructTreeRootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
    const structRootRef = catalogStructTreeRootRaw instanceof PDFRef ? catalogStructTreeRootRaw : null;
    const resolvedRefNumbers = new Set(resolved.map(r => r.ref.objectNumber));
    const runs = this.findTocRuns(doc, structRoot, index, structRootRef, resolvedRefNumbers);

    let runsFixed = 0;
    let rowsFixed = 0;
    const runDeclines: string[] = [];
    for (const run of runs) {
      const result = this.applyTocRunFix(doc, run);
      if (result.ok) {
        runsFixed++;
        rowsFixed += run.items.length;
      } else {
        runDeclines.push(`run of ${run.items.length} starting with /${run.items[0].rawTag}: ${result.reason}`);
      }
    }

    const success = runsFixed > 0 && declined.length === 0 && runDeclines.length === 0;
    const declineSummary = [
      ...declined.map(d => `row "${d.row.label}": ${d.reason}`),
      ...runDeclines,
    ];

    return {
      issueId: issue.id,
      success,
      before: `${rows.length} TOC row candidate(s) on page ${pageNumber}, tagged as plain /P (or a custom style ` +
        'RoleMap-resolving to /P), no /TOC or /TOCI structure',
      after: success
        ? `Built ${runsFixed} new /TOC > /TOCI container(s) covering ${rowsFixed} row(s)`
        : `${runsFixed}/${runs.length} run(s) fixed (${rowsFixed} row(s)); ${declineSummary.length} decline(s)`,
      error: declineSummary.length > 0 ? declineSummary.join('; ') : undefined,
    };
  }

  /**
   * Builds the whole-document lookups resolveTocRowElements/
   * explainGapWithOtherElements/findParentStructElement/findTocRuns all
   * need, in exactly ONE traverseStructTree pass instead of one pass per
   * row, per gap-entry, and per /Link-wrapper walk-up.
   *
   * Real incident, 2026-11-28: T2 (T2.pdf, 377 pages) had 81 of
   * its pages misdetected as TOC pages (TocDetector false-positive, fixed
   * separately), and fixTocStructure's lack of any index meant each of
   * those pages' own TOC-row candidates re-walked the ENTIRE struct tree
   * from scratch -- resolveTocRowElements once per row, and
   * explainGapWithOtherElements once per unexplained-gap entry on top of
   * that. CloudWatch showed apply_fixes stuck on toc-structure-fix alone
   * for ~17 minutes straight, with the worker's own 30s heartbeat timer
   * failing to tick for 60+ seconds at a stretch -- this is the fix for
   * that specific blocking, independent of the TocDetector precision fix
   * that stops most of these pages from reaching fixTocStructure at all.
   */
  private buildTocStructIndex(doc: PDFDocument, structRoot: PDFDict): TocStructIndex {
    const allNodes: Array<{ ref: PDFRef; dict: PDFDict }> = [];
    const byDirectMcid = new Map<number, Array<{ ref: PDFRef; dict: PDFDict }>>();
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      allNodes.push({ ref, dict: node });
      for (const mcid of this.collectDirectMcids(doc, node)) {
        const bucket = byDirectMcid.get(mcid);
        if (bucket) bucket.push({ ref, dict: node });
        else byDirectMcid.set(mcid, [{ ref, dict: node }]);
      }
    });
    return { allNodes, byDirectMcid };
  }

  /**
   * Every mcid this element's own /K DIRECTLY contains (bare integer entry
   * or an MCR dict's own /MCID attribute) -- the collect-ALL counterpart of
   * structElemHasMcid's single-mcid check, used to pre-index every element
   * by every mcid it directly owns in one buildTocStructIndex pass.
   */
  private collectDirectMcids(doc: PDFDocument, node: PDFDict): number[] {
    const kRaw = node.get(PDFName.of('K'));
    const k = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const items: PDFObject[] = k instanceof PDFArray ? k.asArray() : k !== undefined ? [k as PDFObject] : [];

    const out: number[] = [];
    for (const itemRaw of items) {
      const item = itemRaw instanceof PDFRef ? doc.context.lookup(itemRaw) : itemRaw;
      if (item instanceof PDFNumber) {
        out.push(item.asNumber());
      } else if (item instanceof PDFDict) {
        const mRaw = item.get(PDFName.of('MCID'));
        const m = mRaw instanceof PDFRef ? doc.context.lookup(mRaw) : mRaw;
        if (m instanceof PDFNumber) out.push(m.asNumber());
      }
    }
    return out;
  }

  /**
   * Phase A (read-only) of fixTocStructure: resolves each TocRowCandidate
   * to its own existing struct element, or declines that row independently.
   *
   * Finds every struct element on `pageNumber` whose own /K directly
   * contains `row.labelMcid` (a collect-ALL variant of
   * findStructElementByMcid, which deliberately stops at the first match --
   * ambiguity detection here needs every match, not just one). Declines
   * unless exactly one such element exists.
   *
   * Having found the unique candidate, requires its own full MCID set
   * (collectLeafMcids) to match row.mcids exactly -- with ONE narrow,
   * verified exception. TocRowCandidate.mcids' own doc comment explains why
   * an exception is needed at all: content before a TOC page's own heading
   * gets swept into the FIRST row only, as a leading prefix (e.g.
   * row.mcids = [35, 36, 37, 38] where 35 is the page heading itself, not
   * part of this row, while the struct element's own real /K is just
   * [36, 37, 38]).
   *
   * The exception is NOT "accept any trailing-suffix match" -- that alone
   * can't be trusted, because a row whose title got split into a separate
   * element the label-owning element never covers produces the EXACT same
   * signature (a leading gap of smaller MCID numbers) as real heading
   * contamination, and declining that split-title case is the whole point
   * of this check. The gap is only accepted once it's PROVEN to belong to
   * something else: some OTHER single struct element on the page whose own
   * complete MCID set exactly equals the gap (the page heading, in the real
   * case). An unexplained gap -- nothing else on the page owns exactly
   * those MCIDs -- declines, the same as any other mismatch.
   */
  private resolveTocRowElements(
    doc: PDFDocument,
    index: TocStructIndex,
    pageNumber: number,
    rows: TocRowCandidate[],
  ): {
    resolved: Array<{ ref: PDFRef; dict: PDFDict; row: TocRowCandidate }>;
    declined: Array<{ row: TocRowCandidate; reason: string }>;
  } {
    let pageRef: PDFRef;
    try {
      pageRef = doc.getPage(pageNumber - 1).ref;
    } catch {
      return { resolved: [], declined: rows.map(row => ({ row, reason: `Page ${pageNumber} does not exist` })) };
    }

    const resolved: Array<{ ref: PDFRef; dict: PDFDict; row: TocRowCandidate }> = [];
    const declined: Array<{ row: TocRowCandidate; reason: string }> = [];

    for (const row of rows) {
      const candidates: Array<{ ref: PDFRef; dict: PDFDict }> = [];
      for (const { ref, dict: node } of index.byDirectMcid.get(row.labelMcid) ?? []) {
        const pg = this.resolveElementPageRef(doc, node);
        const onPage = pg ? pg.toString() === pageRef.toString() : this.resolvesToPageViaMcid(doc, node, pageNumber);
        if (onPage) candidates.push({ ref, dict: node });
      }

      if (candidates.length === 0) {
        declined.push({ row, reason: `No struct element's own /K contains MCID ${row.labelMcid} (label "${row.label}") on page ${pageNumber}` });
        continue;
      }
      if (candidates.length > 1) {
        declined.push({ row, reason: `${candidates.length} struct elements' own /K all contain MCID ${row.labelMcid} -- ambiguous, declining rather than guessing` });
        continue;
      }

      const [{ ref: matchedRef, dict: matchedDict }] = candidates;

      // A prior TOC-LINK-MISSING fix (fixTocEntryLink) splices a new /Link
      // struct element in as a CHILD of the row's own real owning element
      // (/CFM, /CCT, /CBM, etc.), wrapping just the label's own MCID --
      // applyLinkSplice's own doc comment confirms this is always a splice
      // INTO the existing enclosing element's /K, never a replacement of it
      // or an insertion elsewhere. structElemHasMcid only checks an
      // element's own DIRECT /K entries (by design -- see its own doc
      // comment), so once that /Link exists, it becomes the only element
      // whose own /K directly contains labelMcid; the row's real owner,
      // one level up, is never found at all. Confirmed real on
      // T1.pdf (job had already run a
      // TOC-LINK-MISSING round before this one): the row's /CFM element's
      // own /K is [36, 37, 38, ref(/Link)], and that /Link's own /K is
      // [89, ...] -- every single row on the page declined before this
      // walk-up, permanently, since re-running this fixer again can never
      // un-wrap a /Link that's already there. Walking up one level to find
      // whichever element's own /K directly references this /Link recovers
      // the row's real, full MCID set (collectLeafMcids already recurses
      // through the /Link child once the search starts from its parent).
      const matchedTag = matchedDict.get(PDFName.of('S'));
      const isLinkWrapper = matchedTag instanceof PDFName && matchedTag.asString() === '/Link';
      const owner = isLinkWrapper ? this.findParentStructElement(index, matchedRef) : null;
      const ref = owner?.ref ?? matchedRef;
      const dict = owner?.dict ?? matchedDict;

      const elementMcids = this.collectLeafMcids(doc, dict);

      // Exact match -- the common case for every row except possibly the
      // first on a page.
      if (elementMcids.length === row.mcids.length && elementMcids.every((m, i) => m === row.mcids[i])) {
        resolved.push({ ref, dict, row });
        continue;
      }

      // Not exact -- only tolerable shape is a leading-prefix gap (the
      // documented page-heading sweep; see TocRowCandidate.mcids' own doc
      // comment), and even then ONLY when that exact prefix is fully
      // accounted for by one or more OTHER struct elements' own complete
      // MCID sets, not just "numerically smaller". Comparing prefix length
      // alone (e.g. accepting any elementMcids that forms *a* trailing
      // suffix of row.mcids) would also wrongly accept a row whose title
      // got split into a separate element the label-owning element never
      // covers -- that shape produces the exact same "leading gap, numbers
      // all smaller" signature as real heading contamination, and the only
      // way to tell them apart is whether something else on the page
      // actually, provably owns that gap.
      //
      // Confirmed real on T1.pdf's own page 9:
      // the first figure row's gap is TWO elements' worth, not one -- the
      // page's own /FRMH heading (MCID 89) AND the "List of Figures" /H1A
      // sub-heading (MCID 90) both precede it. explainGapWithOtherElements
      // consumes the gap greedily from the front, one other element's own
      // complete MCID set at a time, so this generalizes to any number of
      // preceding siblings, not just exactly one.
      const isTrailingSubset = elementMcids.length > 0
        && elementMcids.length <= row.mcids.length
        && row.mcids.slice(row.mcids.length - elementMcids.length).every((m, i) => m === elementMcids[i]);
      const gap = isTrailingSubset ? row.mcids.slice(0, row.mcids.length - elementMcids.length) : null;
      const gapExplained = gap !== null && (gap.length === 0 || this.explainGapWithOtherElements(doc, index, ref, gap));

      if (!gap || !gapExplained) {
        declined.push({
          row,
          reason: `Struct element's own MCID set [${elementMcids.join(',')}] does not match row "${row.label}"'s ` +
            `own content-stream MCIDs [${row.mcids.join(',')}] -- declining rather than guessing`,
        });
        continue;
      }

      resolved.push({ ref, dict, row });
    }

    return { resolved, declined };
  }

  /**
   * Greedily consumes `gap` (a row's leading, non-real-content MCID prefix
   * -- see resolveTocRowElements' own doc comment) from the front, one
   * OTHER struct element's own complete MCID set at a time. Each round,
   * finds any element (excluding `excludeRef`, the row's own matched
   * candidate) whose collectLeafMcids exactly equals the REMAINING gap's
   * own leading N entries (N = that element's own MCID count), and trims
   * that many entries off the front. Returns true only once the whole gap
   * is fully consumed this way -- a gap partially explained, or with any
   * unexplained leftover, is NOT accepted (same "bail rather than guess"
   * posture as every other ambiguity check in this file). Bounded by
   * `gap.length` iterations, since each successful round consumes at least
   * one entry.
   */
  /**
   * Finds the struct element whose own /K directly references `childRef`
   * as one of its children (the literal, one-level-up parent in the
   * struct tree -- not a recursive ancestor search). Used by
   * resolveTocRowElements to walk up from a /Link wrapper a prior
   * TOC-LINK-MISSING fix spliced in, back to the row's real owning
   * element -- see that method's own doc comment for why this is needed
   * at all. Returns null if nothing on the page references it (shouldn't
   * happen for a /Link applyLinkSplice itself created, but this fixer
   * declines rather than guesses on an unexpected shape, same as every
   * other check in this file).
   */
  private findParentStructElement(index: TocStructIndex, childRef: PDFRef): { ref: PDFRef; dict: PDFDict } | null {
    for (const { ref, dict: node } of index.allNodes) {
      const kRaw = node.get(PDFName.of('K'));
      const kids = kRaw instanceof PDFArray ? kRaw.asArray() : kRaw ? [kRaw] : [];
      for (const kid of kids) {
        if (kid instanceof PDFRef && kid.objectNumber === childRef.objectNumber) {
          return { ref, dict: node };
        }
      }
    }
    return null;
  }

  private explainGapWithOtherElements(doc: PDFDocument, index: TocStructIndex, excludeRef: PDFRef, gap: number[]): boolean {
    let remaining = gap;
    for (let i = 0; i < gap.length && remaining.length > 0; i++) {
      let consumed = 0;
      for (const { ref, dict: node } of index.allNodes) {
        if (ref.objectNumber === excludeRef.objectNumber) continue;
        const mcids = this.collectLeafMcids(doc, node);
        if (mcids.length > 0 && mcids.length <= remaining.length && mcids.every((m, j) => m === remaining[j])) {
          consumed = mcids.length;
          break;
        }
      }
      if (consumed === 0) return false;
      remaining = remaining.slice(consumed);
    }
    return remaining.length === 0;
  }

  /**
   * Phase B (read-only) of fixTocStructure: groups resolveTocRowElements'
   * own resolved rows into maximal contiguous runs per shared parent --
   * same findIndexRuns shape (reusing normalizeKidsForIndexScan as-is for
   * the per-parent /K normalization), with membership swapped from a raw-
   * tag regex to "this ref's own object number is one of the rows Phase A
   * already resolved for this page". A TOC page's own heading (/FRMH) and
   * any sub-heading splitting it into named groups (page 9's /H1A "List of
   * Figures" / "List of Tables") are never themselves TOC rows, so they
   * break a run exactly the way a non-IDX sibling already breaks an Index
   * run -- this is what correctly produces two separate /TOC elements on
   * page 9 (one per group) rather than one /TOC spanning both, or a
   * page-wide decline.
   */
  private findTocRuns(
    doc: PDFDocument,
    structRoot: PDFDict,
    index: TocStructIndex,
    structRootRef: PDFRef | null,
    rowRefNumbers: Set<number>,
  ): TocRun[] {
    const runs: TocRun[] = [];

    // Scans one node's own /K for a maximal run of rowRefNumbers kids,
    // flushing a TocRun whenever a non-row sibling breaks it -- same body
    // the original per-call traverseStructTree visitor ran, now applied to
    // the struct root once (traverseStructTree always visits it first, with
    // ref null, falling back to structRootRef) and then to every node in
    // the pre-built index, in the same document order the root traversal
    // would have visited them.
    const scanNode = (node: PDFDict, parentRef: PDFRef | null): void => {
      if (!parentRef) return;
      const kids = this.normalizeKidsForIndexScan(doc, node.get(PDFName.of('K')));
      let current: TocRunItem[] = [];
      const flush = () => {
        if (current.length > 0) {
          runs.push({ parentRef, parentDict: node, items: current });
        }
        current = [];
      };

      for (const kid of kids) {
        if (kid && rowRefNumbers.has(kid.ref.objectNumber)) {
          const rawTag = kid.dict.get(PDFName.of('S'))?.toString().replace(/^\//, '') ?? '';
          current.push({ ref: kid.ref, dict: kid.dict, rawTag });
        } else {
          flush();
        }
      }
      flush();
    };

    scanNode(structRoot, structRootRef);
    for (const { ref, dict } of index.allNodes) {
      scanNode(dict, ref);
    }

    return runs;
  }

  /**
   * Phase C of fixTocStructure: builds one run's own /TOC > /TOCI subtree
   * and splices it into the run's original parent, replacing the run in
   * place -- same splice-at-original-position mechanics as
   * applyIndexRunFix (authoritative rewrite of the parent's own /K, not
   * relying solely on reparentElement's own removeFromKids side effect,
   * which has a known bare-scalar-/K gap -- see that method's own doc
   * comment), minus the level-tracking stack and /LBody rename that method
   * needs and this one doesn't: each row's own flat content is already
   * exactly what a /TOCI needs, just under a new tag name.
   */
  private applyTocRunFix(doc: PDFDocument, run: TocRun): { ok: true } | { ok: false; reason: string } {
    const { parentRef, parentDict, items } = run;

    const originalParentK = parentDict.get(PDFName.of('K'));
    const originalEntries = originalParentK instanceof PDFArray
      ? originalParentK.asArray()
      : originalParentK !== undefined ? [originalParentK as PDFObject] : [];
    const lastItemRef = items[items.length - 1].ref;
    const lastIdx = originalEntries.findIndex((e) => e instanceof PDFRef && e.objectNumber === lastItemRef.objectNumber);
    const afterRefRaw = lastIdx !== -1 && lastIdx + 1 < originalEntries.length ? originalEntries[lastIdx + 1] : undefined;
    const afterRef = afterRefRaw instanceof PDFRef ? afterRefRaw : undefined;

    const pageRef = this.resolveElementPageRef(doc, items[0].dict);

    const createdRefs: PDFRef[] = [];
    const mutatedItems: TocRunItem[] = [];

    try {
      const tocDict = doc.context.obj({
        Type: PDFName.of('StructElem'),
        S: PDFName.of('TOC'),
        P: parentRef,
        ...(pageRef ? { Pg: pageRef } : {}),
      }) as PDFDict;
      const tocRef = doc.context.register(tocDict);
      createdRefs.push(tocRef);

      for (const item of items) {
        this.renameElement(doc, item.ref, 'TOCI');
        this.reparentElement(doc, item.ref, tocRef);
        mutatedItems.push(item);
      }

      // Authoritative rewrite of the ORIGINAL parent's own /K -- see
      // applyIndexRunFix's own doc comment for why this doesn't just trust
      // reparentElement's own removeFromKids side effect.
      const runRefNumbers = new Set(items.map((i) => i.ref.objectNumber));
      const currentKRaw = parentDict.get(PDFName.of('K'));
      const currentEntries = currentKRaw instanceof PDFArray
        ? currentKRaw.asArray()
        : currentKRaw !== undefined ? [currentKRaw as PDFObject] : [];
      const withoutRunItems = currentEntries.filter((e) => !(e instanceof PDFRef && runRefNumbers.has(e.objectNumber)));
      let spliceIdx = withoutRunItems.length;
      if (afterRef) {
        const idx = withoutRunItems.findIndex((e) => e instanceof PDFRef && e.objectNumber === afterRef.objectNumber);
        if (idx !== -1) spliceIdx = idx;
      }
      withoutRunItems.splice(spliceIdx, 0, tocRef);
      parentDict.set(PDFName.of('K'), doc.context.obj(withoutRunItems));

      if (!this.isReachableFromRoot(doc, tocRef)) {
        throw new Error('New /TOC element is not reachable from the structure tree root after splicing -- not committing');
      }

      return { ok: true };
    } catch (err) {
      for (const item of mutatedItems) {
        item.dict.set(PDFName.of('S'), PDFName.of(item.rawTag));
        item.dict.set(PDFName.of('P'), parentRef);
      }
      if (originalParentK !== undefined) parentDict.set(PDFName.of('K'), originalParentK);
      else parentDict.delete(PDFName.of('K'));
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * ROLEMAP-FOOTNOTE-FLATTENED fix. Target type by the document's declared
   * PDF/UA part: anything but PDF/UA-2 gets /Note plus a unique /ID per
   * instance (footnote-note-target.ts -- /FENote is not a standard type in
   * a PDF/UA-1, PDF 1.7 file). The rest of this comment describes the
   * PDF/UA-2 path.
   *
   * PDF/UA-2 path: Matterhorn 01-006 / PDF/UA-2 (ISO
   * 14289-2:2024) SS8.2.5.14 "Footnotes and Endnotes (FENote)". S4 Carlisle's
   * own manual QC report flagged footnotes as structurally non-conformant;
   * pdf-rolemap-integrity.validator.ts's own header comment explains why
   * this was left detect-only until now. This closes the SAFE, mechanically
   * groundable part of that gap -- see the "NOT attempted" paragraph below
   * for what deliberately remains open.
   *
   * Confirmed directly against veraPDF's own PDF/UA-2 validation-profile
   * rule source (verapdf-validation-profiles, PDF_UA/2/8.2 Logical
   * structure/8.2.5 .../8.2.5.14 Footnotes and Endnotes (FENote)/), not
   * guessed:
   *   - Rule 8.2.5.14-1 ("object=SENote", test "false"): "The Note standard
   *     structure type shall not be present in conforming documents unless
   *     role mapped to a structure element in the PDF 2.0 namespace" --
   *     i.e. bare /Note is an outright, unconditional failure under
   *     PDF/UA-2 for a document whose StructTreeRoot /Namespaces are
   *     PDF-2.0-rooted (true of every document this platform produces/
   *     remediates). /FENote -- PDF 2.0's own replacement for /Note,
   *     ISO 32000-2 SS14.8.4.1 -- carries no such prohibition. This is why
   *     the retarget below is /FENote, never /Note.
   *   - Rule 8.2.5.14-4 ("object=SEFENote"): "The value of the NoteType
   *     attribute of the FENote structure element shall be Footnote,
   *     Endnote or None" (test: `NoteType == 'Footnote' || NoteType ==
   *     'Endnote' || NoteType == 'None'`). The PDF Association's Tagged PDF
   *     School attribute reference (independently cross-checked, same
   *     answer both times) gives NoteType's owner as /FENote itself --
   *     i.e. the attribute dict is `<< /O /FENote /NoteType /Footnote >>`,
   *     NOT `/O /PDF2` or any other generic/dedicated owner name. Getting
   *     this owner key wrong would make the attribute invisible to any
   *     validator checking for it, per this task's own explicit warning --
   *     confirmed, not guessed. Value used here is /Footnote (not
   *     /Endnote): every raw-tagged instance this fix touches is an
   *     in-body footnote by construction (that's what TFN/"Trailing FootNote"-
   *     shaped custom styles are for in InDesign exports).
   *   - Rules 8.2.5.14-2 and -3 ("object=SEFENote", both marked
   *     `deferred="true"` in veraPDF's OWN profile XML -- i.e. not even
   *     veraPDF itself auto-checks these without extra tooling) require a
   *     BIDIRECTIONAL /Ref cross-reference: the in-body citing marker (a
   *     /Reference element) must /Ref the /FENote, and the /FENote must
   *     /Ref every /Reference that cites it. This codebase has NO in-body
   *     footnote-marker detector (the EPUB-only footnote-id-parity-
   *     validator.ts works on a completely different, non-PDF
   *     representation) -- building one is explicitly OUT OF SCOPE here.
   *     NOT ATTEMPTED, deliberately: no /Reference element is created, no
   *     /Ref entry is written anywhere. A document fixed by this method
   *     alone will still fail 8.2.5.14-2/-3 under a full PDF/UA-2 audit --
   *     a real, documented residual gap for a future, harder follow-on,
   *     not a bug in this one.
   *
   * Two independent mutations, both document-wide-safe by construction:
   *
   *   1. /RoleMap retarget (customTag -> /FENote): structurally identical
   *      in shape to fixDegenerateRoleMapEntry's own heading/caption
   *      retarget above -- ONE dict entry, same safety argument (every
   *      instance of this specific custom style was deliberately applied
   *      by the original author, so any RoleMap-resolving consumer now
   *      sees /FENote instead of /P wherever this style appears).
   *      Deliberately a SEPARATE method from fixDegenerateRoleMapEntry
   *      rather than extending its own category gate -- that method's own
   *      existing test ("refuses to fix a footnote-named custom tag") must
   *      keep failing for exactly the reason it already does (no single
   *      safe target existed before this method shipped); this is new,
   *      additional capability, not a loosening of that one's contract.
   *
   *   2. Per-instance NoteType attribute + best-effort /Lbl+/LBody split,
   *      for EVERY struct element found with a raw (pre-RoleMap) /S equal
   *      to the flagged custom tag, found document-wide via
   *      findRawTaggedElements:
   *        - writeNoteTypeAttribute always runs, unconditionally -- a
   *          RoleMap entry has nowhere to carry a structure ATTRIBUTE
   *          (only a type retarget), so this has to happen per-element
   *          regardless of whether the /Lbl split below succeeds.
   *        - attemptFootnoteLblSplit is best-effort, per-element,
   *          independently rolled back on its own failure (same "one
   *          element's problem never blocks the others" discipline as
   *          applyIndexRunFix above) -- NOT a prerequisite for this
   *          method's own overall success. It requires the element's own
   *          /K to be a MULTI-ENTRY array (>=2 top-level entries): real
   *          InDesign-tagged-PDF export typically puts an entire footnote
   *          paragraph -- number AND body -- in ONE marked-content run
   *          (one BDC/EMC span, one /K entry) unless a character-style
   *          break (e.g. the number set in a different run) forced a
   *          separate span. A single-entry /K is therefore the EXPECTED,
   *          common real-world shape, not an edge case -- and per this
   *          method's own MCID-safety contract (no new MCIDs, no
   *          content-stream byte ever written), that shape has NO
   *          structural split point available at all, so it's a real,
   *          accepted reason to decline the /Lbl wrap for that instance
   *          and fall back to RoleMap-retarget + NoteType only. When /K
   *          DOES have >=2 entries, the leading entry's own text is
   *          decoded (read-only -- findBdcTagSpanForMcid + a local
   *          BDC/EMC-depth-tracked scan over tokenize's own tokens to find
   *          the matching EMC, then extractArtifactTextRuns over exactly
   *          that span; falls back to extractTextFromStructElem +
   *          collectLeafMcids for a nested-struct-shaped entry -- see
   *          decodeFootnoteEntryText) and tested against
   *          FOOTNOTE_LABEL_PATTERN; a match splits entries[0] into a new
   *          /Lbl and the remaining entries into a new /LBody, both
   *          direct children of the (RoleMap-resolves-to-/FENote) element
   *          itself -- spec-allowed without an enclosing /L/LI (unlike
   *          this file's own rewrapListItems/fixIndexStructure list
   *          shapes, a footnote's /Lbl+/LBody pair is NOT inside an
   *          /L/LI). No match (decode failure, or the text isn't a bare
   *          number) declines cleanly, same "bail rather than guess"
   *          posture as locateXObjectInvocation's and findPrecedingColor's
   *          own doc comments.
   */
  fixFootnoteStructure(doc: PDFDocument, issue: AuditIssue): FixResult {
    const customTag = issue.element;
    if (!customTag) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue is missing element (the custom tag name)' };
    }

    const classification = classifyDegenerateRoleMapEntry(customTag);
    if (!classification || classification.category !== 'footnote') {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Not a footnote-shaped custom tag (category: ${classification?.category ?? 'unrecognized'})`,
      };
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No structure tree root found' };
    }

    const rmRaw = structRoot.get(PDFName.of('RoleMap'));
    const rm = rmRaw instanceof PDFRef ? doc.context.lookup(rmRaw) : rmRaw;
    if (!(rm instanceof PDFDict)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /RoleMap dict found on StructTreeRoot' };
    }

    const elements = this.findRawTaggedElements(doc, structRoot, customTag);
    if (elements.length === 0) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `No raw "/${customTag}"-tagged elements found in the structure tree -- /RoleMap declares it but no ` +
          'instance actually uses it (already fixed, or this issue is stale)',
      };
    }

    // Everything below is the PDF/UA-2 /FENote path. A document not
    // declaring PDF/UA-2 (Ninja's own output declares PDF/UA-1, PDF 1.7)
    // gets the PDF/UA-1 standard type /Note with a unique /ID per instance
    // instead -- see footnote-note-target.ts (QC Theme E, PR (f) part iii).
    if (declaredPdfUaPart(doc) !== 2) {
      const r = retargetFootnotesToNote(doc, structRoot, rm, customTag, elements.map((e) => e.ref));
      logger.info(`[StructureWriter] fixFootnoteStructure: ${r.after}`);
      return { issueId: issue.id, success: true, before: r.before, after: r.after };
    }

    const before = rm.get(PDFName.of(customTag))?.toString() ?? 'missing';
    rm.set(PDFName.of(customTag), PDFName.of('FENote'));

    const pageByRef = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
    const contentCache = new Map<number, string>();

    let lblWrapped = 0;
    const declines: string[] = [];
    for (const { ref, dict } of elements) {
      this.writeNoteTypeAttribute(doc, ref);
      const splitResult = this.attemptFootnoteLblSplit(doc, ref, dict, pageByRef, contentCache);
      if (splitResult.ok) lblWrapped++;
      else declines.push(splitResult.reason);
    }

    logger.info(
      `[StructureWriter] fixFootnoteStructure: /RoleMap "/${customTag}" ${before} -> /FENote; ` +
      `${elements.length} element(s), NoteType set on all, ${lblWrapped} /Lbl-wrapped`
    );

    return {
      issueId: issue.id,
      success: true,
      before: `/${customTag} -> ${before}, ${elements.length} raw-tagged element(s) with no /FENote type, no NoteType attribute, no /Lbl/LBody structure`,
      after: `/${customTag} -> /FENote; NoteType=/Footnote (/O /FENote) set on all ${elements.length} element(s); ` +
        `${lblWrapped}/${elements.length} also split into /Lbl + /LBody` +
        (declines.length > 0
          ? `; ${declines.length} retarget-+-NoteType-only (${declines[0]}${declines.length > 1 ? `, +${declines.length - 1} more` : ''})`
          : ''),
    };
  }

  /** Every struct element anywhere in the tree whose OWN raw /S (before RoleMap resolution) equals `rawTag` exactly -- same exact, case-sensitive key match fixDegenerateRoleMapEntry/the /RoleMap dict itself already use for this custom tag. */
  private findRawTaggedElements(doc: PDFDocument, structRoot: PDFDict, rawTag: string): Array<{ ref: PDFRef; dict: PDFDict }> {
    const found: Array<{ ref: PDFRef; dict: PDFDict }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sRaw = node.get(PDFName.of('S'));
      if (!sRaw) return;
      if (sRaw.toString().replace(/^\//, '') === rawTag) found.push({ ref, dict: node });
    });
    return found;
  }

  /**
   * Same as findRawTaggedElements, but matched case-INsensitively -- for
   * callers (resolveCitationDestination below) that are guessing at a
   * conventional custom-style NAME, not reading it back out of this
   * document's own /RoleMap dict the way fixDegenerateRoleMapEntry does.
   * Confirmed real on T3: its own bibliography uses the
   * lowercase custom style "/ref" (454 occurrences, role-mapping to generic
   * /P) -- findRawTaggedElements(doc, structRoot, 'REF') found zero matches
   * on this document even though a real, usable reference list exists,
   * silently declining every one of 60 CITATION-MISSING-LINK issues as
   * "no /REF entries" rather than the genuine ambiguous-match declines this
   * method is meant to reserve for. Same convention as pdf-rolemap-
   * integrity.validator.ts's own FOOTNOTE_PATTERN (`/^TFN$/i`) -- a
   * publisher's own custom-style spelling of a structural role varies in
   * case far more often than it varies in spelling.
   */
  private findRawTaggedElementsCaseInsensitive(doc: PDFDocument, structRoot: PDFDict, rawTag: string): Array<{ ref: PDFRef; dict: PDFDict }> {
    const target = rawTag.toLowerCase();
    const found: Array<{ ref: PDFRef; dict: PDFDict }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sRaw = node.get(PDFName.of('S'));
      if (!sRaw) return;
      if (sRaw.toString().replace(/^\//, '').toLowerCase() === target) found.push({ ref, dict: node });
    });
    return found;
  }

  /**
   * Writes `<< /O /FENote /NoteType /Footnote >>` into the element's own
   * /A (attributes). Same established shape as writeScopeAttribute/
   * makeTableAttrDict above (owner /Table, field /Scope) -- find-or-append
   * into whatever /A already holds (absent, a single dict ref, or an
   * array), never blindly overwriting an unrelated owner's attributes.
   */
  private writeNoteTypeAttribute(doc: PDFDocument, elementRef: PDFRef): void {
    const elem = doc.context.lookup(elementRef);
    if (!(elem instanceof PDFDict)) return;

    const makeAttrDict = (): PDFRef =>
      doc.context.register(doc.context.obj({ O: PDFName.of('FENote'), NoteType: PDFName.of('Footnote') }));

    const aRaw = elem.get(PDFName.of('A'));
    if (!aRaw) {
      elem.set(PDFName.of('A'), doc.context.obj([makeAttrDict()]));
      return;
    }
    if (aRaw instanceof PDFArray) {
      for (const item of aRaw.asArray()) {
        const obj = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (obj instanceof PDFDict && obj.get(PDFName.of('O'))?.toString() === '/FENote') {
          obj.set(PDFName.of('NoteType'), PDFName.of('Footnote'));
          return;
        }
      }
      aRaw.push(makeAttrDict());
      return;
    }
    if (aRaw instanceof PDFRef) {
      const aObj = doc.context.lookup(aRaw);
      if (aObj instanceof PDFDict && aObj.get(PDFName.of('O'))?.toString() === '/FENote') {
        aObj.set(PDFName.of('NoteType'), PDFName.of('Footnote'));
        return;
      }
      elem.set(PDFName.of('A'), doc.context.obj([aRaw, makeAttrDict()]));
      return;
    }
    elem.set(PDFName.of('A'), doc.context.obj([makeAttrDict()]));
  }

  /**
   * Best-effort, per-element /Lbl+/LBody split for one raw-tagged footnote
   * element -- see fixFootnoteStructure's own doc comment for the full
   * algorithm and why a single-entry /K is a real, accepted decline rather
   * than an edge case. Own try/catch + rollback (restores /K and any
   * reparented child's own /P, deletes every newly created element) so one
   * element's unexpected failure can never corrupt another's, nor leave
   * this one half-mutated -- same discipline as applyIndexRunFix above.
   */
  private attemptFootnoteLblSplit(
    doc: PDFDocument,
    elemRef: PDFRef,
    elem: PDFDict,
    pageByRef: Map<string, number>,
    contentCache: Map<number, string>,
  ): { ok: true } | { ok: false; reason: string } {
    const originalK = elem.get(PDFName.of('K'));
    const entries = originalK instanceof PDFArray
      ? originalK.asArray()
      : originalK !== undefined ? [originalK as PDFObject] : [];

    if (entries.length < 2) {
      return { ok: false, reason: 'single MCID/content run -- no structural split point without touching content-stream bytes' };
    }

    const pageRef = this.resolveElementPageRef(doc, elem);
    const labelText = this.decodeFootnoteEntryText(doc, entries[0], pageRef, pageByRef, contentCache);
    if (labelText === null) {
      return { ok: false, reason: "could not decode the leading content run's own text without content-stream evidence" };
    }
    const trimmed = labelText.trim();
    if (!FOOTNOTE_LABEL_PATTERN.test(trimmed)) {
      return { ok: false, reason: `leading content run ("${trimmed}") is not a bare numeric label -- declining rather than guessing` };
    }

    const createdRefs: PDFRef[] = [];
    const reparented: Array<{ dict: PDFDict; originalP: PDFObject | undefined }> = [];

    try {
      const lblEntries: Record<string, PDFObject> = { Type: PDFName.of('StructElem'), S: PDFName.of('Lbl'), P: elemRef };
      if (pageRef) lblEntries['Pg'] = pageRef;
      const lblRef = doc.context.register(doc.context.obj(lblEntries));
      createdRefs.push(lblRef);

      const lbodyEntries: Record<string, PDFObject> = { Type: PDFName.of('StructElem'), S: PDFName.of('LBody'), P: elemRef };
      if (pageRef) lbodyEntries['Pg'] = pageRef;
      const lbodyRef = doc.context.register(doc.context.obj(lbodyEntries));
      createdRefs.push(lbodyRef);

      const reparentIfStructChild = (raw: PDFObject, newParentRef: PDFRef): void => {
        const resolved = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
        if (resolved instanceof PDFDict && resolved.get(PDFName.of('S')) !== undefined) {
          reparented.push({ dict: resolved, originalP: resolved.get(PDFName.of('P')) });
          resolved.set(PDFName.of('P'), newParentRef);
        }
      };

      const bodyEntries = entries.slice(1);
      reparentIfStructChild(entries[0], lblRef);
      for (const e of bodyEntries) reparentIfStructChild(e, lbodyRef);

      doc.context.lookup(lblRef, PDFDict).set(PDFName.of('K'), entries[0]);
      doc.context.lookup(lbodyRef, PDFDict).set(
        PDFName.of('K'),
        bodyEntries.length === 1 ? bodyEntries[0] : doc.context.obj(bodyEntries),
      );
      elem.set(PDFName.of('K'), doc.context.obj([lblRef, lbodyRef]));

      if (!this.isReachableFromRoot(doc, lblRef) || !this.isReachableFromRoot(doc, lbodyRef)) {
        throw new Error('New /Lbl or /LBody element is not reachable from the structure tree root after splicing -- not committing');
      }

      return { ok: true };
    } catch (err) {
      if (originalK !== undefined) elem.set(PDFName.of('K'), originalK);
      else elem.delete(PDFName.of('K'));
      for (const { dict, originalP } of reparented) {
        if (originalP !== undefined) dict.set(PDFName.of('P'), originalP);
        else dict.delete(PDFName.of('P'));
      }
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Decodes one top-level /K entry's own text, read-only, never touching
   * content-stream bytes. Three shapes, in the order real documents
   * actually produce them:
   *   - a bare MCID integer -- decoded straight from the page's content
   *     stream (decodeMcidText) using the ELEMENT's own page.
   *   - an MCR dict (/MCID + optionally its own /Pg, no /S) -- same
   *     content-stream decode, using the MCR's own /Pg if present
   *     (overriding the element's), per spec allowance for a per-MCR page.
   *   - a nested struct element (has its own /S) -- tries
   *     extractTextFromStructElem first (cheap: /ActualText, /Alt, or a
   *     further-nested child already carrying one of those), and only
   *     falls back to decoding its own leaf MCIDs directly from the
   *     content stream (collectLeafMcids) when that comes back empty --
   *     i.e. composes from this file's two existing text-recovery
   *     strategies rather than inventing a third.
   * Returns null wherever no text could be recovered at all (never guesses
   * a value).
   */
  private decodeFootnoteEntryText(
    doc: PDFDocument,
    entryRaw: PDFObject,
    fallbackPageRef: PDFRef | undefined,
    pageByRef: Map<string, number>,
    contentCache: Map<number, string>,
  ): string | null {
    const resolved = entryRaw instanceof PDFRef ? doc.context.lookup(entryRaw) : entryRaw;

    if (resolved instanceof PDFNumber) {
      if (!fallbackPageRef) return null;
      return this.decodeMcidText(doc, resolved.asNumber(), fallbackPageRef, pageByRef, contentCache);
    }

    if (resolved instanceof PDFDict) {
      const mcidAttr = resolved.get(PDFName.of('MCID'));
      if (mcidAttr instanceof PDFNumber) {
        const pgRaw = resolved.get(PDFName.of('Pg'));
        const pageRef = pgRaw instanceof PDFRef ? pgRaw : fallbackPageRef;
        if (!pageRef) return null;
        return this.decodeMcidText(doc, mcidAttr.asNumber(), pageRef, pageByRef, contentCache);
      }

      // Nested struct element (has its own /S, no /MCID of its own).
      const viaAttr = this.extractTextFromStructElem(doc, resolved);
      if (viaAttr) return viaAttr;

      const nestedPageRef = this.resolveElementPageRef(doc, resolved) ?? fallbackPageRef;
      if (!nestedPageRef) return null;
      const mcids = this.collectLeafMcids(doc, resolved);
      if (mcids.length === 0) return null;
      const parts = mcids.map((m) => this.decodeMcidText(doc, m, nestedPageRef, pageByRef, contentCache) ?? '');
      return parts.join('');
    }

    return null;
  }

  /**
   * Decodes the actual shown text of one MCID's own marked-content span,
   * purely by reading the page's content stream -- never writes to it.
   * Composed entirely from this file's own already-imported primitives:
   * findBdcTagSpanForMcid locates the BDC opening; findMatchingEmcEnd (a
   * thin depth-tracked scan over tokenize's own tokens, mirroring
   * findRealTextSegmentsInSpan's own depth-counting shape for a different
   * purpose) locates the matching EMC; extractArtifactTextRuns decodes
   * every text-show operator strictly between the two. Per-page content
   * is decoded at most once (contentCache).
   */
  private decodeMcidText(
    doc: PDFDocument,
    mcid: number,
    pageRef: PDFRef,
    pageByRef: Map<string, number>,
    contentCache: Map<number, string>,
  ): string | null {
    const pageNumber = pageByRef.get(pageRef.toString());
    if (!pageNumber) return null;

    let content = contentCache.get(pageNumber);
    if (content === undefined) {
      content = decodePageContent(doc, pageNumber) ?? '';
      contentCache.set(pageNumber, content);
    }
    if (!content) return null;

    const span = findBdcTagSpanForMcid(content, mcid);
    if (!span) return null;

    const emcEnd = this.findMatchingEmcEnd(content, span.end);
    const runs = extractArtifactTextRuns(content, span.end, emcEnd);
    const text = runs.map((r) => r.text).join('');
    return text || null;
  }

  /**
   * Scans forward from `contentStart` (the first byte right after a BDC's
   * own opening sequence, i.e. findBdcTagSpanForMcid's own `end`) for the
   * EMC that closes it, tracking BDC/BMC-vs-EMC nesting depth over
   * tokenize's own tokens so a nested marked-content sequence inside this
   * one doesn't prematurely end the scan. Read-only -- the returned offset
   * is only ever used to BOUND a decode (extractArtifactTextRuns), never
   * to splice anything. Falls back to the end of the content string on an
   * unbalanced/malformed stream rather than guessing or throwing.
   */
  private findMatchingEmcEnd(content: string, contentStart: number): number {
    const tokens = tokenize(content.slice(contentStart));
    let depth = 1;
    for (const tk of tokens) {
      if (tk.t !== 'op') continue;
      if (tk.v === 'BDC' || tk.v === 'BMC') depth++;
      else if (tk.v === 'EMC') {
        depth--;
        if (depth === 0) return contentStart + tk.start;
      }
    }
    return content.length;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 6 — Composite: List Rewrap
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Wrap orphaned LI elements into a new L parent.
   * An "orphaned" LI is one whose direct parent is not an L element.
   *
   * MCID-safe: a new L container is created; the LI children (which hold MCIDs)
   * are reparented but their MCID bindings are not touched.
   *
   * @param issues - LIST-IMPROPER-MARKUP AuditIssues
   */
  rewrapListItems(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    // Find all LI elements whose parent is not an L
    const orphaned: Array<{ ref: PDFRef; parentRef: PDFRef; pageRef: PDFRef | undefined }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (sTag !== 'LI') return;

      const parentRaw = node.get(PDFName.of('P'));
      if (!(parentRaw instanceof PDFRef)) return;

      const parent = doc.context.lookup(parentRaw);
      if (!(parent instanceof PDFDict)) return;

      const parentTag = parent.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (parentTag === 'L') return; // Already correctly wrapped

      const pgRaw = node.get(PDFName.of('Pg'));
      orphaned.push({
        ref,
        parentRef: parentRaw,
        pageRef: pgRaw instanceof PDFRef ? pgRaw : undefined,
      });
    });

    if (orphaned.length === 0) {
      return issues.map(i => ({
        issueId: i.id, success: true,
        before: 'LI not wrapped in L', after: 'No orphaned LI elements found',
      }));
    }

    // Group consecutive LIs by shared parent (same parent ref object number)
    const byParent = new Map<number, typeof orphaned>();
    for (const li of orphaned) {
      const key = li.parentRef.objectNumber;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key)!.push(li);
    }

    let fixCount = 0;
    const errors: string[] = [];

    for (const [, lis] of byParent) {
      try {
        const lRef = this.createElement(doc, 'L', lis[0].parentRef, lis[0].pageRef);
        for (const li of lis) {
          this.reparentElement(doc, li.ref, lRef);
        }
        fixCount++;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    logger.info(`[StructureWriter] rewrapListItems: ${fixCount} group(s) wrapped`);
    return issues.map(i => ({
      issueId: i.id,
      success: fixCount > 0 && errors.length === 0,
      before: 'LI elements not wrapped in L container',
      after: fixCount > 0
        ? `Wrapped ${fixCount} group(s) of LI elements in new L containers`
        : 'No orphaned LI elements fixed',
      error: errors.length > 0 ? errors.join('; ') : undefined,
    }));
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 7 — Composite: Simple Table Header Fix
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Resolves an element's own /Pg, or (if absent) the first /Pg found in its
   * subtree. Some taggers (e.g. Seam C, confirmed via a real trial document)
   * never put /Pg on composite elements like /Table -- only on leaf row/cell
   * descendants (e.g. the first /TH) -- so a direct .get('Pg') is often empty
   * even though the element is unambiguously scoped to one page. Mirrors
   * pdfModifierService.resolveElementPageRef for the same reason.
   */
  private resolveElementPageRef(doc: PDFDocument, el: PDFDict, maxDepth = 6): PDFRef | undefined {
    const direct = el.get(PDFName.of('Pg'));
    if (direct instanceof PDFRef) return direct;
    if (maxDepth <= 0) return undefined;

    const children: PDFDict[] = [];
    const collect = (raw: PDFObject) => {
      const obj = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
      if (obj instanceof PDFDict) children.push(obj);
    };
    const k = el.get(PDFName.of('K'));
    if (k instanceof PDFArray) {
      k.asArray().forEach(collect);
    } else if (k) {
      collect(k as PDFObject);
    }

    for (const child of children) {
      const pg = child.get(PDFName.of('Pg'));
      if (pg instanceof PDFRef) return pg;
    }
    for (const child of children) {
      const nested = this.resolveElementPageRef(doc, child, maxDepth - 1);
      if (nested) return nested;
    }
    return undefined;
  }

  /**
   * Every leaf MCID this element's subtree references, walking /K
   * recursively -- both a bare integer entry (e.g. a /TD whose /K is just
   * `3`) and an MCR (marked-content reference) dict's own /MCID attribute.
   * Depth-bounded (8) purely as a recursion-safety guard, not a discovered
   * data boundary -- every real leaf MCID seen so far sits at depth 2-3
   * (e.g. Table > TR > TD > 3). Mirrors pdfModifierService.collectLeafMcids.
   */
  collectLeafMcids(doc: PDFDocument, el: PDFDict, maxDepth = 8, out: number[] = []): number[] {
    if (maxDepth <= 0) return out;
    const items: PDFObject[] = [];
    const k = el.get(PDFName.of('K'));
    if (k instanceof PDFArray) {
      k.asArray().forEach(item => items.push(item));
    } else if (k) {
      items.push(k as PDFObject);
    }

    for (const item of items) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (resolved instanceof PDFNumber) {
        out.push(resolved.asNumber());
      } else if (resolved instanceof PDFDict) {
        const mcidAttr = resolved.get(PDFName.of('MCID'));
        if (mcidAttr instanceof PDFNumber) {
          out.push(mcidAttr.asNumber());
        } else {
          this.collectLeafMcids(doc, resolved, maxDepth - 1, out);
        }
      }
    }
    return out;
  }

  /**
   * Verifies a structure element genuinely belongs to `targetPage` via
   * content-stream evidence, for elements resolveElementPageRef can't place
   * at all (no /Pg anywhere in its own subtree -- see that method's doc
   * comment). MCIDs are page-scoped by PDF spec, so a leaf MCID this element
   * references being opened (`<< /MCID n >> BDC`) in targetPage's own
   * content stream is real, spec-legal evidence the element's content lives
   * there, independent of whether any /Pg attribute exists at all. Mirrors
   * pdfModifierService.resolvesToPageViaMcid -- see its doc comment for the
   * full reasoning behind why this is deliberately only ever a fallback for
   * a missing /Pg (never an override of a confident, if perhaps mismatched,
   * one), and for why this requires a strict MAJORITY of leaf MCIDs to
   * match rather than just one (too weak -- MCID numbers are reused across
   * pages) or literally all of them (too strong -- breaks a table whose
   * rows genuinely straddle a page boundary, an already-known, documented
   * gap elsewhere in this codebase's table matching).
   */
  private resolvesToPageViaMcid(doc: PDFDocument, el: PDFDict, targetPage: number): boolean {
    const mcids = this.collectLeafMcids(doc, el);
    if (mcids.length === 0) return false;
    const pageMcids = pageContentMcids(doc, targetPage);
    if (!pageMcids) return false;
    const matchCount = mcids.filter(mcid => pageMcids.has(mcid)).length;
    return matchCount > mcids.length / 2;
  }

  /**
   * Locates the specific /Table structure element an issue's id refers to
   * (format "table_p{page}_{index}", optionally with a "_dupN" disambiguation
   * suffix from structureAnalyzerService -- both parse the same leading
   * page+index, which is all that's needed here). Filters all /Table
   * elements to the target page (via resolveElementPageRef, since a direct
   * /Pg is often absent) and indexes into that page's list in document
   * order, mirroring pdfModifierService.setTableSummary's targeting.
   *
   * Returns both the dict and its ref -- renameElement/reparentElement/
   * deleteElement all key off the ref, not the dict, so callers that need to
   * mutate the element itself (not just read it, as fixSimpleTableHeaders
   * originally only needed) require both.
   */
  private findTargetTable(doc: PDFDocument, structRoot: PDFDict, elementId: string | undefined): { dict: PDFDict; ref: PDFRef } | null {
    const match = elementId?.match(/table_p(\d+)_(\d+)/);
    if (!match) return null;
    const targetPage = parseInt(match[1], 10);
    const targetIndex = parseInt(match[2], 10);

    const allTables: Array<{ dict: PDFDict; ref: PDFRef }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const sTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (sTag === 'Table') allTables.push({ dict: node, ref });
    });

    let pageRef: PDFRef;
    try {
      pageRef = doc.getPage(targetPage - 1).ref;
    } catch {
      return null;
    }
    const tablesOnPage = allTables.filter(t => {
      const pg = this.resolveElementPageRef(doc, t.dict);
      // A confident (structure-tree-sourced) /Pg wins outright, matching or
      // not -- only fall back to MCID verification when there's no /Pg
      // anywhere in this table's own subtree to consult in the first place.
      if (pg) return pg.toString() === pageRef.toString();
      return this.resolvesToPageViaMcid(doc, t.dict, targetPage);
    });

    return tablesOnPage[targetIndex] ?? null;
  }

  /**
   * True if a StructElem's /K references the given MCID (bare number, array,
   * or MCR dict) -- mirrors pdf-modifier.service.ts's own structElemHasMcid
   * (that copy has the same indirect-reference gap this one just fixed;
   * left as-is there, out of scope for this file's own PR).
   *
   * Resolves /K itself, and each array entry, through doc.context.lookup
   * before matching -- this pdf-lib version (^1.17.1) does not auto-resolve
   * PDFRefs on .get(), and an indirect /K or indirect array entry is a
   * real, valid PDF shape (CodeRabbit finding on PR #555, confirmed real:
   * the direct-only version silently missed any struct element using one,
   * causing findStructElementByMcid to fail to find a real anchor that DID
   * reference the target MCID).
   */
  private structElemHasMcid(doc: PDFDocument, node: PDFDict, mcid: number): boolean {
    const kRaw = node.get(PDFName.of('K'));
    const k = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    if (k instanceof PDFNumber) return k.asNumber() === mcid;
    if (k instanceof PDFArray) {
      for (let i = 0; i < k.size(); i++) {
        const itemRaw = k.get(i);
        const item = itemRaw instanceof PDFRef ? doc.context.lookup(itemRaw) : itemRaw;
        if (item instanceof PDFNumber && item.asNumber() === mcid) return true;
        if (item instanceof PDFDict) {
          const mRaw = item.get(PDFName.of('MCID'));
          const m = mRaw instanceof PDFRef ? doc.context.lookup(mRaw) : mRaw;
          if (m instanceof PDFNumber && m.asNumber() === mcid) return true;
        }
      }
    }
    return false;
  }

  /**
   * One-time, whole-document index from page number -> that page's FIRST
   * and LAST struct element (in document/traversal order) with its own
   * direct /Pg pointing at that page. Built once per buildFigureFromImage
   * call (not re-walked per image) since a full struct-tree walk costs the
   * same regardless of how many images end up needing it.
   *
   * Deliberately direct-/Pg-only (no resolvesToPageViaMcid fallback, unlike
   * findStructElementByMcid/findTargetTable) -- this index is itself only a
   * last-resort anchor source (see buildFigureFromImage's own fallback,
   * below), so staying cheap and conservative here is the right trade:
   * missing an occasional /Pg-less element only means this fallback tries
   * the next-nearest page instead, never a wrong result.
   */
  private buildPageAnchorIndex(
    doc: PDFDocument,
    structRoot: PDFDict
  ): Map<number, { first: { dict: PDFDict; ref: PDFRef }; last: { dict: PDFDict; ref: PDFRef } }> {
    const pageNumberByRefKey = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageNumberByRefKey.set(p.ref.toString(), i + 1));

    const index = new Map<number, { first: { dict: PDFDict; ref: PDFRef }; last: { dict: PDFDict; ref: PDFRef } }>();
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const pg = node.get(PDFName.of('Pg'));
      if (!(pg instanceof PDFRef)) return;
      const pageNum = pageNumberByRefKey.get(pg.toString());
      if (pageNum === undefined) return;
      const entry = index.get(pageNum);
      if (!entry) {
        index.set(pageNum, { first: { dict: node, ref }, last: { dict: node, ref } });
      } else {
        // Pre-order traversal -> later writes are later in document order.
        entry.last = { dict: node, ref };
      }
    });
    return index;
  }

  /**
   * Finds the struct element on `pageNumber` whose /K references `mcid` --
   * resolves a "nearest tagged content" MCID (from figure-content-tagger.ts's
   * findNearestMcidForPosition) back to the real struct element to anchor a
   * new /Figure's placement near, via insertIntoKidsAfter. Page-filtered the
   * same way findTargetTable already is (confident /Pg first, MCID-verified
   * fallback for a /Pg-less subtree) -- reuses the same helpers, not a new
   * pattern.
   */
  private findStructElementByMcid(doc: PDFDocument, structRoot: PDFDict, pageNumber: number, mcid: number): { dict: PDFDict; ref: PDFRef } | null {
    let pageRef: PDFRef;
    try {
      pageRef = doc.getPage(pageNumber - 1).ref;
    } catch {
      return null;
    }
    let found: { dict: PDFDict; ref: PDFRef } | null = null;
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref || !this.structElemHasMcid(doc, node, mcid)) return;
      const pg = this.resolveElementPageRef(doc, node);
      const onPage = pg ? pg.toString() === pageRef.toString() : this.resolvesToPageViaMcid(doc, node, pageNumber);
      if (onPage) {
        found = { dict: node, ref };
        return true;
      }
    });
    return found;
  }

  /**
   * Builds a real /Figure struct element + MCID + /ParentTree wiring for a
   * genuinely-untagged image (the "no /Figure anywhere on the page" half of
   * the alt-text Figure-indexing investigation -- see figure-content-tagger.ts's
   * own doc comment and the session's plan file for the full reasoning).
   * Once this exists, pdf-modifier.service.ts's own setAltText already
   * correctly resolves and writes /Alt to it -- this method's only job is
   * making the Figure exist and correctly resolve, not writing alt text
   * itself.
   *
   * Placement: a genuinely-untagged image has no existing struct element
   * "about" it to anchor near the way buildTableFromLayout's MATTERHORN-15-001
   * case had (the spuriously-paired trivial box, PR #552) -- reconnaissance
   * (this session) confirmed the same flat-/Document landmine Slice 2d hit
   * (2278 direct children) makes raw geometric proximity unsafe to insert by
   * directly, but that insertIntoKidsAfter (anchor-relative insertion,
   * already built and battle-tested) is still the right tool once a real
   * anchor is found: locate the EXISTING tagged content nearest the image's
   * own position (findNearestMcidForPosition), resolve that back to its
   * owning struct element (findStructElementByMcid), and insert the new
   * Figure immediately after that element's own tree position. No distance
   * cutoff -- a distant anchor only costs reading-order quality, not
   * structural correctness (unlike Slice 2d's FIFO-shift bug, which
   * corrupted a DIFFERENT element's own classification; nothing analogous
   * is at stake here since no other element's role changes).
   *
   * Structurally simpler than buildTableFromLayout: a Figure is one leaf
   * element (its own /K holds the new MCID directly), no TR/TD/Span nesting
   * -- an image is one marked-content sequence, not a grid of cells.
   *
   * Same preflight-before-mutation discipline the Tables effort's later fix
   * rounds established (PR #552): resolve every entry's attach point AND
   * validate the page's /ParentTree shape BEFORE any content-stream
   * mutation; buffer results and only commit success once the final
   * per-page /ParentTree commit actually succeeds. On a late commit
   * failure, the newly-created (never-yet-reachable-from-anywhere-else)
   * Figure element is fully deleted via the existing deleteElement
   * primitive -- a cleaner mitigation than buildTableFromLayout's own
   * retag-to-Artifact trick, which had to repurpose an EXISTING element;
   * here there's nothing pre-existing to preserve, so full removal is safe
   * and leaves nothing misleading behind.
   *
   * @param images - each a real, position-known image (imageId in
   *   img_p{page}_{index}_{xObjectName} form, matching image-extractor.service.ts's
   *   own ImageInfo.id/position) confirmed to have NO resolvable /Figure
   *   today (e.g. via pdfModifierService.setAltText failing for it). The
   *   `index` slot is the occurrence ordinal (0-based) of this specific
   *   invocation among every same-named XObject invocation on the page --
   *   see ImageInfo's own doc comment -- used below to target the CORRECT
   *   `/xObjectName Do` when the same resource is invoked more than once on
   *   one page (a reused image, a normal authoring pattern), rather than
   *   bailing on the ambiguity the way a plain name-only lookup must.
   */
  async buildFigureFromImage(
    doc: PDFDocument,
    parsedPdf: ParsedPDF,
    images: Array<{ imageId: string; pageNumber: number; position: { x: number; y: number; width: number; height: number } }>
  ): Promise<FixResult[]> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return images.map(img => ({
        issueId: img.imageId, success: false, before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const byPage = new Map<number, typeof images>();
    for (const img of images) {
      const list = byPage.get(img.pageNumber) ?? [];
      list.push(img);
      byPage.set(img.pageNumber, list);
    }

    // Built once, used only by the no-anchor-on-this-page fallback below --
    // see buildPageAnchorIndex's own doc comment.
    const pageAnchorIndex = this.buildPageAnchorIndex(doc, structRoot);
    const totalPages = doc.getPages().length;

    const results: FixResult[] = [];

    for (const [pageNumber, pageImages] of byPage) {
      let pageContent: string | null;
      try {
        pageContent = decodePageContent(doc, pageNumber);
      } catch (err) {
        for (const img of pageImages) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (pageContent === null) {
        for (const img of pageImages) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: `No readable content stream for page ${pageNumber}` });
        }
        continue;
      }

      let pageRef: PDFRef;
      let pageHeight: number;
      try {
        const page = doc.getPage(pageNumber - 1);
        pageRef = page.ref;
        pageHeight = page.getHeight();
      } catch (err) {
        for (const img of pageImages) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }

      // Resolve EVERY entry's Do-invocation range AND attach point BEFORE
      // any mutation happens -- same "resolve everything first" discipline
      // that closed real bugs in buildTableFromLayout (PR #552): content-
      // stream mutation ahead of full validation risks orphan MCIDs for an
      // entry that can't complete.
      type ValidEntry = {
        img: (typeof images)[number];
        range: { start: number; end: number };
        anchorRef: PDFRef;
        parentRef: PDFRef;
        // 'before' means anchorRef is this new Figure's RIGHT neighbor (the
        // fallback crossed into a LATER page with no earlier content to
        // anchor after) -- every other case is 'after', the pre-existing
        // behavior. See the no-anchor-on-this-page fallback below.
        anchorMode: 'after' | 'before';
      };
      const validEntries: ValidEntry[] = [];
      let doStacks: Map<number, OpenMarkedContent[]> | null = null;
      let pageProps: Map<string, number | null> | null = null;
      let pageTreeArray: PDFArray | false | null = null;
      let pageRoleMap: Map<string, string> | null = null;
      for (const img of pageImages) {
        // The `index` slot is the occurrence ordinal (0-based) of THIS
        // specific invocation among every same-named XObject invocation on
        // the page (see ImageInfo's own doc comment in
        // image-extractor.service.ts), not just a disambiguation-free name --
        // passed through to locateXObjectInvocation so a reused image
        // resource (invoked more than once on one page, at different
        // positions) resolves to the CORRECT invocation instead of bailing
        // on the ambiguity a name-only lookup would hit.
        const idMatch = img.imageId.match(/^img_p\d+_(\d+)_(.+)$/);
        if (!idMatch) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: `Could not parse XObject name from imageId "${img.imageId}"` });
          continue;
        }
        const occurrence = parseInt(idMatch[1], 10);
        const xObjectName = idMatch[2];
        const range = locateXObjectInvocation(pageContent, xObjectName, occurrence);
        if (!range) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: `No "/${xObjectName} Do" invocation found at occurrence ${occurrence} on page ${pageNumber}` });
          continue;
        }
        // An image whose Do already sits inside a sequence carrying an MCID
        // (typically an existing Figure's) is already tagged, whatever the
        // caller's Figure lookup concluded -- wrapping it would nest a second
        // Figure MCID inside the first (QC Theme E, item 7). Reported as a
        // no-op skip (success, skipped), not a failure, and the page is left
        // untouched. The page's Do stacks come from one scan, built on first
        // use; the per-offset rescan is only a fallback for a range the
        // tokenizer didn't see as a real Do (e.g. the text sat in a string).
        // Named-form sequences (`/Tag /Name BDC`) are resolved through the
        // page's /Properties, the same way insertMarkedContentSpans's own
        // nesting guard resolves them (D-24) -- so an image this check lets
        // through is never one that guard then refuses for the whole page.
        doStacks ??= xObjectInvocationStacks(pageContent);
        pageProps ??= pagePropertyMcids(doc, pageNumber);
        const props = pageProps;
        const doStack = doStacks.get(range.start) ?? markedContentStackAt(pageContent, range.start);
        const enclosing = innermostMcid(doStack, name => props.get(name) ?? null);
        if (enclosing) {
          // An MCID found only through a named property list (D-24) counts as
          // already tagged only if a structure element really owns it (its
          // /ParentTree slot). An orphaned one is not a Figure, and wrapping
          // it would still nest: decline (manual), so the alt-text suggestion
          // fails honestly instead of closing as already tagged. (An inline
          // /MCID keeps the existing Theme E skip unchanged.)
          const namedOnly = innermostMcid(doStack) === null;
          pageTreeArray ??= namedOnly ? (this.resolveParentTreePageArray(doc, pageNumber) ?? false) : null;
          const slot = pageTreeArray && enclosing.mcid < pageTreeArray.size() ? pageTreeArray.get(enclosing.mcid) : undefined;
          if (namedOnly && (!(slot instanceof PDFRef) || !this.ownsMcidOnPage(doc, slot, enclosing.mcid, pageRef))) {
            results.push({
              issueId: img.imageId, success: false, declined: true, before: 'orphaned marked content', after: 'unchanged',
              error: `Figure declined (manual): "/${xObjectName} Do" on page ${pageNumber} is inside marked content (/${enclosing.tag} MCID ${enclosing.mcid}) that no structure element owns; a new Figure there would nest one MCID inside another, so tag it by hand`,
            });
            continue;
          }
          // Owned, but by something other than a Figure (e.g. a /P holding
          // the image): there is no Figure to carry the alt text, and a new
          // one would still nest. Decline (manual) rather than report it as
          // an existing Figure.
          if (namedOnly && slot instanceof PDFRef) {
            pageRoleMap ??= this.buildRoleMap(doc, structRoot);
            const ownerRole = this.resolvedRole(doc, slot, pageRoleMap);
            if (ownerRole !== 'Figure') {
              results.push({
                issueId: img.imageId, success: false, declined: true, before: 'tagged as non-figure content', after: 'unchanged',
                error: `Figure declined (manual): "/${xObjectName} Do" on page ${pageNumber} is inside marked content (MCID ${enclosing.mcid}) owned by a /${ownerRole ?? 'unknown'} element, not a Figure; a new Figure there would nest one MCID inside another, so give the image a Figure with alt text by hand`,
              });
              continue;
            }
          }
          results.push({
            issueId: img.imageId, success: true, skipped: true, before: 'already tagged',
            after: `unchanged: "/${xObjectName} Do" on page ${pageNumber} is already inside tagged content (/${enclosing.tag} MCID ${enclosing.mcid}) -- no second Figure MCID nested inside it`,
          });
          continue;
        }
        // Try every nearby-text MCID candidate, nearest first, not just the
        // single closest one (real investigation finding, T3/X7
        // jobs, 2026-11-20: the single nearest MCID can itself be orphaned
        // -- opened in the content stream but never linked into the
        // structure tree -- even while OTHER real tagged content sits a
        // little farther away on the exact same page).
        const candidates = await findNearestMcidCandidatesForPosition(parsedPdf, pageNumber, img.position);
        let anchor: { dict: PDFDict; ref: PDFRef } | null = null;
        for (const candidate of candidates) {
          anchor = this.findStructElementByMcid(doc, structRoot, pageNumber, candidate.mcid);
          if (anchor) break;
        }
        let anchorMode: 'after' | 'before' = 'after';

        if (!anchor) {
          // Nothing on this exact page resolves at all (either no nearby
          // MCID was found, or every candidate found was itself orphaned) --
          // last resort: the nearest OTHER page (either direction) that has
          // ANY resolvable struct element, via the whole-document index
          // built once above. Prefers an earlier page (anchor AFTER its
          // last element, preserving forward reading order) over a later
          // one at the same distance (anchor BEFORE its first element).
          // Bounded by the document's own page count -- not an arbitrary
          // cutoff, just "can't search past the ends of the document."
          for (let distance = 1; distance <= totalPages && !anchor; distance++) {
            const before = pageAnchorIndex.get(pageNumber - distance);
            if (before) {
              anchor = before.last;
              anchorMode = 'after';
              break;
            }
            const after = pageAnchorIndex.get(pageNumber + distance);
            if (after) {
              anchor = after.first;
              anchorMode = 'before';
              break;
            }
          }
        }

        if (!anchor) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: `No existing tagged content found anywhere in the document to anchor placement near for page ${pageNumber}` });
          continue;
        }
        const parentRaw = anchor.dict.get(PDFName.of('P'));
        if (!(parentRaw instanceof PDFRef)) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: 'Anchor struct element has no /P (parent) entry' });
          continue;
        }
        // Preflight what insertIntoKidsAfter/insertIntoKidsBefore itself
        // would need to succeed -- a property of the document as it already
        // stands (nothing mutates this parent's /K between here and the
        // actual insertion below), fully knowable up front. kContainsChild
        // accepts a single-child struct element's legitimate SCALAR /K (per
        // spec, not wrapped in an array) too -- both insertion primitives
        // now promote that shape to a real array rather than declining (see
        // their own doc comments); this preflight must agree exactly with
        // what they will actually do, or a page that WOULD now succeed would
        // still wrongly decline here first.
        const parentDict = doc.context.lookup(parentRaw);
        if (!(parentDict instanceof PDFDict)) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: 'Anchor parent does not resolve to a dictionary' });
          continue;
        }
        const parentK = parentDict.get(PDFName.of('K'));
        if (!this.kContainsChild(parentK, anchor.ref)) {
          results.push({ issueId: img.imageId, success: false, before: 'unknown', after: 'unknown', error: 'Anchor not found in its own parent /K (neither as an array member nor as a matching scalar)' });
          continue;
        }
        validEntries.push({ img, range, anchorRef: anchor.ref, parentRef: parentRaw, anchorMode });
      }

      if (validEntries.length === 0) continue;

      // Content-range order, not input order (Codex/CodeRabbit finding on
      // PR #555, confirmed real): insertMarkedContentSpans itself assigns
      // MCIDs in byte-offset order regardless of what order requests are
      // built in, and -- more importantly -- when two images share the same
      // nearest anchor, chaining each subsequent Figure after the
      // PREVIOUSLY inserted one (see the per-entry loop below) only
      // produces correct reading order if entries are processed in the same
      // order their content actually appears on the page.
      validEntries.sort((a, b) => a.range.start - b.range.start);

      // Preflight the page's /ParentTree shape BEFORE the content-stream
      // mutation below -- same reasoning as buildTableFromLayout's own
      // preflight (PR #552, CodeRabbit pushback): every failure mode
      // resolveParentTreeNumsArray checks is a property of the document as
      // it already stands, knowable up front.
      let parentTreePageSize: number;
      try {
        parentTreePageSize = this.getPageParentTreeArraySize(doc, pageNumber);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        for (const ve of validEntries) {
          results.push({ issueId: ve.img.imageId, success: false, before: 'unknown', after: 'unknown', error: message });
        }
        continue;
      }

      // Only NOW does the content stream get rewritten -- every entry
      // reaching this point already has a confirmed Do-invocation range and
      // a resolvable attach point. Tagged /Figure, matching real-world PDF/UA
      // convention (the marked-content tag matches the struct role) rather
      // than reusing the generic /Span default.
      const requests: RangeInsertionRequest[] = validEntries.map((ve, i) => ({ range: ve.range, id: String(i) }));
      let inserted: InsertedSpan[];
      try {
        // minNextMcid: the page's real /ParentTree array length, resolved
        // above -- see getPageParentTreeArraySize's own doc comment for why
        // a content-stream-only scan can undercount this.
        inserted = insertMarkedContentSpans(doc, pageNumber, requests, 'Figure', parentTreePageSize);
      } catch (err) {
        for (const ve of validEntries) {
          results.push({ issueId: ve.img.imageId, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      const mcidById = new Map(inserted.map(s => [s.id!, s.mcid]));

      const pageParentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
      // Buffered rather than pushed straight into `results` -- same reason
      // as buildTableFromLayout's own pageResults: the /ParentTree commit
      // for the whole page hasn't happened yet when each Figure is built.
      const pageResults: FixResult[] = [];
      const figureRefsByIndex = new Map<number, PDFRef>();
      // Group A fix (Codex/CodeRabbit finding on PR #555, confirmed real):
      // when two images resolve to the SAME nearest anchor, chain each
      // subsequent Figure after the PREVIOUSLY inserted one for that
      // anchor, not the original anchor every time -- otherwise every
      // insertion targets the same fixed point and later entries land
      // BEFORE earlier ones (content order [A,B] -> structure order
      // [anchor,B,A]), reversing reading order for screen readers. Keyed by
      // object number since PDFRef doesn't have a canonical string key this
      // file already uses elsewhere.
      const lastInsertedByAnchor = new Map<number, PDFRef>();

      // A single unhandled per-entry failure invalidates the WHOLE page's
      // batch, not just that entry (Codex/CodeRabbit finding on PR #555,
      // confirmed real) -- every failure mode insertIntoKidsAfter itself can
      // hit is now preflighted above, so reaching this catch means something
      // genuinely unexpected happened; treat it exactly like a failed final
      // /ParentTree commit below (full rollback), for the same reason: an
      // entry already built here shares the SAME page content-stream
      // mutation as every sibling entry on this page, so a partial, silently
      // inconsistent result would be worse than failing the whole page.
      let pageFailureMessage: string | null = null;

      for (let i = 0; i < validEntries.length; i++) {
        const ve = validEntries[i];
        try {
          const mcid = mcidById.get(String(i));
          if (mcid === undefined) {
            pageResults.push({ issueId: ve.img.imageId, success: false, before: 'unknown', after: 'unknown', error: 'MCID missing from insertMarkedContentSpans result' });
            continue;
          }
          // /A/BBox, matching the shape every correctly-tagged (InDesign-
          // native) /Figure in a real document already carries. Real
          // incident (T1.pdf, 2026-11-09): PAC
          // flagged "'Figure' element on a single page with no bounding box"
          // for all 4 Figures this method had created -- it never wrote /A
          // at all, even though img.position already carries the exact
          // geometry needed. position is top-left-origin (image-extractor
          // .service.ts's own extractImagePlacementsFromContent computes it
          // as `viewport.height - maxY` from the image's transformed
          // corners, flipping native bottom-left PDF space) -- /BBox needs bottom-left-origin PDF points, same
          // pageHeight - y flip pdf-form.validator.ts's own buildBoundingBox
          // already uses for the identical conversion.
          const { x, y, width, height } = ve.img.position;
          const bbox = doc.context.obj([x, pageHeight - (y + height), x + width, pageHeight - y]);
          const figureObj = doc.context.obj({
            Type: PDFName.of('StructElem'),
            S: PDFName.of('Figure'),
            P: ve.parentRef,
            Pg: pageRef,
            K: PDFNumber.of(mcid),
            A: doc.context.obj({ O: PDFName.of('Layout'), BBox: bbox, Placement: PDFName.of('Block') }),
          });
          const figureRef = doc.context.register(figureObj as PDFDict);
          figureRefsByIndex.set(i, figureRef);

          const anchorKey = ve.anchorRef.objectNumber;
          const previouslyInserted = lastInsertedByAnchor.get(anchorKey);
          if (previouslyInserted) {
            // Second+ entry chained onto this anchor always goes AFTER the
            // previously-inserted sibling, regardless of the anchor's own
            // mode -- for 'before' mode this still lands correctly between
            // the first-inserted Figure and the original anchor.
            this.insertIntoKidsAfter(doc, ve.parentRef, previouslyInserted, figureRef);
          } else if (ve.anchorMode === 'before') {
            this.insertIntoKidsBefore(doc, ve.parentRef, ve.anchorRef, figureRef);
          } else {
            this.insertIntoKidsAfter(doc, ve.parentRef, ve.anchorRef, figureRef);
          }
          lastInsertedByAnchor.set(anchorKey, figureRef);

          pageParentTreeEntries.push({ mcid, structElementRef: figureRef });
          pageResults.push({
            issueId: ve.img.imageId,
            success: true,
            before: 'Untagged image (no /Figure)',
            after: `Built Figure element, MCID ${mcid}`,
          });
        } catch (err) {
          pageFailureMessage = err instanceof Error ? err.message : String(err);
          break;
        }
      }

      if (pageFailureMessage !== null) {
        // Full rollback (Codex/CodeRabbit finding on PR #555, confirmed
        // real and, unlike buildTableFromLayout's analogous residual risk
        // -- issue #553 -- genuinely achievable here): this page has exactly
        // ONE content-stream rewrite for its whole batch (the single
        // insertMarkedContentSpans call above), so restoring the captured
        // pre-mutation pageContent undoes ALL of this page's Figure
        // insertions at once, not just the struct-tree side deleteElement
        // already cleans up.
        writePageContent(doc, pageNumber, pageContent);
        for (const figureRef of figureRefsByIndex.values()) {
          this.deleteElement(doc, figureRef);
        }
        for (const ve of validEntries) {
          results.push({ issueId: ve.img.imageId, success: false, before: 'unknown', after: 'unknown', error: pageFailureMessage });
        }
        continue;
      }

      // The one combined per-page ParentTree commit -- same reasoning as
      // buildTableFromLayout's own: insertMarkedContentSpans assigns MCIDs
      // in content-stream byte-offset order across the whole page's batch,
      // not grouped by entry, so extendParentTree must be called once with
      // everything sorted by MCID, not once per entry.
      if (pageParentTreeEntries.length > 0) {
        pageParentTreeEntries.sort((a, b) => a.mcid - b.mcid);
        try {
          this.extendParentTree(doc, pageNumber, pageParentTreeEntries);
          results.push(...pageResults);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Full rollback here too, not just struct-tree cleanup (Codex/
          // CodeRabbit finding on PR #555, confirmed real): deleteElement
          // alone leaves this page's BDC/EMC + MCID marks sitting in the
          // content stream with no owning struct element -- restore the
          // ORIGINAL content first, matching the per-entry rollback above.
          writePageContent(doc, pageNumber, pageContent);
          pageResults.forEach((r, i) => {
            if (!r.success) return;
            const figureRef = figureRefsByIndex.get(i);
            if (figureRef) this.deleteElement(doc, figureRef);
          });
          for (const r of pageResults) {
            results.push(r.success ? { ...r, success: false, error: message } : r);
          }
        }
      } else {
        results.push(...pageResults);
      }
    }

    return results;
  }

  /**
   * Wraps a mis-placed bare MCID (one that implicitly inherits its owning
   * struct element's own /Pg but doesn't actually exist on that page's
   * content stream) into a proper MCR dict declaring the correct /Pg --
   * see mcid-page-mismatch.ts's own header comment for the full real
   * incident and exact shape this fixes.
   *
   * Re-runs findMcidPageMismatches fresh (never trusts the issue's own
   * analysis-time snapshot) and only mutates if the EXACT same (page,
   * mcid) pair is still found -- matching this file's "always re-confirm
   * at apply time" discipline elsewhere (findTargetTable, resolveFigureForImage).
   * No /ParentTree change needed: the correct page's own ParentTree slot
   * for this MCID already correctly points at this struct element (the
   * defect is purely in the downward /K direction), confirmed live for
   * the real incident this was built for.
   */
  fixMcidPageMismatch(doc: PDFDocument, issue: AuditIssue): FixResult {
    const match = issue.element ? /^mcid-mismatch_p(\d+)_mc(\d+)$/.exec(issue.element) : null;
    if (!match) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` };
    }
    const wrongPage = parseInt(match[1], 10);
    const mcid = parseInt(match[2], 10);

    const mismatches = findMcidPageMismatches(doc);
    const target = mismatches.find(m => m.wrongPage === wrongPage && m.mcid === mcid);
    if (!target) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a page mismatch for MCID ${mcid} on page ${wrongPage} -- may already be fixed, or the document changed`,
      };
    }

    let correctPageRef: PDFRef;
    try {
      correctPageRef = doc.getPage(target.correctPage - 1).ref;
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    const mcrDict = doc.context.obj({ Type: PDFName.of('MCR'), Pg: correctPageRef, MCID: PDFNumber.of(mcid) });
    target.kArray.set(target.entryIndex, mcrDict);

    return {
      issueId: issue.id,
      success: true,
      before: `Bare MCID ${mcid} implicitly on page ${wrongPage} (doesn't exist in that page's content)`,
      after: `Wrapped as an MCR dict pointing to page ${target.correctPage} (where MCID ${mcid} actually exists)`,
    };
  }

  /**
   * Relocates a top-level struct-tree sibling that is array-positioned
   * AFTER the document's own main flow container despite its own content
   * range falling entirely inside that container's span -- see
   * reading-order-float.ts's own header comment for the full real
   * incident (a QC corpus title): struct elements for front-of-document
   * content were placed after the main flow container, and for the
   * exact detection algorithm.
   *
   * Re-runs findFloatInterruptions fresh (never trusts the issue's own
   * analysis-time snapshot) and only mutates if the EXACT same misplaced
   * element -- matched by its own indirect object number, encoded in
   * issue.element -- still resolves to a confirmed interruption WITH an
   * anchor. Matches this file's "always re-confirm at apply time"
   * discipline elsewhere (fixMcidPageMismatch, findTargetTable,
   * resolveFigureForImage).
   *
   * Struct-tree-only: no content-stream bytes touched, no MCID
   * renumbering, no /ParentTree change needed (a struct element's
   * /ParentTree reachability is by object reference, not by where in the
   * /K tree it's nested, so relocating it within the tree doesn't affect
   * ParentTree validity at all). The mutation is removing misplacedRef
   * from its current parent's /K array, inserting it into containerRef's
   * /K array immediately after the confirmed anchor sibling -- exactly
   * insertIntoKidsAfter's own established shape, reused verbatim rather
   * than duplicated -- and updating misplacedRef's own /P to containerRef,
   * matching every other insertIntoKidsAfter call site in this file.
   *
   * The /P update was missing from the first shipped version -- real,
   * confirmed-live regression (T1.pdf's own
   * PAC re-run after this fix applied): veraPDF's "Structure element
   * refers to a different parent than the actual parent" checkpoint
   * flagged exactly the 49 relocated elements (Story/Figure/TX/H2/TXL),
   * each still carrying its PRE-relocation /P even though its real
   * position in the /K tree had moved. Confirmed independently via a
   * direct tree walk of the real remediated file: 49 of 49 mismatches,
   * all on objects this fix had moved.
   *
   * With `batch` (an apply round's one scan, see
   * reading-order-float-batch.ts) the scan isn't repeated: the recorded
   * move is re-validated against the current tree and declined as a
   * "Stale batch result" when it no longer holds, and the float goes after
   * any earlier-content floats the batch already placed at that anchor.
   */
  fixReadingOrderFloatInterruption(doc: PDFDocument, issue: AuditIssue, batch?: FloatInterruptionBatch): FixResult {
    const match = issue.element ? /^float-interruption_r(\d+)$/.exec(issue.element) : null;
    if (!match) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` };
    }
    const objectNumber = parseInt(match[1], 10);

    const target = batch
      ? batch.byObjectNumber.get(objectNumber)
      : findFloatInterruptions(doc).find(f => f.misplacedRef.objectNumber === objectNumber);
    if (!target) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a float interruption for object ${objectNumber} -- may already be fixed, or the document changed`,
      };
    }
    if (!target.anchor) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `No unambiguous splice point for object ${objectNumber} -- its range doesn't fall cleanly between two consecutive children at any level inside /${target.containerS}`,
      };
    }

    if (batch) {
      const stale = staleFloatReason(doc, target);
      if (stale) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Stale batch result: ${stale} -- left for next round` };
      }
    }
    const afterRef = batch ? floatInsertionAnchor(doc, target, batch) : target.anchor.afterRef;

    const spliceParent = target.anchor.spliceParent;
    const spliceParentDict = doc.context.lookup(spliceParent);
    const spliceParentTag = spliceParentDict instanceof PDFDict
      ? (spliceParentDict.get(PDFName.of('S'))?.toString().replace(/^\//, '') ?? 'Unknown')
      : 'Unknown';

    try {
      this.removeFromKids(doc, target.parentRef, target.misplacedRef);
      this.insertIntoKidsAfter(doc, spliceParent, afterRef, target.misplacedRef);
      const misplacedDict = doc.context.lookup(target.misplacedRef);
      if (misplacedDict instanceof PDFDict) {
        misplacedDict.set(PDFName.of('P'), spliceParent);
      }
      batch?.placed.set(objectNumber, target.first);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    return {
      issueId: issue.id,
      success: true,
      before: `/${target.misplacedS} (page${target.minPage === target.maxPage ? ` ${target.minPage}` : `s ${target.minPage}-${target.maxPage}`}) was a top-level sibling positioned after /${target.containerS}'s entire remaining span`,
      after: `Relocated into /${spliceParentTag}'s own /K array, immediately after its confirmed neighbor there`,
    };
  }

  /**
   * STRUCTURE-ELEMENT-WRONG-PARENT -- see structure-parent-mismatch.ts's own
   * doc comment for the full real incident. Always unambiguous: sets the
   * element's /P to whatever dict's own /K array actually, currently
   * contains it, re-confirmed fresh against the CURRENT document rather
   * than trusting a stale analysis-time result -- same convention as
   * fixReadingOrderFloatInterruption above (a prior fix in the same batch
   * may have already moved this exact element again, or fixed it).
   */
  fixStructureElementWrongParent(doc: PDFDocument, issue: AuditIssue): FixResult {
    const match = issue.element ? /^parent-mismatch_r(\d+)$/.exec(issue.element) : null;
    if (!match) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` };
    }
    const objectNumber = parseInt(match[1], 10);

    const mismatches = findStructureParentMismatches(doc);
    const target = mismatches.find(m => m.ref.objectNumber === objectNumber);
    if (!target) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a /P mismatch for object ${objectNumber} -- may already be fixed, or the document changed`,
      };
    }

    const dict = doc.context.lookup(target.ref);
    if (!(dict instanceof PDFDict)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Object ${objectNumber} does not resolve to a dictionary` };
    }
    dict.set(PDFName.of('P'), target.actualParentRef);

    return {
      issueId: issue.id,
      success: true,
      before: `/${target.tag}'s own /P pointed at object ${target.declaredParentRef.objectNumber}`,
      after: `/P corrected to object ${target.actualParentRef.objectNumber} (/${target.actualParentS}), matching its real structure-tree position`,
    };
  }

  /**
   * SPAN-ILLEGAL-NESTING auto-fix -- see span-illegal-nesting.ts's own doc
   * comment for the full S4 QC finding and scope (Span only, clean-dissolve
   * cases only). Dissolves the Span: its own illegal child/children are
   * promoted to sit directly under the Span's real parent, in the Span's
   * own former position (preserving document order), and the Span dict
   * itself is left unreferenced (ordinary, harmless PDF garbage -- the same
   * convention every other dissolve/relocate fixer in this file already
   * follows; nothing else in the document still points at it once its own
   * one /K entry in the parent is replaced).
   *
   * Each promoted child's own /P is updated to the new parent -- without
   * this, pdf-structure-parent-mismatch.validator.ts would immediately
   * re-flag every one of them next audit (its own real incident, PR #829,
   * is exactly a fixer that moved /K entries without updating /P).
   *
   * Re-confirms the violation fresh via findSpanIllegalNestingViolations at
   * apply time (not trusting the audit-time snapshot) -- same "bail rather
   * than guess" posture as fixStructureElementWrongParent above and every
   * other mechanical fixer in this file.
   */
  fixSpanIllegalNesting(doc: PDFDocument, issue: AuditIssue): FixResult {
    const match = issue.element ? /^span-illegal-nesting_r(\d+)$/.exec(issue.element) : null;
    if (!match) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` };
    }
    const objectNumber = parseInt(match[1], 10);

    const violations = findSpanIllegalNestingViolations(doc);
    const target = violations.find(v => v.spanRef.objectNumber === objectNumber);
    if (!target) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a Span-illegal-nesting violation for object ${objectNumber} -- may already be fixed, or the document changed`,
      };
    }
    if (!target.autoFixable) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: 'Not auto-fixable -- this Span mixes legitimate inline content with the illegal child(ren), or its parent cannot directly hold the dissolved content',
      };
    }

    const parent = doc.context.lookup(target.parentRef);
    if (!(parent instanceof PDFDict)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span\'s own parent does not resolve to a dictionary' };
    }

    const k = parent.get(PDFName.of('K'));
    const replacement = target.illegalChildRefs;

    if (k instanceof PDFRef && k.objectNumber === target.spanRef.objectNumber) {
      parent.set(PDFName.of('K'), replacement.length === 1 ? replacement[0] : doc.context.obj(replacement));
    } else if (k instanceof PDFArray) {
      const arr = k.asArray();
      const idx = arr.findIndex(item => item instanceof PDFRef && item.objectNumber === target.spanRef.objectNumber);
      if (idx === -1) {
        return {
          issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
          error: 'Span no longer found in its parent\'s /K array -- may already be fixed, or the document changed',
        };
      }
      const newArr = [...arr.slice(0, idx), ...replacement, ...arr.slice(idx + 1)];
      parent.set(PDFName.of('K'), doc.context.obj(newArr));
    } else {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span\'s parent /K is neither a matching scalar nor an array' };
    }

    for (const childRef of replacement) {
      const childDict = doc.context.lookup(childRef);
      if (childDict instanceof PDFDict) {
        childDict.set(PDFName.of('P'), target.parentRef);
      }
    }

    logger.info(`[StructureWriter] fixSpanIllegalNesting: dissolved /Span (object ${objectNumber}), promoted ${replacement.length} child element(s) (/${target.illegalChildTags.join(', /')}) to its parent (/${target.parentS ?? 'StructTreeRoot'})`);

    return {
      issueId: issue.id,
      success: true,
      before: `/Span (object ${objectNumber}) wrapped ${target.illegalChildTags.length} illegal child element(s) (/${target.illegalChildTags.join(', /')})`,
      after: `Span dissolved -- child element(s) promoted directly under /${target.parentS ?? 'StructTreeRoot'}`,
    };
  }

  /**
   * QC F-15: a /P wrapper whose only children are /Table elements is
   * removed, and the table(s) take its place in its parent's /K, with each
   * table's /P updated (the same reparenting care as fixSpanIllegalNesting
   * above). Re-confirmed fresh via findTablesInParagraphs at apply time;
   * only the clean shape (see table-in-paragraph.ts) is ever changed.
   *
   * A table without its own /Pg inherited the page from the wrapper, so
   * the wrapper's /Pg is copied onto it. An indirect /K array in the
   * parent is updated in place (struct elements own their /K; a /K array
   * shared between two elements would be malformed and is not handled).
   *
   * `precomputed` is the round's own findTablesInParagraphs result,
   * computed once (a title can have 100+ of these, and a full tree walk per
   * issue cost seconds a round). Its target is re-checked cheaply against
   * the current tree -- the wrapper is still in its parent's /K and still
   * holds exactly those tables -- and a target an earlier fix in the same
   * round changed fails with the "Stale batch result:" prefix, like
   * fixDuplicateFigureTiles. Without it (single-suggestion apply), the
   * tree is walked fresh.
   */
  fixTableInParagraph(doc: PDFDocument, issue: AuditIssue, precomputed?: TableInParagraph[]): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });
    const match = issue.element ? /^table-in-paragraph_r(\d+)$/.exec(issue.element) : null;
    if (!match) return fail(`Unrecognized element id "${issue.element}"`);
    const objectNumber = parseInt(match[1], 10);

    const target = (precomputed ?? findTablesInParagraphs(doc)).find((v) => v.paragraphRef.objectNumber === objectNumber);
    if (!target) return fail(`Could not re-confirm a table inside paragraph object ${objectNumber} -- may already be fixed, or the document changed`);
    if (!target.autoFixable) return fail('Not auto-fixable -- the paragraph has content of its own beside the table, carries its own attributes, or its parent cannot hold a table directly');

    const parent = doc.context.lookup(target.parentRef);
    if (!(parent instanceof PDFDict)) return fail("The paragraph's parent does not resolve to a dictionary");
    if (precomputed) {
      const refNumbers = (value: unknown): number[] => {
        const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
        const items = resolved instanceof PDFArray ? resolved.asArray() : value === undefined ? [] : [value];
        return items.map((item) => (item instanceof PDFRef ? item.objectNumber : -1));
      };
      const wrapperNow = doc.context.lookup(target.paragraphRef);
      const stillThere = refNumbers(parent.get(PDFName.of('K'))).includes(objectNumber);
      const sameTables = wrapperNow instanceof PDFDict &&
        refNumbers(wrapperNow.get(PDFName.of('K'))).join(',') === target.tableRefs.map((r) => r.objectNumber).join(',');
      if (!stillThere || !sameTables) return fail(`Stale batch result: paragraph object ${objectNumber} changed earlier in this round`);
    }
    // Resolve every table before changing anything, so a decline never leaves a half-edited tree.
    const tables = target.tableRefs.map((ref) => doc.context.lookup(ref));
    if (!tables.every((t) => t instanceof PDFDict)) return fail('A table under the paragraph does not resolve to a dictionary');

    const k = parent.get(PDFName.of('K'));
    const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
    if (k instanceof PDFRef && k.objectNumber === objectNumber) {
      parent.set(PDFName.of('K'), target.tableRefs.length === 1 ? target.tableRefs[0] : doc.context.obj(target.tableRefs));
    } else if (kResolved instanceof PDFArray) {
      const idx = kResolved.asArray().findIndex((item) => item instanceof PDFRef && item.objectNumber === objectNumber);
      if (idx === -1) return fail("The paragraph is no longer in its parent's /K -- may already be fixed, or the document changed");
      kResolved.remove(idx);
      target.tableRefs.forEach((ref, i) => kResolved.insert(idx + i, ref));
    } else {
      return fail("The paragraph's parent /K is neither a matching reference nor an array");
    }
    const wrapper = doc.context.lookup(target.paragraphRef);
    const wrapperPg = wrapper instanceof PDFDict ? wrapper.get(PDFName.of('Pg')) : undefined;
    for (const table of tables as PDFDict[]) {
      table.set(PDFName.of('P'), target.parentRef);
      if (wrapperPg !== undefined && table.get(PDFName.of('Pg')) === undefined) table.set(PDFName.of('Pg'), wrapperPg);
    }

    const where = target.parentType ?? 'StructTreeRoot';
    logger.info(`[StructureWriter] fixTableInParagraph: removed /P wrapper (object ${objectNumber}); ${target.tableRefs.length} table(s) now directly under /${where}`);
    return {
      issueId: issue.id,
      success: true,
      before: `/Table nested inside /P (object ${objectNumber})`,
      after: `Paragraph wrapper removed (with its layout-only attributes) -- table directly under /${where}`,
    };
  }

  /**
   * HEADING-IN-PARAGRAPH auto-fix. See heading-in-paragraph.ts's own doc
   * comment for the full defect and why this differs from
   * fixTableInParagraph's wrapper-deletion shape: every real instance is a
   * heading sitting among dozens of a /P's OWN other children, not a /P
   * that exists solely to hold it, so the /P and its remaining content are
   * left exactly as they were -- only the heading itself is extracted and
   * spliced in as the /P's own next sibling.
   *
   * Re-runs findHeadingsInParagraphs fresh (never trusts the issue's own
   * analysis-time snapshot), matching this file's "always re-confirm at
   * apply time" discipline elsewhere (fixTableInParagraph, fixMcidPageMismatch).
   *
   * Anchors on whichever struct element directly follows the /P in the
   * grandparent's own /K array, skipping forward past any heading already
   * sitting there (e.g. one extracted from the SAME /P by an earlier call in
   * this same round) -- so several headings pulled out of one /P in one
   * round land after it in their original relative (document) order,
   * PROVIDED this round applies them in that same order (the order
   * findHeadingsInParagraphs itself returns them in, for headings sharing a
   * parent -- see its own doc comment). Applied out of that order, each
   * still ends up directly after the /P (never left nested inside it,
   * the one safety-critical property), just not necessarily in original
   * relative order against siblings from the same /P.
   *
   * A /P left with no other content once the heading is removed is deleted
   * too (no real case confirmed yet, but structurally possible) -- only
   * when it carries nothing that would be lost (/ID, /Lang, /Alt,
   * /ActualText, /E, /T), the same WRAPPER_KEYS_THAT_MATTER safety
   * fixTableInParagraph's own wrapper deletion already uses. A wrapper that
   * carries one of those is left in place, empty but not stripped of
   * meaning -- the heading has still been correctly extracted either way.
   */
  fixHeadingInParagraph(doc: PDFDocument, issue: AuditIssue, precomputed?: HeadingInParagraph[]): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });
    const match = issue.element ? /^heading-in-paragraph_r(\d+)$/.exec(issue.element) : null;
    if (!match) return fail(`Unrecognized element id "${issue.element}"`);
    const objectNumber = parseInt(match[1], 10);

    const target = (precomputed ?? findHeadingsInParagraphs(doc)).find((v) => v.headingRef.objectNumber === objectNumber);
    if (!target) return fail(`Could not re-confirm a heading inside a paragraph for object ${objectNumber} -- may already be fixed, or the document changed`);
    if (!target.autoFixable) return fail(`Not auto-fixable -- /${target.grandparentType ?? 'StructTreeRoot'} cannot hold a heading directly`);

    if (precomputed) {
      const paragraph = doc.context.lookup(target.paragraphRef);
      if (!(paragraph instanceof PDFDict)) return fail('The paragraph does not resolve to a dictionary');
      const k = paragraph.get(PDFName.of('K'));
      const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
      const stillThere = kResolved instanceof PDFArray
        ? kResolved.asArray().some((item) => item instanceof PDFRef && item.objectNumber === objectNumber)
        : k instanceof PDFRef && k.objectNumber === objectNumber;
      if (!stillThere) return fail(`Stale batch result: heading object ${objectNumber} changed earlier in this round`);
    }

    const lifted = this.liftHeadingOutOfParagraph(doc, target);
    if (!lifted.success) return { ...fail(lifted.error), declined: lifted.declined };

    const where = target.grandparentType ?? 'StructTreeRoot';
    const after = lifted.split
      ? `Moved directly under /${where}; the paragraph's trailing content was split into its own /P${lifted.newParagraphRef ? ` (object ${lifted.newParagraphRef.objectNumber})` : ''} right after the heading`
      : `Moved directly under /${where}, immediately after the paragraph${lifted.wrapperRemoved ? ' (which had no other content, and was removed)' : ''}`;
    return {
      issueId: issue.id,
      success: true,
      before: `/H${target.headingLevel} nested inside /P (object ${target.paragraphRef.objectNumber})`,
      after,
    };
  }

  /**
   * Validates that every entry in `movedKids` -- the slice of a /P's own
   * /K moving into a brand-new /P' as part of liftHeadingOutOfParagraph's
   * real-split case -- can be re-parented onto a new owner, and returns a
   * `commit` closure that performs the actual mutation once called with
   * that new owner's ref. Two-phase (validate, then commit) so a decline
   * never leaves the tree half-edited.
   *
   * Each entry is one of:
   *  - a bare MCID (PDFNumber): assumed to live on `assumedPage` (the
   *    heading's own resolved page -- in every real shape this fix has
   *    seen, the same page as its paragraph).
   *  - an MCR dict ({Type: MCR, Pg, MCID}, or a /MCID-bearing dict without
   *    an explicit /Type -- same tolerance mergeElementInto's own content
   *    classification already uses): its own /Pg, when present, must
   *    match assumedPage -- a /P whose content spans two pages is not a
   *    shape this codebase has ever confirmed live, and is declined
   *    rather than guessed at.
   *  - an OBJR dict ({Type: OBJR, Obj, Pg}): re-parented via the
   *    annotation object's own /StructParent key, in /StructTreeRoot's
   *    document-wide standalone-object /ParentTree keyspace -- a
   *    different number tree from a page's own MCID-indexed one (see
   *    appendAnnotationParentTreeEntry's own doc comment for the
   *    distinction).
   *  - a struct element (has /S): only its own /P pointer needs updating;
   *    whatever MCIDs it owns further down keep pointing at IT, unaffected
   *    by where its own /P now points (same shallow treatment
   *    mergeElementInto's own child handling already uses).
   * Anything else -- a bare ref resolving to neither, or any other shape
   * -- declines the whole split rather than silently dropping content.
   */
  private prepareSplitReparent(
    doc: PDFDocument,
    movedKids: PDFObject[],
    assumedPage: number | null,
  ): { ok: true; commit: (newParentRef: PDFRef) => void } | { ok: false; error: string } {
    const mcids: number[] = [];
    const objrKeys: number[] = [];
    const structChildren: PDFDict[] = [];

    let pageRef: PDFRef | null = null;
    if (assumedPage != null) {
      try { pageRef = doc.getPage(assumedPage - 1).ref; } catch { pageRef = null; }
    }
    const onAssumedPage = (pg: PDFObject | undefined): boolean =>
      pg === undefined || (pg instanceof PDFRef && pageRef != null && pg.objectNumber === pageRef.objectNumber);

    for (const entry of movedKids) {
      if (entry instanceof PDFNumber) {
        if (pageRef == null) return { ok: false, error: 'A moved MCID has no resolvable page to re-parent its /ParentTree slot on' };
        mcids.push(entry.asNumber());
        continue;
      }
      // An MCR/OBJR dict may legitimately be direct (inline in the /K
      // array) rather than indirect -- same tolerance mergeElementInto's
      // own content classification already applies, since real producers
      // use both. A struct-element child, below, still requires a real
      // reference: there's no sensible shape for one inline here.
      const resolved = entry instanceof PDFRef ? doc.context.lookup(entry) : entry;
      if (!(resolved instanceof PDFDict)) return { ok: false, error: 'Unrecognized child shape in the paragraph /K -- declining rather than guessing' };

      const typeTag = resolved.get(PDFName.of('Type'))?.toString().replace(/^\//, '');
      if (typeTag === 'OBJR') {
        const objRef = resolved.get(PDFName.of('Obj'));
        if (!(objRef instanceof PDFRef)) return { ok: false, error: 'An OBJR child is missing its own /Obj' };
        const annot = doc.context.lookup(objRef);
        if (!(annot instanceof PDFDict)) return { ok: false, error: "An OBJR child's own /Obj does not resolve to a dictionary" };
        const sp = annot.get(PDFName.of('StructParent'));
        if (!(sp instanceof PDFNumber)) return { ok: false, error: "An OBJR child's annotation has no /StructParent key to re-parent" };
        objrKeys.push(sp.asNumber());
        continue;
      }
      const mcidField = resolved.get(PDFName.of('MCID'));
      if (typeTag === 'MCR' || mcidField instanceof PDFNumber) {
        if (!(mcidField instanceof PDFNumber)) return { ok: false, error: 'An MCR child is missing its own /MCID' };
        if (!onAssumedPage(resolved.get(PDFName.of('Pg')))) {
          return { ok: false, error: "An MCR child's own /Pg does not match the heading's page -- declining a cross-page split rather than guessing" };
        }
        mcids.push(mcidField.asNumber());
        continue;
      }
      if (entry instanceof PDFRef && resolved.get(PDFName.of('S')) !== undefined) {
        structChildren.push(resolved);
        continue;
      }
      return { ok: false, error: 'Unrecognized child shape in the paragraph /K -- declining rather than guessing' };
    }

    // Resolve (but don't yet mutate) the page-scoped /ParentTree slots
    // array every moved MCID lands in -- the same leaf lookup
    // mergeElementInto's own MCID moves already rely on.
    let pageSlots: PDFArray | null = null;
    if (mcids.length > 0) {
      if (pageRef == null || assumedPage == null) return { ok: false, error: 'No page to resolve a /ParentTree slot on' };
      const page = doc.getPage(assumedPage - 1);
      const spRaw = page.node.get(PDFName.of('StructParents'));
      const sp = spRaw instanceof PDFRef ? doc.context.lookup(spRaw) : spRaw;
      if (!(sp instanceof PDFNumber)) return { ok: false, error: 'The page has no /StructParents entry' };
      const structRoot = this.getStructTreeRoot(doc);
      const ptRaw = structRoot?.get(PDFName.of('ParentTree'));
      const pt = ptRaw instanceof PDFRef ? doc.context.lookup(ptRaw) : ptRaw;
      if (!(pt instanceof PDFDict)) return { ok: false, error: 'No /ParentTree to re-parent a moved MCID on' };
      try {
        const leaf = this.findParentTreeLeafNums(doc, pt, sp.asNumber());
        const raw = leaf.asArray();
        for (let i = 0; i < raw.length; i += 2) {
          const k = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
          if (k instanceof PDFNumber && k.asNumber() === sp.asNumber()) {
            const v = raw[i + 1] instanceof PDFRef ? doc.context.lookup(raw[i + 1] as PDFRef) : raw[i + 1];
            if (v instanceof PDFArray) pageSlots = v;
            break;
          }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!pageSlots || mcids.some((m) => m >= pageSlots!.size())) {
        return { ok: false, error: "The page's /ParentTree array has no slot for one or more moved MCIDs" };
      }
    }

    // Resolve (but don't yet mutate) each OBJR's standalone-keyspace
    // /ParentTree leaf and the exact index of its value within it.
    const objrSlots: Array<{ leaf: PDFArray; valueIndex: number }> = [];
    if (objrKeys.length > 0) {
      const structRoot = this.getStructTreeRoot(doc);
      const ptRaw = structRoot?.get(PDFName.of('ParentTree'));
      const pt = ptRaw instanceof PDFRef ? doc.context.lookup(ptRaw) : ptRaw;
      if (!(pt instanceof PDFDict)) return { ok: false, error: 'No /ParentTree to re-parent a moved annotation on' };
      for (const key of objrKeys) {
        try {
          const leaf = this.findParentTreeLeafNums(doc, pt, key);
          const raw = leaf.asArray();
          let valueIndex = -1;
          for (let i = 0; i < raw.length; i += 2) {
            const k = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
            if (k instanceof PDFNumber && k.asNumber() === key) { valueIndex = i + 1; break; }
          }
          if (valueIndex === -1) return { ok: false, error: `No /ParentTree entry for a moved annotation's /StructParent key ${key}` };
          objrSlots.push({ leaf, valueIndex });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }

    return {
      ok: true,
      commit: (newParentRef: PDFRef) => {
        if (pageSlots) for (const m of mcids) pageSlots.set(m, newParentRef);
        for (const { leaf, valueIndex } of objrSlots) leaf.set(valueIndex, newParentRef);
        for (const child of structChildren) child.set(PDFName.of('P'), newParentRef);
      },
    };
  }

  /**
   * The actual struct-tree surgery fixHeadingInParagraph performs, factored
   * out so a caller with its own already-confirmed HeadingInParagraph
   * target -- no AuditIssue, no precomputed-batch staleness concern -- can
   * reuse the exact same lift instead of a parallel reimplementation. Two
   * such callers (2026-12-10 follow-up to #1002): heading-plan-writer.ts's
   * applyHeadingPlan, inline right after a /P->H opener promotion (the
   * SOURCE of most of the residual heading-in-/P damage #1002 itself didn't
   * catch -- see that function's own doc comment), and
   * liftAllHeadingsFromParagraphs below (the final-pass backstop for
   * whatever the source-side lift still misses).
   *
   * SPLITS rather than appends (2026-12-10, second follow-up): the
   * original version always moved the heading to right after the WHOLE
   * /P, which is only correct when nothing in the /P comes after the
   * heading -- otherwise it puts the heading after content that should
   * still read before it. Content AFTER the heading moves into a brand
   * new /P' instead, inserted right after the heading:
   *   /P[before..., H, after...]  ->  /P[before...], H, /P'[after...]
   * An empty side never gets its own (pointless) wrapper: the ORIGINAL
   * /P object is reused for whichever side is non-empty when the other
   * is empty (before.length === 0 reuses /P itself as /P', needing no
   * re-parenting at all -- everything in `after` already correctly
   * points at this same ref). Only the true both-sides-non-empty case
   * registers a second struct element, copying /Lang, /A, /C and /Pg --
   * the attributes that legitimately describe both halves, /Pg especially:
   * a bare integer MCID in `after` resolves its page via the CONTAINING
   * element's own /Pg, so /P' needs one whenever /P had one, or (/P had
   * none but still owned such an MCID directly) the heading's own
   * resolved page -- and re-parenting every moved MCID/MCR/OBJR/child via
   * prepareSplitReparent above. A /P
   * carrying /Alt, /ActualText, or /ID AND content after the heading is
   * declined outright (flagged for manual review) rather than split --
   * those attributes describe the /P's content as a whole, and splitting
   * would leave them on only one, now-wrong, half.
   */
  liftHeadingOutOfParagraph(
    doc: PDFDocument,
    target: HeadingInParagraph,
  ): { success: true; wrapperRemoved: boolean; split: boolean; newParagraphRef?: PDFRef } | { success: false; error: string; declined?: boolean } {
    const paragraph = doc.context.lookup(target.paragraphRef);
    const grandparent = doc.context.lookup(target.grandparentRef);
    if (!(paragraph instanceof PDFDict) || !(grandparent instanceof PDFDict)) {
      return { success: false, error: 'The paragraph or its parent does not resolve to a dictionary' };
    }
    const heading = doc.context.lookup(target.headingRef);
    if (!(heading instanceof PDFDict)) return { success: false, error: 'The heading does not resolve to a dictionary' };

    const objectNumber = target.headingRef.objectNumber;

    // Normalize the paragraph's /K into an entries array, locating the
    // heading within it -- a bare (non-array) /K matching the heading
    // means it was the paragraph's ONLY child, same two shapes this
    // file's other K-array mutations (e.g. fixTableInParagraph) already
    // distinguish.
    const pK = paragraph.get(PDFName.of('K'));
    const pKResolved = pK instanceof PDFRef ? doc.context.lookup(pK) : pK;
    let entries: PDFObject[];
    if (pK instanceof PDFRef && pK.objectNumber === objectNumber) {
      entries = [pK];
    } else if (pKResolved instanceof PDFArray) {
      entries = pKResolved.asArray();
    } else {
      return { success: false, error: "The paragraph's /K is neither a matching reference nor an array" };
    }
    const idx = entries.findIndex((item) => item instanceof PDFRef && item.objectNumber === objectNumber);
    if (idx === -1) return { success: false, error: "The heading is no longer in the paragraph's /K -- may already be fixed, or the document changed" };
    const before = entries.slice(0, idx);
    const after = entries.slice(idx + 1);

    // Pre-flight the one remaining precondition before any mutation: the
    // paragraph must still be a direct child of its own recorded
    // grandparent. Checked once, up front, so every branch below can call
    // insertIntoKidsAfter/insertIntoKidsBefore (which re-check the same
    // thing and throw) without a mutation already half-applied.
    if (!this.kContainsChildResolved(doc, grandparent.get(PDFName.of('K')), target.paragraphRef)) {
      return { success: false, error: "The paragraph is no longer in its parent's /K -- may already be fixed, or the document changed" };
    }

    if (after.length > 0) {
      const declineKey = (['Alt', 'ActualText', 'ID'] as const).find((k) => paragraph.get(PDFName.of(k)) !== undefined);
      if (declineKey) {
        return {
          success: false,
          declined: true,
          error: `The /P carries its own /${declineKey}, describing content that includes text after the heading -- splitting it would orphan that meaning. Left in place for manual review.`,
        };
      }
    }

    const where = target.grandparentType ?? 'StructTreeRoot';

    // Case 1: nothing after the heading -- no split needed. Exactly the
    // original behavior: trim (or empty) the /P, splice the heading in
    // right after it.
    if (after.length === 0) {
      if (before.length === 0) paragraph.delete(PDFName.of('K'));
      else paragraph.set(PDFName.of('K'), before.length === 1 ? before[0] : doc.context.obj(before));

      this.insertIntoKidsAfter(doc, target.grandparentRef, target.paragraphRef, target.headingRef);
      heading.set(PDFName.of('P'), target.grandparentRef);

      const wrapperKeysThatMatter = ['ID', 'Lang', 'Alt', 'ActualText', 'E', 'T'];
      const wrapperStillMeaningful = wrapperKeysThatMatter.some((k) => paragraph.get(PDFName.of(k)) !== undefined);
      const wrapperRemoved = before.length === 0 && !wrapperStillMeaningful;
      if (wrapperRemoved) this.removeFromKids(doc, target.grandparentRef, target.paragraphRef);

      logger.info(
        `[StructureWriter] fixHeadingInParagraph: moved /H${target.headingLevel} (object ${objectNumber}) out of /P ` +
          `(object ${target.paragraphRef.objectNumber}) to directly under /${where}${wrapperRemoved ? ' (paragraph wrapper left empty and removed)' : ''}`,
      );
      return { success: true, wrapperRemoved, split: false };
    }

    // Case 2: content after the heading, nothing before -- reuse the
    // ORIGINAL /P object as the trailing piece (no new object, no
    // re-parenting: everything in `after` already correctly points at
    // this same ref) and splice the heading in right before it.
    if (before.length === 0) {
      paragraph.set(PDFName.of('K'), after.length === 1 ? after[0] : doc.context.obj(after));
      this.insertIntoKidsBefore(doc, target.grandparentRef, target.paragraphRef, target.headingRef);
      heading.set(PDFName.of('P'), target.grandparentRef);

      logger.info(
        `[StructureWriter] fixHeadingInParagraph: moved /H${target.headingLevel} (object ${objectNumber}) out of /P ` +
          `(object ${target.paragraphRef.objectNumber}) to directly under /${where}, before the paragraph's remaining (trailing) content`,
      );
      return { success: true, wrapperRemoved: false, split: true };
    }

    // Case 3: real content on both sides -- the /P keeps `before`; a
    // brand-new /P' takes `after`, inserted as the heading's own next
    // sibling. Validate every re-parenting target BEFORE registering or
    // mutating anything, so a decline never leaves a half-edited tree.
    const prepared = this.prepareSplitReparent(doc, after, target.page);
    if (!prepared.ok) return { success: false, error: `Declining the split -- ${prepared.error}` };

    paragraph.set(PDFName.of('K'), before.length === 1 ? before[0] : doc.context.obj(before));

    const newParagraph = doc.context.obj({ Type: 'StructElem', S: 'P', P: target.grandparentRef }) as PDFDict;
    const lang = paragraph.get(PDFName.of('Lang'));
    if (lang !== undefined) newParagraph.set(PDFName.of('Lang'), lang);
    const attrs = paragraph.get(PDFName.of('A'));
    if (attrs !== undefined) newParagraph.set(PDFName.of('A'), attrs);
    const classMap = paragraph.get(PDFName.of('C'));
    if (classMap !== undefined) newParagraph.set(PDFName.of('C'), classMap);
    // /Pg matters more than the other inheritable attributes: a bare
    // integer MCID among `after`'s moved kids resolves its page via the
    // CONTAINING element's own /Pg, so /P' needs one whenever /P had one
    // (copy it) or whenever /P didn't but still owned a bare MCID
    // directly (prepareSplitReparent already required that MCID's page
    // to resolve to target.page, so /P' gets that same page explicitly).
    const originalPg = paragraph.get(PDFName.of('Pg'));
    if (originalPg !== undefined) {
      newParagraph.set(PDFName.of('Pg'), originalPg);
    } else if (after.some((entry) => entry instanceof PDFNumber) && target.page != null) {
      newParagraph.set(PDFName.of('Pg'), doc.getPage(target.page - 1).ref);
    }
    newParagraph.set(PDFName.of('K'), after.length === 1 ? after[0] : doc.context.obj(after));
    const newParagraphRef = doc.context.register(newParagraph);

    prepared.commit(newParagraphRef);

    this.insertIntoKidsAfter(doc, target.grandparentRef, target.paragraphRef, target.headingRef);
    this.insertIntoKidsAfter(doc, target.grandparentRef, target.headingRef, newParagraphRef);
    heading.set(PDFName.of('P'), target.grandparentRef);

    logger.info(
      `[StructureWriter] fixHeadingInParagraph: split /P (object ${target.paragraphRef.objectNumber}) around /H${target.headingLevel} ` +
        `(object ${objectNumber}) -- trailing content moved to a new /P (object ${newParagraphRef.objectNumber}) directly under /${where}`,
    );
    return { success: true, wrapperRemoved: false, split: true, newParagraphRef };
  }

  /**
   * Final-pass backstop (2026-12-10 follow-up to #1002): scans fresh for
   * every heading STILL directly nested in a /P and lifts each one via
   * liftHeadingOutOfParagraph. Meant to run once after a round's last
   * applyHeadingPlan/outline rebuild, catching whatever the source-side fix
   * in applyHeadingPlan (its own inline lift right after a P->H promotion)
   * didn't -- in practice that should be ~0 when the source fix is doing
   * its job; this exists because a round can still create one of this
   * shape some other way (e.g. a future writer bug, the same class #1002's
   * own reading-order-float.ts gate closed for ITS writer), and because the
   * source fix only ever runs for a /P->H promotion, not every possible
   * route a heading could end up re-parented under a /P.
   *
   * Re-scans between EVERY lift, rather than looping over one cached scan
   * (a safe shortcut for the original append-only lift, since it never
   * changed WHICH /P a different heading was nested in) -- the split case
   * (2026-12-10, second follow-up) can: splitting a /P around an earlier
   * heading moves everything after it, including a second heading from
   * the SAME /P, into a brand-new /P'. A cached scan's `paragraphRef` for
   * that second heading would still point at the original /P, which no
   * longer contains it -- re-scanning fresh each time instead means each
   * heading is always found in whatever currently, really holds it.
   * `declined` tracks headings liftHeadingOutOfParagraph won't fix (e.g.
   * a /P with its own /ActualText) so they're skipped on the next
   * iteration rather than re-selected forever; MAX_ITER is a generous
   * ceiling no real document's heading-in-/P count should ever approach,
   * guarding only against an unexpected infinite loop.
   */
  liftAllHeadingsFromParagraphs(doc: PDFDocument): number {
    let lifted = 0;
    const declined = new Set<number>();
    const MAX_ITER = 500;
    for (let i = 0; i < MAX_ITER; i++) {
      const target = findHeadingsInParagraphs(doc).find((h) => h.autoFixable && !declined.has(h.headingRef.objectNumber));
      if (!target) break;
      const result = this.liftHeadingOutOfParagraph(doc, target);
      if (result.success) {
        lifted++;
        continue;
      }
      declined.add(target.headingRef.objectNumber);
      if (result.declined) {
        logger.warn(`[StructureWriter] heading-in-paragraph split declined for manual review (object ${target.headingRef.objectNumber}): ${result.error}`);
      }
    }
    return lifted;
  }

  /**
   * DUPLICATE-FIGURE-TILES auto-fix -- see duplicate-figure-tiles.ts's own
   * doc comment for the full S4 QC finding and scope. Merges each
   * duplicate Figure's own /K content (its MCID references -- bare
   * numbers, MCR dicts, or refs, in whatever shape they already are) into
   * the primary (first in document order) Figure's own /K, then removes
   * each duplicate from the shared parent's /K array. The primary's own
   * /Alt is left untouched -- by construction of the detection, every
   * Figure in the group already shares identical alt text, so there is no
   * choice to make. Duplicate dicts are left unreferenced afterward
   * (ordinary, harmless PDF garbage, same convention fixSpanIllegalNesting
   * above already follows).
   *
   * Re-confirms the group fresh via findDuplicateFigureTiles at apply time
   * -- same "bail rather than guess" posture as every other mechanical
   * fixer in this file -- UNLESS `precomputedGroups` is given (the whole
   * approval round's own duplicate-figure-tiles-fix batch, computed once
   * upfront by ai-analysis.service.ts rather than once per issue -- see
   * findDuplicateFigureTiles's own doc comment for the incident this
   * avoids re-paying). A precomputed group is still re-validated below
   * (primary/duplicates still real Figures, same parent, alt text still
   * identical) before being trusted, since an earlier suggestion in the
   * SAME round (e.g. an alt-text fix touching one of these exact Figures)
   * can invalidate it after the batch was computed -- declines rather than
   * applying a stale match, leaving the issue for the next round's
   * re-detection.
   */
  async fixDuplicateFigureTiles(doc: PDFDocument, issue: AuditIssue, precomputedGroups?: DuplicateFigureTileGroup[]): Promise<FixResult> {
    const match = issue.element ? /^duplicate-figure-tiles_r(\d+)$/.exec(issue.element) : null;
    if (!match) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` };
    }
    const objectNumber = parseInt(match[1], 10);

    const groups = precomputedGroups ?? await findDuplicateFigureTiles(doc);
    const target = groups.find(g => g.primaryRef.objectNumber === objectNumber);
    if (!target) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not re-confirm a duplicate-Figure-tiles group for object ${objectNumber} -- may already be fixed, or the document changed`,
      };
    }

    const primaryDict = doc.context.lookup(target.primaryRef);
    if (!(primaryDict instanceof PDFDict)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Primary Figure does not resolve to a dictionary' };
    }

    if (precomputedGroups) {
      const primaryTag = primaryDict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (primaryTag !== 'Figure') {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Stale batch result: primary Figure has since been retagged -- left for next round' };
      }
      const parentDictNow = doc.context.lookup(target.parentRef);
      const parentKRaw = parentDictNow instanceof PDFDict ? parentDictNow.get(PDFName.of('K')) : undefined;
      const parentKResolved = parentKRaw instanceof PDFRef ? doc.context.lookup(parentKRaw) : parentKRaw;
      const currentParentKidRefs = parentKResolved instanceof PDFArray
        ? parentKResolved.asArray().filter((e): e is PDFRef => e instanceof PDFRef)
        : parentKRaw instanceof PDFRef ? [parentKRaw] : [];
      const currentParentKids = new Set(currentParentKidRefs.map(r => r.objectNumber));
      for (const dupRef of target.duplicateRefs) {
        if (!currentParentKids.has(dupRef.objectNumber)) {
          return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Stale batch result: a duplicate Figure is no longer a child of the recorded parent -- left for next round' };
        }
        const dupDict = doc.context.lookup(dupRef);
        if (!(dupDict instanceof PDFDict)) {
          return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Stale batch result: a duplicate Figure no longer resolves to a dictionary -- left for next round' };
        }
        const altRaw = dupDict.get(PDFName.of('Alt'));
        const altText = altRaw instanceof PDFString || altRaw instanceof PDFHexString ? altRaw.decodeText().trim() : '';
        if (altText !== target.altText) {
          return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Stale batch result: a duplicate Figure\'s alt text no longer matches the primary\'s -- an earlier suggestion this round changed it; left for next round' };
        }
      }
    }

    const kEntriesOf = (dict: PDFDict): PDFObject[] => {
      const k = dict.get(PDFName.of('K'));
      const resolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
      if (resolved instanceof PDFArray) return resolved.asArray();
      return k !== undefined ? [k] : [];
    };

    const mergedEntries: PDFObject[] = kEntriesOf(primaryDict);
    for (const dupRef of target.duplicateRefs) {
      const dupDict = doc.context.lookup(dupRef);
      if (!(dupDict instanceof PDFDict)) continue;
      mergedEntries.push(...kEntriesOf(dupDict));
    }
    primaryDict.set(PDFName.of('K'), doc.context.obj(mergedEntries));

    for (const dupRef of target.duplicateRefs) {
      this.removeFromKids(doc, target.parentRef, dupRef);
    }

    logger.info(`[StructureWriter] fixDuplicateFigureTiles: merged ${target.duplicateRefs.length} duplicate Figure(s) into object ${objectNumber} on page ${target.pageNumber}`);

    return {
      issueId: issue.id,
      success: true,
      before: `${target.duplicateRefs.length + 1} separate /Figure elements shared identical alt text ("${target.altText.slice(0, 60)}")`,
      after: `Merged into one /Figure (object ${objectNumber}) -- ${target.duplicateRefs.length} duplicate(s) removed`,
    };
  }

  /**
   * When a buildFigureFromImage-created Figure's own underlying image is
   * classified decorative (ai-analysis.service.ts's analyzeAltText,
   * isDecorative === true), retag it as /Artifact instead of leaving it a
   * /Figure with an empty /Alt. PDF/UA's real convention for decorative
   * content is Artifact, not a Figure with an empty description -- PAC
   * treats an explicitly-empty /Alt the same as a genuinely missing one.
   *
   * Real incident (T1.pdf, 2026-11-09): refs
   * 4120/4121 (a definition-box background card graphic, built
   * by buildFigureFromImage, correctly classified decorative by Gemini --
   * the real informational text is separate, already-tagged vector text
   * layered on top) both flagged "Alternative text missing for Figure"
   * despite carrying a real, explicit /Alt ().
   *
   * Scoped to EXACTLY buildFigureFromImage's own created shape -- a
   * /Figure whose /K is a single bare MCID (no array, no MCR dict, no
   * sibling content). A pre-existing, InDesign-native Figure with a richer
   * /K shape is a document-authoring decision this method has no business
   * overriding; declines rather than guessing for anything outside this
   * one shape.
   *
   * Mirrors markTableAsArtifact's "retag to Artifact" shape, but that
   * method's whole safety assumption is an ALWAYS-EMPTY decorative box (no
   * /K at all, nothing in the content stream to touch) -- this Figure
   * carries a REAL MCID with real painted content, so unlike
   * markTableAsArtifact/deleteElement, this must ALSO rewrite the
   * content-stream's own opening BDC tag (/Figure <</MCID n>>BDC ->
   * /Artifact BMC -- EMC closes either form identically, no tag name of
   * its own) and null out this page's /ParentTree slot for that MCID
   * (array.set, never shrinking the array -- a later-appended MCID on this
   * page may already assume this array's current length as its own append
   * position, the same contiguity invariant extendParentTree enforces).
   */
  retagDecorativeFigureAsArtifact(doc: PDFDocument, issueId: string, imageId: string): FixResult {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: 'No structure tree root found' };
    }

    const figureDict = pdfModifierService.resolveFigureForImage(doc, imageId);
    if (!figureDict) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: `No Figure element found for image "${imageId}"` };
    }
    if (figureDict.get(NINJA_PLACEDPDF_FIGURE_MARK) !== undefined) {
      return {
        issueId, success: false, before: 'unknown', after: 'unknown',
        // Carries both isDecorativeFigurePlacedPdfOrigin's own prefix (so the
        // alt-text-decorative dispatcher skips its empty-/Alt fallback) and
        // ai-analysis.service.ts's isDeclinedExistingOverwrite marker (so
        // both apply paths end the suggestion not-applicable, not failed).
        error: `${DECORATIVE_FIGURE_PLACEDPDF_ORIGIN} (retagPlacedPdfAsFigure), with no image XObject for a decorative verdict to have actually judged, so it is kept tagged for manual alt-text review (declining to overwrite automatically)`,
      };
    }

    const kRaw = figureDict.get(PDFName.of('K'));
    if (!(kRaw instanceof PDFNumber)) {
      return {
        issueId, success: false, before: 'unknown', after: 'unknown',
        error: 'Figure /K is not a single bare MCID -- not the buildFigureFromImage shape this fix is scoped to',
      };
    }
    const mcid = kRaw.asNumber();

    // img_p{page}_... (image-extraction-derived) or figure_p{page}_...
    // (struct-tree-native, from pdf-figure-structtree.validator.ts) -- same
    // two id shapes resolveFigureForImage above already resolved the
    // Figure itself from.
    const pageMatch = imageId.match(/^img_p(\d+)_/) ?? imageId.match(/^figure_p(\d+)_/);
    const pageNumber = pageMatch ? parseInt(pageMatch[1], 10) : null;
    if (pageNumber === null) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: `Could not parse page number from image id "${imageId}"` };
    }

    const parentRaw = figureDict.get(PDFName.of('P'));
    if (!(parentRaw instanceof PDFRef)) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: 'Figure has no /P (parent) entry' };
    }
    const parentDict = doc.context.lookup(parentRaw);
    if (!(parentDict instanceof PDFDict)) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: 'Figure parent does not resolve to a dictionary' };
    }

    // Find this Figure's own ref by identity within its parent's /K --
    // deleteElement-style removal needs the REF, not just the dict, and
    // resolveFigureForImage (pdf-modifier.service.ts) only ever returns the
    // dict. Safe: pdf-lib's PDFContext caches one canonical object instance
    // per ref, so repeated lookups of the SAME ref return the SAME object.
    const parentKRaw = parentDict.get(PDFName.of('K'));
    const parentKArr = parentKRaw instanceof PDFRef ? doc.context.lookup(parentKRaw) : parentKRaw;
    let figureRef: PDFRef | null = null;
    if (parentKArr instanceof PDFArray) {
      for (const entry of parentKArr.asArray()) {
        if (entry instanceof PDFRef && doc.context.lookup(entry) === figureDict) { figureRef = entry; break; }
      }
    }
    if (!figureRef) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: "Figure not found by identity in its own parent's /K array" };
    }

    const content = decodePageContent(doc, pageNumber);
    if (content === null) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: `Could not decode page ${pageNumber} content stream` };
    }
    const span = findBdcTagSpanForMcid(content, mcid);
    if (!span) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: `No BDC sequence found opening MCID ${mcid} on page ${pageNumber}` };
    }
    // The decorative verdict is about the image alone; text drawn inside the
    // same marked content (labels over a picture) is real content, and an
    // Artifact would hide it from assistive technology. QC T2 p230-232:
    // 57 labels hidden this way.
    if (extractMcidText(content, mcid).trim().length > 0) {
      return {
        issueId, success: false, before: 'unknown', after: 'unknown',
        // Carries ai-analysis.service.ts's isDeclinedExistingOverwrite marker,
        // so both apply paths end the suggestion not-applicable, not failed.
        error: `${DECORATIVE_FIGURE_HAS_TEXT} (MCID ${mcid} on page ${pageNumber}), so it is kept tagged (declining to overwrite automatically)`,
      };
    }

    // Resolve this page's own per-page /ParentTree value array BEFORE any
    // mutation -- same "resolve everything first" discipline as
    // buildFigureFromImage's own preflight. Mirrors extendParentTree's own
    // foundIndex lookup (never reuses it directly -- that method's own
    // append-only contract has no "retire a slot" mode, and this is a
    // small enough lookup to duplicate rather than risk changing tested,
    // heavily-relied-on logic for an unrelated caller).
    let pageTreeArr: PDFArray;
    try {
      const { numsArr, pageKey } = this.resolveParentTreeNumsArray(doc, pageNumber);
      const raw = numsArr.asArray();
      let foundIndex = -1;
      for (let i = 0; i < raw.length; i += 2) {
        const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
        if (keyObj instanceof PDFNumber && keyObj.asNumber() === pageKey) { foundIndex = i; break; }
      }
      if (foundIndex === -1) {
        return { issueId, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber} has no existing /ParentTree entry` };
      }
      const valueRaw = raw[foundIndex + 1];
      const valueResolved = valueRaw instanceof PDFRef ? doc.context.lookup(valueRaw) : valueRaw;
      if (!(valueResolved instanceof PDFArray) || mcid >= valueResolved.size()) {
        return { issueId, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber}'s /ParentTree array has no slot for MCID ${mcid}` };
      }
      pageTreeArr = valueResolved;
    } catch (err) {
      return { issueId, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    // Only now mutate: content stream, struct tree, /ParentTree.
    const newContent = content.slice(0, span.start) + '/Artifact BMC' + content.slice(span.end);
    writePageContent(doc, pageNumber, newContent);

    this.removeFromKids(doc, parentRaw, figureRef);
    figureDict.delete(PDFName.of('K'));
    figureDict.delete(PDFName.of('P'));
    pageTreeArr.set(mcid, PDFNull);

    return {
      issueId,
      success: true,
      before: 'Figure with an empty /Alt (decorative, PAC flags empty as missing)',
      after: `Retagged as /Artifact (MCID ${mcid} removed from the structure tree and /ParentTree)`,
    };
  }

  /**
   * Text drawn inside the marked content of the Figure that holds this image.
   * `hasText`: any non-blank text show (extractMcidText -- the same test
   * retagDecorativeFigureAsArtifact refuses on, so it counts text that can't
   * be decoded). `text`: the readable part (extractReadableTextInSpan,
   * fragments space-joined, whitespace collapsed), '' when none decodes.
   * Lets the suggestion step keep a "decorative" verdict, made from the image
   * alone, from hiding labels drawn over it. `pieces`: the readable text of
   * each MCID that has any, in /K order, so a credit or a slug drawn as its
   * own piece can be told apart from the labels.
   */
  figureOwnText(doc: PDFDocument, imageId: string): { hasText: boolean; text: string; pieces: string[] } {
    const none = { hasText: false, text: '', pieces: [] };
    const pageMatch = imageId.match(/^img_p(\d+)_/) ?? imageId.match(/^figure_p(\d+)_/);
    if (!pageMatch) return none;
    const figureDict = pdfModifierService.resolveFigureForImage(doc, imageId);
    if (!figureDict) return none;
    const mcids = this.collectLeafMcids(doc, figureDict);
    if (mcids.length === 0) return none;
    const content = decodePageContent(doc, parseInt(pageMatch[1], 10));
    if (content === null) return none;
    // Joined the way the text reads (joinShownText): a credit or label split
    // into kerned pieces stays whole, so the furniture check can match it,
    // and labels on separate lines stay separate words.
    const tokens = tokenizeSkippingInlineImageData(content);
    const pieces = mcids
      .map((m) => {
        const span = this.findMarkedContentSpanForMcid(content, m);
        if (!span) return '';
        return joinShownText(content, (raw, kind) => (kind === 's' ? this.decodePrintableAsciiOnly(raw) : ''), { range: span, tokens });
      })
      .map((t) => t.replace(/\s+/g, ' ').trim())
      .filter((t) => t.length > 0);
    return {
      hasText: mcids.some((m) => extractMcidText(content, m).trim().length > 0),
      text: pieces.join(' '),
      pieces,
    };
  }

  /**
   * The leaf MCIDs of structure element `el`, in /K order, or null when any
   * of its content sits on a page other than `pageNumber` (or the page is out
   * of range): MCIDs are numbered per page, so an MCID it marks on another
   * page could match a different element's marked content on this one.
   */
  pageOnlyLeafMcids(doc: PDFDocument, el: PDFDict, pageNumber: number): number[] | null {
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return null;
    if (this.hasContentOnOtherPage(doc, el, doc.getPage(pageNumber - 1).ref)) return null;
    return this.collectLeafMcids(doc, el);
  }

  /**
   * The leaf MCIDs of `el` that mark content on page `pageNumber`, in /K
   * order. A reference naming another page (a /Pg on it, or on an element
   * above it within `el`) is dropped: MCIDs are numbered per page, so reading
   * it in this page's content would read another element's text. Content
   * without a /Pg is on its element's page, and `el` with none counts as on
   * this page, as hasContentOnOtherPage reads it. Empty when the page is out
   * of range.
   */
  leafMcidsOnPage(doc: PDFDocument, el: PDFDict, pageNumber: number): number[] {
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return [];
    const pageRef = doc.getPage(pageNumber - 1).ref.toString();
    const pageOf = (dict: PDFDict, inherited: string | undefined): string | undefined => {
      const pg = dict.get(PDFName.of('Pg'));
      return pg instanceof PDFRef ? pg.toString() : inherited;
    };
    const onPage = (page: string | undefined): boolean => page === undefined || page === pageRef;
    const out: number[] = [];
    const walk = (node: PDFDict, page: string | undefined, depth: number): void => {
      if (depth <= 0) return;
      const k = node.get(PDFName.of('K'));
      const items: PDFObject[] = k instanceof PDFArray ? k.asArray() : k ? [k as PDFObject] : [];
      for (const item of items) {
        const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (resolved instanceof PDFNumber) {
          if (onPage(page)) out.push(resolved.asNumber());
        } else if (resolved instanceof PDFDict) {
          const childPage = pageOf(resolved, page);
          const mcid = resolved.get(PDFName.of('MCID'));
          if (mcid instanceof PDFNumber) {
            if (onPage(childPage)) out.push(mcid.asNumber());
          } else {
            walk(resolved, childPage, depth - 1);
          }
        }
      }
    };
    walk(el, pageOf(el, undefined), 8);
    return out;
  }

  /**
   * The MCIDs of the Figure an element id names (figure_p{page}_mc{mcid},
   * figure_p{page}_{index} or img_p{page}_...), in /K order: the whole Figure,
   * not only the MCID its issue was raised on. Null when the Figure can't be
   * resolved, or when any of its content sits on a page other than
   * `pageNumber`: MCIDs are numbered per page, so the same number read in
   * this page's content would be another element's text.
   */
  figureLeafMcids(doc: PDFDocument, elementId: string, pageNumber: number): number[] | null {
    const figureDict = pdfModifierService.resolveFigureForImage(doc, elementId);
    if (!figureDict) return null;
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return null;
    if (this.hasContentOnOtherPage(doc, figureDict, doc.getPage(pageNumber - 1).ref)) return null;
    const mcids = this.collectLeafMcids(doc, figureDict);
    return mcids.length > 0 ? mcids : null;
  }

  /**
   * The size on the page, in points, of the largest raster image the Figure
   * an element id names draws in its own marked content: an Image XObject
   * placed with Do, or an inline image (BI), each measured on its own
   * (locateMcidRasterPlacements): a clipping path, a drawing or a Form in
   * the same marked content never makes a small image look large. Content
   * nested in a child element or an Artifact is not the Figure's own and is
   * skipped. A Form XObject is not looked into, so a path-drawn frame (often
   * a Form) never counts. Null when there is none, or the Figure or page can't be read,
   * or the Figure has content on another page (MCIDs are numbered per page,
   * so this page's MCID of the same number would be another element's).
   */
  figureLargestRaster(doc: PDFDocument, elementId: string): { width: number; height: number } | null {
    const pageMatch = elementId.match(/^img_p(\d+)_/) ?? elementId.match(/^figure_p(\d+)_/);
    if (!pageMatch) return null;
    const pageNumber = parseInt(pageMatch[1], 10);
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return null;
    const figureDict = pdfModifierService.resolveFigureForImage(doc, elementId);
    if (!figureDict) return null;
    if (this.hasContentOnOtherPage(doc, figureDict, doc.getPage(pageNumber - 1).ref)) return null;
    const mcids = this.collectLeafMcids(doc, figureDict);
    const content = decodePageContent(doc, pageNumber);
    if (mcids.length === 0 || content === null) return null;

    const resources = doc.getPage(pageNumber - 1).node.Resources();
    const xObjects = resources?.lookup(PDFName.of('XObject'));
    const isImageXObject = (name: string): boolean => {
      if (!(xObjects instanceof PDFDict)) return false;
      const obj = xObjects.lookup(PDFName.of(name));
      const dict = obj instanceof PDFDict ? obj : (obj as { dict?: PDFDict } | undefined)?.dict;
      const subtype = dict?.get(PDFName.of('Subtype'));
      return subtype instanceof PDFName && subtype.decodeText() === 'Image';
    };
    const placements = locateMcidRasterPlacements(content, new Set(mcids), isImageXObject);
    let best: { width: number; height: number } | null = null;
    for (const sizes of placements.values()) {
      for (const size of sizes) {
        if (!best || Math.min(size.width, size.height) > Math.min(best.width, best.height)) best = size;
      }
    }
    return best;
  }

  /**
   * What the Figure an element id names draws in its own marked content: a
   * raster, text, or paths (figure-own-content.ts), looking into any Form it
   * draws, through the Form's own resources. Null when there is no verdict:
   * the Figure or page can't be read, it has content on another page, it
   * references an object (OBJR) rather than only marked content, or the page
   * opens marked content by named property lists, whose MCIDs this reader
   * can't place.
   */
  figureOwnContentKinds(doc: PDFDocument, elementId: string): OwnContentKinds | null {
    const pageMatch = elementId.match(/^img_p(\d+)_/) ?? elementId.match(/^figure_p(\d+)_/);
    if (!pageMatch) return null;
    const pageNumber = parseInt(pageMatch[1], 10);
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return null;
    const figureDict = pdfModifierService.resolveFigureForImage(doc, elementId);
    if (!figureDict) return null;
    const page = doc.getPage(pageNumber - 1);
    if (this.hasContentOnOtherPage(doc, figureDict, page.ref)) return null;
    if (this.hasObjectReferenceKid(doc, figureDict)) return null;
    const mcids = this.collectLeafMcids(doc, figureDict);
    const content = decodePageContent(doc, pageNumber);
    // A /Contents segment that failed to decode may hold the Figure's text or image.
    if (mcids.length === 0 || content === null || pageContentDecodeIncomplete(doc, pageNumber)) return null;
    const resources = page.node.Resources();
    if (pageHasNamedPropertyListBdc(content) && this.namedPropertyListMayHoldMcid(content, resources)) return null;
    return mcidOwnContentKinds(content, new Set(mcids), this.ownContentLookup(resources));
  }

  /**
   * Whether a named property list (`/Tag /Name BDC`) on the page might carry
   * an MCID this reader can't see inline: its name doesn't resolve to a dict
   * in the page's /Properties, or the dict it resolves to has an /MCID. Lists
   * a layout tool writes (a placed-graphic or optional-content marker) carry
   * none, so they don't hide whose content is whose.
   */
  private namedPropertyListMayHoldMcid(content: string, resources: PDFDict | undefined): boolean {
    const properties = resources?.lookup(PDFName.of('Properties'));
    const tokens = tokenizeSkippingInlineImageData(content).filter((tk) => tk.t !== 'c');
    for (let k = 2; k < tokens.length; k++) {
      const tk = tokens[k];
      if (tk.t !== 'op' || tk.v !== 'BDC') continue;
      const nameTok = tokens[k - 1];
      if (nameTok.t !== 'name' || tokens[k - 2].t !== 'name') continue;
      if (!(properties instanceof PDFDict)) return true;
      const list = properties.lookup(PDFName.of(nameTok.v.replace(/^\//, '')));
      if (!(list instanceof PDFDict) || list.has(PDFName.of('MCID'))) return true;
    }
    return false;
  }

  /**
   * Whether the box the Figure an element id names draws (its own marked
   * content, Forms boxed by their /BBox) lies over another element's content:
   * an image placed in another MCID covering at least
   * FIGURE_OVER_IMAGE_MIN_SHARE of that image's own area, or at least
   * FIGURE_OVER_TEXT_MIN_RUNS text runs of other MCIDs starting inside the
   * box (inset by FIGURE_OVER_INSET_PT). Content in an Artifact, or in no
   * MCID, is not another element's. A frame drawn over a photo, or a box
   * drawn behind a sidebar's text, is such a Figure: a crop of its box shows
   * the other element. A logo or drawing standing on its own is not. Null
   * when there's no verdict (the Figure, its page or its box can't be read,
   * or it has content on another page).
   */
  figureCoversOtherTaggedContent(doc: PDFDocument, elementId: string): boolean | null {
    const overlap = this.figureOverlap(doc, elementId);
    return overlap ? overlap.covers : null;
  }

  /**
   * What lies under the box the Figure an element id names draws, as
   * figureCoversOtherTaggedContent measures it: whether it covers another
   * element's image, how many text runs of other elements start inside it,
   * and whether that text is the Figure's own panel's. The text is the
   * panel's when every element owning one of those runs has all its text runs
   * on the page starting inside the box (steps, labels or a caption set inside
   * a drawing's panel), not text that flows on past the box (a column a frame
   * is drawn across). Null when figureCoversOtherTaggedContent has no verdict.
   * Text in `ignoreTextMcids` (the Figure's own caption, for a caller that
   * crops it in) is not counted as another element's.
   */
  figureOverlap(doc: PDFDocument, elementId: string, ignoreTextMcids?: ReadonlySet<number>): FigureOverlap | null {
    const ownBox = this.readFigureOwnBox(doc, elementId);
    if (!ownBox) return null;
    const { pageNumber, page, box, content, tokens, own } = ownBox;

    const xObjects = page.node.Resources()?.lookup(PDFName.of('XObject'));
    const isImageXObject = (name: string): boolean => {
      if (!(xObjects instanceof PDFDict)) return false;
      const obj = xObjects.lookup(PDFName.of(name));
      const dict = obj instanceof PDFDict ? obj : (obj as { dict?: PDFDict } | undefined)?.dict;
      const subtype = dict?.get(PDFName.of('Subtype'));
      return subtype instanceof PDFName && subtype.decodeText() === 'Image';
    };
    const inset = FIGURE_OVER_INSET_PT;
    let textRuns = 0;
    // A photo placed through a Form (a placed PDF holding it) is an image under the Figure too.
    const resolveForm = buildFormXObjectResolver(doc, pageNumber);
    const lookup = this.ownContentLookup(page.node.Resources());
    // Once per name: a page may place the same Form many times.
    const formImages = new Map<string, FormXObjectInfo | null>();
    const formImage = (name: string): FormXObjectInfo | null => {
      if (formImages.has(name)) return formImages.get(name) ?? null;
      const x = lookup(name);
      const info = x && x.kind === 'form' && formDrawsRaster(x.content, x.lookup) ? resolveForm(name) : null;
      formImages.set(name, info);
      return info;
    };
    let coversImage = false;
    const placements = locateTaggedPlacements(content, isImageXObject, { tokens, formImage });
    const textMcids = new Set<number>();
    for (const p of placements) {
      if (p.artifact || p.mcid === null || own.has(p.mcid)) continue;
      if (p.kind === 'image') {
        const w = Math.min(box.maxX, p.maxX) - Math.max(box.minX, p.minX);
        const h = Math.min(box.maxY, p.maxY) - Math.max(box.minY, p.minY);
        const area = (p.maxX - p.minX) * (p.maxY - p.minY);
        if (w > 0 && h > 0 && area > 0 && (w * h) / area >= FIGURE_OVER_IMAGE_MIN_SHARE) coversImage = true;
      } else if (
        !ignoreTextMcids?.has(p.mcid) &&
        p.minX > box.minX + inset && p.minX < box.maxX - inset &&
        p.minY > box.minY + inset && p.minY < box.maxY - inset
      ) {
        textRuns++;
        textMcids.add(p.mcid);
      }
    }
    return { covers: coversImage || textRuns >= FIGURE_OVER_TEXT_MIN_RUNS, coversImage, textRuns, textWhollyInside: textRuns > 0 && this.textElementsWhollyInside(doc, pageNumber, placements, textMcids, own, box) };
  }

  /**
   * Whether every element owning one of `mcids` has all its text runs on the
   * page starting inside `box` (by FIGURE_OVER_INSET_PT of slack), and none
   * on another page (hasContentOnOtherPage): text that continues onto the next
   * page runs on past the box too. An MCID the ParentTree doesn't map to an
   * element counts as no: whose text it is can't be told.
   */
  private textElementsWhollyInside(
    doc: PDFDocument,
    pageNumber: number,
    placements: TaggedPlacement[],
    mcids: Set<number>,
    own: Set<number>,
    box: DeviceBoundingBox,
  ): boolean {
    const pageArray = parentTreePageArray(doc, pageNumber);
    if (!pageArray) return false;
    const elementKey = (mcid: number): string | null => {
      if (mcid < 0 || mcid >= pageArray.size()) return null;
      const entry = pageArray.get(mcid);
      return entry instanceof PDFRef ? entry.toString() : null;
    };
    const elements = new Set<string>();
    const pageRef = doc.getPage(pageNumber - 1).ref;
    for (const mcid of mcids) {
      const key = elementKey(mcid);
      if (key === null) return false;
      if (elements.has(key)) continue;
      elements.add(key);
      const element = doc.context.lookup(pageArray.get(mcid));
      if (!(element instanceof PDFDict) || this.hasContentOnOtherPage(doc, element, pageRef)) return false;
    }
    // Every MCID those elements hold on this page must have text placed: text
    // the placements don't reach (inside a Form XObject) can't be shown to
    // start inside the box.
    const placedText = new Set(placements.filter((p) => p.kind === 'text' && p.mcid !== null).map((p) => p.mcid as number));
    for (let mcid = 0; mcid < pageArray.size(); mcid++) {
      if (own.has(mcid) || placedText.has(mcid)) continue;
      const key = elementKey(mcid);
      if (key !== null && elements.has(key)) return false;
    }
    const slack = FIGURE_OVER_INSET_PT;
    for (const p of placements) {
      if (p.kind !== 'text' || p.artifact || p.mcid === null || own.has(p.mcid)) continue;
      const key = elementKey(p.mcid);
      if (key === null || !elements.has(key)) continue;
      if (p.minX < box.minX - slack || p.minX > box.maxX + slack || p.minY < box.minY - slack || p.minY > box.maxY + slack) return false;
    }
    return true;
  }

  /**
   * The region the Figure an element id names draws on its page (the union
   * of every one of its own MCIDs' content: images, paths and text, Forms
   * boxed by their /BBox), clipped to the page, in top-left page coordinates
   * like AuditIssue.boundingBox. For drafting from the whole Figure, not only
   * one of its MCIDs or its raster. Null when figureCoversOtherTaggedContent
   * would have no verdict, or the region is empty once clipped. Also null on a
   * rotated page, or one whose CropBox isn't its whole MediaBox from (0,0):
   * the crop renderer works in the rotated, cropped viewport, which this
   * flip doesn't produce, so the caller keeps its raster.
   */
  figureOwnRegion(doc: PDFDocument, elementId: string): { x: number; y: number; width: number; height: number; pageWidth: number; pageHeight: number } | null {
    const ownBox = this.readFigureOwnBox(doc, elementId);
    if (!ownBox) return null;
    const { width: pageWidth, height: pageHeight } = ownBox.page.getSize();
    if (!pageIsPlainViewport(ownBox.page, pageWidth, pageHeight)) return null;
    const minX = Math.max(0, ownBox.box.minX);
    const maxX = Math.min(pageWidth, ownBox.box.maxX);
    const minY = Math.max(0, ownBox.box.minY);
    const maxY = Math.min(pageHeight, ownBox.box.maxY);
    if (!(maxX > minX) || !(maxY > minY)) return null;
    return { x: minX, y: pageHeight - maxY, width: maxX - minX, height: maxY - minY, pageWidth, pageHeight };
  }

  /**
   * The box the Figure an element id names draws on its page (its own marked
   * content, Forms boxed by their /BBox), in device space, with the page's
   * decoded content and tokens. Null when the id names no Figure, the Figure
   * has content on another page or no MCID, the page didn't decode
   * completely, or the box is empty.
   */
  private readFigureOwnBox(doc: PDFDocument, elementId: string): {
    pageNumber: number;
    page: PDFPage;
    box: DeviceBoundingBox;
    content: string;
    tokens: ReturnType<typeof tokenizeSkippingInlineImageData>;
    own: Set<number>;
  } | null {
    const pageMatch = elementId.match(/^img_p(\d+)_/) ?? elementId.match(/^figure_p(\d+)_/);
    if (!pageMatch) return null;
    const pageNumber = parseInt(pageMatch[1], 10);
    if (pageNumber < 1 || pageNumber > doc.getPageCount()) return null;
    const figureDict = pdfModifierService.resolveFigureForImage(doc, elementId);
    if (!figureDict) return null;
    const page = doc.getPage(pageNumber - 1);
    if (this.hasContentOnOtherPage(doc, figureDict, page.ref)) return null;
    const mcids = this.collectLeafMcids(doc, figureDict);
    const content = decodePageContent(doc, pageNumber);
    // A /Contents segment that failed to decode may hold the photo or text under the Figure.
    if (mcids.length === 0 || content === null || pageContentDecodeIncomplete(doc, pageNumber)) return null;

    const own = new Set(mcids);
    const tokens = tokenizeSkippingInlineImageData(content);
    const boxes = locateMcidBoundingBoxes(content, own, { resolveFormXObject: buildFormXObjectResolver(doc, pageNumber), tokens });
    let box: DeviceBoundingBox | null = null;
    for (const b of boxes.values()) {
      box = box
        ? { minX: Math.min(box.minX, b.minX), minY: Math.min(box.minY, b.minY), maxX: Math.max(box.maxX, b.maxX), maxY: Math.max(box.maxY, b.maxY) }
        : { ...b };
    }
    if (!box || !(box.maxX > box.minX) || !(box.maxY > box.minY)) return null;
    return { pageNumber, page, box, content, tokens, own };
  }

  /** Whether an OBJR (object reference) sits anywhere under `el`, to `maxDepth`; past it, counted as yes. */
  private hasObjectReferenceKid(doc: PDFDocument, el: PDFDict, maxDepth = 8): boolean {
    if (maxDepth <= 0) return true;
    const k = el.get(PDFName.of('K'));
    const items: PDFObject[] = k instanceof PDFArray ? k.asArray() : k ? [k as PDFObject] : [];
    for (const item of items) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (!(resolved instanceof PDFDict)) continue;
      const type = resolved.get(PDFName.of('Type'));
      if (type instanceof PDFName && type.decodeText() === 'OBJR') return true;
      if (resolved.get(PDFName.of('S')) && this.hasObjectReferenceKid(doc, resolved, maxDepth - 1)) return true;
    }
    return false;
  }

  /**
   * Resolves an XObject name in `resources` for figure-own-content.ts: an
   * Image, or a Form with its decoded content and a lookup over its own
   * resources (the enclosing ones when it has none). Null for anything it
   * can't resolve or decode. Each name is resolved and decoded once, and the
   * same object given back after, so a Form drawn many times is read once.
   */
  private ownContentLookup(resources: PDFDict | undefined): OwnContentLookup {
    const resolved = new Map<string, OwnContentXObject>();
    return (name: string): OwnContentXObject => {
      if (resolved.has(name)) return resolved.get(name) ?? null;
      const x = this.resolveOwnContentXObject(resources, name);
      resolved.set(name, x);
      return x;
    };
  }

  private resolveOwnContentXObject(resources: PDFDict | undefined, name: string): OwnContentXObject {
    try {
      const xObjects = resources?.lookup(PDFName.of('XObject'));
      if (!(xObjects instanceof PDFDict)) return null;
      const obj = xObjects.lookup(PDFName.of(name));
      if (!(obj instanceof PDFRawStream)) return null;
      const subtype = obj.dict.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName)) return null;
      if (subtype.decodeText() === 'Image') return { kind: 'image' };
      if (subtype.decodeText() !== 'Form') return null;
      const formContent = Buffer.from(decodePDFRawStream(obj).decode()).toString('latin1');
      const formResources = obj.dict.lookup(PDFName.of('Resources'));
      return { kind: 'form', content: formContent, lookup: this.ownContentLookup(formResources instanceof PDFDict ? formResources : resources) };
    } catch {
      return null;
    }
  }

  /**
   * Whether anything under `el` -- the element itself, a nested element or a
   * marked-content reference -- names a page (/Pg) other than `pageRef`.
   * Content without its own /Pg is on its element's page, so only a /Pg that
   * differs counts. A depth past the limit counts as another page (unknown
   * is never read as safe).
   */
  private hasContentOnOtherPage(doc: PDFDocument, el: PDFDict, pageRef: PDFRef, maxDepth = 8): boolean {
    if (maxDepth <= 0) return true;
    const differs = (dict: PDFDict): boolean => {
      const pg = dict.get(PDFName.of('Pg'));
      return pg instanceof PDFRef && pg.toString() !== pageRef.toString();
    };
    if (differs(el)) return true;
    const k = el.get(PDFName.of('K'));
    const items: PDFObject[] = k instanceof PDFArray ? k.asArray() : k ? [k as PDFObject] : [];
    for (const item of items) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (!(resolved instanceof PDFDict)) continue;
      if (differs(resolved)) return true;
      if (!(resolved.get(PDFName.of('MCID')) instanceof PDFNumber) && this.hasContentOnOtherPage(doc, resolved, pageRef, maxDepth - 1)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Resolves a struct element's own effective page -- its own /Pg if
   * present, else the nearest ancestor's /Pg, walking up /P. Returns the
   * 1-based page number (decodePageContent/writePageContent's own
   * convention), or null if neither the element nor any ancestor carries
   * one. dropEmptyFigures' only caller -- a Figure's own /Pg is normally
   * set directly on itself (PDF32000-1:2008 §14.7.4.2's "DIRECTLY or
   * INDIRECTLY" wording), but this walks up defensively rather than
   * assuming the direct case always holds.
   */
  private resolveElementPageNumber(doc: PDFDocument, elementDict: PDFDict, pageRefToNumber: Map<number, number>): number | null {
    let current: PDFDict | null = elementDict;
    let depth = 0;
    while (current && depth < 20) {
      const pg = current.get(PDFName.of('Pg'));
      if (pg instanceof PDFRef) {
        const num = pageRefToNumber.get(pg.objectNumber);
        if (num !== undefined) return num;
      }
      const parentRaw = current.get(PDFName.of('P'));
      current = parentRaw instanceof PDFRef ? (doc.context.lookup(parentRaw) as PDFDict | undefined) ?? null : null;
      depth++;
    }
    return null;
  }

  /**
   * Drops every Figure struct element with no real content at all --
   * retags each of its MCIDs to /Artifact and removes the now-empty
   * Figure from its parent's /K array, rather than leaving a Figure with
   * nothing exposed to a screen reader (no image, no vector drawing, no
   * text -- not even something to usefully describe). A Figure whose only
   * text is a production slug (looksLikeProductionSlug: a job/file-code
   * line the layout software leaves on the page) counts as empty too, as
   * Seam-C's own figure-zone rule already treats one at tagging time: the
   * slug is never reader content.
   *
   * Real bug, 2026-11-26 (QC regression corpus, real title): confirmed
   * dozens of such Figures survive a full Auto Mode run, unchanged by
   * both existing related fixes:
   * - #886 only demotes an empty ZONE at struct-tree-builder.ts's
   *   INITIAL per-page auto-tagging pass -- before any Figure struct
   *   element exists at all. It has no way to catch one that becomes
   *   (or already was) empty by the time this runs, regardless of path.
   * - #890 fixed mcidHasImageOrVectorContent/extractMcidText to
   *   correctly exclude content nested inside a child struct element or
   *   /Artifact (the exact real shape found live: an InDesign-native
   *   background/decorative form wrapped in its own nested /Artifact
   *   BMC whose closing EMC doesn't appear until after ALL the region's
   *   real drawing, swallowing every bit of it), and gated alt-text
   *   DISPATCH on that corrected check -- but it never acts on the
   *   Figure struct element itself, which still sits in the tree with
   *   no content and no alt text.
   *
   * This is a FINAL pass, not tied to WHEN or HOW a given Figure was
   * created (initial tagging, a later remediation-round creator like
   * buildFigureFromImage, or anything else) -- safe to call once per
   * round, including repeatedly on an already-clean document (nothing
   * left to find). A Figure this can't cleanly resolve (no parent, no
   * page, an undecodable content stream) is left alone rather than
   * guessed at.
   */
  dropEmptyFigures(doc: PDFDocument): Array<FixResult & { elementId: string }> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return [];

    const pageRefToNumber = new Map<number, number>();
    doc.getPages().forEach((p, idx) => pageRefToNumber.set(p.ref.objectNumber, idx + 1));

    const toDrop: Array<{ figureRef: PDFRef; figureDict: PDFDict; parentRef: PDFRef; pageNumber: number; mcids: number[] }> = [];

    // Pass 1 (read-only): find every empty Figure. Mutating the content
    // stream/struct tree mid-traversal would invalidate traverseStructTree's
    // own stack-based walk, so nothing is written here.
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      const s = node.get(PDFName.of('S'));
      if (!(s instanceof PDFName) || s.decodeText() !== 'Figure') return;
      if (!(ref instanceof PDFRef)) return;

      const parentRaw = node.get(PDFName.of('P'));
      if (!(parentRaw instanceof PDFRef)) return; // no parent -- nothing to remove it from

      const pageNumber = this.resolveElementPageNumber(doc, node, pageRefToNumber);
      if (pageNumber === null) return; // can't resolve a page to check content against -- decline

      // Every MCID, whether /K holds it as a number, an MCR reached by
      // reference, or an MCR written inline: a slug in one MCID must not
      // hide the content of an inline MCR beside it. Content on another
      // page can't be read here, so such a Figure is kept.
      if (pageNumber < 1 || pageNumber > doc.getPageCount()) return;
      if (this.hasContentOnOtherPage(doc, node, doc.getPage(pageNumber - 1).ref)) return;
      const mcids = this.collectLeafMcids(doc, node);
      if (mcids.length === 0) return;

      const content = decodePageContent(doc, pageNumber);
      if (content === null) return; // can't verify -- don't guess it's empty

      const hasContent = mcids.some((mcid) => {
        if (mcidHasImageOrVectorContent(content, mcid)) return true;
        const text = extractMcidText(content, mcid).replace(/\s+/g, ' ').trim();
        return text.length > 0 && !looksLikeProductionSlug(text);
      });
      if (!hasContent) {
        toDrop.push({ figureRef: ref, figureDict: node, parentRef: parentRaw, pageNumber, mcids });
      }
    });

    // Pass 2: mutate -- retag each empty Figure's own MCIDs to /Artifact
    // in its page's content stream, then remove the Figure itself from
    // its parent's /K array.
    const results: Array<FixResult & { elementId: string }> = [];
    for (const { figureRef, figureDict, parentRef, pageNumber, mcids } of toDrop) {
      let content = decodePageContent(doc, pageNumber);
      if (content === null) continue;
      let anyRetagged = false;
      for (const mcid of mcids) {
        const retag = retagMcidToArtifact(content, mcid);
        if (retag.retagged) {
          content = retag.content;
          anyRetagged = true;
        }
      }
      if (anyRetagged) {
        // A batch run outside the per-suggestion try: a refused write
        // (marked-content-balance.ts) fails this Figure alone, before its
        // structure is touched, and the batch goes on.
        try {
          writePageContent(doc, pageNumber, content);
        } catch (err) {
          if (!(err instanceof MarkedContentImbalanceError)) throw err;
          results.push({
            issueId: `drop-empty-figure-${figureRef.objectNumber}`,
            elementId: `figure_p${pageNumber}_mc${mcids[0]}`,
            success: false,
            before: `Figure with no image/vector/text content across ${mcids.length} MCID(s) on page ${pageNumber}`,
            after: 'unchanged',
            error: err.message,
          });
          continue;
        }
      }

      this.removeFromKids(doc, parentRef, figureRef);
      figureDict.delete(PDFName.of('K'));
      figureDict.delete(PDFName.of('P'));

      // Same "figure_p{page}_mc{mcid}" element-id convention
      // pdf-figure-structtree.validator.ts's own issue detection uses (one
      // representative MCID, the first) -- lets the caller match this
      // result back to whichever AuditIssue/suggestion targeted this
      // Figure, without this method needing to know about issues at all.
      results.push({
        issueId: `drop-empty-figure-${figureRef.objectNumber}`,
        elementId: `figure_p${pageNumber}_mc${mcids[0]}`,
        success: true,
        before: `Figure with no image/vector content and no text beyond a production slug across ${mcids.length} MCID(s) on page ${pageNumber}`,
        after: 'Retagged to /Artifact and removed from the structure tree',
      });
    }

    return results;
  }

  /**
   * Turns every path-only Figure the path-only classifier calls decorative
   * (path-only-figure-classifier.ts: an icon, a frame around an image, a
   * backdrop behind prose, a rule or a banner, with no real-drawing signal)
   * into an Artifact: retags each of its MCIDs to /Artifact, removes the
   * Figure from its parent's /K, and clears its /ParentTree slots. The
   * cleanup for already-tagged files, whatever made the Figure (Seam-C, the
   * /PlacedPDF retag, the complex-Artifact retag, or the source file).
   *
   * Same two-pass shape as dropEmptyFigures (read every page once, then
   * mutate), and the same conservatism: a Figure with no parent, no page,
   * content on another page, an /ActualText, or an undecodable page is left
   * alone, and a refused content write fails that Figure alone. Safe to run
   * once per round and on a clean document (nothing left to find). Each
   * result carries its kind in pathOnlyArtifacts for the per-job count.
   * `options.elementId` limits it to the one Figure with that id (a single
   * suggestion applied on its own). A Figure is retagged only when every one
   * of its MCIDs is: one that can't be leaves the Figure whole.
   */
  artifactDecorativePathOnlyFigures(doc: PDFDocument, options: { elementId?: string } = {}): Array<FixResult & { elementId: string }> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return [];

    const pageRefToNumber = new Map<number, number>();
    doc.getPages().forEach((p, idx) => pageRefToNumber.set(p.ref.objectNumber, idx + 1));
    const pages = new Map<number, PathOnlyPage | null>();
    const pageFor = (n: number): PathOnlyPage | null => {
      if (!pages.has(n)) pages.set(n, readPathOnlyPage(doc, n));
      return pages.get(n) ?? null;
    };

    const toRetag: Array<{ figureRef: PDFRef; figureDict: PDFDict; parentRef: PDFRef; pageNumber: number; mcids: number[]; kind: PathOnlyFigureKind }> = [];

    // Pass 1 (read-only): classify every path-only Figure.
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      const sName = node.get(PDFName.of('S'));
      if (!(sName instanceof PDFName) || sName.decodeText() !== 'Figure') return;
      if (!(ref instanceof PDFRef)) return;
      const parentRaw = node.get(PDFName.of('P'));
      if (!(parentRaw instanceof PDFRef)) return;
      if (node.get(PDFName.of('ActualText'))) return;
      const pageNumber = this.resolveElementPageNumber(doc, node, pageRefToNumber);
      if (pageNumber === null || pageNumber < 1 || pageNumber > doc.getPageCount()) return;
      if (this.hasContentOnOtherPage(doc, node, doc.getPage(pageNumber - 1).ref)) return;
      const mcids = this.collectLeafMcids(doc, node);
      if (mcids.length === 0) return;
      if (options.elementId !== undefined && `figure_p${pageNumber}_mc${mcids[0]}` !== options.elementId) return;
      const page = pageFor(pageNumber);
      if (!page) return;
      const verdict = classifyPathOnlyFigure(doc, ref, { page });
      if (!verdict?.decorative) return;
      toRetag.push({ figureRef: ref, figureDict: node, parentRef: parentRaw, pageNumber, mcids, kind: verdict.kind });
    });

    // Pass 2: mutate.
    const results: Array<FixResult & { elementId: string }> = [];
    for (const { figureRef, figureDict, parentRef, pageNumber, mcids, kind } of toRetag) {
      const issueId = `path-only-figure-artifact-${figureRef.objectNumber}`;
      const elementId = `figure_p${pageNumber}_mc${mcids[0]}`;
      const before = `Path-only Figure (${kind}) across ${mcids.length} MCID(s) on page ${pageNumber}`;
      // Never rewrite a page from a partial decode: the streams that didn't decode would be dropped.
      if (pageContentDecodeIncomplete(doc, pageNumber)) continue;
      let content = decodePageContent(doc, pageNumber);
      if (content === null) continue;
      const missing: number[] = [];
      for (const mcid of mcids) {
        const retag = retagMcidToArtifact(content, mcid);
        if (retag.retagged) content = retag.content; else missing.push(mcid);
      }
      if (missing.length > 0) {
        results.push({ issueId, elementId, success: false, before, after: 'unchanged', error: `No marked-content sequence found for MCID(s) ${missing.join(', ')} of this Figure; left as it is` });
        continue;
      }
      try {
        writePageContent(doc, pageNumber, content);
      } catch (err) {
        if (!(err instanceof MarkedContentImbalanceError)) throw err;
        results.push({ issueId, elementId, success: false, before, after: 'unchanged', error: err.message });
        continue;
      }
      this.removeFromKids(doc, parentRef, figureRef);
      figureDict.delete(PDFName.of('K'));
      figureDict.delete(PDFName.of('P'));
      const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
      if (pageArr) for (const mcid of mcids) if (mcid >= 0 && mcid < pageArr.size()) pageArr.set(mcid, PDFNull);
      results.push({
        issueId,
        elementId,
        success: true,
        before,
        after: 'Decorative: retagged to /Artifact and removed from the structure tree and /ParentTree',
        pathOnlyArtifacts: { [kind]: 1 },
      });
    }
    return results;
  }

  /**
   * HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT fix: retags every real,
   * currently-confirmed occurrence of a per-chapter-varying running
   * head/footer (see header-footer-varying-content.ts's own header comment
   * for the real incident and why it needs a struct-tree-native data
   * source) as /Artifact, removing each one's struct element from the tree
   * and nulling its own /ParentTree slot(s). Mechanics are the same
   * already-proven pattern as retagDecorativeFigureAsArtifact just above
   * (content-stream BDC retag -> deleteElement -> pageTreeArr.set(mcid,
   * PDFNull)), generalized to an ARRAY of MCIDs per occurrence (this
   * producer tags each letter of a running head individually) and to MANY
   * page-occurrences per issue (the issue is document-wide, one per
   * recurring variant -- see the validator's own second detection pass).
   *
   * Re-derives every occurrence fresh from the CURRENT struct tree (never
   * trusts stale analysis-time data, same discipline findFloatInterruptions
   * and fixArtifactSwallowsContent already use) and fixes each page
   * independently: one page's precondition failure or mid-mutation error
   * only declines that page, never blocks the others already committed or
   * still to come -- same per-occurrence rollback scope fixIndexStructure
   * uses for its own many-runs-per-issue shape, just at page granularity.
   *
   * `precomputedCandidates`, when given (the whole approval round's own
   * header-footer-varying-artifact-fix batch, computed once upfront by
   * ai-analysis.service.ts rather than once per issue -- see
   * findVaryingHeaderFooterCandidates's own doc comment for the incident
   * this avoids re-paying), is used INSTEAD of re-deriving from the struct
   * tree -- but every per-page precondition check below (BDC span
   * re-location, /ParentTree slot availability) already re-validates
   * against the CURRENT tree regardless, so a stale candidate still
   * declines safely rather than applying.
   */
  async fixHeaderFooterVaryingTaggedAsContent(doc: PDFDocument, issue: AuditIssue, precomputedCandidates?: VaryingHeaderFooterCandidate[]): Promise<FixResult> {
    const contextMatch = /^Region:\s*(header|footer);\s*Pages:\s*(.+)$/.exec(issue.context ?? '');
    if (!contextMatch) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue context is not in the expected "Region: ...; Pages: ..." form' };
    }
    const region = contextMatch[1] as 'header' | 'footer';
    const pages = contextMatch[2].split(',').map((p) => parseInt(p.trim(), 10)).filter((p) => !isNaN(p));
    const normalizedText = issue.element;
    if (!normalizedText) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no element (normalized running-head text) to match against' };
    }
    if (pages.length === 0) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No pages parsed from issue context' };
    }

    const candidatesByPage = new Map<number, VaryingHeaderFooterCandidate[]>();
    const allCandidates = precomputedCandidates ?? await findVaryingHeaderFooterCandidates(doc);
    for (const c of allCandidates) {
      if (c.region !== region) continue;
      if (normalizeForComparison(c.text) !== normalizedText) continue;
      const list = candidatesByPage.get(c.page) ?? [];
      list.push(c);
      candidatesByPage.set(c.page, list);
    }

    let pagesFixed = 0;
    const declines: string[] = [];
    // Review request, 2026-11-29: a precomputed candidate's own BDC span or
    // /ParentTree slot going missing is exactly staleness (an earlier
    // suggestion in the SAME round already mutated this page's content
    // stream or struct tree) -- but ONLY when precomputedCandidates was
    // actually given. The single-issue controller endpoint (no batch at
    // all, candidate just derived fresh above) hitting the identical check
    // is a genuine real-time failure, not staleness, and must not be
    // worded or counted as one. See ai-analysis.service.ts's own
    // isStaleBatchResult comment for how this prefix is consumed.
    const stalePrefix = precomputedCandidates ? 'Stale batch result: ' : '';

    for (const pageNumber of pages) {
      const matches = candidatesByPage.get(pageNumber) ?? [];
      if (matches.length !== 1) {
        declines.push(`page ${pageNumber}: ${matches.length === 0 ? 'no matching occurrence found' : 'ambiguous -- more than one matching occurrence found'}`);
        continue;
      }
      const candidate = matches[0];

      let originalContent: string | null;
      try {
        originalContent = decodePageContent(doc, pageNumber);
      } catch (err) {
        declines.push(`page ${pageNumber}: could not decode content -- ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!originalContent) {
        declines.push(`page ${pageNumber}: no content stream`);
        continue;
      }

      // The whole element must be page furniture: every MCID inside the band,
      // read now from the current page. Found by its first MCID's top alone, a
      // body paragraph whose first line touches the band would otherwise lose
      // all its text from the tree.
      if (!occurrenceWithinBand(originalContent, candidate.mcids, region, doc.getPage(pageNumber - 1).getSize().height)) {
        declines.push(`page ${pageNumber}: part of this element lies outside the ${region} band`);
        continue;
      }

      const spans: Array<{ start: number; end: number }> = [];
      let preconditionsOk = true;
      for (const mcid of candidate.mcids) {
        const span = findBdcTagSpanForMcid(originalContent, mcid);
        if (!span) {
          declines.push(`page ${pageNumber}: ${stalePrefix}could not re-locate BDC span for MCID ${mcid}`);
          preconditionsOk = false;
          break;
        }
        spans.push(span);
      }
      if (!preconditionsOk) continue;

      const pageTreeArr = this.resolveParentTreePageArray(doc, pageNumber);
      if (!pageTreeArr || candidate.mcids.some((mcid) => mcid >= pageTreeArr.size())) {
        declines.push(`page ${pageNumber}: ${stalePrefix}/ParentTree has no slot for one or more of this occurrence's MCIDs`);
        continue;
      }

      try {
        const sortedSpansDesc = [...spans].sort((a, b) => b.start - a.start);
        let newContent = originalContent;
        for (const span of sortedSpansDesc) {
          newContent = newContent.slice(0, span.start) + '/Artifact BMC' + newContent.slice(span.end);
        }
        writePageContent(doc, pageNumber, newContent);
        this.deleteElement(doc, candidate.ref);
        for (const mcid of candidate.mcids) {
          pageTreeArr.set(mcid, PDFNull);
        }
        pagesFixed++;
      } catch (err) {
        writePageContent(doc, pageNumber, originalContent);
        declines.push(`page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const success = pagesFixed > 0 && declines.length === 0;
    return {
      issueId: issue.id,
      success,
      before: `Running head/footer "${issue.element}" tagged as real content on ${pages.length} page(s)`,
      after: success
        ? `${pagesFixed} occurrence(s) retagged as /Artifact, removed from the structure tree and /ParentTree`
        : `${pagesFixed}/${pages.length} page(s) fixed; ${declines.length} declined`,
      error: declines.length > 0 ? declines.join('; ') : undefined,
    };
  }

  /**
   * Promote a header row's TD cells to TH + add scope="Column" for simple
   * tables. "Simple" = the row has ≤3 cells and none appear to have
   * spanning attributes.
   *
   * Both steps are required:
   *   1. renameElement(TD → TH)  — fixes tag type
   *   2. writeScopeAttribute(Column) — fixes Matterhorn 15-003
   *
   * Complex tables (merged cells, id/headers associations) remain HITL.
   *
   * Targets the specific table each issue's id refers to (see
   * findTargetTable) -- previously this walked from the structure tree root
   * and fixed whichever /Table it reached first, regardless of which issue
   * was being processed. Since a batch calls this once per issue against the
   * same mutating doc, that meant only the very first table in document
   * order (across the whole batch) ever received a real fix; every other
   * issue re-found that same now-already-fixed table and reported a false
   * "success" without ever touching the table it was actually about.
   *
   * Does NOT assume row 0 is the real header row -- confirmed wrong on real
   * X2 data: many real tables have one or more LEADING rows that are
   * a running page header or a table caption/title merged into a single
   * spanning cell (real content, e.g. "Table 3.1.1. Math Navigation Chart"),
   * pushing the genuine header row (e.g. "Steps" | "New Problem") down to
   * index 1, 2, or 3. Self-contained at apply time -- computes the MODE
   * cell count across all real rows (the natural proxy for "how many
   * columns does this table actually have", since most rows are real data
   * rows sharing that count) and promotes the first of the first
   * MAX_LEADING_ROWS_TO_SKIP rows whose own cell count matches it, instead
   * of unconditionally targeting row 0. Confirmed via direct measurement:
   * this correctly locates a real header row for 65/101 (64%) of X2's
   * actual MATTERHORN-15-002 tables (was 0/101 when hardcoded to row 0).
   *
   * @param issues - MATTERHORN-15-002 AuditIssues (simple tables only)
   * @param preResolvedTargets - see resolveTableTargets's own doc comment:
   *   when a caller batches this together with another writer that also
   *   renames same-page /Table elements in the same approval run (e.g.
   *   table-artifact-fix, table-from-layout-fix, table-header-fix-column),
   *   findTargetTable's positional "Nth /Table on this page" indexing can
   *   drift mid-batch -- CodeRabbit finding on PR #560, confirmed real,
   *   same class of bug already fixed for the artifact/layout pair on PR
   *   #554. Pass the whole batch's issues through resolveTableTargets
   *   ONCE, upfront, and thread the result to every writer in play.
   */
  fixSimpleTableHeaders(
    doc: PDFDocument,
    issues: AuditIssue[],
    preResolvedTargets?: Map<string, { dict: PDFDict; ref: PDFRef }>,
  ): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const MAX_LEADING_ROWS_TO_SKIP = 4;
    // Built once for the whole batch (RoleMap + page-ref lookups are
    // whole-document, read-only data) -- not per issue.
    const rowCtx = buildTableRowContext(doc);
    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const target = preResolvedTargets?.get(issue.id) ?? this.findTargetTable(doc, structRoot, issue.element);
        if (!target) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: `No Table element found matching "${issue.element}"`,
          });
          continue;
        }
        const table = target.dict;

        const detection = this.detectTableHeaderRow(doc, table, rowCtx, MAX_LEADING_ROWS_TO_SKIP);
        if (!detection.ok) {
          const errorByReason: Record<typeof detection.reason, string> = {
            'no-rows': 'Target table has no TR row to promote headers on',
            'no-regular-row': `No row within the first ${MAX_LEADING_ROWS_TO_SKIP} has the table's full (span-adjusted) column width -- refusing to guess which row is the header`,
          };
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: errorByReason[detection.reason],
          });
          continue;
        }
        const { headerRowIndex, rows } = detection;
        if (tdsLeftAfterRowFix(rows, headerRowIndex) === 0) {
          results.push({ issueId: issue.id, success: false, before: 'no data cells after promotion', after: 'unchanged', error: NO_DATA_CELLS_ERROR });
          continue;
        }
        const headerRow = rows[headerRowIndex];

        const tds = headerRow.filter(c => c.role === 'TD');
        const ths = headerRow.filter(c => c.role === 'TH');

        if (tds.length === 0 && ths.length === 0) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: 'Target table\'s header row is empty',
          });
          continue;
        }

        if (tds.length === 0) {
          // Already TH, but don't just trust that -- CodeRabbit finding on
          // PR #560, confirmed real (originally raised against
          // fixSimpleTableColumnHeaders below, same gap exists here):
          // an existing TH could have no /Scope at all, or a conflicting
          // one, and this used to report false "success" without ever
          // checking. writeScopeAttribute is idempotent (creates or
          // replaces), safe to call unconditionally.
          for (const th of ths) { if (th.ref) this.writeScopeAttribute(doc, th.ref, 'Column'); }
          results.push({
            issueId: issue.id,
            success: true,
            before: 'Header-row cells tagged as TD',
            after: 'Table headers already present — no changes needed',
          });
          continue;
        }

        let fixedCellCount = 0;
        for (const td of tds) {
          if (!td.ref) continue;
          this.renameElement(doc, td.ref, 'TH');
          this.writeScopeAttribute(doc, td.ref, 'Column');
          fixedCellCount++;
        }
        for (const th of ths) { if (th.ref) this.writeScopeAttribute(doc, th.ref, 'Column'); }

        // Column promotion: reuses table-struct-check.ts's own
        // label/marks-only column heuristic (pickHeaderColumn) -- the
        // SAME decision planTableHeaders makes for its own (always row-0)
        // case, not a second implementation, generalized to this row's
        // own headerRowIndex (not always 0 here -- see
        // pickHeaderRowIndex's own doc comment). dataRows comes back from
        // pickHeaderColumn itself (trailing full-width note row(s)
        // already excluded) rather than re-sliced here, so promotion acts
        // on exactly the rows the decision was based on.
        let fixedColCells = 0;
        const columnPlan = pickHeaderColumn(rows, headerRowIndex);
        if (columnPlan.headerColumn) {
          for (const row of columnPlan.dataRows) {
            const first = row[0];
            if (!first || first.colIndex !== 0 || !first.ref) continue;
            if (first.role === 'TD') {
              this.renameElement(doc, first.ref, 'TH');
              this.writeScopeAttribute(doc, first.ref, 'Row');
              fixedColCells++;
            } else if (first.role === 'TH') {
              this.writeScopeAttribute(doc, first.ref, 'Row');
            }
          }
        }

        results.push({
          issueId: issue.id,
          success: true,
          before: `Row ${headerRowIndex} cells tagged as TD`,
          after: `Promoted ${fixedCellCount} TD cell(s) at row ${headerRowIndex} to TH with scope="Column"` +
            (fixedColCells > 0 ? `, ${fixedColCells} first-column cell(s) to TH with scope="Row"` : ''),
        });
      } catch (err) {
        results.push({
          issueId: issue.id, success: false,
          before: 'unknown', after: 'unknown',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  /**
   * Column-oriented counterpart to fixSimpleTableHeaders: promotes the FIRST
   * cell of EVERY row to TH with scope="Row", instead of every cell of the
   * first row to TH with scope="Column". Used when
   * classifyTableHeaderOrientation (structure-analyzer.service.ts) has
   * already determined -- from real bold-formatting evidence, at suggestion
   * time -- that this specific table's real header is its left column, not
   * its top row (the classic key-value/label-value table shape). The
   * orientation decision is made once, upstream, and threaded through as a
   * distinct suggestionType ('table-header-fix-column'); this method never
   * re-derives orientation itself, since font/bold data isn't available
   * from the struct tree alone at apply time.
   *
   * Walks every TR under the table (direct children, or nested under
   * THead/TBody/TFoot -- same normalization fixSimpleTableHeaders' own
   * first-TR lookup already applies, just for every row instead of one) and
   * renames each row's first TD to TH. A row with zero cells, or whose
   * first cell is already TH, is left alone (not an error) -- unlike
   * fixSimpleTableHeaders' single-first-row check, a genuinely irregular
   * table can have some rows already correct and others not.
   *
   * @param issues - MATTERHORN-15-002 AuditIssues already classified 'column'
   * @param preResolvedTargets - see fixSimpleTableHeaders' own doc comment
   *   on this same parameter; identical cross-batch drift risk applies here.
   */
  fixSimpleTableColumnHeaders(
    doc: PDFDocument,
    issues: AuditIssue[],
    preResolvedTargets?: Map<string, { dict: PDFDict; ref: PDFRef }>,
  ): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const target = preResolvedTargets?.get(issue.id) ?? this.findTargetTable(doc, structRoot, issue.element);
        if (!target) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: `No Table element found matching "${issue.element}"`,
          });
          continue;
        }
        const table = target.dict;

        if (this.columnFixLeavesNoDataCells(doc, table)) {
          results.push({ issueId: issue.id, success: false, before: 'no data cells after promotion', after: 'unchanged', error: NO_DATA_CELLS_ERROR });
          continue;
        }
        const rows = this.collectAllRows(doc, table);

        if (rows.length === 0) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: 'Target table has no TR rows to promote headers on',
          });
          continue;
        }

        let fixedCellCount = 0;
        let alreadyHeaderCount = 0;
        for (const row of rows) {
          // The row's cell at K-array POSITION 0 -- not "the first TD found
          // by type", which findFirstChild(doc, row.dict, 'TD') would wrongly
          // return even when a TD sits AFTER an already-TH first cell (caught
          // by this method's own test suite: a [TH, TD] row was misidentified
          // as needing the TD promoted, when the real first cell was already
          // correct).
          const firstCell = this.firstKidOfAnyType(doc, row.dict);
          if (!firstCell) continue;
          const tag = firstCell.dict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
          if (tag === 'TD') {
            this.renameElement(doc, firstCell.ref, 'TH');
            this.writeScopeAttribute(doc, firstCell.ref, 'Row');
            fixedCellCount++;
          } else if (tag === 'TH') {
            // Already TH, but don't just trust that -- CodeRabbit finding on
            // PR #560, confirmed real: an existing TH could have no /Scope
            // at all, or a conflicting one, and this used to count it as
            // "complete" without ever checking. writeScopeAttribute is
            // idempotent (creates or replaces), safe to call unconditionally.
            this.writeScopeAttribute(doc, firstCell.ref, 'Row');
            alreadyHeaderCount++;
          }
        }

        if (fixedCellCount === 0 && alreadyHeaderCount === 0) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: 'No first-cell TD or TH found in any row — nothing to promote',
          });
          continue;
        }

        if (fixedCellCount === 0) {
          results.push({
            issueId: issue.id,
            success: true,
            before: 'First-column cells tagged as TD',
            after: 'Table headers already present — no changes needed',
          });
          continue;
        }

        results.push({
          issueId: issue.id,
          success: true,
          before: 'First-column cells tagged as TD',
          after: `Promoted ${fixedCellCount} TD cell(s) to TH with scope="Row" across ${rows.length} row(s)`,
        });
      } catch (err) {
        results.push({
          issueId: issue.id, success: false,
          before: 'unknown', after: 'unknown',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  /**
   * Matterhorn 15-003 fix: writes /Scope to every EXISTING TH cell in the
   * target table that's missing one, inferred purely from the cell's own
   * position in the table grid — never promotes a TD to TH (that's
   * fixSimpleTableHeaders/fixSimpleTableColumnHeaders's job, for a
   * genuinely different issue). See pdf-table-header-scope.validator.ts's
   * own header comment for the real gap this closes: a TH that's ALREADY
   * correctly tagged (by the document's own producer, or an earlier
   * remediation round) but was never given a Scope attribute at all,
   * confirmed on a real document via the real PAC/axesPAC desktop tool —
   * 708 TH cells across 105 real tables, zero with any Scope.
   *
   * A TH in the header row (row index 0) gets scope="Column" (it describes
   * the column below it); a TH in the header column (column index 0) gets
   * scope="Row". The row-0/col-0 corner cell is genuinely ambiguous by
   * position alone — it's ALSO in row 0 of every plain header-row-only
   * table (the common case: a single header row, TD everywhere else,
   * including column 0) — so its scope is decided by checking for real
   * evidence of a header column elsewhere in the table (a TH at column 0
   * in some row other than row 0) and, symmetrically, real evidence of a
   * header row elsewhere (a TH at row 0 in some column other than column
   * 0): both → scope="Both", header-column evidence only → scope="Row",
   * otherwise (including the plain header-row-only case) → scope="Column".
   * A TH found outside row 0 and column 0 entirely (a genuinely irregular
   * or multi-level-header shape) is deliberately left unscoped rather than
   * guessed at, matching this codebase's own "bail rather than guess"
   * convention — those need Headers/IDs-based association instead, a
   * separate, larger undertaking. A table with a MIX (some fixable, some
   * not) still reports success for the ones that could be fixed. The one
   * exception to "outside row 0/column 0 is always ambiguous": a row whose
   * entire cell shape is TH and matches row 0's TH count exactly is a
   * repeated column-header row (long-table readability convention, not a
   * data row or a two-level header) — see the repeatedHeaderRowIndices
   * comment below for the real data this was built from.
   */
  fixTableHeaderScope(
    doc: PDFDocument,
    issues: AuditIssue[],
    preResolvedTargets?: Map<string, { dict: PDFDict; ref: PDFRef }>,
  ): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const target = preResolvedTargets?.get(issue.id) ?? this.findTargetTable(doc, structRoot, issue.element);
        if (!target) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: `No Table element found matching "${issue.element}"`,
          });
          continue;
        }

        const rows = this.collectAllRows(doc, target.dict);
        if (rows.length === 0) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: 'Target table has no TR row',
          });
          continue;
        }

        const rowCells = rows.map(r => this.findAllCellsInOrder(doc, r.dict));

        // Real evidence of headers on each axis, excluding the ambiguous
        // corner cell itself, used to decide the corner's own scope below.
        const hasHeaderColumnBeyondRow0 = rowCells.slice(1).some(cells => cells[0]?.tag === 'TH');
        const hasHeaderRowBeyondCol0 = (rowCells[0] ?? []).slice(1).some(cell => cell.tag === 'TH');

        // A later row whose ENTIRE cell shape is TH, matching row 0's own
        // TH-cell count exactly, is the same column-header row repeated
        // mid-table for long-table readability -- not a data row, and not
        // a two-level group/sub-column header block either. Confirmed real
        // on T2.pdf: 3 of its 5 remaining TABLE-HEADER-MISSING-
        // SCOPE tables repeat their header row once (row 34) or twice
        // (rows 34 and 68) every ~34 data rows, accounting for 27 of the
        // 33 real missing-/Scope cells -- retagMultiLevelTableHeaders's
        // group/sub-column detector correctly declines these since there's
        // no group row above them, leaving them to fall through here.
        const row0Cells = rowCells[0] ?? [];
        const row0IsFullHeaderRow = row0Cells.length > 0 && row0Cells.every(c => c.tag === 'TH');
        const repeatedHeaderRowIndices = new Set<number>();
        if (row0IsFullHeaderRow) {
          rowCells.forEach((cells, idx) => {
            if (idx === 0 || cells.length !== row0Cells.length) return;
            if (cells.every(c => c.tag === 'TH')) repeatedHeaderRowIndices.add(idx);
          });
        }

        // Row 0 a LONE spanning TH (a table title/caption, not a real
        // per-column header) immediately followed by a full-width TH row --
        // that second row is the actual column-header row, not row 0.
        // Confirmed real on T3 (4 tables, identical shape): row
        // 0 is always a single TH; row 1 is always 2 TH cells describing
        // the table's 2 data columns. Column 0 of row 1 is already covered
        // by the existing isHeaderCol check below regardless of this flag;
        // this only reaches cells at row 1 that aren't column 0, which
        // every other case above declines to touch. Deliberately narrow --
        // row 0 having exactly one cell is the actual discriminator (a real
        // single-column table's row 0 would also have exactly one cell, but
        // then there IS no "column 1" for this to ever apply to).
        const secondLevelHeaderRowIndex =
          row0Cells.length === 1 && row0Cells[0]?.tag === 'TH' && (rowCells[1]?.length ?? 0) > 1 && rowCells[1].every(c => c.tag === 'TH')
            ? 1
            : -1;

        let fixedCount = 0;
        let skippedCount = 0;
        rowCells.forEach((cells, rowIndex) => {
          cells.forEach((cell, colIndex) => {
            if (cell.tag !== 'TH') return;
            if (this.hasScopeAttributeForFix(doc, cell.dict)) return;

            const isHeaderRow = rowIndex === 0;
            const isHeaderCol = colIndex === 0;
            // colIndex 0 is deliberately excluded here -- it's already
            // covered by isHeaderCol above regardless of which row it's
            // in, and giving it Column scope too would contradict that
            // existing, already-correct handling.
            const isRepeatedHeaderRow = colIndex !== 0 && repeatedHeaderRowIndices.has(rowIndex);
            // colIndex 0 excluded here too, same reasoning as isRepeatedHeaderRow above.
            const isSecondLevelHeaderRow = colIndex !== 0 && rowIndex === secondLevelHeaderRowIndex;
            if (!isHeaderRow && !isHeaderCol && !isRepeatedHeaderRow && !isSecondLevelHeaderRow) { skippedCount++; return; }

            let scope: 'Row' | 'Column' | 'Both';
            if (isHeaderRow && isHeaderCol) {
              scope = hasHeaderColumnBeyondRow0
                ? (hasHeaderRowBeyondCol0 ? 'Both' : 'Row')
                : 'Column';
            } else if (isRepeatedHeaderRow || isSecondLevelHeaderRow) {
              scope = 'Column';
            } else {
              scope = isHeaderRow ? 'Column' : 'Row';
            }

            this.writeScopeAttribute(doc, cell.ref, scope);
            fixedCount++;
          });
        });

        // Cells outside row 0/column 0 (skippedCount above) are exactly
        // pdf-table-header-scope.validator.ts's own "genuinely multi-level
        // header" case -- a Scope value can't correctly describe a cell
        // that's neither the header row nor the header column. Attempt
        // Headers/IDs-based association instead, Matterhorn 15-003's OTHER
        // accepted organization: see retagMultiLevelTableHeaders's own doc
        // comment for the real, recurring two-level shape this closes.
        const headersIdsDataCells = skippedCount > 0
          ? this.retagMultiLevelTableHeaders(doc, rowCells, issue.element ?? issue.id, issue.pageNumber)
          : 0;

        if (fixedCount === 0 && headersIdsDataCells === 0) {
          results.push({
            issueId: issue.id, success: false,
            before: `${skippedCount} TH cell(s) missing /Scope`, after: 'unknown',
            error: skippedCount > 0
              ? `All ${skippedCount} missing-/Scope TH cell(s) are outside row 0/column 0, and no recognizable multi-level header block was found to Headers/IDs-tag instead`
              : 'No TH cells missing /Scope found on this table (already fixed or moved)',
          });
          continue;
        }

        const parts: string[] = [];
        if (fixedCount > 0) parts.push(`${fixedCount} TH cell(s) now have /Scope`);
        if (headersIdsDataCells > 0) parts.push(`${headersIdsDataCells} data cell(s) now have /Headers (multi-level header block)`);
        const remainingUnhandled = skippedCount > 0 && headersIdsDataCells === 0 ? skippedCount : 0;
        if (remainingUnhandled > 0) parts.push(`${remainingUnhandled} outside row 0/column 0 left unscoped`);

        results.push({
          issueId: issue.id,
          success: true,
          before: `${fixedCount + skippedCount} TH cell(s) missing /Scope`,
          after: parts.join('; '),
        });
      } catch (err) {
        results.push({
          issueId: issue.id, success: false,
          before: 'unknown', after: 'unknown',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  /**
   * Retags a table's genuine two-level "group header + sub-column header"
   * blocks with Headers/IDs association — Matterhorn 15-003's OTHER
   * accepted table organization, alongside plain Scope — closing the exact
   * gap fixTableHeaderScope's own "outside row 0/column 0" bail exists to
   * document. Confirmed real on T2.pdf: every one of its 20
   * residual tables (215 TH cells) shares ONE recurring shape — a corner
   * plus a single group-header cell in one row, immediately followed by a
   * row-label cell plus N sub-column-header cells in the next row —
   * sometimes repeated multiple times within the SAME physical table for
   * long-table readability (confirmed live: a 110-row table repeats this
   * block three times, at rows 0-1/38-39/76-77, accounting for exactly its
   * 32 real missing cells — 10+1+10+1+10).
   *
   * Scans the WHOLE table, not only row 0, since a repeated block can
   * start anywhere. For each detected block: assigns a unique /ID to the
   * row-label header, each group header, and each sub-column header
   * (skipped if an /ID is already present — idempotent, safe to call
   * again), then sets /Headers on every data cell between this block and
   * the next one (or the table's end) to reference the row-label header's
   * own ID plus the covering group header's ID and the specific
   * sub-column header's ID for that cell's column. A column-0 data cell
   * (the row's own label value, e.g. "Group A") references only the
   * row-label header, mirroring what a plain Scope="Row" would mean for
   * that same cell.
   *
   * Multiple group cells in one block are only handled when every one of
   * them carries an explicit /ColSpan summing exactly to the sub-header
   * count, OR none of them carry /ColSpan at all — in which case real
   * group boundaries are established from each header cell's own on-page
   * geometry instead (see mapSubColumnsToGroupsByGeometry); any other
   * shape (a partial mix, or spans that don't add up) is genuinely
   * ambiguous and the block is left entirely untouched rather than
   * guessing. Confirmed real on T2.pdf: most blocks have
   * exactly one group cell, which trivially "spans" every sub-column with
   * no ambiguity at all; table_p269_0 ("TABLE 16.4", 3 groups —
   * "Good"/"Average"/"Poor" — each covering an "Observed"/"Expected" pair,
   * no /ColSpan on any of them) is the geometry-resolved case.
   */
  private retagMultiLevelTableHeaders(
    doc: PDFDocument,
    rowCells: Array<Array<{ dict: PDFDict; ref: PDFRef; tag: string }>>,
    idPrefix: string,
    pageNumber: number | undefined,
  ): number {
    let taggedDataCells = 0;
    let blockCounter = 0;
    let i = 0;

    while (i < rowCells.length - 1) {
      const groupRow = rowCells[i];
      const subRow = rowCells[i + 1];
      const block = this.classifyHeaderBlock(groupRow, subRow, rowCells[i + 2]);
      if (!block) { i++; continue; }

      // Idempotent: a block already retagged has its row-label header's own /ID.
      if (this.hasIdForFix(subRow[0].dict)) { i += 2; continue; }

      const subToGroupIndex = this.mapSubColumnsToGroups(doc, pageNumber, groupRow, subRow, block);
      if (!subToGroupIndex) { i += 2; continue; }

      blockCounter++;
      const idFor = (role: string) => `hdrid_${idPrefix}_${blockCounter}_${role}`;

      const rowLabelId = this.writeIdAttributeForFix(subRow[0].dict, idFor('rowlabel'));
      const groupIds = block.groupIndices.map((gi, k) => this.writeIdAttributeForFix(groupRow[gi].dict, idFor(`group${k}`)));
      const subIds = block.subIndices.map((si, k) => this.writeIdAttributeForFix(subRow[si].dict, idFor(`sub${k}`)));

      // This block's data range: rows after subRow, up to (not including)
      // the next detected block, or the table's end.
      let dataEnd = rowCells.length;
      for (let j = i + 2; j < rowCells.length - 1; j++) {
        if (this.classifyHeaderBlock(rowCells[j], rowCells[j + 1], rowCells[j + 2])) { dataEnd = j; break; }
      }

      for (let r = i + 2; r < dataEnd; r++) {
        rowCells[r].forEach((cell, colIndex) => {
          if (colIndex === 0) {
            this.writeHeadersAttributeForFix(doc, cell.ref, [rowLabelId]);
          } else {
            const subPos = colIndex - 1;
            if (subPos >= subIds.length) return; // a ragged row beyond the header's own shape — skip defensively
            const headerIds = [rowLabelId, groupIds[subToGroupIndex[subPos]], subIds[subPos]];
            this.writeHeadersAttributeForFix(doc, cell.ref, headerIds);
          }
          taggedDataCells++;
        });
      }

      i = dataEnd;
    }

    return taggedDataCells;
  }

  /**
   * True if (groupRow, subRow) looks like a genuine two-level header block:
   * groupRow = [corner(TH), group-header(TH), ...], subRow = [row-label(TH),
   * sub-column-header(TH), ...], with strictly fewer real group cells than
   * real sub-column cells (equal counts would mean each "group" trivially
   * covers exactly one sub-column — not a real hierarchy, and safer to
   * leave alone than misclassify). When a first data row is available, its
   * own cell count must match subRow's — a sanity check against misfiring
   * on an unrelated pair of rows that merely both happen to start with TH.
   */
  private classifyHeaderBlock(
    groupRow: Array<{ tag: string }> | undefined,
    subRow: Array<{ tag: string }> | undefined,
    firstDataRow: Array<{ tag: string }> | undefined,
  ): { groupIndices: number[]; subIndices: number[] } | null {
    if (!groupRow || !subRow) return null;
    const groupThIndices = groupRow.map((c, idx) => (c.tag === 'TH' ? idx : -1)).filter(idx => idx >= 0);
    const subThIndices = subRow.map((c, idx) => (c.tag === 'TH' ? idx : -1)).filter(idx => idx >= 0);

    if (groupThIndices.length < 2 || groupThIndices[0] !== 0) return null;
    if (subThIndices.length < 2 || subThIndices[0] !== 0) return null;

    const groupIndices = groupThIndices.slice(1);
    const subIndices = subThIndices.slice(1);
    if (groupIndices.length >= subIndices.length) return null;

    if (firstDataRow && firstDataRow.length !== subRow.length) return null;

    return { groupIndices, subIndices };
  }

  /**
   * Maps each real sub-column position (0-based) to the index (into
   * block.groupIndices) of the group cell that covers it. A single group
   * cell trivially covers every sub-column — the shape confirmed for most
   * real blocks found on T2.pdf. Multiple group cells are
   * mapped in one of two ways:
   *   1. Every group cell carries an explicit /ColSpan and those spans sum
   *      exactly to the sub-column count — used verbatim.
   *   2. NO group cell carries /ColSpan at all — real, evidence-based group
   *      boundaries are established from each header cell's own on-page
   *      geometry instead (see mapSubColumnsToGroupsByGeometry). CodeRabbit
   *      finding on PR #593, confirmed real: an earlier version of this
   *      inferred an even split purely from divisibility (subCount %
   *      groupCount === 0) with no positional evidence at all — a table
   *      with, say, 1 and 3 real sub-columns under two groups would also
   *      pass that check and get an incorrect 2-2 split reported as
   *      success. Confirmed real on T2.pdf's table_p269_0: 3
   *      groups ("Good"/"Average"/"Poor"), 6 sub-columns ("Observed"/
   *      "Expected" ×3), no /ColSpan anywhere — the geometry path resolves
   *      it correctly using each header's own rendered X-position, not an
   *      assumption about the count alone.
   * Any other shape (a partial mix of some group cells carrying /ColSpan
   * and others not, spans that don't add up, or geometry that can't be
   * located or doesn't cleanly partition) is genuinely ambiguous and
   * returns null rather than guessing a split.
   */
  private mapSubColumnsToGroups(
    doc: PDFDocument,
    pageNumber: number | undefined,
    groupRow: Array<{ dict: PDFDict }>,
    subRow: Array<{ dict: PDFDict }>,
    block: { groupIndices: number[]; subIndices: number[] },
  ): number[] | null {
    const subCount = block.subIndices.length;
    const groupCount = block.groupIndices.length;
    if (groupCount === 1) return new Array(subCount).fill(0);

    const spans = block.groupIndices.map(gi => this.readColSpanForFix(doc, groupRow[gi].dict));

    if (spans.every(sp => sp !== null && sp > 0)) {
      const nonNullSpans = spans as number[];
      const total = nonNullSpans.reduce((a, b) => a + b, 0);
      if (total !== subCount) return null;
      const mapping: number[] = [];
      nonNullSpans.forEach((span, groupIdx) => {
        for (let k = 0; k < span; k++) mapping.push(groupIdx);
      });
      return mapping;
    }

    if (spans.every(sp => sp === null)) {
      return this.mapSubColumnsToGroupsByGeometry(doc, pageNumber, groupRow, subRow, block);
    }

    return null;
  }

  /**
   * Establishes real group-to-subcolumn boundaries from each header cell's
   * own on-page geometry (via mcid-bounding-box.ts's locateMcidBoundingBoxes)
   * when no /ColSpan is present to declare them explicitly — replaces a
   * blind divisibility guess with real evidence (see mapSubColumnsToGroups's
   * own doc comment for the CodeRabbit finding this closes). Each
   * sub-column is assigned to whichever group header's own real X center is
   * CLOSEST (nearest-neighbor by absolute distance) — not "the nearest
   * group to its left," which was this method's first, incorrect attempt:
   * confirmed real on T2.pdf's table_p269_0 that a group header
   * (e.g. "Average") is CENTERED over its own two sub-columns, so its own
   * anchor sits numerically BETWEEN its "Observed" and "Expected"
   * sub-headers, not to the left of both — a "nearest to the left" rule
   * mis-assigned every group's own FIRST sub-column to the PREVIOUS group
   * instead (live-caught before merge via a full re-audit round trip, not
   * assumed correct from "success: true" alone). Nearest-by-distance is the
   * correct general rule regardless of whether a producer left-aligns,
   * centers, or right-aligns its group-header text over its sub-columns.
   *
   * A GROUP-header cell with zero MCIDs (collectCellMcids finds no bound
   * content at all) is treated as a legitimate blank spacer, not missing
   * evidence: confirmed real on the T3 job's table_p87_0/table_p205_0
   * (both genuine two-level headers per classifyHeaderBlock, each with
   * one or more group cells carrying no label at all — e.g. a lone
   * unlabeled column standing next to a real banner that covers the
   * rest). Such a cell is given a virtual X center via
   * fillBlankGroupCenters, derived purely from its own structural slot
   * among its sibling group cells — never from guessed geometry — so the
   * rest of this method's nearest-by-distance logic (and its existing
   * decline checks below) runs unchanged on the result. SUB-column
   * headers are NOT given this fallback: a blank sub-column header is a
   * different, unverified shape and still declines.
   *
   * Declines (returns null) whenever the evidence is incomplete rather
   * than guessing: the page's content stream can't be decoded, any
   * sub-column header cell carries no locatable MCID geometry at all,
   * EVERY group cell is blank (no real anchor at all to place anything
   * against), the resulting assignment leaves any group with zero
   * sub-columns (a real group must cover at least one), or the
   * assignment isn't monotonically non-decreasing left to right (a
   * sub-column assigned to an EARLIER group than the one before it means
   * the struct tree's own /K order doesn't match real reading order —
   * too unusual a shape to trust).
   */
  private mapSubColumnsToGroupsByGeometry(
    doc: PDFDocument,
    pageNumber: number | undefined,
    groupRow: Array<{ dict: PDFDict }>,
    subRow: Array<{ dict: PDFDict }>,
    block: { groupIndices: number[]; subIndices: number[] },
  ): number[] | null {
    if (pageNumber === undefined) return null;
    const content = decodePageContent(doc, pageNumber);
    if (!content) return null;

    const groupMcids = block.groupIndices.map(gi => this.collectCellMcids(doc, groupRow[gi].dict));
    const subMcids = block.subIndices.map(si => this.collectCellMcids(doc, subRow[si].dict));

    const allMcids = new Set<number>();
    for (const list of [...groupMcids, ...subMcids]) for (const m of list) allMcids.add(m);
    if (allMcids.size === 0) return null;

    // allowSinglePointBoxes: true -- these header cells are almost always a
    // single short word (e.g. "Good", "Observed") with no accompanying
    // leader line or clip rect, so their own real content IS a true single
    // point in practice. Only an X position is needed here to order cells
    // relative to each other, not a real croppable area.
    const boxes = locateMcidBoundingBoxes(content, allMcids, { allowSinglePointBoxes: true });

    const mergedXCenter = (mcids: number[]): number | null => {
      let minX = Infinity, maxX = -Infinity, found = false;
      for (const m of mcids) {
        const box = boxes.get(m);
        if (!box) continue;
        found = true;
        if (box.minX < minX) minX = box.minX;
        if (box.maxX > maxX) maxX = box.maxX;
      }
      return found ? (minX + maxX) / 2 : null;
    };

    const groupCentersRaw = groupMcids.map(mergedXCenter);
    const subCenters = subMcids.map(mergedXCenter);
    if (subCenters.some(c => c === null)) return null;

    const groupCenters = this.fillBlankGroupCenters(groupCentersRaw, subCenters as number[]);
    if (groupCenters === null) return null;

    const mapping: number[] = [];
    const assignedCount = new Array(block.groupIndices.length).fill(0);
    for (const subCenter of subCenters as number[]) {
      let bestIdx = 0;
      let bestDist = Infinity;
      (groupCenters as number[]).forEach((groupCenter, idx) => {
        const dist = Math.abs(groupCenter - subCenter);
        if (dist < bestDist) { bestDist = dist; bestIdx = idx; }
      });
      mapping.push(bestIdx);
      assignedCount[bestIdx]++;
    }

    if (assignedCount.some(c => c === 0)) return null;
    for (let i = 1; i < mapping.length; i++) {
      if (mapping[i] < mapping[i - 1]) return null;
    }

    return mapping;
  }

  /**
   * Fills in a virtual X center for each BLANK group-header cell (zero
   * MCIDs — a legitimate spacer, not malformed structure: see
   * mapSubColumnsToGroupsByGeometry's own doc comment for the real
   * T3-job shape this closes). Each blank group's purely structural
   * slot (its 0-based position among the other group cells) is mapped
   * proportionally onto the real sub-column centers' own index range, and
   * its virtual center is set to the actual real sub-column center AT
   * that proportional index — not a fabricated interpolated point, but a
   * real position already present in subCenters — so the caller's own
   * nearest-by-distance assignment naturally claims that sub-column for
   * the blank group first, while genuinely-closer real estate still falls
   * to any real-geometry group neighbors. Returns null only when EVERY
   * group cell is blank: with no real anchor at all, there is no
   * evidence to place anything against.
   */
  private fillBlankGroupCenters(raw: Array<number | null>, subCenters: number[]): number[] | null {
    if (raw.every(c => c === null)) return null;
    const groupCount = raw.length;
    const subCount = subCenters.length;
    return raw.map((center, k) => {
      if (center !== null) return center;
      const idx = groupCount > 1 ? Math.round((k * (subCount - 1)) / (groupCount - 1)) : 0;
      return subCenters[Math.min(Math.max(idx, 0), subCount - 1)];
    });
  }

  /**
   * All numeric MCIDs reachable from a struct element's own /K — bare
   * numbers, array entries, MCR dict /MCID values (resolving indirect
   * refs, mirroring structElemHasMcid's own resolution), AND, up to
   * `maxDepth` levels, a nested CHILD STRUCT ELEMENT's own /K. Confirmed
   * real and necessary on T2.pdf's table_p269_0: a header TH
   * cell's own /K is not a bare MCID at all, but a ref to an InDesign
   * `/tsp` ("text span") struct element one level down, whose OWN /K is
   * the real MCID -- an earlier version of this method that only looked at
   * the cell's own /K found zero geometry for every real header cell in
   * this table, silently declining the whole multi-level-header retagging
   * this was built for. Depth-limited (not unbounded) purely as a
   * defensive bound against a malformed or cyclic tree; every real sample
   * seen is a single level of /tsp nesting.
   */
  private collectCellMcids(doc: PDFDocument, cell: PDFDict, maxDepth = 4): number[] {
    const mcids: number[] = [];
    const visit = (item: unknown, depth: number): void => {
      if (depth <= 0) return;
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (resolved instanceof PDFNumber) { mcids.push(resolved.asNumber()); return; }
      if (resolved instanceof PDFArray) {
        for (const entry of resolved.asArray()) visit(entry, depth);
        return;
      }
      if (resolved instanceof PDFDict) {
        const mRaw = resolved.get(PDFName.of('MCID'));
        const m = mRaw instanceof PDFRef ? doc.context.lookup(mRaw) : mRaw;
        if (m instanceof PDFNumber) { mcids.push(m.asNumber()); return; }
        const nestedK = resolved.get(PDFName.of('K'));
        if (nestedK !== undefined) visit(nestedK, depth - 1);
      }
    };
    visit(cell.get(PDFName.of('K')), maxDepth);
    return mcids;
  }

  /** The /ColSpan value from an element's Table-owner attribute dict, or null if absent. */
  private readColSpanForFix(doc: PDFDocument, elem: PDFDict): number | null {
    const aRaw = elem.get(PDFName.of('A'));
    const a = aRaw instanceof PDFRef ? doc.context.lookup(aRaw) : aRaw;
    const items = a instanceof PDFArray ? a.asArray() : a ? [a] : [];
    for (const item of items) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (resolved instanceof PDFDict) {
        const cs = resolved.get(PDFName.of('ColSpan'));
        if (cs instanceof PDFNumber) return cs.asNumber();
      }
    }
    return null;
  }

  /** True if the structure element already carries its own /ID (direct dict entry, not inside /A). */
  private hasIdForFix(elem: PDFDict): boolean {
    return elem.get(PDFName.of('ID')) !== undefined;
  }

  /**
   * Writes /ID directly on the structure element (ISO 32000-1 §14.7.2 —
   * NOT inside /A; /ID identifies the element itself, independent of any
   * table attribute). Never overwrites an existing /ID, matching this
   * method's own idempotency contract — and returns whichever id ends up
   * in effect (the pre-existing one, decoded, if present; otherwise the
   * newly written one), so a caller building a /Headers reference to this
   * exact element always points at what's REALLY there. CodeRabbit finding
   * on PR #584, confirmed real: a caller that instead used its own
   * locally-generated id regardless of this method's own no-op decision
   * would write a /Headers array referencing a value absent from the
   * header cell it's supposed to describe — a dangling reference reported
   * as a success.
   */
  private writeIdAttributeForFix(elem: PDFDict, id: string): string {
    const existing = elem.get(PDFName.of('ID'));
    // Decoded PLAIN TEXT, not existing.toString()'s bracketed PDF-syntax
    // representation -- callers re-encode whatever this returns via
    // PDFHexString.fromText for /Headers, and encoding an already-encoded
    // string would double-encode it (a real bug caught by this method's
    // own regression tests: every /Headers reference came out wrapped in
    // an extra, spurious layer of hex).
    if (existing instanceof PDFHexString || existing instanceof PDFString) return existing.decodeText();
    if (existing !== undefined) return existing.toString();
    elem.set(PDFName.of('ID'), PDFHexString.fromText(id));
    return id;
  }

  /**
   * Writes /Headers to the element's /A (attributes) array, inside the
   * same Table-owner dict /Scope/ColSpan/RowSpan live in — mirroring
   * writeScopeAttribute's own find-or-create logic exactly, just for a
   * different key. Each header id is encoded as a hex string, matching
   * writeIdAttributeForFix's own encoding — /Headers values must
   * byte-for-byte match the referenced elements' own /ID.
   */
  private writeHeadersAttributeForFix(doc: PDFDocument, elementRef: PDFRef, headerIds: string[]): void {
    const elem = doc.context.lookup(elementRef);
    if (!(elem instanceof PDFDict)) return;
    const headersArray = doc.context.obj(headerIds.map(id => PDFHexString.fromText(id)));

    const aRaw = elem.get(PDFName.of('A'));
    if (!aRaw) {
      const attrRef = doc.context.register(doc.context.obj({ O: PDFName.of('Table'), Headers: headersArray }));
      elem.set(PDFName.of('A'), doc.context.obj([attrRef]));
      return;
    }
    if (aRaw instanceof PDFArray) {
      for (const item of aRaw.asArray()) {
        const obj = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (obj instanceof PDFDict && obj.get(PDFName.of('O'))?.toString() === '/Table') {
          obj.set(PDFName.of('Headers'), headersArray);
          return;
        }
      }
      aRaw.push(doc.context.register(doc.context.obj({ O: PDFName.of('Table'), Headers: headersArray })));
      return;
    }
    if (aRaw instanceof PDFRef) {
      const aObj = doc.context.lookup(aRaw);
      if (aObj instanceof PDFDict && aObj.get(PDFName.of('O'))?.toString() === '/Table') {
        aObj.set(PDFName.of('Headers'), headersArray);
        return;
      }
      elem.set(PDFName.of('A'), doc.context.obj([aRaw, doc.context.register(doc.context.obj({ O: PDFName.of('Table'), Headers: headersArray }))]));
      return;
    }
    // /A can also be a single direct dict (a legal singleton, not wrapped
    // in an array or an indirect ref) -- CodeRabbit finding on PR #584,
    // confirmed real: the previous fallback here unconditionally REPLACED
    // /A with a brand-new Headers-only array, silently discarding whatever
    // this direct dict already held (e.g. a real /RowSpan or /ColSpan, or
    // another owner's attributes entirely). Mutate it in place when it's
    // already the /Table owner, matching the PDFRef branch's own logic;
    // otherwise wrap it alongside a new Headers-only dict rather than
    // dropping it.
    if (aRaw instanceof PDFDict) {
      if (aRaw.get(PDFName.of('O'))?.toString() === '/Table') {
        aRaw.set(PDFName.of('Headers'), headersArray);
        return;
      }
      elem.set(PDFName.of('A'), doc.context.obj([aRaw, doc.context.register(doc.context.obj({ O: PDFName.of('Table'), Headers: headersArray }))]));
      return;
    }
    elem.set(PDFName.of('A'), doc.context.obj([doc.context.register(doc.context.obj({ O: PDFName.of('Table'), Headers: headersArray }))]));
  }

  /** Every direct cell (TD or TH) of a row, in original /K order, tagged with which. */
  private findAllCellsInOrder(doc: PDFDocument, row: PDFDict): Array<{ dict: PDFDict; ref: PDFRef; tag: string }> {
    const results: Array<{ dict: PDFDict; ref: PDFRef; tag: string }> = [];
    const k = row.get(PDFName.of('K'));
    const kids = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
    for (const kid of kids) {
      if (!(kid instanceof PDFRef)) continue;
      const resolved = doc.context.lookup(kid);
      if (!(resolved instanceof PDFDict)) continue;
      const tag = resolved.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (tag === 'TD' || tag === 'TH') results.push({ dict: resolved, ref: kid, tag });
    }
    return results;
  }

  /**
   * True if the element's /A (attributes) already carries a Table-owner
   * dict with a /Scope entry. Requires /O === /Table specifically, mirroring
   * pdf-table-header-scope.validator.ts's own hasScopeAttribute (CodeRabbit
   * finding on PR #582, confirmed real: a differently-owned attribute dict
   * that happens to carry a same-named "Scope" key must not be misread as
   * already satisfying Matterhorn 15-003).
   */
  private hasScopeAttributeForFix(doc: PDFDocument, elem: PDFDict): boolean {
    const aRaw = elem.get(PDFName.of('A'));
    const a = aRaw instanceof PDFRef ? doc.context.lookup(aRaw) : aRaw;
    const check = (d: unknown): boolean =>
      d instanceof PDFDict && d.get(PDFName.of('O'))?.toString() === '/Table' && d.get(PDFName.of('Scope')) !== undefined;
    if (check(a)) return true;
    if (a instanceof PDFArray) {
      for (const item of a.asArray()) {
        const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (check(resolved)) return true;
      }
    }
    return false;
  }

  /**
   * Finds (or creates) the PDF 2.0 (ISO 32000-2) standard structure
   * namespace entry in /StructTreeRoot's /Namespaces array, returning its
   * ref so a caller can bind an element to it via that element's own /NS
   * entry.
   *
   * ONLY used by buildTableFromLayout's own ParentTree-wiring-failure
   * rollback (the one spot left after markTableAsArtifact and this
   * method's other former caller were switched to deleteElement instead --
   * see markTableAsArtifact's own doc comment for why: a real PAC report
   * found PAC 26.1.0.0 doesn't recognize this namespace mechanism at all,
   * regardless of how correctly it's bound, so an /S /Artifact struct
   * element built this way still fails PAC's "Role mapping" check every
   * time). That rollback path is different from the two deleted-instead
   * callers: it's inertifying a table that was just built from REAL
   * layout-detected content with genuine MCID-tagged children, not an
   * always-empty decorative box -- deleting it outright would leave those
   * children's content-stream MCID tags orphaned (unresolvable via
   * /ParentTree), a worse defect than the known PAC gap this still carries.
   * Converting that content-stream region to a proper tag-free /Artifact
   * span instead of relying on this namespace trick would close that gap
   * too, but is real additional content-stream-splice work out of scope
   * for this pass -- this path is a rare, "accepted residual risk" failure
   * fallback (see its own call site), not a proven-live defect the way the
   * two deleted-instead cases were.
   */
  private getOrCreatePdf2Namespace(doc: PDFDocument, structRoot: PDFDict): PDFRef {
    const PDF2_STRUCTURE_NAMESPACE_URI = 'http://iso.org/pdf2/ssn';
    doc.catalog.set(PDFName.of('Version'), PDFName.of('2.0'));

    const existing = structRoot.get(PDFName.of('Namespaces'));
    const nsRefs: PDFRef[] = existing instanceof PDFArray
      ? existing.asArray().filter((n): n is PDFRef => n instanceof PDFRef)
      : [];

    for (const ref of nsRefs) {
      const ns = doc.context.lookup(ref);
      if (ns instanceof PDFDict) {
        const uri = ns.get(PDFName.of('NS'));
        if (uri instanceof PDFString && uri.decodeText() === PDF2_STRUCTURE_NAMESPACE_URI) return ref;
      }
    }

    const nsRef = doc.context.register(doc.context.obj({
      Type: PDFName.of('Namespace'),
      NS: PDFString.of(PDF2_STRUCTURE_NAMESPACE_URI),
    }));
    structRoot.set(PDFName.of('Namespaces'), doc.context.obj([...nsRefs, nsRef]));
    return nsRef;
  }

  /**
   * Extends a page's /ParentTree entry with new MCID -> owning-struct-element
   * mappings -- the reverse direction of a struct element's own /K (which
   * points forward, element -> MCID). Slice 2c of the MATTERHORN-15-001
   * from-scratch retagger: the CALLER (Slice 2d's skeleton assembly) owns
   * setting /K on the struct elements these refs point to; this method has
   * no opinion on that and doesn't need to look at it.
   *
   * Live-confirmed shape (X2): /StructTreeRoot's /ParentTree is an
   * INDIRECT dict with an inline /Nums number-tree array (flat
   * [key1, value1, key2, value2, ...], ascending by key). A page's own
   * /StructParents integer (read from the page dict here -- NEVER assumed
   * to equal pageNumber - 1, even though that happens to hold on X2)
   * is the key. The matching value is itself an inline PDFArray of refs,
   * positionally indexed by MCID (value[3] = the struct element owning MCID
   * 3 on that page) -- confirmed live against X2 page 25's real
   * 12-entry array, including duplicate refs where multiple MCIDs share one
   * owning element (e.g. several marked-content spans under one /Span).
   *
   * Appending to an EXISTING page array is only correct because new MCIDs
   * are allocated starting at the page's existing max + 1 (see
   * table-content-tagger.ts's insertMarkedContentSpans, Slice 2b) --
   * appending preserves the "array index == MCID" invariant the whole
   * number tree depends on. Enforced here too: every requested MCID must
   * land at exactly the next contiguous index (existing array's current
   * length, then +1, +2, ...), or this throws rather than silently writing
   * a self-inconsistent number tree (this file's established "bail rather
   * than guess" convention). Same contiguity requirement applies when
   * creating a page's FIRST entry (must start at MCID 0) -- a fresh array
   * with a gap at the front is exactly as broken as one with a gap in the
   * middle.
   *
   * /StructTreeRoot's /ParentTreeNextKey is a DIFFERENT PDF mechanism
   * (assigning /StructParent keys to standalone objects like Link
   * annotations, confirmed via zone-extractor/seam-c/struct-tree-builder.ts's
   * own usage) -- page-content MCIDs are keyed by /StructParents, not by
   * this counter, so this method has no reason to read or write it EXCEPT
   * when introducing a brand-new page key that could violate the counter's
   * own "always greater than every key in the tree" invariant; see the
   * new-page-entry path below. Never creates /ParentTreeNextKey from
   * nothing, and never touches it when extending an ALREADY-existing
   * page's array (that path introduces no new top-level key).
   *
   * Rejects (throws on) one /ParentTree shape rather than handling it,
   * intentionally out of scope until live validation (Slice 2d) actually
   * hits it: a page's existing /ParentTree value being something OTHER
   * than an array (e.g. a lone dict/ref for a page that historically used
   * exactly one MCID -- promoting it to array form is unverified
   * guesswork).
   *
   * A hierarchical /Kids number tree (PDF32000 7.9.7 -- real documents with
   * many pages split one giant /Nums array into several /Limits-bounded
   * leaves to keep each node small) IS supported: findParentTreeLeafNums
   * walks /Kids, at any depth, to the leaf whose /Limits covers the page's
   * key, and extendParentTree's own append/insert logic runs against that
   * leaf's /Nums exactly as it would against a flat root /Nums. Confirmed
   * against a real document (T1): 5 leaves, /Limits
   * [0,31]/[32,63]/[64,95]/[96,127]/[128,177], 178 entries total -- fixing
   * 11 permanently-failed link-missing-annotation-fix suggestions that
   * previously declined outright (PR #551's original "real, separate work"
   * deferral). Still declines (never guesses) when no leaf's /Limits
   * covers the requested key -- see findParentTreeLeafNums's own doc
   * comment for why that residual case isn't attempted.
   */
  /**
   * Finds the highest /StructParents-style key currently used ANYWHERE in a
   * /ParentTree number-tree node's subtree (walking /Kids recursively, same
   * XOR-with-/Nums shape findParentTreeLeafNums already assumes), plus the
   * specific LEAF dict that key lives in (null for a flat root /Nums, which
   * has no /Limits to widen). Used only by resolveParentTreeNumsArray's own
   * "this page was never given a /StructParents key at all" fallback, to
   * allocate a brand-new, guaranteed-unused key.
   */
  private findParentTreeMaxKeyAndLeaf(doc: PDFDocument, node: PDFDict): { maxKey: number; leaf: PDFDict | null } {
    const numsRaw = node.get(PDFName.of('Nums'));
    if (numsRaw) {
      const looked = numsRaw instanceof PDFRef ? doc.context.lookup(numsRaw) : numsRaw;
      if (!(looked instanceof PDFArray)) return { maxKey: -Infinity, leaf: null };
      const flat = looked.asArray();
      let maxKey = -Infinity;
      for (let i = 0; i < flat.length; i += 2) {
        const keyObj = flat[i] instanceof PDFRef ? doc.context.lookup(flat[i] as PDFRef) : flat[i];
        if (keyObj instanceof PDFNumber) maxKey = Math.max(maxKey, keyObj.asNumber());
      }
      // A flat root (not itself inside a /Kids chain) has no /Limits to
      // widen -- only a leaf reached THROUGH /Kids does. The caller
      // disambiguates by checking whether it recursed via /Kids at all.
      return { maxKey, leaf: node };
    }
    const kidsRaw = node.get(PDFName.of('Kids'));
    if (!kidsRaw) return { maxKey: -Infinity, leaf: null };
    const kidsLooked = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
    if (!(kidsLooked instanceof PDFArray)) return { maxKey: -Infinity, leaf: null };

    let best: { maxKey: number; leaf: PDFDict | null } = { maxKey: -Infinity, leaf: null };
    for (const kidRaw of kidsLooked.asArray()) {
      const kidDict = kidRaw instanceof PDFRef ? doc.context.lookup(kidRaw) : kidRaw;
      if (!(kidDict instanceof PDFDict)) continue;
      const result = this.findParentTreeMaxKeyAndLeaf(doc, kidDict);
      if (result.maxKey > best.maxKey) best = result;
    }
    return best;
  }

  /**
   * resolveParentTreeNumsArray's checks without its writes: runs it, then
   * puts back every entry it added or changed (QC D-24 review). Throws what
   * it throws.
   */
  private preflightParentTreeShape(doc: PDFDocument, pageNumber: number): void {
    const page = doc.getPage(pageNumber - 1);
    const structRoot = this.getStructTreeRoot(doc);
    const treeBefore = structRoot?.get(PDFName.of('ParentTree'));
    const treeDict = treeBefore ? doc.context.lookup(treeBefore) : undefined;
    const numsBefore = treeDict instanceof PDFDict ? treeDict.get(PDFName.of('Nums')) : undefined;
    const structParentsBefore = page.node.get(PDFName.of('StructParents'));
    // The max-key leaf whose /Limits the resolver may widen for a new page key.
    let limits: { arr: PDFArray; hi: PDFObject } | null = null;
    if (treeDict instanceof PDFDict && treeDict.get(PDFName.of('Kids')) && structParentsBefore === undefined) {
      try {
        const { leaf } = this.findParentTreeMaxKeyAndLeaf(doc, treeDict);
        const limitsRaw = leaf?.get(PDFName.of('Limits'));
        const arr = limitsRaw instanceof PDFRef ? doc.context.lookup(limitsRaw) : limitsRaw;
        if (arr instanceof PDFArray && arr.size() === 2) limits = { arr, hi: arr.get(1) };
      } catch {
        // The resolver below reports the malformed tree.
      }
    }
    try {
      this.resolveParentTreeNumsArray(doc, pageNumber);
    } finally {
      if (structRoot && treeBefore === undefined) {
        const created = structRoot.get(PDFName.of('ParentTree'));
        structRoot.delete(PDFName.of('ParentTree'));
        if (created instanceof PDFRef) doc.context.delete(created);
      }
      if (treeDict instanceof PDFDict && numsBefore === undefined) treeDict.delete(PDFName.of('Nums'));
      if (structParentsBefore === undefined) page.node.delete(PDFName.of('StructParents'));
      if (limits) limits.arr.set(1, limits.hi);
    }
  }

  /**
   * Resolves (creating if wholly absent) the page's /StructParents key and
   * /StructTreeRoot /ParentTree /Nums array, validating every document-shape
   * assumption extendParentTree depends on -- WITHOUT touching any specific
   * entries. Split out from extendParentTree so a caller (buildTableFromLayout)
   * can preflight "would this page's ParentTree even accept new entries" BEFORE
   * committing to a content-stream mutation, rather than discovering a shape
   * problem only after inserting real MCIDs with nowhere to wire them
   * (CodeRabbit finding on PR #552, confirmed real: the previous preflight only
   * covered findTargetTable/parent resolution, not ParentTree shape).
   *
   * Every failure mode here is a property of the DOCUMENT as it already
   * stands -- knowable before any entries are considered, unlike the
   * contiguity checks in extendParentTree itself, which depend on what's
   * being requested and can only be evaluated once real MCIDs exist (see
   * extendParentTree's own doc comment for why that residual case is
   * accepted, not preflighted).
   *
   * A page can be missing /StructParents entirely -- not a malformed
   * document, just a page the original tagging pass never touched at all
   * (real investigation finding, T3/X7 jobs, 2026-11-20: a wholesale-
   * untagged page, e.g. a late-inserted plates section, with zero MCIDs
   * anywhere in its own content stream). This used to throw unconditionally;
   * now it allocates a brand-new key (1 + the highest key used ANYWHERE in
   * the /ParentTree, via findParentTreeMaxKeyAndLeaf) and writes it onto the
   * page. For a hierarchical tree, this also widens the leaf that owned the
   * OLD max key by exactly 1 (safe: /Limits ranges are non-overlapping and
   * sorted, so the globally-highest leaf is the only one that can legally
   * claim the next integer up) so the normal findParentTreeLeafNums lookup
   * below finds it immediately afterward -- never rebalances or creates a
   * new leaf, matching this method's own established "locate, don't
   * restructure" scope.
   */
  private resolveParentTreeNumsArray(doc: PDFDocument, pageNumber: number): { numsArr: PDFArray; pageKey: number } {
    const page = doc.getPage(pageNumber - 1);

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      throw new Error('extendParentTree: no structure tree root found');
    }

    const parentTreeRaw = structRoot.get(PDFName.of('ParentTree'));
    let parentTreeDict: PDFDict;
    if (parentTreeRaw) {
      const looked = parentTreeRaw instanceof PDFRef ? doc.context.lookup(parentTreeRaw) : parentTreeRaw;
      if (!(looked instanceof PDFDict)) {
        throw new Error('extendParentTree: /StructTreeRoot /ParentTree does not resolve to a dictionary');
      }
      parentTreeDict = looked;
    } else {
      parentTreeDict = doc.context.obj({ Nums: doc.context.obj([]) }) as PDFDict;
      structRoot.set(PDFName.of('ParentTree'), doc.context.register(parentTreeDict));
    }

    const structParentsRaw = page.node.get(PDFName.of('StructParents'));
    const structParents = structParentsRaw instanceof PDFRef ? doc.context.lookup(structParentsRaw) : structParentsRaw;
    let pageKey: number;
    if (structParents instanceof PDFNumber) {
      pageKey = structParents.asNumber();
    } else {
      const { maxKey, leaf } = this.findParentTreeMaxKeyAndLeaf(doc, parentTreeDict);
      pageKey = maxKey === -Infinity ? 0 : maxKey + 1;
      if (leaf && parentTreeDict.get(PDFName.of('Kids'))) {
        // Only widen when the max-key leaf was reached THROUGH /Kids (a
        // real hierarchical leaf with its own /Limits) -- a flat root
        // returned as `leaf` by findParentTreeMaxKeyAndLeaf has no /Limits
        // to touch, and parentTreeDict IS that root already.
        const limitsRaw = leaf.get(PDFName.of('Limits'));
        const limitsArr = limitsRaw instanceof PDFRef ? doc.context.lookup(limitsRaw) : limitsRaw;
        if (limitsArr instanceof PDFArray && limitsArr.size() === 2) {
          limitsArr.set(1, PDFNumber.of(pageKey));
        }
      }
      page.node.set(PDFName.of('StructParents'), PDFNumber.of(pageKey));
    }

    const numsRaw = parentTreeDict.get(PDFName.of('Nums'));
    let numsArr: PDFArray;
    if (numsRaw) {
      const looked = numsRaw instanceof PDFRef ? doc.context.lookup(numsRaw) : numsRaw;
      if (!(looked instanceof PDFArray)) {
        throw new Error('extendParentTree: /ParentTree /Nums does not resolve to an array');
      }
      numsArr = looked;
    } else {
      // A number-tree node has EITHER /Kids (an intermediate/root node in a
      // multi-level hierarchical tree -- real documents with very many
      // pages use this to avoid one giant flat array) OR /Nums (a leaf
      // node with actual key-value pairs), never both. When /Kids is
      // present, the real page mapping lives under one of its leaves, not
      // here -- walk to it rather than blindly adding an empty /Nums
      // beside /Kids (which would never find the real mapping and would
      // produce an invalid node carrying both keys).
      const kidsRaw = parentTreeDict.get(PDFName.of('Kids'));
      if (kidsRaw) {
        numsArr = this.findParentTreeLeafNums(doc, parentTreeDict, pageKey);
      } else {
        numsArr = doc.context.obj([]) as unknown as PDFArray;
        parentTreeDict.set(PDFName.of('Nums'), numsArr);
      }
    }

    return { numsArr, pageKey };
  }

  /**
   * The real, authoritative "how many MCID slots has this page already
   * used" count -- the per-page /ParentTree array's own current length.
   * Returns 0 when the page has no existing entry yet (equivalent to "no
   * constraint", matching what a brand-new page's content-stream-derived
   * MCID count would already compute on its own).
   *
   * Exists because a struct element can occupy a /ParentTree slot without
   * ever writing a literal "/MCID n" BDC span into the content stream (e.g.
   * one registered directly by a prior extendParentTree call elsewhere) --
   * a scan of the content stream's own text (pageContentMcids,
   * insertMarkedContentSpans's own default allocation) can then undercount
   * the real next-available MCID. Real incident
   * (T1.pdf, page 74, 2026-11-09):
   * buildFigureFromImage's content-stream-derived "next MCID" computed
   * 2557, but the page's real /ParentTree array already had 2559 entries
   * (slots 2557/2558 claimed by an earlier ACTUALTEXT-MISSING-MCID fix that
   * never wrote a matching literal BDC span) -- extendParentTree's own
   * contiguity guard correctly refused rather than silently misaligning the
   * array, failing the whole apply. Callers that can cheaply know this real
   * count up front (buildFigureFromImage already resolves the array for its
   * own preflight) should pass it to insertMarkedContentSpans as a floor.
   */
  private getPageParentTreeArraySize(doc: PDFDocument, pageNumber: number): number {
    const { numsArr, pageKey } = this.resolveParentTreeNumsArray(doc, pageNumber);
    const raw = numsArr.asArray();
    for (let i = 0; i < raw.length; i += 2) {
      const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
      if (keyObj instanceof PDFNumber && keyObj.asNumber() === pageKey) {
        const valueRaw = raw[i + 1];
        const valueResolved = valueRaw instanceof PDFRef ? doc.context.lookup(valueRaw) : valueRaw;
        return valueResolved instanceof PDFArray ? valueResolved.size() : 0;
      }
    }
    return 0;
  }

  /**
   * getPageParentTreeArraySize's own count is the real append floor
   * extendParentTree enforces, but trusting it alone has a converse risk:
   * it undercounts if the page's own content stream already carries a
   * real "/MCID n" BDC span orphaned from the /ParentTree array (never
   * registered there), or if the page has no /ParentTree entry at all yet
   * (getPageParentTreeArraySize then returns 0, matching a brand-new
   * page -- but not a page whose content stream already has real MCIDs
   * with no tree entry to match). Either way, allocating the tree's own
   * count as the next MCID would silently collide with/duplicate an MCID
   * the content stream already uses -- worse than the original bug
   * (which failed loudly via extendParentTree's contiguity guard instead
   * of corrupting the tree). Cross-checks both counts and declines rather
   * than guessing when they disagree.
   *
   * contentMax is one PAST the content stream's own highest real MCID
   * (0 when it has none), so contentMax === arraySize is the normal,
   * non-orphaned case -- both sides agree on the next free slot. Only
   * contentMax > arraySize means the content stream references a real
   * MCID at or beyond what the array accounts for.
   */
  private allocateNextMcidForPage(doc: PDFDocument, pageNumber: number): number {
    const arraySize = this.getPageParentTreeArraySize(doc, pageNumber);
    const contentMcids = pageContentMcids(doc, pageNumber) ?? new Set<number>();
    // One PAST the content stream's own highest real MCID (0 when it has
    // none) -- i.e. the next MCID number the content stream itself hasn't
    // used yet, not the highest MCID it has used. contentNextMcid ===
    // arraySize is therefore the normal, non-orphaned case: both sides
    // agree on which number is next and free. Only contentNextMcid >
    // arraySize means the content stream already contains a real MCID at
    // or beyond what the array accounts for (an orphan sitting in or past
    // the array's own next slot).
    const contentNextMcid = contentMcids.size > 0 ? Math.max(...contentMcids) + 1 : 0;
    if (contentNextMcid > arraySize) {
      throw new Error(`Orphaned marked content on page ${pageNumber}; next MCID can't be allocated safely`);
    }
    return arraySize;
  }

  /**
   * Recursively walks a hierarchical /ParentTree number-tree node's /Kids
   * chain (PDF32000 7.9.7 -- arbitrary depth is legal; a node has /Kids
   * XOR /Nums, never both) to the leaf whose /Limits range covers pageKey,
   * returning that leaf's /Nums array for extendParentTree to append/
   * insert into exactly as it would a flat root /Nums.
   *
   * Only ever LOCATES an existing leaf -- never creates one, never
   * rebalances /Limits, never merges/splits nodes. If no leaf's /Limits
   * covers pageKey, that page genuinely has no slot anywhere in the tree
   * yet; deciding which leaf should absorb a brand-new key (and updating
   * that leaf's own /Limits to cover it) is real tree-maintenance work
   * this method doesn't attempt -- bail rather than guess, matching this
   * file's established convention. Not expected to matter in practice for
   * extendParentTree's own callers: every real case found so far (link-
   * missing-annotation-fix, table/figure retagging) extends a page that
   * already has SOME tagged content, so its key already has a leaf.
   */
  private findParentTreeLeafNums(doc: PDFDocument, node: PDFDict, pageKey: number): PDFArray {
    const numsRaw = node.get(PDFName.of('Nums'));
    if (numsRaw) {
      const looked = numsRaw instanceof PDFRef ? doc.context.lookup(numsRaw) : numsRaw;
      if (!(looked instanceof PDFArray)) {
        throw new Error("extendParentTree: a /ParentTree leaf node's /Nums does not resolve to an array");
      }
      return looked;
    }

    const kidsRaw = node.get(PDFName.of('Kids'));
    if (!kidsRaw) {
      throw new Error('extendParentTree: a /ParentTree number-tree node has neither /Nums nor /Kids');
    }
    const kidsLooked = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
    if (!(kidsLooked instanceof PDFArray)) {
      throw new Error('extendParentTree: /ParentTree /Kids does not resolve to an array');
    }

    for (const kidRaw of kidsLooked.asArray()) {
      const kidDict = kidRaw instanceof PDFRef ? doc.context.lookup(kidRaw) : kidRaw;
      if (!(kidDict instanceof PDFDict)) continue;

      const limitsRaw = kidDict.get(PDFName.of('Limits'));
      const limits = limitsRaw instanceof PDFRef ? doc.context.lookup(limitsRaw) : limitsRaw;
      if (!(limits instanceof PDFArray) || limits.size() !== 2) continue;

      const lo = limits.get(0);
      const hi = limits.get(1);
      const loResolved = lo instanceof PDFRef ? doc.context.lookup(lo) : lo;
      const hiResolved = hi instanceof PDFRef ? doc.context.lookup(hi) : hi;
      if (!(loResolved instanceof PDFNumber) || !(hiResolved instanceof PDFNumber)) continue;

      if (pageKey >= loResolved.asNumber() && pageKey <= hiResolved.asNumber()) {
        return this.findParentTreeLeafNums(doc, kidDict, pageKey);
      }
    }

    throw new Error(
      `extendParentTree: no /ParentTree leaf node's /Limits covers page key ${pageKey} -- ` +
      `cannot determine where a brand-new entry would go (real, separate work).`
    );
  }

  /**
   * TABLE-STRUCT-NO-HEADERS on a one-cell table with a planned grid
   * (AuditIssue.tableGridData): rebuilds it as TR/TH/TD by splitting its
   * existing marked content per cell -- see tables/table-grid-writer.ts.
   * New MCIDs come from allocateNextMcidForPage (the page's ParentTree
   * array length, cross-checked against the content stream); when it
   * throws, the table is declined unchanged.
   */
  applyTableGrid(doc: PDFDocument, issue: AuditIssue): TableStructFixOutcome {
    return applyTableGridToDoc(doc, issue, {
      nextMcid: (d, pageNumber) => this.allocateNextMcidForPage(d, pageNumber),
      extendParentTree: (d, pageNumber, entries) => this.extendParentTree(d, pageNumber, entries),
      pageParentArray: (d, pageNumber) => this.resolveParentTreePageArray(d, pageNumber),
      snapshotParentTree: (d) => this.snapshotParentTreeNumbers(d),
      isReachableFromRoot: (d, ref) => this.isReachableFromRoot(d, ref),
    });
  }

  extendParentTree(doc: PDFDocument, pageNumber: number, entries: Array<{ mcid: number; structElementRef: PDFRef }>): void {
    if (entries.length === 0) return;

    const { numsArr, pageKey } = this.resolveParentTreeNumsArray(doc, pageNumber);
    const structRoot = this.getStructTreeRoot(doc)!;

    const sorted = [...entries].sort((a, b) => a.mcid - b.mcid);
    const raw = numsArr.asArray();

    let foundIndex = -1;
    for (let i = 0; i < raw.length; i += 2) {
      const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
      if (keyObj instanceof PDFNumber && keyObj.asNumber() === pageKey) {
        foundIndex = i;
        break;
      }
    }

    if (foundIndex >= 0) {
      const valueRaw = raw[foundIndex + 1];
      const valueResolved = valueRaw instanceof PDFRef ? doc.context.lookup(valueRaw) : valueRaw;
      if (!(valueResolved instanceof PDFArray)) {
        throw new Error(
          `extendParentTree: page ${pageNumber}'s existing /ParentTree entry (key ${pageKey}) is not an ` +
          `array -- promoting a non-array entry to array form is out of scope.`
        );
      }
      const startAt = valueResolved.size();
      sorted.forEach((e, i) => {
        if (e.mcid !== startAt + i) {
          throw new Error(
            `extendParentTree: MCID ${e.mcid} does not append contiguously onto page ${pageNumber}'s ` +
            `existing ${startAt}-entry array -- expected ${startAt + i}.`
          );
        }
      });
      for (const e of sorted) {
        valueResolved.push(e.structElementRef);
      }
      return;
    }

    sorted.forEach((e, i) => {
      if (e.mcid !== i) {
        throw new Error(
          `extendParentTree: page ${pageNumber} has no existing /ParentTree entry -- a new one must start ` +
          `at MCID 0 and be contiguous, got MCID ${e.mcid} at position ${i}.`
        );
      }
    });

    let insertPos = raw.length;
    for (let i = 0; i < raw.length; i += 2) {
      const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
      if (keyObj instanceof PDFNumber && keyObj.asNumber() > pageKey) {
        insertPos = i;
        break;
      }
    }
    const valueArr = doc.context.obj(sorted.map(e => e.structElementRef));
    numsArr.insert(insertPos, valueArr);
    numsArr.insert(insertPos, PDFNumber.of(pageKey));

    // /ParentTreeNextKey is documented as always greater than every key
    // anywhere in the parent tree -- a separate mechanism (assigning
    // /StructParent keys to standalone objects like Link annotations)
    // relies on that invariant to hand out a guaranteed-unused key. This
    // branch just introduced a brand-new pageKey; if it's >= the current
    // counter, the invariant breaks and a later annotation-tagging
    // operation could reuse pageKey, colliding with the mapping just
    // written. Only ever RAISES an existing counter -- never creates one
    // from nothing (this method has no business introducing a mechanism
    // the document never used), and silently leaves a malformed (non-
    // PDFNumber) existing value alone rather than treating an unrelated
    // pre-existing quirk as this call's problem to fix (Codex finding on
    // PR #551, confirmed real).
    const nextKeyRaw = structRoot.get(PDFName.of('ParentTreeNextKey'));
    if (nextKeyRaw) {
      const nextKeyResolved = nextKeyRaw instanceof PDFRef ? doc.context.lookup(nextKeyRaw) : nextKeyRaw;
      if (nextKeyResolved instanceof PDFNumber && pageKey >= nextKeyResolved.asNumber()) {
        structRoot.set(PDFName.of('ParentTreeNextKey'), PDFNumber.of(pageKey + 1));
      }
    }
  }

  /**
   * Overwrites EXISTING page `pageNumber` /ParentTree slots in place, for
   * MCIDs that were already tagged (pointing at some other struct
   * element) and are being reassigned to a new owner -- e.g.
   * retagMisdetectedTableAsProse's per-item branch, where brand-new /Lbl
   * and /LBody elements take over MCIDs that used to belong to the
   * now-orphaned /TD. Deliberately NOT extendParentTree: every mcid here
   * already has a valid slot (0 <= mcid < the page's array size), so this
   * is a plain in-place replace -- no contiguity check, no new page key,
   * no /ParentTreeNextKey involvement. Reuses resolveParentTreePageArray
   * (this file's existing read-only page-array lookup, also used directly
   * by external DB-free measurement tooling) rather than its own scan.
   *
   * Does nothing (logged as a warning, so a later TABLE-CELL-DISCONNECTED
   * can be traced back here) for a page with no /ParentTree entry at all, or
   * for an mcid with no existing slot: that's a different, pre-existing
   * document shape (no reverse index was ever built for this page, or
   * this specific MCID was never cross-referenced) this method isn't
   * trying to retrofit -- matching this file's "locate, don't restructure"
   * convention rather than guessing at a tree shape nothing confirms.
   */
  private repointParentTreeEntries(doc: PDFDocument, pageNumber: number, entries: Array<{ mcid: number; structElementRef: PDFRef }>): void {
    if (entries.length === 0) return;
    const valueArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!valueArr) {
      logger.warn(`[StructureWriter] repointParentTreeEntries: page ${pageNumber} has no /ParentTree entry; skipped ${entries.length} MCID(s)`);
      return;
    }
    const skipped: number[] = [];
    for (const e of entries) {
      if (e.mcid < 0 || e.mcid >= valueArr.size()) { skipped.push(e.mcid); continue; }
      valueArr.set(e.mcid, e.structElementRef);
    }
    if (skipped.length > 0) {
      logger.warn(`[StructureWriter] repointParentTreeEntries: page ${pageNumber} has no /ParentTree slot for MCID(s) ${skipped.join(', ')}; left as is`);
    }
  }

  /**
   * Builds a real Table/TR/TH/TD struct-tree skeleton for MATTERHORN-15-001
   * cases -- genuinely tabular LAYOUT content with no existing tagging of
   * its own (structure-analyzer.service.ts's TableInfo/TableCell, carrying
   * `anchor`/`sourceItems` per PR #549/#550). Unlike every other method in
   * this file, this INSERTS new content-stream marked content and
   * struct-tree elements rather than renaming/reparenting/deleting existing
   * ones -- Slice 2d of the plan, wiring table-content-tagger.ts's
   * matchCellRanges/insertMarkedContentSpans (Slice 2b) together with
   * extendParentTree (Slice 2c).
   *
   * Per-cell resolution: matchCellRanges finds every source TextItem's real
   * content-stream location; a cell needing multiple ranges (content split
   * across several runs -- confirmed common, Slice 2a's diagnostic found
   * only 45.7% of cells resolve to a single run) gets one fresh /Span leaf
   * PER RANGE, each with its own MCID. Cells that only partially resolve
   * are tagged for the resolved subset only (honest but incomplete, per
   * CellCoverageResult's own documented tradeoff) -- whether that's
   * acceptable, or whether such a cell needs some other fallback treatment,
   * is left to a caller/future decision, not this method.
   *
   * Table placement (open question in the plan, resolved empirically here,
   * Slice 2d finding): naively appending to the trivial decorative box's
   * own parent (the box findTargetTable resolves the issue's element id
   * to) is WRONG for a document whose whole body sits under one flat root
   * container -- confirmed live against X2: the trivial box's parent
   * is /Document with 2000+ direct children spanning the ENTIRE book, and
   * appendToKids always appends at the very END of that array. Blindly
   * appending there would place the new Table at the end of the WHOLE
   * DOCUMENT's reading order, nowhere near the page it's actually on.
   * Fixed via insertIntoKidsAfter: the new Table is spliced immediately
   * AFTER the trivial box's own position in its parent's /K array,
   * preserving at least rough reading-order proximity to where the real
   * table actually sits. This is a heuristic, not a proven-optimal
   * position (the trivial box's position was never meant to indicate
   * anything about the real table's layout, only found usable for
   * cross-referencing) -- worth a real placement-quality check before this
   * graduates beyond one validated case.
   *
   * Groups entries by page and calls insertMarkedContentSpans ONCE per page
   * (not per table, not per cell) -- required by that function's own
   * same-page batching contract. This slice validates exactly one table
   * per page; broader multi-table-per-page batching is Slice 2e's job.
   *
   * Every entry's positioning anchor + parent is resolved and validated
   * BEFORE either mutation phase (content-stream, then struct-tree) begins
   * -- an entry that can't resolve is excluded from insertMarkedContentSpans
   * entirely, never attempted then reported failed afterward. Content-stream
   * mutation ahead of full validation previously meant a failed entry could
   * leave orphan MCIDs with no owning struct element or /ParentTree mapping
   * (CodeRabbit/Codex finding on PR #552, confirmed real).
   *
   * The page's /ParentTree shape (resolveParentTreeNumsArray) is ALSO
   * preflighted before the content-stream mutation, for the same reason --
   * CodeRabbit correctly pushed back that the first round of validation
   * covered findTargetTable/parent resolution but not this, so a malformed
   * /ParentTree or an unsupported hierarchical /Kids number tree still
   * surfaced only after real MCIDs and struct elements already existed with
   * nowhere to wire them. Every one of those is a property of the document
   * as it already stands, knowable up front. What ISN'T preflighted, and is
   * an explicitly accepted residual risk rather than a silently-ignored one:
   * extendParentTree's own MCID-contiguity checks depend on the ACTUAL MCIDs
   * assigned by insertMarkedContentSpans, which only exist after that call
   * runs -- if a later entry on a multi-entry page throws partway through
   * struct-tree building (e.g. an unexpected createElement failure) AFTER
   * this page's ONE combined content-stream mutation has already committed,
   * that entry's MCIDs can be left without a /ParentTree mapping. Closing
   * this fully would mean either transactional rollback of a content-stream
   * splice, or wrapping this whole page's struct-tree-building phase so any
   * entry's failure discards every other entry's already-built structure too
   * -- both real, disproportionate undertakings for a failure mode this
   * codebase's existing primitives (createElement, renameElement, etc.) make
   * very unlikely in practice, not attempted here.
   *
   * CALLER CONTRACT (CodeRabbit finding on PR #552, confirmed real): this
   * method mutates `doc` IN PLACE and does not roll those mutations back on
   * a reported failure -- a failed entry's content-stream/struct-tree
   * changes remain in `doc` even though its own FixResult says `success:
   * false`. A caller MUST check `results.every(r => r.success)` before
   * persisting `doc` (e.g. via pdfModifierService.savePDF). If any entry
   * failed, do not save `doc` as-is and do not retry the failed entries
   * in place -- discard `doc` entirely and reload a fresh PDFDocument from
   * the original, unmodified buffer before trying again. This mirrors how
   * `ai-analysis.service.ts`'s `applyApprovedSuggestions` already treats a
   * PDFDocument for an entire apply-cycle: never partially persisted,
   * always a fresh load per attempt.
   *
   * Every valid entry's TH cells also get a /Scope attribute derived independently from
   * `hasHeaderRow`/`hasHeaderColumn` and the cell's own row/column (not from
   * `isHeader` alone, which can't distinguish which case applies) -- per
   * Matterhorn 15-003, PAC 2024 checks /Scope independently of the TH tag
   * itself (same CodeRabbit/Codex review round). /ParentTree is extended
   * ONCE per page across every entry's combined MCIDs, sorted by MCID --
   * not once per entry -- since insertMarkedContentSpans assigns MCIDs in
   * content-stream byte-offset order across the whole page's batch, not
   * grouped by entry; two entries whose cells interleave in byte order could
   * otherwise hand a single entry's own call a non-contiguous MCID subset,
   * which extendParentTree correctly rejects even though the page's whole
   * MCID sequence is internally consistent.
   *
   * @param entries - MATTERHORN-15-001 AuditIssues paired with the
   *   corresponding LAYOUT-detected TableInfo (looked up via issue.element,
   *   which doubles as both the TableInfo's own id and the id
   *   findTargetTable resolves to the spuriously-paired trivial box, per
   *   PR #546/#547's established pairing)
   * @param preResolvedTargets - optional, keyed by issue.id. See
   *   resolveTableTargets's own doc comment: when a caller (
   *   ai-analysis.service.ts's applyApprovedSuggestions) runs this in the
   *   same approval batch as markTableAsArtifact, both writers' targets
   *   must be resolved from the SAME still-unmutated tree upfront, since
   *   both independently rename some /Table element to /Artifact as part
   *   of their own operation -- whichever writer runs second would
   *   otherwise see a tree already shifted by the first (CodeRabbit/Codex
   *   finding on PR #554, confirmed real; reordering the two batches does
   *   NOT fix this, both directions have the identical symmetric risk).
   *   Falls back to the normal internal resolution for any issue missing
   *   from the map, so existing callers that never pass this see no
   *   behavior change.
   */
  buildTableFromLayout(
    doc: PDFDocument,
    entries: Array<{ issue: AuditIssue; table: TableInfo }>,
    preResolvedTargets?: Map<string, { dict: PDFDict; ref: PDFRef }>
  ): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return entries.map(e => ({
        issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const byPage = new Map<number, Array<{ issue: AuditIssue; table: TableInfo }>>();
    for (const e of entries) {
      const list = byPage.get(e.table.pageNumber) ?? [];
      list.push(e);
      byPage.set(e.table.pageNumber, list);
    }

    const results: FixResult[] = [];
    // QC D-24: one reference index for the whole call, built only if some
    // page needs to remove an emptied owner (see PdfReferenceIndex).
    const refIndex = new PdfReferenceIndex(doc);

    for (const [pageNumber, pageEntries] of byPage) {
      let pageContent: string | null;
      try {
        pageContent = decodePageContent(doc, pageNumber);
      } catch (err) {
        for (const e of pageEntries) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (pageContent === null) {
        for (const e of pageEntries) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: `No readable content stream for page ${pageNumber}` });
        }
        continue;
      }

      let pageRef: PDFRef;
      try {
        pageRef = doc.getPage(pageNumber - 1).ref;
      } catch (err) {
        for (const e of pageEntries) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }

      // Resolve and validate EVERY entry's positioning anchor + parent
      // BEFORE any document mutation happens (content-stream or struct-tree)
      // -- two things this protects against, both real findings on PR #552:
      //  1. findTargetTable's own "Nth /Table on this page" indexing depends
      //     on tree state staying stable within this call; this method also
      //     retags each resolved anchor away from /Table later, so a second
      //     entry's fresh re-walk could otherwise miss an anchor an earlier
      //     entry already retagged in the SAME call -- the identical lesson
      //     markTableAsArtifact already learned (PR #547).
      //  2. insertMarkedContentSpans below WRITES to the content stream --
      //     an entry whose anchor or parent can't be resolved must be
      //     excluded from that call entirely, not attempted and reported
      //     failed afterward. Real content-stream mutation ahead of full
      //     validation previously meant a failed entry could still leave
      //     orphan MCIDs in the content stream with no owning struct element
      //     and no /ParentTree mapping -- a corrupted, partially-tagged
      //     document, silently reported as just one more failed FixResult.
      //     Full transactional rollback of a content-stream splice is real,
      //     separate work not worth building here (CodeRabbit/Codex finding
      //     on PR #552) -- preventing the mutation from ever starting for an
      //     entry that can't complete is simpler and just as correct.
      // `e.table` is the table as built: for a table whose entries wrap over
      // several printed lines (planLayoutTableRows), its lines regrouped into
      // one row per entry. `outside` holds text built as paragraphs instead
      // of cells: the lines before such a table, or, in 'paragraphs' mode
      // (the rows do not line up), all of it. `layout` is the detected table.
      type ValidEntry = {
        entryIndex: number; e: { issue: AuditIssue; table: TableInfo }; targetRef: PDFRef; parentRaw: PDFRef;
        layout: TableInfo; outside: TableCell[]; mode: 'table' | 'paragraphs'; regroupNote: string;
      };
      const validEntries: ValidEntry[] = [];
      pageEntries.forEach((e, entryIndex) => {
        const target = preResolvedTargets?.get(e.issue.id) ?? this.findTargetTable(doc, structRoot, e.issue.element);
        if (!target) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: `No positioning anchor found matching "${e.issue.element}"` });
          return;
        }
        const parentRaw = target.dict.get(PDFName.of('P'));
        if (!(parentRaw instanceof PDFRef)) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Positioning anchor has no /P (parent) entry' });
          return;
        }
        // The new table is spliced in next to the anchor in its parent's /K.
        // A parent that doesn't list the anchor would make that splice fail
        // after the reuse edits had already moved MCIDs off their old owners;
        // reject it here, before anything changes (QC D-24 review).
        const parentDict = doc.context.lookup(parentRaw);
        if (!(parentDict instanceof PDFDict) || !this.kContainsChildResolved(doc, parentDict.get(PDFName.of('K')), target.ref)) {
          results.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Positioning anchor\'s /P (parent) does not list it in its /K' });
          return;
        }
        const rows = planLayoutTableRows(e.table);
        // Paragraphs replace the /Table element. The audit pairs a page's /Table elements with its layout
        // tables in order, so removing one that another /Table follows on the page would pair each later
        // /Table with the wrong layout table on re-audit (wrong content in its checks and summary). Only the
        // page's last /Table, matched on its own page, may become paragraphs; otherwise the table is built
        // as detected, as before.
        const lastOnPage = !e.table.pageReassigned && e.table.structureElementIndex != null
          && e.table.tablesOnRealPage != null && e.table.structureElementIndex === e.table.tablesOnRealPage - 1;
        if (rows.kind === 'table') {
          validEntries.push({
            entryIndex, e: { issue: e.issue, table: rows.table }, targetRef: target.ref, parentRaw,
            layout: e.table, outside: rows.before, mode: 'table',
            regroupNote: `; wrapped lines grouped into one row per entry (${rows.printedLines} printed lines, ${rows.table.rowCount} rows)` +
              (rows.before.length > 0 ? `; ${rows.before.length} paragraph(s) of text before the table kept outside it` : ''),
          });
        } else if (rows.kind === 'paragraphs' && !lastOnPage) {
          validEntries.push({
            entryIndex, e, targetRef: target.ref, parentRaw, layout: e.table, outside: [], mode: 'table',
            regroupNote: `; rows not regrouped (${rows.reason}): another table follows on this page, so it is built as detected`,
          });
        } else if (rows.kind === 'paragraphs') {
          validEntries.push({
            entryIndex, e: { issue: e.issue, table: { ...e.table, cells: [] } }, targetRef: target.ref, parentRaw,
            layout: e.table, outside: rows.paragraphs, mode: 'paragraphs', regroupNote: rows.reason,
          });
        } else {
          validEntries.push({ entryIndex, e, targetRef: target.ref, parentRaw, layout: e.table, outside: [], mode: 'table', regroupNote: '' });
        }
      });

      if (validEntries.length === 0) continue;

      // Preflight the page's /ParentTree shape BEFORE the content-stream
      // mutation below -- closes the deterministic half of a CodeRabbit
      // pushback on PR #552: extendParentTree previously only ran AFTER
      // insertMarkedContentSpans and struct-tree creation, so a document-
      // shape problem (no /StructParents, no struct tree root, a malformed
      // /ParentTree, or an unsupported hierarchical /Kids number tree --
      // see resolveParentTreeNumsArray's own doc comment) surfaced only
      // once real MCIDs and struct elements already existed with nowhere
      // to wire them. Every one of those conditions is a property of the
      // document as it already stands, knowable before any entries are
      // considered -- unlike extendParentTree's own contiguity checks,
      // which depend on the actual MCIDs assigned below and can't be
      // known until insertMarkedContentSpans has already run (an entry
      // that throws mid-struct-tree-build on a multi-entry page, after
      // this page's ONE combined content-stream mutation has committed,
      // remains a narrower accepted residual risk -- see this method's own
      // top-level doc comment).
      // A dry run: whatever it had to create (a /ParentTree, the page's
      // /StructParents, a /Nums, a widened /Limits) is undone at once, so a
      // table declined further down leaves the document as it was. The real
      // wiring happens in extendParentTree, after insertion.
      try {
        this.preflightParentTreeShape(doc, pageNumber);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        for (const ve of validEntries) {
          results.push({ issueId: ve.e.issue.id, success: false, before: 'unknown', after: 'unknown', error: message });
        }
        continue;
      }

      // `outside`: a paragraph, built next to the table rather than in it.
      type CellPlan = { entryIndex: number; cellIndex: number; cell: TableCell; coverage: CellCoverageResult; outside: boolean };
      let cellPlans: CellPlan[] = [];
      let requests: RangeInsertionRequest[] = [];
      const planRequests = (content: string): void => {
        cellPlans = [];
        requests = [];
        for (const ve of validEntries) {
          const cellCountInTable = ve.e.table.cells.length;
          [...ve.e.table.cells, ...ve.outside].forEach((cell, cellIndex) => {
            const coverage = matchCellRanges(content, cell);
            cellPlans.push({ entryIndex: ve.entryIndex, cellIndex, cell, coverage, outside: cellIndex >= cellCountInTable });
            coverage.ranges.forEach((range, rangeIndex) => {
              requests.push({ range, id: `${ve.entryIndex}:${cellIndex}:${rangeIndex}` });
            });
          });
        }
      };
      const declineEntries = (reasons: ReadonlyMap<number, string>, errorOf = nestedMcidDeclineError, before = 'nested marked content'): void => {
        for (const ve of validEntries) {
          const reason = reasons.get(ve.entryIndex);
          if (reason === undefined) continue;
          results.push({
            issueId: ve.e.issue.id, success: false, declined: true, declineKind: TABLE_REBUILD_DECLINE_KIND,
            before, after: 'unchanged', error: errorOf(reason),
          });
        }
        const kept = validEntries.filter(ve => !reasons.has(ve.entryIndex));
        validEntries.splice(0, validEntries.length, ...kept);
      };

      // QC D-24: build only when every cell with text has some of it located
      // in the content stream; a cell built empty reads as blank while its
      // text stays outside the table. Declined (manual) instead.
      planRequests(pageContent);
      const emptyCells = new Map<number, string>();
      for (const cp of cellPlans) {
        if (emptyCells.has(cp.entryIndex) || cp.coverage.totalItemCount === 0 || cp.coverage.ranges.length > 0) continue;
        emptyCells.set(cp.entryIndex, cp.outside
          ? `paragraph ${cp.cell.row + 1} of the text built outside the table has no text located in the content stream, so it would be built empty`
          : `cell (row ${cp.cell.row}, column ${cp.cell.column}) has no text located in the content stream, so it would be built empty`);
      }
      if (emptyCells.size > 0) {
        declineEntries(emptyCells, emptyCellDeclineError, 'cell text not located');
        if (validEntries.length === 0) continue;
      }

      // QC D-24: a cell range already inside tagged marked content is never
      // wrapped again (that nests one MCID in another, so the text gets two
      // owners). First, one sequence holding several cells' text is split
      // into one sequence per cell (splitMultiCellSequences); then every
      // enclosed range is settled per table before any further change:
      // reuse the enclosing MCID when it holds just this cell's text,
      // otherwise decline the table -- see planEnclosedCellRanges. A table
      // the split served that the planning still declines has the split
      // undone before it is declined, so a declined table's page is left
      // as it was.
      let planned: ReturnType<PdfStructureWriterService['planEnclosedCellRanges']> | null = null;
      let split: SplitSequencesApplied | null = null;
      try {
        // Ends: each pass either breaks (no table left, or no table the split
        // served is declined by the planning) or declines at least one such
        // table (declineEntries removes it from validEntries), and
        // validEntries is finite.
        for (;;) {
          planRequests(pageContent);
          const attempt = this.splitMultiCellSequences(
            doc, pageNumber, pageContent, requests, cellPlans,
            new Map(validEntries.map(ve => [ve.entryIndex, ve.targetRef.objectNumber])),
          );
          if (attempt.declined.size > 0) declineEntries(attempt.declined);
          split = attempt.applied;
          if (split) pageContent = split.content;
          if (validEntries.length === 0) break;
          planRequests(pageContent);
          planned = this.planEnclosedCellRanges(
            doc, pageNumber, pageRef, pageContent, requests,
            new Map(validEntries.map(ve => [ve.entryIndex, ve.targetRef])),
            refIndex,
          );
          const servedBySplit = split ? [...planned.declined.keys()].filter(e => split!.entries.has(e)) : [];
          if (servedBySplit.length === 0) break;
          split!.restore();
          pageContent = split!.original;
          split = null;
          const reasons = planned.declined;
          declineEntries(new Map(servedBySplit.map(e => [e, reasons.get(e)!])));
          planned = null;
        }
      } catch (err) {
        if (split) { split.restore(); split = null; }
        for (const ve of validEntries) {
          results.push({ issueId: ve.e.issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (validEntries.length === 0 || !planned) {
        if (split) split.restore();
        continue;
      }
      const enclosed = planned;
      const splitNewMcidsByEntry = split?.newMcidsByEntry ?? new Map<number, number>();
      const splitLeftoverByEntry = split?.leftoverByEntry ?? new Map<number, number>();
      const splitLeftoverRuns = split?.leftoverRunsByEntry ?? new Map<number, Array<{ row: number; column: number; sample: string }>>();
      if (enclosed.declined.size > 0) {
        declineEntries(enclosed.declined);
        if (validEntries.length === 0) continue;
      }
      const buildingEntries = new Set(validEntries.map(ve => ve.entryIndex));
      const requestsToInsert = requests.filter(r => {
        const entryIndex = Number((r.id ?? '').split(':')[0]);
        return buildingEntries.has(entryIndex) && !enclosed.reuseById.has(r.id ?? '');
      });

      // New MCIDs start at the page's real /ParentTree size (a floor, as
      // buildFigureFromImage passes), so the one combined ParentTree commit
      // below appends contiguously. If the content stream already uses an
      // MCID at or past that size, no contiguous append exists: decline the
      // page's tables (manual) before anything is changed, so the reuse and
      // split edits are never left behind by a failed commit (QC D-24).
      // Read-only: a page with no /StructParents or /ParentTree entry yet
      // counts as size 0 and gets its mapping only when the rebuild commits
      // (extendParentTree), so a decline below leaves no metadata behind.
      const parentTreePageSize = this.resolveParentTreePageArray(doc, pageNumber)?.size() ?? 0;
      if (requestsToInsert.length > 0) {
        const props = pagePropertyMcids(doc, pageNumber);
        const contentMax = markedContentOpenings(pageContent)
          .map(o => effectiveMcid(o.opened, name => props.get(name) ?? null))
          .reduce<number>((m, v) => (v !== null && v > m ? v : m), -1);
        if (contentMax >= parentTreePageSize) {
          if (split) { split.restore(); split = null; }
          declineEntries(
            new Map(validEntries.map(ve => [ve.entryIndex, `the page's content uses MCID ${contentMax}, past its ${parentTreePageSize}-entry /ParentTree array, so new MCIDs can't be appended in order`])),
            tableRebuildDeclineError, 'ParentTree out of step',
          );
          continue;
        }
      }

      // Only NOW does the content stream get rewritten -- every entry
      // reaching this point already has a confirmed-resolvable anchor and
      // parent.
      let inserted: InsertedSpan[];
      try {
        inserted = insertMarkedContentSpans(doc, pageNumber, requestsToInsert, 'Span', parentTreePageSize);
      } catch (err) {
        // Nothing was inserted; undo the split too, so a failed table leaves
        // the page as it was.
        if (split) { split.restore(); split = null; }
        for (const ve of validEntries) {
          results.push({ issueId: ve.e.issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      const mcidById = new Map(inserted.map(s => [s.id!, s.mcid]));
      // Each reused MCID leaves its old owner before any box below is
      // detached or deleted, so the detach never rehomes it.
      for (const edit of enclosed.ownerEdits) this.applyOwnerEdit(doc, edit);

      // Collected across ALL of this page's valid entries and committed to
      // /ParentTree in ONE call below, sorted by MCID -- not once per entry.
      // insertMarkedContentSpans assigns MCIDs in content-stream byte-offset
      // order across the WHOLE page's request batch, not grouped by which
      // entry submitted them; if two entries' cells physically interleave in
      // byte order, a single entry's own MCIDs are not guaranteed to form a
      // contiguous run on their own, but extendParentTree requires each call
      // to append an exactly-contiguous range. A per-entry call could
      // incorrectly throw on a non-contiguous subset even though the WHOLE
      // page's MCID sequence is internally consistent (CodeRabbit finding on
      // PR #552, confirmed real).
      const pageParentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
      // Buffered rather than pushed straight into `results`: an entry's
      // struct-tree build can succeed here while the ParentTree commit for
      // the WHOLE page still hasn't happened yet (that's one combined call
      // below, after this loop). Pushing "success: true" immediately would
      // be a lie if that later call throws -- these are only provisional
      // until the commit actually lands.
      const pageResults: FixResult[] = [];
      // Parallel to pageResults' success entries -- lets the final commit's
      // failure path (below) retag each newly-built Table rather than
      // leaving it dangling as a structurally-complete-looking but
      // ParentTree-orphaned table (CodeRabbit finding on PR #552).
      const pageTableRefsByEntry = new Map<number, PDFRef[]>();

      for (const ve of validEntries) {
        const { entryIndex, e, targetRef, parentRaw } = ve;
        try {
          // Built in reading order where the anchor sits in its parent's /K:
          // the paragraphs of text before the table (or, in 'paragraphs'
          // mode, every paragraph), then the table.
          const created: PDFRef[] = [];
          pageTableRefsByEntry.set(entryIndex, created);
          let lastRef = targetRef;
          const myCells = cellPlans.filter(cp => cp.entryIndex === entryIndex);
          const paragraphPlans = myCells.filter(cp => cp.outside).sort((a, b) => a.cellIndex - b.cellIndex);
          const paragraphRefs = paragraphPlans.map(() => {
            const pRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), P: parentRaw, Pg: pageRef }) as PDFDict);
            this.insertIntoKidsAfter(doc, parentRaw, lastRef, pRef);
            created.push(pRef);
            lastRef = pRef;
            return pRef;
          });
          let tableRef: PDFRef | null = null;
          if (ve.mode === 'table') {
            // /A/BBox (Layout): the detected table's extent, from its cells'
            // own text in native PDF space -- including text the rebuild could
            // not place, so the TABLE-TEXT-OUTSIDE-CELLS audit check sees it.
            // Text built as paragraphs before the table is not in it.
            const layoutBox = tableLayoutBBox(e.table);
            const tableObj = doc.context.obj({
              Type: PDFName.of('StructElem'), S: PDFName.of('Table'), P: parentRaw, Pg: pageRef,
              ...(layoutBox && { A: doc.context.obj({ O: PDFName.of('Layout'), BBox: doc.context.obj(layoutBox), Placement: PDFName.of('Block') }) }),
            });
            tableRef = doc.context.register(tableObj as PDFDict);
            created.push(tableRef);
            this.insertIntoKidsAfter(doc, parentRaw, lastRef, tableRef);
            lastRef = tableRef;
          }

          // Remove the spuriously-paired trivial box from the tree entirely,
          // same operation markTableAsArtifact performs (deleteElement --
          // see that method's own doc comment for why this replaced an
          // earlier rename-to-/Artifact design: PAC doesn't recognize the
          // PDF 2.0 namespace binding that design relied on to stay
          // spec-valid, confirmed live against a real PAC report). This is
          // not just cleanup: structure-analyzer.service.ts's
          // enhanceTablesFromTags pairs LAYOUT candidates to real struct-tree
          // /Table elements via queue-based FIFO positional matching per
          // page (findTaggedTables/consumeNextTable) -- walking the tree in
          // document order and consuming the next LAYOUT candidate for every
          // element still typed /Table it finds. Leaving the old box tagged
          // /Table alongside the newly-inserted one means the walk now finds
          // TWO /Table elements where it used to find one, shifting every
          // LATER same-page /Table's FIFO position by one -- confirmed live
          // against X2: the flagged issue stayed flagged (still paired
          // to the untouched old box) while an UNRELATED table on the same
          // page got its structural match corrupted to the new table's own
          // shape. Deleting removes the box from the walk's /Table count
          // entirely (net-zero change to the page's tally at that tree
          // position), restoring correct FIFO alignment for every other
          // same-page table. Also the semantically correct outcome, not a
          // workaround: MATTERHORN-15-001 is genuinely tabular LAYOUT content
          // spuriously paired with a decorative box (PR #546) -- that box is
          // exactly what MATTERHORN-15-005's existing fix already removes,
          // so it no longer sits around as an untouched leftover here either.
          //
          // Before dropping the box's own /K below (deleteElement's job),
          // rehome or neutralize whatever it already had underneath it --
          // a real, live job (3xmmA5hVcFNlUYpEFTTdg, 2026-11-18) confirmed
          // the trivial box can itself carry a pre-existing TR/TD with a
          // real MCID (unlike markTableAsArtifact's own always-empty-box
          // invariant, enforced by declining via tableSubtreeHasRealContent
          // when it isn't -- not an option here, since declining would
          // leave MATTERHORN-15-001 permanently unfixed for every table
          // shaped this way instead of fixed). Left merely neutered
          // (stripped of /S but still /ParentTree-registered), that
          // leftover content-bearing node is exactly what a later
          // link/citation fix resolves via /ParentTree as its "enclosing"
          // struct element, finds unreachable, and correctly declines on
          // -- confirmed live on job oxs0RDh-mI5XfubDGuqpW (97 cases) --
          // see detachDescendantsRecursively's own doc comment for the
          // full mechanism, both confirmed-live incidents, and why
          // rehoming (not just neutering) is what actually closes this.
          const targetDict = doc.context.lookup(targetRef);
          if (targetDict instanceof PDFDict) {
            this.detachDescendantsRecursively(doc, targetDict.get(PDFName.of('K')), { parentRef: parentRaw, afterRef: lastRef });
          }
          this.deleteElement(doc, targetRef);

          const byRow = new Map<number, CellPlan[]>();
          for (const cp of myCells) {
            if (cp.outside) continue;
            const list = byRow.get(cp.cell.row) ?? [];
            list.push(cp);
            byRow.set(cp.cell.row, list);
          }

          let cellCount = 0;
          let leafCount = 0;
          let reusedCount = 0;

          // One leaf per located range of the cell (or paragraph), under
          // `ownerRef`: reusing the range's enclosing MCID when the planning
          // chose that, otherwise the MCID inserted for it.
          const attachRanges = (cp: CellPlan, ownerRef: PDFRef): void => {
            const reusedInCell = new Set<number>();
            cp.coverage.ranges.forEach((_, rangeIndex) => {
              const id = `${entryIndex}:${cp.cellIndex}:${rangeIndex}`;
              const reused = enclosed.reuseById.get(id);
              if (reused !== undefined) {
                // One leaf per reused MCID (several ranges of one cell
                // can sit in the same enclosing sequence). Its existing
                // /ParentTree slot now points at this leaf.
                if (reusedInCell.has(reused)) return;
                reusedInCell.add(reused);
                const leafRef = this.createElement(doc, 'Span', ownerRef, pageRef);
                const leafDict = doc.context.lookup(leafRef);
                if (leafDict instanceof PDFDict) leafDict.set(PDFName.of('K'), PDFNumber.of(reused));
                enclosed.pageArray?.set(reused, leafRef);
                leafCount++;
                reusedCount++;
                return;
              }
              const mcid = mcidById.get(id);
              if (mcid === undefined) return;
              const spanRef = this.createElement(doc, 'Span', ownerRef, pageRef);
              const spanDict = doc.context.lookup(spanRef);
              if (spanDict instanceof PDFDict) spanDict.set(PDFName.of('K'), PDFNumber.of(mcid));
              pageParentTreeEntries.push({ mcid, structElementRef: spanRef });
              leafCount++;
            });
          };

          paragraphPlans.forEach((cp, i) => attachRanges(cp, paragraphRefs[i]));

          for (const rowIdx of tableRef ? [...byRow.keys()].sort((a, b) => a - b) : []) {
            const trRef = this.createElement(doc, 'TR', tableRef!, pageRef);
            const rowCells = byRow.get(rowIdx)!.sort((a, b) => a.cell.column - b.cell.column);
            for (const cp of rowCells) {
              const cellTag = cp.cell.isHeader ? 'TH' : 'TD';
              const cellRef = this.createElement(doc, cellTag, trRef, pageRef);
              cellCount++;
              if (cellTag === 'TH') {
                // isHeader alone can't distinguish WHICH kind of header this
                // is (CodeRabbit/Codex finding on PR #552) -- re-derive from
                // the same two conditions structure-analyzer.service.ts's
                // own isHeader formula ORs together
                // ((hasHeaderRow && row===0) || (hasHeaderColumn &&
                // column===0)), since both can independently be true for the
                // same corner cell. Per Matterhorn 15-003, every TH needs a
                // /Scope PAC 2024 checks independently of the tag itself --
                // building a table with TH cells but no /Scope trades one
                // accessibility failure for another.
                const isRowHeaderCell = e.table.hasHeaderRow && cp.cell.row === 0;
                const isColumnHeaderCell = e.table.hasHeaderColumn && cp.cell.column === 0;
                const scope = isRowHeaderCell && isColumnHeaderCell ? 'Both' : isRowHeaderCell ? 'Column' : 'Row';
                this.writeScopeAttribute(doc, cellRef, scope);
              }
              attachRanges(cp, cellRef);
            }
          }

          const leftover = splitLeftoverByEntry.get(entryIndex) ?? 0;
          const unmatchedRuns = (splitLeftoverRuns.get(entryIndex) ?? []).map(r => ({ page: pageNumber, ...r }));
          const manualReview: TableManualReview | undefined = leftover > 0 ? {
            reason: unmatchedRuns.length > 0
              ? `${unmatchedRuns.length} text run(s) of this table could not be placed in a cell and stay with their original element outside the table; move them into the right cells`
              : 'text sharing this table\'s marked content is in no cell and stays with its original element outside the table; check whether it belongs in a cell',
            runs: unmatchedRuns,
          } : undefined;
          pageResults.push({
            issueId: e.issue.id,
            success: true,
            ...(manualReview && { manualReview }),
            before: `Untagged layout table (${ve.layout.rowCount}x${ve.layout.columnCount}, ${ve.layout.cells.length} cells)`,
            after: (ve.mode === 'paragraphs'
              ? `Not built as a table: ${ve.regroupNote}; built ${paragraphRefs.length} paragraph(s), column by column, ${leafCount} tagged MCID span(s)`
              : `Built Table/${byRow.size} TR/${cellCount} cells, ${leafCount} tagged MCID span(s)`) +
              (reusedCount > 0 ? ` (${reusedCount} reusing the cell's existing marked content` +
                ((splitNewMcidsByEntry.get(entryIndex) ?? 0) > 0
                  ? `, split into one sequence per cell with ${splitNewMcidsByEntry.get(entryIndex)} new MCID(s))`
                  : ')') : '') +
              (leftover > 0 ? `; ${leftover} unplaced text operator(s) left with the original element for manual review` : '') +
              (ve.mode === 'table' ? ve.regroupNote : ''),
          });
        } catch (err) {
          pageResults.push({ issueId: e.issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
        }
      }

      // The one combined per-page ParentTree commit -- see this method's own
      // doc comment for why a per-entry call would be wrong. If THIS throws
      // (the accepted residual risk: an earlier entry's mid-build exception
      // left a genuine MCID gap, or some other contiguity/shape surprise
      // resolveParentTreeNumsArray's preflight didn't catch), every entry
      // provisionally marked successful above never actually got its
      // ParentTree wiring -- flip them to failed rather than reporting a
      // success that isn't real. This also means buildTableFromLayout never
      // throws uncaught: every other writer method in this file returns a
      // FixResult[] even on failure, and this call previously sat outside
      // any try/catch entirely.
      if (pageParentTreeEntries.length > 0) {
        pageParentTreeEntries.sort((a, b) => a.mcid - b.mcid);
        try {
          this.extendParentTree(doc, pageNumber, pageParentTreeEntries);
          results.push(...pageResults);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Not full transactional rollback (CodeRabbit asked for that on
          // PR #552 and correctly labeled it a heavy lift -- true rollback
          // of a content-stream splice plus every struct element created
          // during this page's loop is real, disproportionate work). This
          // is a cheap, meaningful partial mitigation instead: a Table this
          // call can no longer honestly claim is wired into /ParentTree
          // gets retagged to /Artifact -- same operations used elsewhere in
          // this method for the trivial box -- so if a caller persists the
          // document anyway, what's left behind is an inert, non-misleading
          // Artifact rather than a structurally-complete-looking table with
          // orphaned MCIDs no reader can correctly resolve.
          const rollbackNsRef = this.getOrCreatePdf2Namespace(doc, structRoot);
          validEntries.forEach((ve, i) => {
            const r = pageResults[i];
            if (!r.success) return;
            for (const tableRef of pageTableRefsByEntry.get(ve.entryIndex) ?? []) {
              const tableDict = doc.context.lookup(tableRef);
              if (tableDict instanceof PDFDict) {
                this.renameElement(doc, tableRef, 'Artifact');
                tableDict.set(PDFName.of('NS'), rollbackNsRef);
                // Same "descendants become unreachable garbage, not literally
                // removed from the file" semantics deleteElement already
                // documents -- the TR/TH/TD/Span children below still exist
                // as registered objects but are no longer reachable from a
                // struct element real readers will walk. Their own /P is
                // cleared first so it doesn't keep pointing at an object that
                // still exists but is no longer a structure element at all.
                this.detachDirectChildrenParentPointers(doc, tableDict.get(PDFName.of('K')));
                tableDict.delete(PDFName.of('K'));
              }
            }
          });
          for (const r of pageResults) {
            results.push(r.success ? { ...r, success: false, error: message } : r);
          }
        }
      } else {
        results.push(...pageResults);
      }
    }

    return results;
  }

  /**
   * QC D-24: splits each marked-content sequence that holds the text of
   * several cells (Seam-C wraps a whole table in one MCID), or of one cell
   * plus text no cell range holds, into one sequence per cell, so planEnclosedCellRanges can then reuse each piece for its
   * cell instead of nesting a new MCID inside the sequence.
   *
   * Uses the table grid writer's splitter (planSequenceSplit), placing each
   * text-showing operator by which cell's content range holds it. At each
   * change of cell it closes the sequence and opens a new one with the same
   * tag and a fresh MCID, starting where that cell's range starts:
   *
   *   /P <</MCID 4>> BDC  (cell A)  EMC /P <</MCID 9>> BDC  (cell B)  EMC
   *
   * Each new MCID goes into the sequence's owner's /K right after the
   * original and is appended to the page's /ParentTree array, pointing at
   * that owner; the planning then moves every piece to its cell's leaf.
   *
   * Text in the sequence that no cell range holds (cell text the matcher
   * could not locate) becomes pieces of its own that stay with the old
   * owner, never nested; the table's result then carries a manual-review
   * list of its unmatched runs. (A table with a cell none of whose text was
   * located is declined before this; see buildTableFromLayout.)
   *
   * Declines (manual), for every table with a cell in the sequence, when a
   * single text operator straddles two cells, the sequence holds non-text
   * content, its opening carries more
   * than an inline /MCID, it is opened more than once, its /ParentTree owner
   * does not hold it, or no MCID can be allocated. Nothing changes unless a
   * split is applied; `applied.restore()` undoes it.
   */
  private splitMultiCellSequences(
    doc: PDFDocument,
    pageNumber: number,
    content: string,
    requests: readonly RangeInsertionRequest[],
    cells: ReadonlyArray<{ entryIndex: number; cell: TableCell; coverage: CellCoverageResult }>,
    anchorByEntry: ReadonlyMap<number, number>,
  ): { declined: Map<number, string>; applied: SplitSequencesApplied | null } {
    const declined = new Map<number, string>();
    const pageRef = doc.getPage(pageNumber - 1).ref;
    type Item = { entryIndex: number; cell: GridCell; key: string; range: { start: number; end: number } };
    const props = pagePropertyMcids(doc, pageNumber);
    const enclosures = rangeEnclosures(doc, pageNumber, content, requests.map(r => r.range), props);
    const byMcid = new Map<number, Item[]>();
    requests.forEach((req, i) => {
      const enc = enclosures[i];
      if (enc.opensMcidInside || enc.unresolvedProperty) return;
      if (enc.mcidsAtStart.length !== 1 || enc.mcidsAtEnd.length !== 1 || enc.mcidsAtStart[0] !== enc.mcidsAtEnd[0]) return;
      const [entryPart, cellPart] = (req.id ?? '').split(':');
      const item: Item = { entryIndex: Number(entryPart), cell: [Number(entryPart), Number(cellPart)], key: `${entryPart}:${cellPart}`, range: req.range };
      const list = byMcid.get(enc.mcidsAtStart[0]) ?? [];
      list.push(item);
      byMcid.set(enc.mcidsAtStart[0], list);
    });
    // Several cells in one sequence, or one cell plus text no cell range holds.
    const candidates = [...byMcid].filter(([m, items]) => {
      if (new Set(items.map(x => x.key)).size > 1) return true;
      const span = findMcidContentSpan(content, m);
      return !!span && this.showsTextOutsideRanges(content, span, items.map(x => x.range));
    });
    if (candidates.length === 0) return { declined, applied: null };

    const openings = markedContentOpenings(content)
      .map(o => effectiveMcid(o.opened, name => props.get(name) ?? null))
      .filter((m): m is number => m !== null);
    const pageArray = this.resolveParentTreePageArray(doc, pageNumber);
    const isBlank = (parts: Array<string | number>): boolean =>
      parts.every(p => typeof p === 'number' || decodePdfStringLiteralBytes(p).every(b => b.byte === 32));
    // A cell's range starts right after the operator that positions its
    // text (or right after BT, for a text object's first run), so a cut
    // made exactly there would fall inside the cell's range when it is
    // matched again. Cut before that operator (with its operands) instead.
    const NUM = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)';
    const ANCHORS = [
      new RegExp(`(?:^|\\s)(BT)$`),
      new RegExp(`(?:^|\\s)((?:${NUM}\\s+){6}Tm)$`),
      new RegExp(`(?:^|\\s)((?:${NUM}\\s+){2}T[dD])$`),
      new RegExp(`(?:^|\\s)(T\\*)$`),
    ];
    const anchorStart = (start: number): number => {
      let i = start;
      while (i > 0 && /\s/.test(content[i - 1])) i--;
      const tail = content.slice(Math.max(0, i - 160), i);
      for (const re of ANCHORS) {
        const m = re.exec(tail);
        if (m) return i - m[1].length;
      }
      return start;
    };

    type Planned = { mcid: number; items: Item[]; owner: PDFRef; tag: string; leftovers: number; leftoverOps: Array<{ start: number; end: number }>; cuts: Array<{ offset: number; key: string; entryIndex: number }> };
    const UNMATCHED: GridCell = [-1, -1];
    const UNMATCHED_KEY = '-1:-1';
    const plans: Planned[] = [];
    for (const [m, items] of candidates) {
      const entries = [...new Set(items.map(x => x.entryIndex))];
      const declineAll = (reason: string): void => { for (const e of entries) if (!declined.has(e)) declined.set(e, reason); };
      const opened = openings.filter(o => o === m).length;
      if (opened !== 1) { declineAll(`MCID ${m}, which holds several cells, is opened ${opened} times on the page`); continue; }
      const slot = pageArray && m < pageArray.size() ? pageArray.get(m) : undefined;
      if (!(slot instanceof PDFRef) || !this.ownsMcidOnPage(doc, slot, m, pageRef)) {
        declineAll(`MCID ${m}, which holds several cells, has no /ParentTree owner holding it`);
        continue;
      }
      const textKey = this.replacementTextKey(doc, slot);
      if (textKey) {
        declineAll(`the element holding MCID ${m} carries /${textKey}, which would no longer match its content once the sequence is split per cell`);
        continue;
      }
      let lastEnd = -1;
      let lastKey: string | null = null;
      let leftovers = 0;
      const leftoverOps: Array<{ start: number; end: number }> = [];
      const place = (op: { start: number; end: number; parts: Array<string | number> }): ShowPlacement => {
        const placed = placeOp(op);
        lastEnd = op.end;
        if ('cell' in placed && placed.cell) lastKey = `${placed.cell[0]}:${placed.cell[1]}`;
        return placed;
      };
      const placeOp = (op: { start: number; end: number; parts: Array<string | number> }): ShowPlacement => {
        const hits = items.filter(x => x.range.start < op.end && op.start < x.range.end);
        const keys = new Set(hits.map(x => x.key));
        if (keys.size > 1) return { error: 'a single text operator straddles two cells' };
        if (keys.size === 0) {
          if (isBlank(op.parts)) return { cell: null };
          // Text no cell range holds (in practice: cell text the matcher
          // could not locate). It becomes a piece of its own that stays
          // with the old owner; the table is reported for manual review.
          leftovers++;
          leftoverOps.push({ start: op.start, end: op.end });
          if (lastKey === UNMATCHED_KEY) return { cell: UNMATCHED };
          return { cell: UNMATCHED, start: Math.max(op.start, lastEnd) };
        }
        const holder = hits.find(x => x.range.start <= op.start && op.end <= x.range.end);
        if (!holder) return { error: 'a text operator crosses the edge of a cell\'s content' };
        if (holder.key === lastKey) return { cell: holder.cell };
        const cut = anchorStart(holder.range.start);
        if (cut < lastEnd) return { error: 'a cell\'s text starts before the previous cell\'s text ends' };
        return { cell: holder.cell, start: cut };
      };
      const result = planSequenceSplit(content, [m], place, name => props.get(name) ?? null);
      if (!result.ok) { declineAll(`the marked content of MCID ${m} cannot be split per cell: ${result.error}`); continue; }
      const sp = result.spans[0];
      const head = /^\/([^\s/<>[\]()%]+)\s*<<\s*\/MCID\s+(\d+)\s*>>\s*BDC/.exec(content.slice(sp.start, sp.start + 200));
      if (!head || Number(head[2]) !== m) {
        declineAll(`the marked content of MCID ${m} cannot be split per cell: its opening carries more than an inline /MCID`);
        continue;
      }
      // Left-over pieces stay with the old owner; if that owner is the anchor
      // element of any table this call rebuilds on the page (its own, or
      // another table's in the same batch), the rebuild retires it and the
      // pieces would have no reachable owner. Decline instead.
      if (leftovers > 0 && [...anchorByEntry.values()].includes(slot.objectNumber)) {
        const reason = `the marked content of MCID ${m} holds text outside the cells and is owned by the table element the rebuild replaces, so that text would be left without an owner`;
        declineAll(reason);
        // The table whose element owns it declines too: rebuilding it would
        // retire that element, leaving the sequence's slot on a detached owner.
        for (const [entry, anchor] of anchorByEntry) if (anchor === slot.objectNumber && !declined.has(entry)) declined.set(entry, reason);
        continue;
      }
      const keyOf = (c: GridCell): string => `${c[0]}:${c[1]}`;
      plans.push({
        mcid: m, items, owner: slot, tag: head[1], leftovers, leftoverOps,
        cuts: sp.cuts.map(c => ({ offset: c.offset, key: keyOf(c.cell), entryIndex: c.cell[0] })),
      });
    }
    // A table declined through one sequence is not split through another.
    const active = plans.filter(pl => !pl.items.some(x => declined.has(x.entryIndex)));
    if (active.length === 0 || active.every(pl => pl.cuts.length === 0)) return { declined, applied: null };

    let next: number;
    try {
      next = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      for (const pl of active) for (const x of pl.items) {
        if (!declined.has(x.entryIndex)) declined.set(x.entryIndex, `no MCID can be allocated to split the marked content: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { declined, applied: null };
    }

    // The allocator sees only inline MCIDs; a named-property sequence may
    // already carry the numbers the cuts would get. Decline before cutting.
    const highestInUse = openings.reduce((max, m) => Math.max(max, m), -1);
    if (highestInUse >= next) {
      for (const pl of active) for (const x of pl.items) {
        if (!declined.has(x.entryIndex)) declined.set(x.entryIndex, `the page's content already uses MCID ${highestInUse} (through a named property list), at or past the next free /ParentTree slot ${next}, so the split's new MCIDs would collide`);
      }
      return { declined, applied: null };
    }

    // New MCIDs in content order (the ParentTree append must be contiguous).
    const cuts = active.flatMap(pl => pl.cuts.map(c => ({ ...c, plan: pl, mcid: -1 }))).sort((a, b) => a.offset - b.offset);
    for (const c of cuts) c.mcid = next++;

    const page = doc.getPage(pageNumber - 1);
    const originalContents = page.node.get(PDFName.of('Contents'));
    const arraySize = pageArray?.size() ?? 0;
    const treeSnapshot = this.snapshotParentTreeNumbers(doc);
    const ownerK = new Map<number, { dict: PDFDict; k: PDFObject | undefined }>();
    for (const pl of active) {
      const d = doc.context.lookup(pl.owner);
      if (d instanceof PDFDict && !ownerK.has(pl.owner.objectNumber)) ownerK.set(pl.owner.objectNumber, { dict: d, k: d.get(PDFName.of('K')) });
    }
    const restore = (): void => {
      if (originalContents !== undefined) page.node.set(PDFName.of('Contents'), originalContents);
      else writePageContent(doc, pageNumber, content);
      treeSnapshot?.restore();
      while (pageArray && pageArray.size() > arraySize) pageArray.remove(pageArray.size() - 1);
      for (const { dict, k } of ownerK.values()) {
        if (k !== undefined) dict.set(PDFName.of('K'), k); else dict.delete(PDFName.of('K'));
      }
    };

    try {
      let out = content;
      for (const c of [...cuts].sort((a, b) => b.offset - a.offset)) {
        out = `${out.slice(0, c.offset)}\nEMC /${c.plan.tag} <</MCID ${c.mcid}>> BDC\n${out.slice(c.offset)}`;
      }
      writePageContent(doc, pageNumber, out);
      for (const pl of active) {
        const added = cuts.filter(c => c.plan === pl).map(c => c.mcid);
        if (added.length > 0) this.insertMcidsAfter(doc, pl.owner, pl.mcid, added, pageRef);
      }
      this.extendParentTree(doc, pageNumber, cuts.map(c => ({ mcid: c.mcid, structElementRef: c.plan.owner })));
      const newMcidsByEntry = new Map<number, number>();
      for (const c of cuts) if (c.entryIndex >= 0) newMcidsByEntry.set(c.entryIndex, (newMcidsByEntry.get(c.entryIndex) ?? 0) + 1);
      const leftoverByEntry = new Map<number, number>();
      for (const pl of active) {
        if (pl.leftovers === 0) continue;
        for (const e of new Set(pl.items.map(x => x.entryIndex))) leftoverByEntry.set(e, (leftoverByEntry.get(e) ?? 0) + pl.leftovers);
      }
      // List only cell text that is actually in the left-over pieces: an
      // unmatched item whose nearest run overlaps a left-over operator.
      const leftoverRunsByEntry = new Map<number, Array<{ row: number; column: number; sample: string }>>();
      const leftoverOps = active.flatMap(pl => pl.leftoverOps);
      for (const cp of cells) {
        if (!leftoverByEntry.has(cp.entryIndex)) continue;
        for (const u of cp.coverage.unmatchedItems) {
          const n = u.nearest;
          if (!n || !leftoverOps.some(op => op.start < n.end && n.start < op.end)) continue;
          const list = leftoverRunsByEntry.get(cp.entryIndex) ?? [];
          list.push({ row: cp.cell.row, column: cp.cell.column, sample: u.item.text.trim().slice(0, 40) });
          leftoverRunsByEntry.set(cp.entryIndex, list);
        }
      }
      return {
        declined,
        applied: {
          content: out, original: content, restore,
          entries: new Set(active.flatMap(pl => pl.items.map(x => x.entryIndex))),
          newMcidsByEntry, leftoverByEntry, leftoverRunsByEntry,
        },
      };
    } catch (err) {
      restore();
      for (const pl of active) for (const x of pl.items) {
        if (!declined.has(x.entryIndex)) declined.set(x.entryIndex, `splitting the marked content failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { declined, applied: null };
    }
  }

  /** Inserts `added` MCIDs into an owner's /K right after its entry for `mcid`, in the same form (bare number or MCR). */
  private insertMcidsAfter(doc: PDFDocument, ownerRef: PDFRef, mcid: number, added: number[], pageRef: PDFRef): void {
    const owner = doc.context.lookup(ownerRef);
    if (!(owner instanceof PDFDict)) throw new Error(`owner ${ownerRef.objectNumber} is not a dictionary`);
    const entries = this.kEntries(doc, owner);
    const at = entries.findIndex(e => this.kEntryIsMcidOnPage(doc, owner, e, mcid, pageRef));
    if (at < 0) throw new Error(`owner ${ownerRef.objectNumber} does not hold MCID ${mcid}`);
    const asMcr = !(entries[at] instanceof PDFNumber);
    const fresh = added.map(n => (asMcr
      ? doc.context.obj({ Type: PDFName.of('MCR'), Pg: pageRef, MCID: PDFNumber.of(n) })
      : PDFNumber.of(n)));
    owner.set(PDFName.of('K'), doc.context.obj([...entries.slice(0, at + 1), ...fresh, ...entries.slice(at + 1)]));
  }

  /**
   * QC D-24: settles, before any change, every cell range buildTableFromLayout
   * would wrap that already sits inside a marked-content sequence carrying an
   * MCID. Wrapping such a range nests a new MCID inside the old one, so the
   * text gets two owning structure elements (in a real run: the old one-cell
   * TD, rehomed to /P, plus the new cell's /Span). In PDF 2.0 content items
   * are the leaf nodes of the structure tree, which that breaks.
   *
   * Per enclosing MCID m:
   *  - m's sequence holds text of exactly one cell and nothing else: the cell
   *    REUSES m. Its /ParentTree slot moves to the cell's new leaf and m
   *    leaves its old owner's /K, so it keeps exactly one owner. An owner
   *    left with an empty /K is removed from its parent -- only when nothing
   *    else in the document references it; otherwise the table is declined.
   *  - m's sequence holds text of several cells, or text outside the cell,
   *    or the range crosses its boundary, or it is already nested in another
   *    MCID (or holds one): the table is DECLINED, with the reason. (A
   *    sequence holding several cells normally reaches this point already
   *    split by splitMultiCellSequences; one still here could not be split.)
   *
   * Request ids are buildTableFromLayout's own `${entryIndex}:${cellIndex}:${rangeIndex}`.
   */
  private planEnclosedCellRanges(
    doc: PDFDocument,
    pageNumber: number,
    pageRef: PDFRef,
    content: string,
    requests: readonly RangeInsertionRequest[],
    targetRefByEntry: ReadonlyMap<number, PDFRef>,
    refIndex: PdfReferenceIndex,
  ): {
    declined: Map<number, string>;
    reuseById: Map<string, number>;
    ownerEdits: Array<{ ref: PDFRef; remaining: PDFObject[]; remove: boolean }>;
    pageArray: PDFArray | null;
  } {
    const declined = new Map<number, string>();
    const decline = (entryIndex: number, reason: string): void => {
      if (!declined.has(entryIndex)) declined.set(entryIndex, reason);
    };
    type Enclosed = { id: string; entryIndex: number; cellKey: string; range: { start: number; end: number } };

    const props = pagePropertyMcids(doc, pageNumber);
    const enclosures = rangeEnclosures(doc, pageNumber, content, requests.map(r => r.range), props);
    const byMcid = new Map<number, Enclosed[]>();
    requests.forEach((req, i) => {
      const enc = enclosures[i];
      const id = req.id ?? '';
      const [entryPart, cellPart] = id.split(':');
      const entryIndex = Number(entryPart);
      const { mcidsAtStart: atStart, mcidsAtEnd: atEnd } = enc;
      if (atStart.length === 0 && atEnd.length === 0 && !enc.opensMcidInside && !enc.unresolvedProperty) return;
      if (enc.unresolvedProperty) {
        decline(entryIndex, 'a cell sits in marked content whose property list cannot be resolved');
      } else if (enc.opensMcidInside) {
        decline(entryIndex, 'a cell\'s text range holds tagged marked content of its own');
      } else if (atStart.length > 1 || atEnd.length > 1) {
        decline(entryIndex, 'a cell\'s text is already inside nested tagged marked content');
      } else if (atStart.length !== 1 || atEnd.length !== 1 || atStart[0] !== atEnd[0]) {
        decline(entryIndex, 'a cell\'s text crosses the boundary of tagged marked content');
      } else {
        const list = byMcid.get(atStart[0]) ?? [];
        list.push({ id, entryIndex, cellKey: `${entryPart}:${cellPart}`, range: req.range });
        byMcid.set(atStart[0], list);
      }
    });
    if (byMcid.size === 0) return { declined, reuseById: new Map(), ownerEdits: [], pageArray: null };

    const openings = markedContentOpenings(content)
      .map(o => ({ offset: o.offset, mcid: effectiveMcid(o.opened, name => props.get(name) ?? null) }))
      .filter((o): o is { offset: number; mcid: number } => o.mcid !== null);
    const pageArray = this.resolveParentTreePageArray(doc, pageNumber);

    type Reuse = { mcid: number; owner: PDFRef | null; items: Enclosed[] };
    const reuses: Reuse[] = [];
    for (const [m, items] of byMcid) {
      const entries = [...new Set(items.map(x => x.entryIndex))];
      if (new Set(items.map(x => x.cellKey)).size > 1) {
        for (const e of entries) decline(e, `one tagged marked-content sequence (MCID ${m}) holds the text of several cells`);
        continue;
      }
      const entryIndex = items[0].entryIndex;
      const opened = openings.filter(o => o.mcid === m).length;
      if (opened !== 1) { decline(entryIndex, `MCID ${m} is opened ${opened} times on the page`); continue; }
      const span = findMcidContentSpan(content, m);
      if (!span || items.some(x => x.range.start < span.start || x.range.end > span.end)) {
        decline(entryIndex, `the marked content of MCID ${m} cannot be located around the cell`);
        continue;
      }
      if (openings.some(o => o.offset >= span.start && o.offset < span.end)) {
        decline(entryIndex, `the marked content of MCID ${m} already holds tagged marked content of its own`);
        continue;
      }
      if (this.showsTextOutsideRanges(content, span, items.map(x => x.range))) {
        decline(entryIndex, `the marked content of MCID ${m} also holds text outside the cell`);
        continue;
      }
      // Reusing the MCID gives the cell everything the sequence paints, so
      // it must paint nothing but the cell's text (no image, path or shading).
      if (this.paintsOutsideRanges(content, span, items.map(x => x.range))) {
        decline(entryIndex, `the marked content of MCID ${m} also paints an image or graphics outside the cell's text`);
        continue;
      }
      if (!pageArray || m >= pageArray.size()) { decline(entryIndex, `MCID ${m} has no slot in the page's /ParentTree`); continue; }
      const slot = pageArray.get(m);
      if (slot instanceof PDFRef) {
        if (!this.ownsMcidOnPage(doc, slot, m, pageRef)) {
          decline(entryIndex, `the /ParentTree owner of MCID ${m} does not hold it in its /K`);
          continue;
        }
        // Also when the owner is the table being replaced: the rebuild
        // doesn't carry its /ActualText or /Alt over, so that would be lost.
        const textKey = this.replacementTextKey(doc, slot);
        if (textKey) {
          decline(entryIndex, `the element holding MCID ${m} carries /${textKey}, which would be lost or no longer match its content once the cell takes that content`);
          continue;
        }
        reuses.push({ mcid: m, owner: slot, items });
      } else if (slot === undefined || slot === PDFNull) {
        reuses.push({ mcid: m, owner: null, items });
      } else {
        decline(entryIndex, `MCID ${m}'s /ParentTree slot is not a structure element reference`);
      }
    }

    // An owner emptied by the reuse is removed from its parent only when
    // nothing else references it. A decline here can leave a different owner
    // no longer emptied, so repeat until nothing new is declined.
    let ownerEdits: Array<{ ref: PDFRef; remaining: PDFObject[]; remove: boolean }> = [];
    for (;;) {
      const active = reuses.filter(r => !declined.has(r.items[0].entryIndex));
      const targets = new Set(
        [...targetRefByEntry].filter(([e]) => !declined.has(e)).map(([, ref]) => ref.objectNumber)
      );
      const byOwner = new Map<number, { ref: PDFRef; mcids: Set<number>; entries: Set<number> }>();
      for (const r of active) {
        if (!r.owner) continue;
        const o = byOwner.get(r.owner.objectNumber) ?? { ref: r.owner, mcids: new Set<number>(), entries: new Set<number>() };
        o.mcids.add(r.mcid);
        o.entries.add(r.items[0].entryIndex);
        byOwner.set(r.owner.objectNumber, o);
      }
      ownerEdits = [];
      const emptied: Array<{ ref: PDFRef; mcids: Set<number>; entries: Set<number> }> = [];
      for (const o of byOwner.values()) {
        const remaining = this.kEntriesWithoutMcids(doc, o.ref, o.mcids, pageRef);
        const remove = remaining.length === 0 && !targets.has(o.ref.objectNumber);
        ownerEdits.push({ ref: o.ref, remaining, remove });
        if (remove) emptied.push(o);
      }
      let newlyDeclined = false;
      if (emptied.length > 0) {
        const counts = refIndex.countReferences(new Set(emptied.map(o => o.ref.objectNumber)));
        for (const o of emptied) {
          const expected = this.parentKidsReferenceCount(doc, o.ref) +
            [...o.mcids].filter(m => {
              const s = pageArray?.get(m);
              return s instanceof PDFRef && s.objectNumber === o.ref.objectNumber;
            }).length;
          if ((counts.get(o.ref.objectNumber) ?? 0) > expected) {
            for (const e of o.entries) {
              if (!declined.has(e)) newlyDeclined = true;
              decline(e, `removing the emptied element ${o.ref.objectNumber} would leave other references to it dangling`);
            }
          }
        }
      }
      if (!newlyDeclined) break;
    }

    const reuseById = new Map<string, number>();
    for (const r of reuses) {
      if (declined.has(r.items[0].entryIndex)) continue;
      for (const x of r.items) reuseById.set(x.id, r.mcid);
    }
    return { declined, reuseById, ownerEdits, pageArray };
  }

  /** The entries of an element's /K (a single entry or an array), resolved once. */
  private kEntries(doc: PDFDocument, dict: PDFDict): PDFObject[] {
    const kRaw = dict.get(PDFName.of('K'));
    const resolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    if (resolved instanceof PDFArray) return resolved.asArray();
    return kRaw === undefined ? [] : [kRaw];
  }

  /** Whether a /K entry is MCID `mcid` on `pageRef` (bare number on the owner's /Pg, or an MCR). */
  /**
   * An element's page: its own /Pg, else the nearest ancestor's via /P
   * (PDF 32000 14.7.4.2), else the only page of a one-page document, else null.
   */
  private effectivePage(doc: PDFDocument, element: PDFDict): PDFRef | null {
    let node: PDFDict | undefined = element;
    for (let depth = 0; node && depth < 64; depth++) {
      const pg = node.get(PDFName.of('Pg'));
      if (pg instanceof PDFRef) return pg;
      const parent: PDFObject | undefined = node.get(PDFName.of('P'));
      const next: PDFObject | undefined = parent instanceof PDFRef ? doc.context.lookup(parent) : undefined;
      node = next instanceof PDFDict ? next : undefined;
    }
    return doc.getPageCount() === 1 ? doc.getPage(0).ref : null;
  }

  private kEntryIsMcidOnPage(doc: PDFDocument, owner: PDFDict, entry: PDFObject, mcid: number, pageRef: PDFRef): boolean {
    // An entry without its own /Pg is on the owner's page: its /Pg, else the
    // nearest ancestor's (PDF 32000 14.7.4.2). No page found = no match
    // (unless the document has one page), never "any page".
    const ownerPage = (): PDFRef | null => this.effectivePage(doc, owner);
    const onPage = (pg: PDFObject | undefined): boolean => {
      const page = pg instanceof PDFRef ? pg : ownerPage();
      return page !== null && page.objectNumber === pageRef.objectNumber;
    };
    const resolved = entry instanceof PDFRef ? doc.context.lookup(entry) : entry;
    if (resolved instanceof PDFNumber) return resolved.asNumber() === mcid && onPage(owner.get(PDFName.of('Pg')));
    if (resolved instanceof PDFDict && resolved.get(PDFName.of('S')) === undefined) {
      // An MCR with /Stm names content in a Form XObject, not the page's own
      // content stream: never the page MCID, whatever its number.
      if (resolved.get(PDFName.of('Stm')) !== undefined) return false;
      const m = resolved.get(PDFName.of('MCID'));
      return m instanceof PDFNumber && m.asNumber() === mcid && onPage(resolved.get(PDFName.of('Pg')) ?? owner.get(PDFName.of('Pg')));
    }
    return false;
  }

  /**
   * The replacement-text key (/ActualText or /Alt) an element carries, or
   * null. Such text describes the element's whole original content, so it
   * can't follow part of that content into a cell: a rebuild that would
   * take content away from it declines instead (QC D-24 review).
   */
  private replacementTextKey(doc: PDFDocument, ref: PDFRef): string | null {
    const dict = doc.context.lookup(ref);
    if (!(dict instanceof PDFDict)) return null;
    for (const key of ['ActualText', 'Alt']) if (dict.get(PDFName.of(key)) !== undefined) return key;
    return null;
  }

  private ownsMcidOnPage(doc: PDFDocument, ownerRef: PDFRef, mcid: number, pageRef: PDFRef): boolean {
    const owner = doc.context.lookup(ownerRef);
    if (!(owner instanceof PDFDict)) return false;
    return this.kEntries(doc, owner).some(e => this.kEntryIsMcidOnPage(doc, owner, e, mcid, pageRef));
  }

  /** The owner's /K entries without the given MCIDs on this page. */
  private kEntriesWithoutMcids(doc: PDFDocument, ownerRef: PDFRef, mcids: ReadonlySet<number>, pageRef: PDFRef): PDFObject[] {
    const owner = doc.context.lookup(ownerRef);
    if (!(owner instanceof PDFDict)) return [];
    return this.kEntries(doc, owner).filter(e => ![...mcids].some(m => this.kEntryIsMcidOnPage(doc, owner, e, m, pageRef)));
  }

  /**
   * Applies one owner edit from planEnclosedCellRanges: the owner keeps only
   * `remaining` in its /K; an emptied owner (`remove`) also leaves its
   * parent's /K and is neutered (no /P, /S, /K), as
   * detachDescendantsRecursively neuters a content-free node.
   */
  private applyOwnerEdit(doc: PDFDocument, edit: { ref: PDFRef; remaining: PDFObject[]; remove: boolean }): void {
    const owner = doc.context.lookup(edit.ref);
    if (!(owner instanceof PDFDict)) return;
    // `remaining` was planned before any edit ran. An earlier edit may since
    // have unlinked one of these children (an emptied child owner): keep
    // only references still in the owner's current /K, so none is restored
    // (QC D-24 review).
    const current = new Set(this.kEntries(doc, owner).filter((e): e is PDFRef => e instanceof PDFRef).map(r => r.objectNumber));
    const remaining = edit.remaining.filter(o => !(o instanceof PDFRef) || current.has(o.objectNumber));
    if (remaining.length === 0) owner.delete(PDFName.of('K'));
    else owner.set(PDFName.of('K'), remaining.length === 1 ? remaining[0] : doc.context.obj(remaining));
    if (edit.remove) {
      // Unlink from the parent whatever its /K shape (inline array, indirect
      // array or a single ref), and clear the role only once no parent
      // reference is left, so nothing points at a non-structure dictionary.
      const parentRaw = owner.get(PDFName.of('P'));
      const parent = parentRaw instanceof PDFRef ? doc.context.lookup(parentRaw) : undefined;
      if (parent instanceof PDFDict) {
        const kRaw = parent.get(PDFName.of('K'));
        const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
        const isOwner = (o: PDFObject): boolean => o instanceof PDFRef && o.objectNumber === edit.ref.objectNumber;
        if (kResolved instanceof PDFArray) {
          const kept = kResolved.asArray().filter(o => !isOwner(o));
          if (kept.length === 0) parent.delete(PDFName.of('K'));
          else parent.set(PDFName.of('K'), doc.context.obj(kept));
        } else if (kRaw && isOwner(kRaw)) {
          parent.delete(PDFName.of('K'));
        }
      }
      if (this.parentKidsReferenceCount(doc, edit.ref) > 0) return;
      owner.delete(PDFName.of('K'));
      owner.delete(PDFName.of('P'));
      owner.delete(PDFName.of('S'));
    }
  }

  /** How many times `ref` appears in its own parent's /K. */
  private parentKidsReferenceCount(doc: PDFDocument, ref: PDFRef): number {
    const dict = doc.context.lookup(ref);
    const parentRaw = dict instanceof PDFDict ? dict.get(PDFName.of('P')) : undefined;
    const parent = parentRaw instanceof PDFRef ? doc.context.lookup(parentRaw) : undefined;
    if (!(parent instanceof PDFDict)) return 0;
    return this.kEntries(doc, parent).filter(e => e instanceof PDFRef && e.objectNumber === ref.objectNumber).length;
  }

  /**
   * Whether a marked-content sequence's body shows any non-blank text outside
   * `ranges` (byte ranges inside `span`). Marked-content operators in the
   * remainder are dropped first so text in a nested non-MCID sequence (e.g.
   * an /ActualText span) still counts.
   */
  /** The parts of `span` outside `ranges`, joined by newlines. */
  private contentOutsideRanges(content: string, span: { start: number; end: number }, ranges: ReadonlyArray<{ start: number; end: number }>): string {
    const pieces: string[] = [];
    let cursor = span.start;
    for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
      if (r.start > cursor) pieces.push(content.slice(cursor, r.start));
      cursor = Math.max(cursor, r.end);
    }
    if (span.end > cursor) pieces.push(content.slice(cursor, span.end));
    return pieces.join('\n');
  }

  /**
   * Whether a marked-content sequence paints anything other than text
   * outside `ranges`: an XObject (Do), an inline image (BI), a shading (sh)
   * or a stroked/filled path. Clipping (W n) paints nothing.
   */
  private paintsOutsideRanges(content: string, span: { start: number; end: number }, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
    const PAINT = new Set(['Do', 'BI', 'sh', 'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
    for (const tk of tokenize(this.contentOutsideRanges(content, span, ranges))) {
      if (tk.t === 'op' && PAINT.has(tk.v)) return true;
    }
    return false;
  }

  private showsTextOutsideRanges(content: string, span: { start: number; end: number }, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
    const outside = this.contentOutsideRanges(content, span, ranges);
    // Every text-show operator (Tj, TJ, ' and ") counts, from the same
    // tokenizer the splitter uses; only byte-32 spaces are blank.
    let operands: Array<{ t: string; v: string }> = [];
    for (const tk of tokenize(outside)) {
      if (tk.t !== 'op') { operands.push(tk); continue; }
      if (tk.v === 'Tj' || tk.v === 'TJ' || tk.v === "'" || tk.v === '"') {
        const strings = operands.filter(o => o.t === 's' || o.t === 'h').map(o => o.v);
        if (strings.some(v => decodePdfStringLiteralBytes(v).some(b => b.byte !== 32))) return true;
      }
      operands = [];
    }
    return false;
  }

  /**
   * Resolves each issue's target /Table struct element via findTargetTable,
   * all in ONE pass against the tree as it currently stands -- for a caller
   * that needs to run MULTIPLE DIFFERENT writer methods against the same
   * batch of table_p{page}_{index}-style ids (ai-analysis.service.ts's
   * applyApprovedSuggestions, batching both markTableAsArtifact and
   * buildTableFromLayout in one approval run).
   *
   * Why this exists: both markTableAsArtifact and buildTableFromLayout
   * independently rename some /Table element to /Artifact as part of their
   * own operation (markTableAsArtifact always; buildTableFromLayout for the
   * spuriously-paired trivial box behind each entry it successfully
   * processes). findTargetTable's positional "Nth /Table on this page"
   * indexing depends on the tree staying stable relative to when
   * table_p{page}_{index} ids were originally computed (at analysis time,
   * against the fully-unmodified tree) -- if one writer runs first and
   * renames a table away, the SECOND writer's own internal findTargetTable
   * resolution would see a shifted tree on any page where both suggestion
   * types coexist, corrupting whichever runs second (CodeRabbit/Codex
   * finding on PR #554, confirmed real). Reordering the two batches does
   * NOT fix this -- both directions have the identical symmetric risk,
   * since both writers eventually rename something. Calling this ONCE,
   * upfront, for every issue across BOTH suggestion types, before either
   * writer mutates anything, keeps every target anchored to the tree as it
   * stood when the ids were computed -- then pass the resulting map to both
   * markTableAsArtifact and buildTableFromLayout's own preResolvedTargets
   * parameter.
   *
   * Returns an empty map (not a per-issue failure) when there's no
   * structure tree at all -- callers already handle that case via their
   * own "no structure tree root found" FixResult path when an issue they
   * expected an entry for isn't in this map.
   */
  resolveTableTargets(doc: PDFDocument, issues: AuditIssue[]): Map<string, { dict: PDFDict; ref: PDFRef }> {
    const result = new Map<string, { dict: PDFDict; ref: PDFRef }>();
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return result;
    for (const issue of issues) {
      const target = this.findTargetTable(doc, structRoot, issue.element);
      if (target) result.set(issue.id, target);
    }
    return result;
  }

  /**
   * Marks the specific /Table struct element each issue's id refers to as
   * /Artifact instead (MATTERHORN-15-005). Targets via findTargetTable,
   * same as fixSimpleTableHeaders -- deliberately NOT a whole-document
   * sweep for "any structurally trivial /Table" (an earlier version of
   * this method did exactly that, and it was wrong): a trivial real /Table
   * is ALSO the exact shape MATTERHORN-15-001 issues are about (genuinely
   * tabular LAYOUT content spuriously paired with an unrelated decorative
   * box -- see pdf-table.validator.ts's isGenuinelyTabularDespiteTrivial
   * Match), and that distinction lives entirely in LAYOUT-analysis data
   * this writer has no access to. A structural-only sweep can't tell the
   * two apart, and confirmed live against X2 that it doesn't just
   * "also fix" -001 boxes -- it actively regresses them: once the
   * underlying box is retagged away from /Table, pdf-table.validator.ts's
   * own tagged-PDF matching discards the now-unmatched LAYOUT candidate as
   * a text-detector false positive, silently making MATTERHORN-15-001
   * stop being reported at all for that region without ever actually
   * fixing it. Only the specific element a confirmed MATTERHORN-15-005
   * issue names may be touched.
   *
   * renameElement only changes /S -- MCID-safe by construction, no
   * content-stream changes, matching the same guarantee fixSimpleTableHeaders
   * and fixHeadingHierarchy already rely on.
   *
   * Resolves every issue's target ref in a first pass, BEFORE renaming any
   * of them, then renames in a second pass -- unlike fixSimpleTableHeaders
   * (which only ever touches TD/TH children, never a /Table's own /S),
   * this method renames the /Table itself, which findTargetTable's
   * positional "Nth /Table on this page" indexing depends on staying
   * stable across the whole batch. This protects same-page issues WITHIN
   * one call, but production (applyApprovedSuggestions, the single-
   * suggestion controller) calls this ONE issue at a time -- so the real
   * fix for cross-call index drift is at the CALLER: applyApprovedSuggestions
   * now collects every table-artifact-fix issue from the same approval
   * batch and calls this once with all of them, before any other fix in
   * that batch runs, rather than looping one issue per call (CodeRabbit/
   * Codex finding on PR #547; confirmed live -- 6 of 49 real X2
   * cases failed under naive one-issue-at-a-time positional targeting).
   * The single-suggestion controller endpoint has no such batch to collect
   * (each HTTP request only knows about the one suggestion it's applying)
   * -- applying multiple table-artifact-fix suggestions there one at a time
   * without an intervening re-audit can still hit this same drift; treated
   * as a known, accepted residual limitation of that manual path rather
   * than solved here (would need a "re-audit between every positional
   * apply" change, a materially larger effort, not worth blocking this fix
   * on given the primary automated/batch remediation path is fully safe).
   *
   * Deletes the target element outright (via deleteElement) rather than
   * retagging it to /S /Artifact -- a real PAC/axesPAC report against a
   * remediated T4 2E PDF found this fix's ORIGINAL design (rename to
   * Artifact, bound to the PDF 2.0 structure namespace via /NS so the
   * non-standard type would be spec-valid per ISO/TS 32005:2023) still
   * failing every time as "Non-standard structure type Artifact is neither
   * mapped to a standard structure type nor to another non-standard
   * structure type" -- PAC 26.1.0.0 simply doesn't recognize PDF 2.0
   * namespace-scoped structure types at all, regardless of how correctly
   * they're bound (confirmed live: catalog /Version was /2.0, the
   * element's own /NS correctly pointed at a /Namespaces entry whose /NS
   * URI was exactly http://iso.org/pdf2/ssn -- spec-correct, tool-rejected
   * anyway). /Artifact was never meant to be a structure-tree element type
   * in the first place (PDF 1.7/ISO 32000-1: it's solely a content-stream
   * marked-content tag, a different mechanism); every target this fix has
   * ever been confirmed to touch -- all 5 live T4 cases, and every
   * existing unit-test fixture for this method -- has a /K-less TD (no
   * MCID, no painted content at all under it, confirmed via a direct
   * raw-object scan of the real remediated file finding zero orphaned
   * struct elements of any kind after this fix runs), so there is no
   * content-stream region that ever needs an Artifact tag of its own --
   * removing the element from the tree is both simpler and the only
   * variant actually proven to satisfy a real external validator. The
   * target element's own TR/TD children (if a future case ever has any)
   * become unreachable along with it, via the same "descendants remain in
   * the PDF context but are unreachable, not literally removed from the
   * file" semantics deleteElement already documents -- but their own /P
   * is explicitly cleared first (detachDirectChildrenParentPointers, same
   * call buildTableFromLayout's rollback path already makes), NOT left
   * pointing at the now-removed table. A real, live incident on T4
   * (2026-11-04) found that skipping this step recreates the exact
   * "/TR's /P names a real but unreachable /Table" shape
   * reattachOrphanedTableAncestor exists to repair -- which then
   * faithfully reattaches the table this method just correctly removed,
   * which gets re-flagged as MATTERHORN-15-005 and deleted again next
   * round, forever: two fixers with opposite ground truth about the same
   * table, each undoing the other every single Auto Mode round.
   *
   * @param issues - MATTERHORN-15-005 AuditIssues for a confirmed-decorative
   *   trivial-struct-match table (see ai-analysis.service.ts's dispatch gate)
   * @param preResolvedTargets - optional, keyed by issue.id. When a caller
   *   needs to run markTableAsArtifact and buildTableFromLayout in the same
   *   approval batch, see resolveTableTargets's own doc comment for why
   *   both must have their targets resolved from the SAME still-unmutated
   *   tree, upfront, rather than each independently re-deriving via its own
   *   internal findTargetTable call (CodeRabbit/Codex finding on PR #554,
   *   confirmed real). Falls back to the normal internal resolution for any
   *   issue missing from the map, so existing callers that never pass this
   *   see no behavior change.
   */
  markTableAsArtifact(
    doc: PDFDocument,
    issues: AuditIssue[],
    preResolvedTargets?: Map<string, { dict: PDFDict; ref: PDFRef }>
  ): FixResult[] {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(i => ({
        issueId: i.id, success: false,
        before: 'unknown', after: 'unknown',
        error: 'No structure tree root found',
      }));
    }

    const targets = issues.map(issue => ({
      issue,
      target: preResolvedTargets?.get(issue.id) ?? this.findTargetTable(doc, structRoot, issue.element),
    }));

    const results: FixResult[] = [];

    for (const { issue, target } of targets) {
      try {
        if (!target) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: `No Table element found matching "${issue.element}"`,
          });
          continue;
        }

        // This method's own safety assumption (see its doc comment) is that
        // every confirmed-decorative target has a /K-less TD -- no MCID, no
        // painted content at all. Verify that directly rather than trusting
        // the AI/heuristic classification blindly: a real, live T4 case
        // (table_p15_0, 2026-11-04) broke that assumption -- its TD carries
        // a real MCID (painted content) -- and deleting it anyway produced
        // an infinite cycle, NOT the clean one-time removal PR #761 assumed
        // would follow once the dangling /P gap was patched: every
        // downstream repair fixer (reattachTableRow's own document-flow
        // fallback especially) correctly keeps trying to give that real
        // content a container back, re-triggering this fix on the rebuilt
        // wrapper next round, forever. Declining here, rather than guessing
        // the AI classification is right, matches this file's established
        // philosophy everywhere else -- surfaces as a visible, actionable
        // "needs investigation" failure instead of a silent infinite thrash.
        if (this.tableSubtreeHasRealContent(doc, target.dict)) {
          results.push({
            issueId: issue.id, success: false,
            before: 'unknown', after: 'unknown',
            error: 'Table has a descendant cell with real painted content (a genuine MCID) -- not the always-empty decorative box this fix is safe for; declining rather than deleting real content',
          });
          continue;
        }

        // Clear any TR/TD children's own /P BEFORE deleteElement drops this
        // table's /K -- same call buildTableFromLayout's rollback path
        // already makes for the identical "retag to Artifact" shape (see
        // detachDirectChildrenParentPointers's own doc comment). Without
        // this, a row still pointing at this now-unreachable table via /P
        // is exactly the shape reattachOrphanedTableAncestor looks for and
        // will faithfully splice back into the tree -- confirmed live on
        // T4: markTableAsArtifact and reattachTableRow's orphan-repair
        // path were deleting and resurrecting the same page-15 table every
        // other Auto Mode round forever, each one undoing the other.
        this.detachDirectChildrenParentPointers(doc, target.dict.get(PDFName.of('K')));
        this.deleteElement(doc, target.ref);

        results.push({
          issueId: issue.id,
          success: true,
          before: 'Tagged as Table (decorative box, no real column grid)',
          after: 'Removed from the structure tree (decorative, no tag required)',
        });
      } catch (err) {
        results.push({
          issueId: issue.id, success: false,
          before: 'unknown', after: 'unknown',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 8 — Composite: Bookmark Generation
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Build a PDF /Outlines (bookmark) tree from H1–H6 structure elements.
   *
   * Text extraction priority:
   *   1. /ActualText or /Alt attribute on the heading element
   *   2. Recursive walk of child elements for /ActualText
   *   3. Fallback placeholder: "Section N — p.X"
   *
   * /Dest format (per PDF spec): [pageRef /XYZ null null null]
   * Uses null null null to preserve the viewer's current zoom level.
   *
   * Sets /PageMode: /UseOutlines on the catalog so bookmarks open automatically.
   */
  /**
   * Real text (and, best-effort, top-Y position on the page) for a heading
   * struct element, when pdf-lib's own extractTextFromStructElem
   * (ActualText/Alt only) comes back empty -- the overwhelmingly common
   * case for a NORMAL heading, whose real text is just rendered glyphs
   * with no ActualText override at all (ActualText exists for the
   * exceptional case where rendered glyphs don't match the semantic text,
   * e.g. an image of text -- not for ordinary tagged body/heading content).
   *
   * Real incident (T1.pdf, 2026-11-16): every
   * one of 69 real, correctly-tagged headings on this file came back null
   * from extractTextFromStructElem alone -- not because the headings were
   * unusual, but because that method was never able to read ordinary
   * rendered-glyph text (collectTextFromK's own comment: "MCR dict... text
   * requires content stream parsing; skip"). This was the real reason
   * generateBookmarksFromHeadings fell back to "Section -- p.N" for all 67
   * headings on this file, and why regenerateGenericBookmarkTitles could
   * never recover afterward -- both used the same incomplete lookup.
   *
   * Falls back to the SAME pdfjs-based MCID->text mechanism pdf-heading-
   * style-mismatch.validator.ts already uses successfully on this exact
   * file (buildContentIdBBoxMap, zone-extractor/tagged-pdf-extractor.ts) --
   * not re-derived from scratch. `pageMapsCache` is a PER-CALL local cache
   * (keyed by 0-indexed page index), built by the two callers below; never
   * an instance field, since this service is a stateless singleton shared
   * across requests/documents.
   *
   * topY is computed independently of which text path won (ActualText or
   * pdfjs fallback) -- same top-left-origin convention as every other bbox
   * in this codebase (pageHeight - deviceY - height). Null when no MCID
   * under this node resolved to a real bbox (e.g. an empty heading, or one
   * whose content lives in a Form XObject buildContentIdBBoxMap doesn't
   * reach) -- the caller treats that as "position unknown", not "zero".
   */
  private async resolveRealHeadingInfo(
    doc: PDFDocument,
    parsedPdf: ParsedPDF,
    node: PDFDict,
    pageIndex: number,
    pageMapsCache: Map<number, ContentIdMaps>,
  ): Promise<{ text: string | null; topY: number | null }> {
    const directText = this.extractTextFromStructElem(doc, node);

    const mcids: number[] = [];
    this.collectMcidsUnderNode(doc, node.get(PDFName.of('K')), mcids, 0);
    if (mcids.length === 0) return { text: directText, topY: null };

    let maps = pageMapsCache.get(pageIndex);
    if (!maps) {
      try {
        const page = await parsedPdf.pdfjsDoc.getPage(pageIndex + 1);
        try {
          maps = await buildContentIdBBoxMap(page);
        } finally {
          // Only the derived maps are cached (pageMapsCache above), not
          // this page object itself -- see text-extractor.service.ts's own
          // fix comment for why leaving it uncleaned is a real, confirmed
          // OOM contributor.
          page.cleanup();
        }
      } catch (err) {
        logger.warn(`[StructureWriter] resolveRealHeadingInfo: could not read pdfjs page ${pageIndex + 1}: ${err instanceof Error ? err.message : String(err)}`);
        maps = { bboxMap: new Map(), fontMap: new Map(), textMap: new Map() };
      }
      pageMapsCache.set(pageIndex, maps);
    }

    const pageRef = doc.getPage(pageIndex).ref;
    let topY: number | null = null;
    // QC F-03: the parts of a heading that runs over two or more lines are
    // joined with a space at each line end (and between content runs that
    // sit on different lines), not run together ("Riversand Streams").
    const segments: HeadingTextSegment[] = [];
    for (const mcid of mcids) {
      const key = `p${pageRef.objectNumber}R_mc${mcid}`;
      const parts = maps.textMap.get(key);
      const bbox = maps.bboxMap.get(key);
      if (parts) segments.push({ parts, eols: maps.eolMap?.get(key), top: bbox?.y ?? null, height: bbox?.h ?? null });
      if (bbox && (topY === null || bbox.y < topY)) topY = bbox.y;
    }
    const pdfjsText = joinHeadingText(segments);

    const text = directText ?? (pdfjsText || null);
    return { text, topY };
  }

  /** Collects every leaf MCID under a struct element's /K -- bare number,
   *  MCR dict's /MCID, or (recursing further) a nested struct element's
   *  own /K. Unlike collectTextFromK (which deliberately skips these,
   *  since it can only resolve ActualText/Alt), this is the "give me every
   *  MCID so I can look each one up in a real pdfjs text/bbox map" half of
   *  resolveRealHeadingInfo above. Depth-limited to avoid stack overflow,
   *  not a discovered data boundary. */
  private collectMcidsUnderNode(doc: PDFDocument, raw: PDFObject | undefined, out: number[], depth: number): void {
    if (depth > 12 || raw === undefined) return;
    if (raw instanceof PDFNumber) {
      out.push(raw.asNumber());
      return;
    }
    if (raw instanceof PDFArray) {
      for (const item of raw.asArray()) this.collectMcidsUnderNode(doc, item, out, depth + 1);
      return;
    }
    if (raw instanceof PDFRef) {
      const obj = doc.context.lookup(raw);
      if (!(obj instanceof PDFDict)) return;
      if (obj.get(PDFName.of('S')) !== undefined) {
        this.collectMcidsUnderNode(doc, obj.get(PDFName.of('K')), out, depth + 1);
      } else {
        const mcidVal = obj.get(PDFName.of('MCID'));
        if (mcidVal instanceof PDFNumber) out.push(mcidVal.asNumber());
      }
    }
  }

  /**
   * True when the document's current outline is the publisher's own, which
   * Ninja leaves as it is (QC Theme C3): an outline Ninja generated carries
   * NINJA_OUTLINE_MARK; an unmarked one is the publisher's when the original
   * upload had an outline (`sourceHadOutline`, from the job's heading plan).
   * Unknown provenance (no plan) counts as the publisher's.
   */
  isPublisherOutline(doc: PDFDocument, sourceHadOutline: boolean | undefined): boolean {
    const outlines = doc.catalog.lookup(PDFName.of('Outlines'));
    if (!(outlines instanceof PDFDict)) return false;
    if (outlines.get(NINJA_OUTLINE_MARK) !== undefined) return false;
    return sourceHadOutline !== false;
  }

  /**
   * QC Theme C3: rebuild an outline Ninja generated from the document's
   * current headings, at the end of a round whose heading fixes changed them,
   * so the bookmarks follow the corrected headings. A publisher's outline,
   * and a document with no outline at all, are left as they are.
   */
  async rebuildGeneratedOutline(
    doc: PDFDocument,
    parsedPdf: ParsedPDF,
    sourceHadOutline: boolean | undefined,
  ): Promise<{ rebuilt: boolean; generated: number; reason?: string }> {
    // The same two checks run in heading-plan-writer's rebuildOutlineFromHeadings
    // before it pays for a save and parse; repeated here so this method is
    // safe on its own.
    if (!(doc.catalog.lookup(PDFName.of('Outlines')) instanceof PDFDict)) return { rebuilt: false, generated: 0, reason: 'no outline' };
    if (this.isPublisherOutline(doc, sourceHadOutline)) return { rebuilt: false, generated: 0, reason: 'publisher outline kept' };
    const { generated } = await this.generateBookmarksFromHeadings(doc, parsedPdf);
    return { rebuilt: generated > 0, generated };
  }

  async generateBookmarksFromHeadings(doc: PDFDocument, parsedPdf: ParsedPDF): Promise<{ generated: number }> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return { generated: 0 };

    const pages = doc.getPages();
    if (pages.length === 0) return { generated: 0 };

    // Build pageRef → index lookup
    const pageRefToIndex = new Map<number, number>();
    pages.forEach((p, idx) => pageRefToIndex.set(p.ref.objectNumber, idx));

    // Resolves custom role-mapped heading tags too -- see buildRoleMap's own
    // doc comment (added for fixHeadingHierarchy/fixMultipleH1's identical
    // real T2.pdf incident). Without this, a document whose FIRST
    // heading is deliberately left under its original role name (e.g.
    // fixMultipleH1 always keeps the first H1 that way) would silently open
    // its generated bookmark outline on the SECOND heading, never the true
    // first one.
    const roleMap = this.buildRoleMap(doc, structRoot);

    // Pass 1 (sync): collect heading NODES in document order --
    // traverseStructTree's own visitor callback is synchronous (used by
    // many other methods in this file), so real text resolution -- which
    // needs an async pdfjs page read -- happens in pass 2 below, after this
    // walk completes, not inside the callback itself.
    const headingNodes: Array<{ node: PDFDict; level: number; pageIndex: number; hasPage: boolean }> = [];

    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const rawTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (!rawTag) return;
      const sTag = this.resolveRoleMapChain(roleMap, rawTag);
      const m = /^H([1-9])$/.exec(sTag);
      if (!m) return;

      const level = parseInt(m[1], 10);
      let pageIndex = 0;
      const pgRaw = node.get(PDFName.of('Pg'));
      if (pgRaw instanceof PDFRef) {
        pageIndex = pageRefToIndex.get(pgRaw.objectNumber) ?? 0;
      }

      headingNodes.push({ node, level, pageIndex, hasPage: pgRaw instanceof PDFRef && pageRefToIndex.has(pgRaw.objectNumber) });
    });

    // Pass 2 (async): resolve each heading's real text -- see
    // resolveRealHeadingInfo's own doc comment for why ActualText/Alt alone
    // (the previous, only, behavior here) fell back to the generic
    // "Section -- p.N" placeholder for essentially every ordinary heading.
    const pageMapsCache = new Map<number, ContentIdMaps>();
    const headings: Array<{
      level: number;
      title: string;
      pageIndex: number;
      fallback: boolean;
    }> = [];
    for (const h of headingNodes) {
      const { text: extracted } = await this.resolveRealHeadingInfo(doc, parsedPdf, h.node, h.pageIndex, pageMapsCache);
      const title = extracted
        ? extracted.slice(0, 200)
        : `Section — p.${h.pageIndex + 1}`;
      headings.push({ level: h.level, title, pageIndex: h.pageIndex, fallback: !extracted });
      // Real incident, 2026-11-29: this method's own 8.09s single-call
      // block on T2 (377pp, 290 headings) -- resolveRealHeadingInfo's
      // pdfjs page read is a microtask-only await on a cache hit, which
      // does NOT give queued I/O a turn; only a real setImmediate does,
      // same idiom as regenerateGenericBookmarkTitles's own Pass 2 loop
      // just above and image-extractor.service.ts:699.
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    if (headings.length === 0) {
      logger.info('[StructureWriter] generateBookmarksFromHeadings: no headings found');
      return { generated: 0 };
    }

    const fallbackCount = headings.filter(h => h.fallback).length;
    if (fallbackCount > 0) {
      logger.info(`[StructureWriter] Bookmark generation: ${fallbackCount}/${headings.length} headings used placeholder titles`);
    }

    // Front matter (QC Theme C3): when the first heading comes after the
    // pages the bookmark validator allows without coverage, one top-level
    // bookmark to page 1 covers them, titled with the document title when
    // it is a real one.
    // Same rule as pdf-bookmark.validator.ts's BOOKMARK-MISSING-FRONT-MATTER:
    // the first bookmarked page (1-based) is past MAX_PAGES_BEFORE_FIRST_BOOKMARK + 1.
    // The lowest page among headings with a real /Pg, not the first heading in
    // tree order (struct trees are not always in page order); no front-matter
    // bookmark when no heading has one.
    const firstHeadingPage = headingNodes.reduce((min, h) => (h.hasPage ? Math.min(min, h.pageIndex + 1) : min), Infinity);
    if (Number.isFinite(firstHeadingPage) && firstHeadingPage > MAX_PAGES_BEFORE_FIRST_BOOKMARK + 1) {
      const docTitle = doc.getTitle()?.trim();
      const title = docTitle && !isFilenameLikeTitle(docTitle) ? Array.from(docTitle).slice(0, 200).join('') : FRONT_MATTER_TITLE;
      const topLevel = headings.reduce((min, h) => Math.min(min, h.level), Infinity);
      headings.unshift({ level: topLevel, title, pageIndex: 0, fallback: false });
    }

    const outlineRef = this.buildOutlineTree(doc, headings, pages);
    if (!outlineRef) return { generated: 0 };
    doc.context.lookup(outlineRef, PDFDict).set(NINJA_OUTLINE_MARK, PDFBool.True);

    doc.catalog.set(PDFName.of('Outlines'), outlineRef);
    doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));

    logger.info(`[StructureWriter] Generated ${headings.length} bookmark(s)`);
    return { generated: headings.length };
  }

  private buildOutlineTree(
    doc: PDFDocument,
    headings: Array<{ level: number; title: string; pageIndex: number; fallback: boolean }>,
    pages: ReturnType<PDFDocument['getPages']>,
  ): PDFRef | null {
    if (headings.length === 0) return null;

    // Create root /Outlines dict
    const rootDict = doc.context.obj({ Type: PDFName.of('Outlines'), Count: 0 }) as PDFDict;
    const rootRef = doc.context.register(rootDict);

    // Stack entry: parent node reference + number of direct children so far
    type StackEntry = { ref: PDFRef; dict: PDFDict; level: number; childCount: number };
    const stack: StackEntry[] = [{ ref: rootRef, dict: rootDict, level: 0, childCount: 0 }];

    for (const h of headings) {
      // Pop until we find a parent with level strictly less than this heading
      while (stack.length > 1 && stack[stack.length - 1].level >= h.level) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];

      // Resolve page ref — fall back to page 0 if out of range
      const pageRef = (pages[h.pageIndex] ?? pages[0]).ref;
      // Dest: [pageRef /XYZ null null null] — go to page, preserve zoom
      const dest = doc.context.obj([pageRef, PDFName.of('XYZ'), null, null, null]);

      // Build item dict (Title as PDFHexString for full Unicode support)
      const itemDict = doc.context.obj({
        Title: PDFHexString.fromText(h.title),
        Dest: dest,
        Parent: parent.ref,
        Count: 0,
      }) as PDFDict;
      const itemRef = doc.context.register(itemDict);

      // Link siblings
      if (parent.childCount > 0 && parent.dict.get(PDFName.of('Last')) instanceof PDFRef) {
        const prevRef = parent.dict.get(PDFName.of('Last')) as PDFRef;
        const prevDict = doc.context.lookup(prevRef) as PDFDict;
        prevDict.set(PDFName.of('Next'), itemRef);
        itemDict.set(PDFName.of('Prev'), prevRef);
      } else {
        parent.dict.set(PDFName.of('First'), itemRef);
      }
      parent.dict.set(PDFName.of('Last'), itemRef);
      parent.childCount++;

      stack.push({ ref: itemRef, dict: itemDict, level: h.level, childCount: 0 });
    }

    // Compute Count values (total visible descendants) via First/Next traversal
    this.updateOutlineCounts(doc, rootRef, rootDict);

    return rootRef;
  }

  private updateOutlineCounts(doc: PDFDocument, ref: PDFRef, dict: PDFDict): number {
    let count = 0;
    let cur: PDFObject | undefined = dict.get(PDFName.of('First'));
    while (cur instanceof PDFRef) {
      const child = doc.context.lookup(cur);
      if (!(child instanceof PDFDict)) break;
      count += 1 + this.updateOutlineCounts(doc, cur, child);
      cur = child.get(PDFName.of('Next'));
    }
    if (count > 0 || ref === doc.context.lookup(doc.context.trailerInfo.Root)) {
      dict.set(PDFName.of('Count'), doc.context.obj(count));
    }
    return count;
  }

  /**
   * Regenerates a bookmark's title from its target heading's REAL text, for
   * any EXISTING bookmark whose current title matches pdf-bookmark.validator
   * .ts's own GENERIC_TITLE_RE (the same regex that validator uses to flag
   * BOOKMARK-GENERIC-TEXT) -- confirmed real via all 67 bookmarks on
   * T1.pdf, every single one literally
   * "Section — p.25" / "Section — p.26" / etc.
   *
   * Unlike generateBookmarksFromHeadings (which builds a BRAND NEW /Outlines
   * tree from scratch), this walks the EXISTING outline tree and only
   * touches a bookmark's /Title -- structure, nesting, and every other
   * bookmark's title are left untouched.
   *
   * Matching algorithm: "nearest preceding heading" in document order,
   * disambiguated by real page position (top-Y) when the bookmark's own
   * destination carries one. For a bookmark targeting page P, where "real-
   * text heading" below counts EVERY heading with resolvable text, even one
   * whose own text happens to be generic-shaped too (real tagged content
   * can genuinely read just "Section 3" -- QC T1: undercounting the page's
   * true heading population by excluding it outright, rather than merely
   * declining to offer ITS text as a replacement, let a lone same-page
   * neighbor look like the page's only heading and get handed to BOTH
   * bookmarks, duplicating it):
   *   - 0 or 1 real-text heading on page P: use the LAST real-text heading
   *     at or before page P in document order THAT ISN'T ITSELF GENERIC-
   *     SHAPED (subsumes the simple "exactly one heading on this page"
   *     case, and additionally recovers a bookmark whose own page has NO
   *     heading of its own -- common for body-content anchors -- by
   *     inheriting the governing heading from an earlier page).
   *   - 2+ real-text headings on page P: only resolved when the bookmark's
   *     own /Dest carries a real /XYZ top (Y-coordinate) -- picks the
   *     heading on that page positioned at-or-above that Y, closest to it,
   *     again never one that's itself generic-shaped. Without a real top
   *     (the common case for a bookmark this service itself generated, via
   *     generateBookmarksFromHeadings's own null-filled /XYZ destination --
   *     see that method's own doc comment), this is a genuine information
   *     limit, not a heuristic gap: there is no way to know which of the
   *     2+ headings the bookmark was meant for, so it's left untouched
   *     rather than guessed.
   * This codebase's established "bail rather than guess" convention (see
   * findPrecedingColor, locateXObjectInvocation, generateBookmarksFromHeadings
   * itself) applies identically here: a bookmark pointed at the wrong
   * section is worse than one left with its current, merely-unhelpful title.
   *
   * Real text comes from resolveRealHeadingInfo (ActualText/Alt, falling
   * back to a real pdfjs MCID->text lookup) -- see its own doc comment for
   * why pdf-lib's ActualText/Alt-only lookup alone resolved zero of 69 real
   * headings on T1.pdf, which is the actual
   * reason this method could never recover any of that file's 67 generic
   * bookmarks before, regardless of how many shared a page.
   */
  async regenerateGenericBookmarkTitles(doc: PDFDocument, parsedPdf: ParsedPDF): Promise<{ updated: number }> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return { updated: 0 };

    const outlinesRaw = doc.catalog.get(PDFName.of('Outlines'));
    const outlines = outlinesRaw instanceof PDFRef ? doc.context.lookup(outlinesRaw) : outlinesRaw;
    if (!(outlines instanceof PDFDict)) return { updated: 0 };

    const pages = doc.getPages();
    const pageRefToIndex = new Map<number, number>();
    pages.forEach((p, idx) => pageRefToIndex.set(p.ref.objectNumber, idx));

    const roleMap = this.buildRoleMap(doc, structRoot);

    // Pass 1 (sync): collect heading nodes in document order -- real text
    // resolution (pass 2) needs an async pdfjs page read, which
    // traverseStructTree's own synchronous visitor can't do inline.
    const headingNodes: Array<{ node: PDFDict; pageIndex: number }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const rawTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (!rawTag) return;
      const sTag = this.resolveRoleMapChain(roleMap, rawTag);
      if (!/^H[1-9]$/.test(sTag)) return;

      const pgRaw = node.get(PDFName.of('Pg'));
      if (!(pgRaw instanceof PDFRef)) return;
      const pageIndex = pageRefToIndex.get(pgRaw.objectNumber);
      if (pageIndex === undefined) return;

      headingNodes.push({ node, pageIndex });
    });

    // Pass 2 (async): resolve real text + top-Y for each heading, in
    // document order -- "nearest preceding" below relies on this array
    // already being in that order, matching generateBookmarksFromHeadings'
    // own collection order.
    const pageMapsCache = new Map<number, ContentIdMaps>();
    const allHeadings: Array<{ pageIndex: number; topY: number | null; text: string; useAsReplacement: boolean }> = [];
    for (const h of headingNodes) {
      const { text, topY } = await this.resolveRealHeadingInfo(doc, parsedPdf, h.node, h.pageIndex, pageMapsCache);
      // Real incident, 2026-11-28: T2 (377 pages) averaged ~8.5s per
      // bookmark-title-regenerate apply call purely from being called once
      // per generic-bookmark ISSUE despite this method already fixing
      // every qualifying bookmark on its first call (see the hoist-to-
      // once-per-round fix in ai-analysis.service.ts). Even hoisted, this
      // loop's own per-heading pdfjs read is still worth yielding between
      // -- a microtask-only await (e.g. one that resolves immediately, as
      // a cache hit above effectively does) does NOT give queued I/O a
      // turn; only a real setImmediate does, same idiom as
      // image-extractor.service.ts:699.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!text) continue;
      // A heading whose own real, legitimately-tagged text is ITSELF
      // generic-shaped (e.g. literally "Section 3") still occupies its own
      // page and position -- STILL counted below so a same-page neighbor's
      // disambiguation sees the true page population, not an undercount
      // (real incident, QC T1: excluding it here entirely made it
      // invisible to findGoverningHeading, which then resolved the page as
      // having only ONE heading -- its own real, same-page NEIGHBOR -- and
      // handed that neighbor's text to BOTH bookmarks, duplicating it).
      // It's simply never offered AS a replacement itself (useAsReplacement
      // below): never worth using one unhelpful title to replace another.
      allHeadings.push({ pageIndex: h.pageIndex, topY, text: text.slice(0, 200), useAsReplacement: !GENERIC_TITLE_RE.test(text.trim()) });
    }

    /** Nearest preceding heading for a bookmark's own (pageIndex, topY)
     *  target -- see this method's own doc comment for the full algorithm. */
    const findGoverningHeading = (targetPageIndex: number, targetTopY: number | null): string | null => {
      const samePage = allHeadings.filter(h => h.pageIndex === targetPageIndex);
      if (samePage.length <= 1) {
        let candidate: typeof allHeadings[number] | null = null;
        for (const h of allHeadings) {
          if (h.pageIndex > targetPageIndex) break; // allHeadings is in document order -- pages are non-decreasing
          if (h.useAsReplacement) candidate = h;
        }
        return candidate?.text ?? null;
      }
      if (targetTopY === null) return null; // ambiguous, no Y to disambiguate -- bail
      let candidate: typeof allHeadings[number] | null = null;
      for (const h of samePage) {
        if (h.useAsReplacement && h.topY !== null && h.topY <= targetTopY && (!candidate || h.topY > candidate.topY!)) {
          candidate = h;
        }
      }
      return candidate?.text ?? null;
    };

    let updated = 0;
    // Yields every item -- individually cheap (dict field reads, no page
    // decode), but part of the same apply call this method's own doc
    // comment flags as worth capping to short uninterrupted stretches.
    const visitOutlineItem = async (itemRef: PDFRef): Promise<void> => {
      const item = doc.context.lookup(itemRef);
      if (!(item instanceof PDFDict)) return;

      const titleRaw = item.get(PDFName.of('Title'));
      const currentTitle =
        titleRaw instanceof PDFHexString || titleRaw instanceof PDFString ? titleRaw.decodeText().trim() : '';

      if (currentTitle && GENERIC_TITLE_RE.test(currentTitle)) {
        const target = this.resolveOutlineItemTarget(doc, item, pageRefToIndex);
        const newTitle = target ? findGoverningHeading(target.pageIndex, target.topY) : null;
        if (newTitle) {
          item.set(PDFName.of('Title'), PDFHexString.fromText(newTitle));
          updated++;
        }
      }
      await new Promise<void>(resolve => setImmediate(resolve));

      const firstChild = item.get(PDFName.of('First'));
      if (firstChild instanceof PDFRef) await visitOutlineItem(firstChild);
      const next = item.get(PDFName.of('Next'));
      if (next instanceof PDFRef) await visitOutlineItem(next);
    };

    const firstTopLevel = outlines.get(PDFName.of('First'));
    if (firstTopLevel instanceof PDFRef) await visitOutlineItem(firstTopLevel);

    logger.info(`[StructureWriter] regenerateGenericBookmarkTitles: ${updated} title(s) regenerated`);
    return { updated };
  }

  /** Resolves an outline item's target page index AND, when the
   *  destination is a real /XYZ with a numeric top, its top-left-origin
   *  Y-coordinate on that page (pageHeight - top, matching every other
   *  bbox convention in this codebase) -- via /Dest (direct array form) or
   *  /A's GoTo /D. Returns null for a named destination (string/name,
   *  requiring a /Names /Dests lookup this method doesn't attempt) or any
   *  other unresolvable shape, rather than guessing. topY is null whenever
   *  the destination type isn't /XYZ or its top is absent/non-numeric
   *  (e.g. the common null-filled form generateBookmarksFromHeadings
   *  itself writes) -- "position unknown", not "top of page". */
  private resolveOutlineItemTarget(doc: PDFDocument, item: PDFDict, pageRefToIndex: Map<number, number>): { pageIndex: number; topY: number | null } | null {
    let destRaw: PDFObject | undefined = item.get(PDFName.of('Dest'));
    if (destRaw === undefined) {
      const actionRaw = item.get(PDFName.of('A'));
      const action = actionRaw instanceof PDFRef ? doc.context.lookup(actionRaw) : actionRaw;
      if (action instanceof PDFDict) destRaw = action.get(PDFName.of('D'));
    }
    const dest = destRaw instanceof PDFRef ? doc.context.lookup(destRaw) : destRaw;
    if (!(dest instanceof PDFArray) || dest.size() === 0) return null;
    const pageRef = dest.get(0);
    if (!(pageRef instanceof PDFRef)) return null;
    const pageIndex = pageRefToIndex.get(pageRef.objectNumber);
    if (pageIndex === undefined) return null;

    // [page /XYZ left top zoom] -- top is index 3. Any other destination
    // type (/Fit, /FitH, etc.) or a non-numeric/absent top leaves topY
    // null rather than guessing a position.
    const typeRaw = dest.size() > 1 ? dest.get(1) : undefined;
    const type = typeRaw && 'toString' in typeRaw ? typeRaw.toString().replace(/^\//, '') : undefined;
    const topRaw = dest.size() > 3 ? dest.get(3) : undefined;
    let topY: number | null = null;
    if (type === 'XYZ' && topRaw instanceof PDFNumber) {
      topY = doc.getPage(pageIndex).getHeight() - topRaw.asNumber();
    }
    return { pageIndex, topY };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 9 — Text Extraction (for titles and extractFirstH1Text)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Extract the text of the first H1 (or H) structure element.
   * Used by pdf-modifier.service.ts for title derivation in deriveAndSetTitle().
   * Returns null if no H1 found or text cannot be extracted.
   */
  extractFirstH1Text(doc: PDFDocument): string | null {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return null;

    let result: string | null = null;
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const tag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (tag !== 'H1' && tag !== 'H') return;

      const text = this.extractTextFromStructElem(doc, node);
      if (text) {
        result = text;
        return true; // Stop traversal
      }
    });

    return result;
  }

  /**
   * Attempt to extract a text string from a structure element.
   * Priority: /ActualText → /Alt → recursive walk of K children.
   * Returns null if no text can be found without parsing content streams.
   */
  private extractTextFromStructElem(doc: PDFDocument, elem: PDFDict): string | null {
    // Direct text attributes on the element
    for (const attrName of ['ActualText', 'Alt']) {
      const raw = elem.get(PDFName.of(attrName));
      if (raw instanceof PDFString) return raw.decodeText();
      if (raw instanceof PDFHexString) return raw.decodeText();
    }

    // Walk K children for text (depth-limited to avoid stack overflow)
    const parts: string[] = [];
    this.collectTextFromK(doc, elem.get(PDFName.of('K')), parts, 0);
    const text = parts.join('').trim();
    return text || null;
  }

  private collectTextFromK(
    doc: PDFDocument,
    raw: PDFObject | undefined,
    parts: string[],
    depth: number,
  ): void {
    if (depth > 12 || !raw) return;

    if (raw instanceof PDFRef) {
      const obj = doc.context.lookup(raw);
      if (!(obj instanceof PDFDict)) return;
      const sTag = obj.get(PDFName.of('S'));
      if (sTag) {
        // Child structure element — check for ActualText/Alt first, then recurse
        for (const attrName of ['ActualText', 'Alt']) {
          const attr = obj.get(PDFName.of(attrName));
          if (attr instanceof PDFString) { parts.push(attr.decodeText()); return; }
          if (attr instanceof PDFHexString) { parts.push(attr.decodeText()); return; }
        }
        this.collectTextFromK(doc, obj.get(PDFName.of('K')), parts, depth + 1);
      }
      // MCR dict (MCID + Pg, no S) — text requires content stream parsing; skip
    } else if (raw instanceof PDFArray) {
      for (const item of raw.asArray()) {
        this.collectTextFromK(doc, item, parts, depth + 1);
      }
    }
    // PDFNumber = inline MCID reference — needs content stream parsing; skip
  }

  /**
   * Matterhorn 01-005 fix — wraps every untagged painted-path region on each
   * issue's page in `/Artifact BMC … EMC` (see pdf-artifact-tagger.ts for
   * the full detection/merging logic and the real-document finding behind
   * it). Purely a marked-content change: never touches path geometry,
   * colors, or any other operator, so it's always a deterministic, no-AI,
   * risk-free apply-to-pdf fix — confirmed live via a rendered pixel diff
   * against a real affected page (zero pixels differ before vs. after).
   */
  fixUntaggedContent(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    return issues.map((issue) => {
      if (!issue.pageNumber) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber' };
      }

      let content: string | null;
      try {
        content = decodePageContent(doc, issue.pageNumber);
      } catch (err) {
        return {
          issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
          error: `Could not decode page ${issue.pageNumber}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!content) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${issue.pageNumber} has no content stream` };
      }

      const { content: fixed, count } = tagUntaggedPaintedPaths(content);
      if (count === 0) {
        return { issueId: issue.id, success: false, before: 'untagged content present', after: 'unknown', error: 'No untagged painted-path regions found on this page (already fixed or moved)' };
      }

      writePageContent(doc, issue.pageNumber, fixed);
      return {
        issueId: issue.id,
        success: true,
        before: `${count} untagged vector-graphics region(s)`,
        after: `${count} region(s) marked as /Artifact`,
      };
    });
  }

  /**
   * Matterhorn 01-004 fix — splits each issue's page's enclosing
   * `/Artifact BMC … EMC` span around any real tagged content found nested
   * inside it (see pdf-artifact-tagger.ts's findTaggedContentInsideArtifact
   * for the full detection logic and the real-document finding behind it).
   * Purely a marked-content boundary change: never touches the real tag's
   * own bytes or any path/text/image operator, so it's always a
   * deterministic, no-AI, risk-free apply-to-pdf fix, same class as
   * fixUntaggedContent above.
   */
  fixTaggedContentInsideArtifact(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    return issues.map((issue) => {
      if (!issue.pageNumber) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber' };
      }

      let content: string | null;
      try {
        content = decodePageContent(doc, issue.pageNumber);
      } catch (err) {
        return {
          issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
          error: `Could not decode page ${issue.pageNumber}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!content) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${issue.pageNumber} has no content stream` };
      }

      const { content: fixed, count } = splitArtifactAroundTaggedContent(content);
      if (count === 0) {
        return { issueId: issue.id, success: false, before: 'tagged content nested inside an Artifact span', after: 'unknown', error: 'No Artifact-nested real content found on this page (already fixed or moved)' };
      }

      writePageContent(doc, issue.pageNumber, fixed);
      return {
        issueId: issue.id,
        success: true,
        before: `${count} real structure element(s) nested inside an /Artifact span`,
        after: `${count} element(s) excised from the Artifact's marked-content range`,
      };
    });
  }

  /**
   * ARTIFACT-SWALLOWS-CONTENT fix: splits each confirmed-boundary oversized
   * Artifact span (see pdf-artifact-tagger.ts's findOversizedArtifactSpans
   * and ai-analysis.service.ts's analyzeArtifactSwallowsContent for the
   * full detection/AI-verification trail) and gives the real content its
   * own fresh /Span struct element, wired into the structure tree at its
   * correct document-flow position.
   *
   * `storedValue` is the AI analysis's own persisted decision -- a
   * JSON-encoded array of the confirmed real-content-opening TEXT, one per
   * oversized span on this page, in document order (not a raw byte
   * offset, which wouldn't survive another fix rewriting this same page's
   * content stream first; not an array index, which wouldn't survive this
   * page's span list re-deriving in a different order after an unrelated
   * edit). Relocated here by an EXACT text match against a fresh
   * re-extraction of this page's own text runs -- if even one span's
   * confirmed text can no longer be found, the whole page's fix is
   * declined rather than guessing which spans still apply.
   *
   * Document-flow insertion mirrors reattachTableRow's own fallback
   * technique one level down: resolves the nearest EXISTING tagged
   * neighbors by CONTENT-STREAM POSITION, not MCID value -- the new
   * span's MCID is freshly allocated and always larger than everything
   * already on the page, so value-based neighbor arithmetic (mcid-1/
   * mcid+1) doesn't apply the way it does for an already-numbered orphan.
   * Resolves each neighbor's own document-flow parent via its /P and
   * requires left/right agreement (or accepts whichever one resolves),
   * same "decline rather than guess" philosophy as every other ambiguity
   * check in this file.
   *
   * All-or-nothing per page: one content-stream rewrite covers every span
   * on this page, so a failure partway through rolls back every struct
   * element created so far (the content-stream rewrite itself is only
   * ever applied after every struct element succeeds, so there's nothing
   * to roll back on that side).
   */
  fixArtifactSwallowsContent(doc: PDFDocument, issue: AuditIssue, storedValue: string | null): FixResult {
    if (!issue.pageNumber) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber' };
    }
    if (!storedValue) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No AI-confirmed boundary data available for this issue' };
    }

    let confirmedSnippets: string[];
    try {
      const parsedValue = JSON.parse(storedValue);
      if (!Array.isArray(parsedValue) || !parsedValue.every((s): s is string => typeof s === 'string')) {
        throw new Error('not a string array');
      }
      confirmedSnippets = parsedValue;
    } catch {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Stored AI value is not a valid JSON string array' };
    }

    const pageNumber = issue.pageNumber;
    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!originalContent) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber} has no content stream` };
    }
    // Writing the page back replaces all of /Contents: a segment that couldn't be decoded would be lost.
    if (pageContentDecodeIncomplete(doc, pageNumber)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber}'s content stream is only partly decodable -- declining rather than dropping the undecoded part` };
    }

    // Page numbers and running heads are never freed (artifact-pagination.ts); a span holding only them is
    // page furniture, dropped here exactly as the analysis dropped it, so the span counts still match.
    const pagination = paginationShowStarts(doc, pageNumber, originalContent);
    const spans = findOversizedArtifactSpans(originalContent, undefined, pageFormPaints(doc, pageNumber), pagePropertyMcids(doc, pageNumber)).filter((s) => !isPaginationOnlySpan(originalContent!, s, pagination));
    if (spans.length === 0) {
      return { issueId: issue.id, success: false, before: 'oversized Artifact span(s) present', after: 'unknown', error: 'No oversized Artifact spans found on this page (already fixed or moved)' };
    }
    // Text inside a nested sequence isn't reached by the splice below, which works at the span's own level.
    if (spans.some((s) => nestedSpanContent(originalContent!, s).text)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'An oversized Artifact span holds text inside a nested marked-content sequence -- needs manual review' };
    }
    if (spans.length !== confirmedSnippets.length) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Page's oversized-Artifact-span count (${spans.length}) no longer matches the analyzed count (${confirmedSnippets.length}) -- declining rather than guessing which spans still apply`,
      };
    }

    const realContentStarts: number[] = [];
    // Where the freed text ends, when pagination follows it inside the span: the Artifact reopens there.
    const freeEnds: Array<number | undefined> = [];
    for (let i = 0; i < spans.length; i++) {
      const runs = extractArtifactTextRuns(originalContent, spans[i].contentStart, spans[i].closeOpStart);
      const match = runs.find((r) => r.text === confirmedSnippets[i]);
      if (!match) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Could not relocate span ${i + 1}'s confirmed real-content text on the current page -- it may have changed since analysis` };
      }
      if (pagination.has(match.start)) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Span ${i + 1}'s confirmed real-content text is a page number or running head -- declining rather than freeing pagination` };
      }
      // Everything from the boundary to the span's end is freed, so pagination after the boundary may only
      // trail the freed text; pagination between freed lines would need a cut this fix does not make.
      const after = [...pagination].filter((s) => s > match.start && s < spans[i].closeOpStart);
      let freeEnd: number | undefined;
      if (after.length > 0) {
        const realEnd = Math.max(...findRealTextSegmentsInSpan(originalContent, spans[i], pagination).filter((s) => s.end > match.start).map((s) => s.end));
        if (!Number.isFinite(realEnd) || after.some((s) => s < realEnd)) {
          return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Span ${i + 1} has a page number or running head between the real lines to free -- declining rather than freeing pagination` };
        }
        freeEnd = realEnd;
      }
      realContentStarts.push(match.start);
      freeEnds.push(freeEnd);
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /StructTreeRoot found' };
    }
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No /ParentTree entry found for page ${pageNumber}` };
    }
    const pageArrRaw = pageArr.asArray();
    const positionedMcids = orderedPageContentMcids(originalContent);

    const resolveEntry = (mcid: number | undefined): PDFRef | null => {
      if (mcid === undefined) return null;
      const entry = pageArrRaw[mcid];
      return entry instanceof PDFRef ? entry : null;
    };
    const resolveParentOf = (entryRef: PDFRef | null): PDFRef | null => {
      if (!entryRef) return null;
      const dict = doc.context.lookup(entryRef, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };

    interface PlannedInsertion {
      mcid: number;
      insertOffset: number;
      flowParent: PDFRef;
      anchorRef: PDFRef;
      anchorBefore: boolean;
    }

    // allocateNextMcidForPage's own doc comment explains why this, not a
    // bare content-stream MCID scan, is the real floor extendParentTree
    // enforces -- can throw if the array and content stream disagree, or
    // if no /ParentTree leaf covers this page yet.
    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    const planned: PlannedInsertion[] = [];
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      const realContentStart = realContentStarts[i];

      const leftCandidate = [...positionedMcids].reverse().find((p) => p.start < realContentStart);
      const rightCandidate = positionedMcids.find((p) => p.start > span.closeOpEnd);
      const leftEntry = resolveEntry(leftCandidate?.mcid);
      const rightEntry = resolveEntry(rightCandidate?.mcid);
      const leftParent = resolveParentOf(leftEntry);
      const rightParent = resolveParentOf(rightEntry);

      if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Span ${i + 1}'s left/right tagged neighbors resolve to different document-flow parents -- ambiguous, declining rather than guessing` };
      }

      let flowParent: PDFRef | null = null;
      let anchorRef: PDFRef | null = null;
      let anchorBefore = false;
      if (rightParent && rightEntry) {
        flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true;
      } else if (leftParent && leftEntry) {
        flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false;
      }

      if (!flowParent || !anchorRef) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Span ${i + 1} has no usable tagged neighbor on this page to anchor its document-flow position to -- declining rather than guessing` };
      }

      planned.push({ mcid: nextMcid, insertOffset: realContentStart, flowParent, anchorRef, anchorBefore });
      nextMcid++;
    }

    // Right to left: each span's unwrap, and the Artifact reopening before any trailing pagination.
    const edits: Array<{ offset: number; apply: (c: string) => string }> = planned.map((p) => ({ offset: p.insertOffset, apply: (c: string) => applyArtifactUnwrap(c, p.insertOffset, p.mcid) }));
    for (const end of freeEnds) {
      if (end !== undefined) edits.push({ offset: end, apply: (c: string) => `${c.slice(0, end)} EMC /Artifact BMC ${c.slice(end)}` });
    }
    let newContent = originalContent;
    for (const e of edits.sort((a, b) => b.offset - a.offset)) newContent = e.apply(newContent);

    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const createdRefs: PDFRef[] = [];
    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    const lastInsertedByAnchor = new Map<number, PDFRef>();

    try {
      for (const p of planned) {
        const spanObj = doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Span'),
          P: p.flowParent,
          Pg: pageRef,
          K: PDFNumber.of(p.mcid),
        });
        const spanRef = doc.context.register(spanObj as PDFDict);
        createdRefs.push(spanRef);

        if (p.anchorBefore) {
          this.insertIntoKidsBefore(doc, p.flowParent, p.anchorRef, spanRef);
        } else {
          const insertAfter = lastInsertedByAnchor.get(p.anchorRef.objectNumber) ?? p.anchorRef;
          this.insertIntoKidsAfter(doc, p.flowParent, insertAfter, spanRef);
          lastInsertedByAnchor.set(p.anchorRef.objectNumber, spanRef);
        }

        const spanDict = doc.context.lookup(spanRef, PDFDict);
        spanDict?.set(PDFName.of('P'), p.flowParent);

        parentTreeEntries.push({ mcid: p.mcid, structElementRef: spanRef });
      }

      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      // Full rollback (same reasoning as buildFigureFromImage's own
      // CodeRabbit/Codex-confirmed fix on PR #555): deleteElement alone
      // would leave this page's newly-spliced BDC/MCID marks sitting in
      // the content stream with no owning struct element if
      // extendParentTree is what throws (writePageContent above already
      // ran by then) -- restore the page's own original bytes too, not
      // just the struct-tree side.
      writePageContent(doc, pageNumber, originalContent);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    return {
      issueId: issue.id,
      success: true,
      before: `${spans.length} oversized /Artifact span(s) swallowing real, never-tagged content`,
      after: `${spans.length} span(s) split; real content given a fresh /Span structure tag, wired into the document flow`,
    };
  }

  /**
   * ARTIFACT-SWALLOWS-CONTENT-COMPLEX fix: the "has path-paint ops too"
   * sibling of fixArtifactSwallowsContent, for oversized Artifact spans
   * that interleave real text WITH decorative drawing (see
   * findRealTextSegmentsInSpan's own doc comment for why this never has to
   * decide whether that drawing is itself decorative or a real
   * chart/diagram -- it only ever acts on text). Finds every real text
   * segment fresh from the CURRENT page content; no AI-confirmed stored
   * value needed, unlike fixArtifactSwallowsContent's heuristic text-
   * baseline-Y boundary guess -- "a text-show op not immediately preceded
   * by another text-show op since the last path-paint op" is a purely
   * structural fact about the content stream, not a judgment call. Splits
   * each segment out into its own fresh /Span, leaving the decorative
   * drawing between them exactly as Artifact as it already was.
   *
   * Confirmed live on T4.pdf: 9 of 16 remaining
   * "complex" oversized-Artifact pages have real swallowed text (two-
   * column glossary tables, section running heads, body paragraphs) mixed
   * with decorative grid lines/shading -- the other 7 are pure decorative
   * graphics with no text inside at all and correctly stay declined by
   * this method returning a no-real-text failure for them.
   *
   * Document-flow insertion mirrors fixArtifactSwallowsContent exactly:
   * resolves each span's own nearest EXISTING tagged neighbors by
   * content-stream position (left of the span's first real segment, right
   * of the span's own close), requires left/right agreement, and chains
   * every segment inside the same span off that one anchor point in order.
   *
   * All-or-nothing per page, same rollback convention as
   * fixArtifactSwallowsContent and buildFigureFromImage before it.
   */
  fixArtifactSwallowsContentComplex(doc: PDFDocument, issue: AuditIssue): FixResult {
    if (!issue.pageNumber) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber' };
    }
    const pageNumber = issue.pageNumber;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!originalContent) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber} has no content stream` };
    }
    // Writing the page back replaces all of /Contents: a segment that couldn't be decoded would be lost.
    if (pageContentDecodeIncomplete(doc, pageNumber)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber}'s content stream is only partly decodable -- declining rather than dropping the undecoded part` };
    }

    const spans = findOversizedArtifactSpans(originalContent, undefined, pageFormPaints(doc, pageNumber), pagePropertyMcids(doc, pageNumber)).filter((s) => s.hasPathOps);
    if (spans.length === 0) {
      return { issueId: issue.id, success: false, before: 'oversized Artifact span(s) present', after: 'unknown', error: 'No complex oversized Artifact spans found on this page (already fixed or moved)' };
    }
    // Text inside a nested sequence isn't reached by the split below, which works at the span's own level.
    if (spans.some((s) => nestedSpanContent(originalContent!, s).text)) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'A complex Artifact span holds text inside a nested marked-content sequence -- needs manual review' };
    }
    // Page numbers and running heads stay inside the Artifact (artifact-pagination.ts).
    const pagination = paginationShowStarts(doc, pageNumber, originalContent);

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /StructTreeRoot found' };
    }
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No /ParentTree entry found for page ${pageNumber}` };
    }
    const pageArrRaw = pageArr.asArray();
    const positionedMcids = orderedPageContentMcids(originalContent);

    const resolveEntry = (mcid: number | undefined): PDFRef | null => {
      if (mcid === undefined) return null;
      const entry = pageArrRaw[mcid];
      return entry instanceof PDFRef ? entry : null;
    };
    const resolveParentOf = (entryRef: PDFRef | null): PDFRef | null => {
      if (!entryRef) return null;
      const dict = doc.context.lookup(entryRef, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };

    interface PlannedSegment {
      mcid: number;
      flowParent: PDFRef;
      anchorRef: PDFRef;
      anchorBefore: boolean;
    }

    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    const allEdits: Array<{ offset: number; text: string }> = [];
    const planned: PlannedSegment[] = [];
    let totalSegments = 0;

    for (const span of spans) {
      const segments = findRealTextSegmentsInSpan(originalContent, span, pagination);
      if (segments.length === 0) continue; // pure decorative span (or only pagination) after all -- leave untouched

      const leftCandidate = [...positionedMcids].reverse().find((p) => p.start < segments[0].start);
      const rightCandidate = positionedMcids.find((p) => p.start > span.closeOpEnd);
      const leftEntry = resolveEntry(leftCandidate?.mcid);
      const rightEntry = resolveEntry(rightCandidate?.mcid);
      const leftParent = resolveParentOf(leftEntry);
      const rightParent = resolveParentOf(rightEntry);

      if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span\'s left/right tagged neighbors resolve to different document-flow parents -- ambiguous, declining rather than guessing' };
      }

      let flowParent: PDFRef | null = null;
      let anchorRef: PDFRef | null = null;
      let anchorBefore = false;
      if (rightParent && rightEntry) {
        flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true;
      } else if (leftParent && leftEntry) {
        flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false;
      }

      if (!flowParent || !anchorRef) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span has no usable tagged neighbor on this page to anchor its document-flow position to -- declining rather than guessing' };
      }

      const { edits, mcids } = buildArtifactSplitEdits(segments, span.closeOpStart, nextMcid);
      allEdits.push(...edits);
      for (const mcid of mcids) {
        planned.push({ mcid, flowParent, anchorRef, anchorBefore });
      }
      nextMcid += segments.length;
      totalSegments += segments.length;
    }

    if (totalSegments === 0) {
      return { issueId: issue.id, success: false, before: 'oversized Artifact span(s) present', after: 'unknown', error: 'No real text found inside this page\'s complex Artifact span(s) -- purely decorative, nothing to free' };
    }

    allEdits.sort((a, b) => b.offset - a.offset);
    let newContent = originalContent;
    for (const e of allEdits) {
      newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.offset);
    }

    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const createdRefs: PDFRef[] = [];
    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    const lastInsertedByAnchor = new Map<number, PDFRef>();

    try {
      for (const p of planned) {
        const spanObj = doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Span'),
          P: p.flowParent,
          Pg: pageRef,
          K: PDFNumber.of(p.mcid),
        });
        const spanRef = doc.context.register(spanObj as PDFDict);
        createdRefs.push(spanRef);

        if (p.anchorBefore) {
          this.insertIntoKidsBefore(doc, p.flowParent, p.anchorRef, spanRef);
        } else {
          const insertAfter = lastInsertedByAnchor.get(p.anchorRef.objectNumber) ?? p.anchorRef;
          this.insertIntoKidsAfter(doc, p.flowParent, insertAfter, spanRef);
          lastInsertedByAnchor.set(p.anchorRef.objectNumber, spanRef);
        }

        const spanDict = doc.context.lookup(spanRef, PDFDict);
        spanDict?.set(PDFName.of('P'), p.flowParent);

        parentTreeEntries.push({ mcid: p.mcid, structElementRef: spanRef });
      }

      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      // Same full-rollback reasoning as fixArtifactSwallowsContent above.
      writePageContent(doc, pageNumber, originalContent);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    return {
      issueId: issue.id,
      success: true,
      before: `${spans.length} complex oversized /Artifact span(s) swallowing real content alongside decorative drawing`,
      after: `${totalSegments} real text segment(s) split out into their own /Span structure tag(s); the decorative drawing stays Artifact-wrapped`,
    };
  }

  /**
   * ARTIFACT-SWALLOWS-CONTENT-COMPLEX Tier 2 fix: retags the confirmed-
   * meaningful-diagram complex span(s) ai-analysis.service.ts's
   * analyzeComplexArtifactAsFigure identified (one AI vision call per
   * span, surfaced for review rather than silently auto-applied -- see
   * that method's own doc comment) as real `/Figure` struct elements. No
   * `/Alt` set -- same deliberate hand-off to the existing alt-text
   * pipeline's next pass as retagPlacedPdfAsFigure above, for the same
   * reason: this fixer only ever decides "is this reachable from the
   * structure tree at all", never "what should its alt text say".
   *
   * Re-derives spans fresh from the CURRENT page bytes (never trusts the
   * issue's own analysis-time snapshot) and matches against `issue.value`
   * (a JSON array of each confirmed span's own normalized content
   * signature) by exact signature, not raw byte offset -- robust to
   * another fix having shifted this page's byte offsets first, same
   * "re-confirm fresh" discipline as every other value-based fixer here.
   *
   * A span whose art lies at least half inside one image placement of an
   * existing tagged Figure (a piece of a drawing over that drawing's own
   * image) joins that Figure -- its new MCID is appended to the Figure's /K,
   * as fixHiddenDrawingAsFigure does for its 'figure' host -- rather than
   * becoming a second Figure beside it. Each placement is measured on its
   * own rectangle (a gap between two images of one Figure is not image). It
   * stays a Figure of its own when the overlap is ambiguous (a quarter or
   * more of it also over another placement), and when the host declines it
   * (hostDeclinesFragmentJoin: decorative by the image extractor's reading,
   * an empty /Alt, or any /ActualText); the fragment then gets its own
   * Figure and its own alt review. A host with an /Alt has it moved to
   * NINJA_ALT_BEFORE_JOIN, so the enlarged Figure goes back to alt review,
   * and every host is marked NINJA_FRAGMENT_JOINED, so that review drafts
   * from a render of the whole Figure, never from its image alone.
   *
   * Otherwise, document-flow anchoring mirrors fixArtifactSwallowsContentComplex
   * exactly: resolves each span's own nearest EXISTING tagged neighbors by
   * content-stream position (using the span's own tagNameStart as the left
   * boundary, same convention retagPlacedPdfAsFigure's own tagStart-based
   * left-candidate search uses), requires left/right agreement, and
   * chains every span on the page off their own anchor point in order.
   *
   * All-or-nothing per page, same rollback convention as every other
   * content-stream-plus-struct-tree fix in this file.
   */
  fixComplexArtifactAsFigure(doc: PDFDocument, issue: AuditIssue, storedValue: string | null): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    let confirmedSignatures: string[];
    try {
      const parsed: unknown = JSON.parse(storedValue ?? '');
      if (!Array.isArray(parsed) || parsed.some((s) => typeof s !== 'string')) throw new Error('not a string array');
      confirmedSignatures = parsed as string[];
    } catch {
      return fail('Issue has no valid confirmed-span value -- cannot determine which span(s) to retag');
    }
    if (confirmedSignatures.length === 0) return fail('Issue carries an empty confirmed-span list');

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);
    if (pageContentDecodeIncomplete(doc, pageNumber)) return fail(`Page ${pageNumber}'s content stream is only partly decodable -- declining rather than dropping the undecoded part`);

    const signatureSet = new Set(confirmedSignatures);
    const targetSpans = findOversizedArtifactSpans(originalContent, undefined, pageFormPaints(doc, pageNumber), pagePropertyMcids(doc, pageNumber))
      .filter((s) => s.hasPathOps)
      .filter((s) => signatureSet.has(originalContent!.slice(s.contentStart, s.closeOpStart).replace(/\s+/g, ' ').trim()));
    if (targetSpans.length === 0) {
      return fail('No complex oversized Artifact span on this page still matches the confirmed signature(s) -- already fixed, or the page changed since the AI assessment');
    }
    // An Artifact nested inside would stay Artifact under the new Figure opener.
    if (targetSpans.some((s) => nestedSpanContent(originalContent!, s).artifact)) {
      return fail('A confirmed span holds a nested /Artifact sequence -- needs manual review');
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return fail('No /StructTreeRoot found');
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return fail(`No /ParentTree entry found for page ${pageNumber}`);
    const pageArrRaw = pageArr.asArray();
    const positionedMcids = orderedPageContentMcids(originalContent);

    const resolveEntry = (mcid: number | undefined): PDFRef | null => {
      if (mcid === undefined) return null;
      const entry = pageArrRaw[mcid];
      return entry instanceof PDFRef ? entry : null;
    };
    const resolveParentOf = (entryRef: PDFRef | null): PDFRef | null => {
      if (!entryRef) return null;
      const dict = doc.context.lookup(entryRef, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };

    interface PlannedFigure {
      mcid: number;
      flowParent: PDFRef;
      anchorRef: PDFRef;
      anchorBefore: boolean;
    }

    // The page's tagged image Figures by the boxes of their images, for a span whose art lies mostly inside one (it
    // joins that Figure). Unread page: no host, every span becomes its own Figure as before.
    type Box4 = [number, number, number, number];
    const boxArea = (b: Box4): number => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
    const boxOverlap = (a: Box4, b: Box4): number => boxArea([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
    const boxGrow = (a: Box4 | null, b: Box4): Box4 => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [b[0], b[1], b[2], b[3]]);
    const sameRef = (a: PDFRef, b: PDFRef): boolean => a.objectNumber === b.objectNumber && a.generationNumber === b.generationNumber;
    const pathPage = readPathOnlyPage(doc, pageNumber);
    // One entry per image placement, never their enclosing box.
    const placements: Array<{ ref: PDFRef; box: Box4 }> = [];
    if (pathPage) {
      for (const it of pathPage.items) {
        const picture = it.kind === 'image' || (it.kind === 'form' && !it.pathsOnly);
        if (!picture || it.mcid === null || it.artifact || !it.box || pathPage.roleOf(it.mcid) !== 'Figure') continue;
        const ref = resolveEntry(it.mcid);
        if (ref) placements.push({ ref, box: boxGrow(null, it.box as Box4) });
      }
    }
    /** A fragment joins a placement holding at least this share of its art... */
    const JOIN_MIN_SHARE = 0.5;
    /** ...unless another placement holds this share or more too. */
    const JOIN_AMBIGUOUS_SHARE = 0.25;
    const unjoinableHost = (ref: PDFRef): boolean => {
      const d = doc.context.lookup(ref);
      return !(d instanceof PDFDict) || hostDeclinesFragmentJoin(d);
    };
    const hostFigureOf = (span: (typeof targetSpans)[number]): PDFRef | null => {
      if (!pathPage) return null;
      let art: Box4 | null = null;
      for (const it of pathPage.items) {
        if (it.at >= span.contentStart && it.at < span.closeOpStart && it.box && it.kind !== 'text') art = boxGrow(art, it.box as Box4);
      }
      if (!art || boxArea(art) <= 0) return null;
      const artBox = art;
      const shares = placements.map((f) => ({ ref: f.ref, share: boxOverlap(artBox, f.box) / boxArea(artBox) })).sort((a, b) => b.share - a.share);
      const [best, next] = shares;
      if (!best || best.share < JOIN_MIN_SHARE) return null;
      if (next && next.share >= JOIN_AMBIGUOUS_SHARE) return null; // split between placements: ambiguous
      return unjoinableHost(best.ref) ? null : best.ref;
    };
    const joins: Array<{ mcid: number; hostRef: PDFRef }> = [];

    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    const allEdits: Array<{ offset: number; deleteThrough: number; text: string }> = [];
    const planned: PlannedFigure[] = [];

    for (const span of targetSpans) {
      const hostRef = hostFigureOf(span);
      if (hostRef) {
        joins.push({ mcid: nextMcid, hostRef });
        allEdits.push(buildComplexArtifactFigureRetagEdit(span, nextMcid));
        nextMcid++;
        continue;
      }
      const leftCandidate = [...positionedMcids].reverse().find((p) => p.start < span.tagNameStart);
      const rightCandidate = positionedMcids.find((p) => p.start > span.closeOpEnd);
      const leftEntry = resolveEntry(leftCandidate?.mcid);
      const rightEntry = resolveEntry(rightCandidate?.mcid);
      const leftParent = resolveParentOf(leftEntry);
      const rightParent = resolveParentOf(rightEntry);

      if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) {
        return fail('Span\'s left/right tagged neighbors resolve to different document-flow parents -- ambiguous, declining rather than guessing');
      }

      let flowParent: PDFRef | null = null;
      let anchorRef: PDFRef | null = null;
      let anchorBefore = false;
      if (rightParent && rightEntry) {
        flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true;
      } else if (leftParent && leftEntry) {
        flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false;
      }

      if (!flowParent || !anchorRef) {
        return fail('Span has no usable tagged neighbor on this page to anchor its document-flow position to -- declining rather than guessing');
      }

      const mcid = nextMcid;
      allEdits.push(buildComplexArtifactFigureRetagEdit(span, mcid));
      planned.push({ mcid, flowParent, anchorRef, anchorBefore });
      nextMcid++;
    }

    allEdits.sort((a, b) => b.offset - a.offset);
    let newContent = originalContent;
    for (const e of allEdits) {
      newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.deleteThrough);
    }

    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const createdRefs: PDFRef[] = [];
    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    const lastInsertedByAnchor = new Map<number, PDFRef>();
    // Host Figures' /K before the joins, for the rollback (an indirect /K array is changed in place, so its items too).
    const hostSnapshots = new Map<PDFDict, { K: PDFObject | undefined; alt: PDFObject | undefined; prior: PDFObject | undefined; joined: PDFObject | undefined; indirect: { arr: PDFArray; items: PDFObject[] } | null }>();

    try {
      for (const j of joins) {
        const host = doc.context.lookup(j.hostRef, PDFDict);
        const raw = host.get(PDFName.of('K'));
        const resolved = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
        const arr = resolved instanceof PDFArray ? resolved : null;
        if (!hostSnapshots.has(host)) {
          hostSnapshots.set(host, {
            K: raw instanceof PDFArray ? doc.context.obj(raw.asArray()) : raw,
            alt: host.get(PDFName.of('Alt')),
            prior: host.get(NINJA_ALT_BEFORE_JOIN),
            joined: host.get(NINJA_FRAGMENT_JOINED),
            indirect: raw instanceof PDFRef && arr ? { arr, items: [...arr.asArray()] } : null,
          });
          // Drafting describes a render of the whole Figure from now on, not its image alone.
          host.set(NINJA_FRAGMENT_JOINED, PDFBool.True);
          // The Figure now holds more than its alternate described: back to alt review, the old text kept aside.
          const alt = host.get(PDFName.of('Alt'));
          if (alt !== undefined) {
            host.set(NINJA_ALT_BEFORE_JOIN, alt);
            host.delete(PDFName.of('Alt'));
          }
        }
        // A bare MCID takes the Figure's /Pg: when that isn't this page (or is missing), qualify it with an MCR.
        const pg = host.get(PDFName.of('Pg'));
        const bare = pg instanceof PDFRef && sameRef(pg, pageRef);
        const add = bare ? PDFNumber.of(j.mcid) : doc.context.obj({ Type: PDFName.of('MCR'), Pg: pageRef, MCID: j.mcid });
        if (arr && raw instanceof PDFRef) arr.push(add);
        else host.set(PDFName.of('K'), doc.context.obj([...(arr ? arr.asArray() : raw !== undefined ? [raw] : []), add]));
        parentTreeEntries.push({ mcid: j.mcid, structElementRef: j.hostRef });
      }
      for (const p of planned) {
        const figureObj = doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Figure'),
          P: p.flowParent,
          Pg: pageRef,
          K: PDFNumber.of(p.mcid),
        });
        const figureRef = doc.context.register(figureObj as PDFDict);
        createdRefs.push(figureRef);

        if (p.anchorBefore) {
          this.insertIntoKidsBefore(doc, p.flowParent, p.anchorRef, figureRef);
        } else {
          const insertAfter = lastInsertedByAnchor.get(p.anchorRef.objectNumber) ?? p.anchorRef;
          this.insertIntoKidsAfter(doc, p.flowParent, insertAfter, figureRef);
          lastInsertedByAnchor.set(p.anchorRef.objectNumber, figureRef);
        }

        parentTreeEntries.push({ mcid: p.mcid, structElementRef: figureRef });
      }

      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      // Same full-rollback reasoning as fixArtifactSwallowsContentComplex above.
      writePageContent(doc, pageNumber, originalContent);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      for (const [host, snap] of hostSnapshots) {
        if (snap.indirect) {
          while (snap.indirect.arr.size() > 0) snap.indirect.arr.remove(snap.indirect.arr.size() - 1);
          for (const x of snap.indirect.items) snap.indirect.arr.push(x);
        } else if (snap.K === undefined) host.delete(PDFName.of('K'));
        else host.set(PDFName.of('K'), snap.K);
        if (snap.alt === undefined) host.delete(PDFName.of('Alt')); else host.set(PDFName.of('Alt'), snap.alt);
        if (snap.prior === undefined) host.delete(NINJA_ALT_BEFORE_JOIN); else host.set(NINJA_ALT_BEFORE_JOIN, snap.prior);
        if (snap.joined === undefined) host.delete(NINJA_FRAGMENT_JOINED); else host.set(NINJA_FRAGMENT_JOINED, snap.joined);
      }
      return fail(err instanceof Error ? err.message : String(err));
    }

    return {
      issueId: issue.id,
      success: true,
      before: `${targetSpans.length} complex oversized /Artifact span(s) confirmed (by AI vision) to be meaningful diagram(s)`,
      after: `${[planned.length > 0 ? `Retagged as ${planned.length} real /Figure struct element(s)` : '', joins.length > 0 ? `${joins.length} span(s) joined the image Figure each lies in (its alt text goes back to review)` : ''].filter(Boolean).join('; ')}, reachable via /ParentTree -- no /Alt set yet, picked up by the existing alt-text pipeline on the next pass`,
    };
  }

  /**
   * hidden-drawing-figure-fix (ARTIFACT-HIDES-DRAWING, hidden-drawing.ts): wraps a drawing whose art is /Artifact and
   * its tagged labels into one Figure. `storedValue` is the vision-confirmed drawings' keys (box, paint count); the
   * page's drawings are re-derived from its current bytes and re-matched by key, never trusted from analysis time.
   *
   * Per drawing, each Artifact span holding its art (each paints nothing but that art) has its opener replaced by
   * `/Figure <</MCID n>> BDC` (buildComplexArtifactFigureRetagEdit), a new MCID per span. Then, by the drawing's host:
   * - 'figure' / 'labels-figure': the new MCIDs join that existing Figure (the one the art lies in, or the text-only
   *   Figure that holds its labels).
   * - 'labels-text': a new Figure, placed where the first label element was, takes the new MCIDs and every label
   *   element's MCIDs (in content order); each label element is removed and its ParentTree slots point at the Figure.
   *   A label element holding anything but this page's MCIDs (a link's OBJR, a child element) declines the drawing.
   * The labels' own content openers are left as they are: the structure element owns the role, and a label whose
   * opener says /Figure while its element was P (retagTextOnlyFigures moves MCRs in the tree only, never the stream)
   * ends up under a Figure again, matching. No /Alt is set; the alt-text pipeline describes the Figure on its next
   * pass, as for fixComplexArtifactAsFigure.
   *
   * All-or-nothing per page, with the same rollback as the other content-plus-tree fixes here.
   */
  fixHiddenDrawingAsFigure(doc: PDFDocument, issue: AuditIssue, storedValue: string | null): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });
    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    let keys: HiddenDrawingKey[];
    try {
      const parsed: unknown = JSON.parse(storedValue ?? '');
      if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('empty');
      keys = parsed as HiddenDrawingKey[];
    } catch {
      return fail('Issue has no valid confirmed-drawing value -- cannot determine which drawing(s) to wrap');
    }

    const originalContent = decodePageContent(doc, pageNumber);
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);
    if (pageContentDecodeIncomplete(doc, pageNumber)) return fail(`Page ${pageNumber}'s content stream is only partly decodable -- declining rather than dropping the undecoded part`);
    const page = readPathOnlyPage(doc, pageNumber);
    if (!page) return fail(`Page ${pageNumber} could not be read`);
    const found = findHiddenDrawings(doc, pageNumber, page);
    const drawings = keys.map((k) => matchHiddenDrawing(found, k));
    if (drawings.some((d) => !d)) {
      return fail('A confirmed drawing no longer matches this page -- already fixed, or the page changed since the AI assessment');
    }

    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return fail(`No /ParentTree entry found for page ${pageNumber}`);
    const refAt = (mcid: number): PDFRef | null => {
      const e = mcid >= 0 && mcid < pageArr.size() ? pageArr.get(mcid) : undefined;
      return e instanceof PDFRef ? e : null;
    };
    const firstAt = (mcid: number): number => page.items.find((it) => it.mcid === mcid)?.at ?? Number.MAX_SAFE_INTEGER;
    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const onPage = (pg: PDFObject | undefined): boolean => pg instanceof PDFRef && pg.objectNumber === pageRef.objectNumber && pg.generationNumber === pageRef.generationNumber;
    const resolveK = (dict: PDFDict): { raw: PDFObject | undefined; arr: PDFArray | null } => {
      const raw = dict.get(PDFName.of('K'));
      const res = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
      return { raw, arr: res instanceof PDFArray ? res : null };
    };

    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    // Plan every edit before touching anything.
    const edits: Array<{ offset: number; deleteThrough: number; text: string }> = [];
    interface Plan { art: Array<{ mcid: number; at: number }>; host: NonNullable<(typeof drawings)[number]>['host']; hostRef: PDFRef | null; labelRefs: PDFRef[] }
    const plans: Plan[] = [];
    for (const d of drawings as NonNullable<(typeof drawings)[number]>[]) {
      const art = d.spans.map((s) => ({ mcid: nextMcid++, at: s.tagNameStart }));
      d.spans.forEach((s, i) => edits.push(buildComplexArtifactFigureRetagEdit(s, art[i].mcid)));
      if (d.host.kind === 'labels-text') {
        const labelRefs: PDFRef[] = [];
        for (const el of d.host.elements) {
          const mcid = d.host.mcids.find((m) => page.elementOf(m) === el);
          const ref = mcid !== undefined ? refAt(mcid) : null;
          if (!ref) return fail('A label element has no ParentTree entry -- declining rather than guessing');
          const k = el.get(PDFName.of('K'));
          const kids = k instanceof PDFArray ? k.asArray() : k !== undefined ? [k] : [];
          // Every child must be marked content on THIS page: a bare MCID takes the element's /Pg, an MCR its own /Pg
          // or else the element's. The whole element is removed, so a child elsewhere would be orphaned.
          const elOnPage = onPage(el.get(PDFName.of('Pg')));
          const onlyMcids = kids.every((x) => {
            const v = x instanceof PDFRef ? doc.context.lookup(x) : x;
            if (v instanceof PDFNumber) return elOnPage;
            if (!(v instanceof PDFDict) || v.get(PDFName.of('MCID')) === undefined || v.get(PDFName.of('Stm')) !== undefined) return false;
            const pg = v.get(PDFName.of('Pg'));
            return pg === undefined ? elOnPage : onPage(pg);
          });
          if (!onlyMcids || !(el.get(PDFName.of('P')) instanceof PDFRef)) return fail('A label element holds more than this page\'s marked content -- declining rather than guessing');
          // The element is removed and its content moved under a new Figure: replacement text on it, or on any
          // ancestor (which would then stand in for the Figure, or be left with nothing), declines it.
          const replaces = (d: PDFDict): boolean => ['ActualText', 'Alt', 'E'].some((key) => d.get(PDFName.of(key)) !== undefined);
          let anc: PDFDict | undefined = el;
          for (let depth = 0; anc && depth < 64; depth++) {
            if (replaces(anc)) return fail('A label element, or one of its ancestors, carries replacement text (/ActualText, /Alt or /E) -- declining rather than changing what it replaces');
            const up: PDFObject | undefined = anc.get(PDFName.of('P'));
            const next: PDFObject | undefined = up instanceof PDFRef ? doc.context.lookup(up) : undefined;
            anc = next instanceof PDFDict && next.get(PDFName.of('Type'))?.toString() !== '/StructTreeRoot' ? next : undefined;
          }
          // Every MCID it owns must be one this fix moves; one with no geometry (an empty sequence, say) would be left
          // pointing at the removed element.
          const owned = kids.map((x) => {
            const v = x instanceof PDFRef ? doc.context.lookup(x) : x;
            const m = v instanceof PDFDict ? v.get(PDFName.of('MCID')) : v;
            return m instanceof PDFNumber ? m.asNumber() : NaN;
          });
          if (owned.some((m) => !d.host.mcids.includes(m))) {
            return fail('A label element owns marked content this fix did not place -- declining rather than orphaning it');
          }
          labelRefs.push(ref);
        }
        // Two drawings sharing a label are one drawing: merge into the plan that already holds it.
        const key = (r: PDFRef): string => `${r.objectNumber} ${r.generationNumber}`;
        const shared = plans.find((p) => !p.hostRef && p.labelRefs.some((r) => labelRefs.some((x) => key(x) === key(r))));
        if (shared && shared.host.kind === 'labels-text' && d.host.kind === 'labels-text') {
          shared.art.push(...art);
          for (const r of labelRefs) if (!shared.labelRefs.some((x) => key(x) === key(r))) shared.labelRefs.push(r);
          shared.host = { ...shared.host, elements: [...new Set([...shared.host.elements, ...d.host.elements])], mcids: [...new Set([...shared.host.mcids, ...d.host.mcids])].sort((a, b) => a - b) };
        } else {
          plans.push({ art, host: d.host, hostRef: null, labelRefs });
        }
      } else {
        const hostRef = refAt(d.host.mcids[0]);
        if (!hostRef) return fail('The drawing\'s Figure has no ParentTree entry -- declining rather than guessing');
        plans.push({ art, host: d.host, hostRef, labelRefs: [] });
      }
    }

    // Snapshot what the tree changes touch, for the rollback.
    // An indirect /K array is changed in place, so its items are copied too.
    const touched = new Map<PDFDict, { K: PDFObject | undefined; P: PDFObject | undefined; indirect: { arr: PDFArray; items: PDFObject[] } | null }>();
    const snap = (dict: PDFDict | undefined): void => {
      if (!dict || touched.has(dict)) return;
      const { raw, arr } = resolveK(dict);
      touched.set(dict, {
        K: raw instanceof PDFArray ? doc.context.obj(raw.asArray()) : raw,
        P: dict.get(PDFName.of('P')),
        indirect: raw instanceof PDFRef && arr ? { arr, items: [...arr.asArray()] } : null,
      });
    };
    // Detach `ref` from its parent's /K, direct or indirect (removeFromKids handles direct arrays only).
    const detach = (ref: PDFRef): void => {
      const el = doc.context.lookup(ref, PDFDict);
      const parentRef = el.get(PDFName.of('P'));
      if (parentRef instanceof PDFRef) {
        const parent = doc.context.lookup(parentRef, PDFDict);
        const { raw, arr } = resolveK(parent);
        const same = (x: PDFObject): boolean => x instanceof PDFRef && x.objectNumber === ref.objectNumber;
        if (arr) {
          for (let i = arr.size() - 1; i >= 0; i--) if (same(arr.get(i))) arr.remove(i);
        } else if (raw && same(raw)) {
          parent.delete(PDFName.of('K'));
        }
      }
      el.delete(PDFName.of('K'));
      el.delete(PDFName.of('P'));
    };
    const oldSlots = new Map<number, PDFObject | undefined>();
    const createdRefs: PDFRef[] = [];

    edits.sort((a, b) => b.offset - a.offset);
    let newContent = originalContent;
    for (const e of edits) newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.deleteThrough);

    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    try {
      for (const p of plans) {
        if (p.hostRef) {
          const host = doc.context.lookup(p.hostRef, PDFDict);
          snap(host);
          // A bare MCID takes the Figure's /Pg: when that isn't this page (or is missing), qualify it with an MCR.
          const bare = onPage(host.get(PDFName.of('Pg')));
          const add = p.art.map((a) => (bare ? PDFNumber.of(a.mcid) : doc.context.obj({ Type: PDFName.of('MCR'), Pg: pageRef, MCID: a.mcid })));
          const { raw, arr } = resolveK(host);
          if (arr && raw instanceof PDFRef) for (const x of add) arr.push(x);
          else host.set(PDFName.of('K'), doc.context.obj([...(arr ? arr.asArray() : raw !== undefined ? [raw] : []), ...add]));
          for (const a of p.art) parentTreeEntries.push({ mcid: a.mcid, structElementRef: p.hostRef });
          continue;
        }
        if (p.host.kind !== 'labels-text') continue;
        const labelHost = p.host;
        const firstOf = (r: PDFRef): number => Math.min(...labelHost.mcids.filter((m) => refAt(m) === r).map(firstAt));
        p.labelRefs.sort((a, b) => firstOf(a) - firstOf(b));
        const first = doc.context.lookup(p.labelRefs[0], PDFDict);
        const flowParent = first.get(PDFName.of('P')) as PDFRef;
        const labelMcids = p.host.mcids;
        const ordered = [...p.art, ...labelMcids.map((m) => ({ mcid: m, at: firstAt(m) }))].sort((a, b) => a.at - b.at);
        const figureRef = doc.context.register(doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Figure'),
          P: flowParent,
          Pg: pageRef,
          K: ordered.map((o) => PDFNumber.of(o.mcid)),
        }) as PDFDict);
        createdRefs.push(figureRef);
        snap(doc.context.lookup(flowParent, PDFDict));
        this.insertIntoKidsBefore(doc, flowParent, p.labelRefs[0], figureRef);
        for (const ref of p.labelRefs) {
          const el = doc.context.lookup(ref, PDFDict);
          snap(el);
          const parent = el.get(PDFName.of('P'));
          if (parent instanceof PDFRef) snap(doc.context.lookup(parent, PDFDict));
          detach(ref);
        }
        for (const m of labelMcids) {
          oldSlots.set(m, pageArr.get(m));
          pageArr.set(m, figureRef);
        }
        for (const a of p.art) parentTreeEntries.push({ mcid: a.mcid, structElementRef: figureRef });
      }
      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      writePageContent(doc, pageNumber, originalContent);
      for (const [dict, v] of touched) {
        if (v.K === undefined) dict.delete(PDFName.of('K')); else dict.set(PDFName.of('K'), v.K);
        if (v.P === undefined) dict.delete(PDFName.of('P')); else dict.set(PDFName.of('P'), v.P);
        if (v.indirect) {
          while (v.indirect.arr.size() > 0) v.indirect.arr.remove(0);
          for (const x of v.indirect.items) v.indirect.arr.push(x);
        }
      }
      for (const [m, v] of oldSlots) if (v !== undefined) pageArr.set(m, v);
      for (const ref of createdRefs) { const d = doc.context.lookup(ref, PDFDict); d.delete(PDFName.of('K')); d.delete(PDFName.of('P')); }
      return fail(err instanceof Error ? err.message : String(err));
    }

    const kinds = [...new Set(plans.map((p) => p.host.kind))].join(', ');
    return {
      issueId: issue.id,
      success: true,
      before: `${plans.length} drawing(s) marked /Artifact beside tagged labels or inside a Figure (${kinds})`,
      after: `Wrapped with their labels into ${plans.length} /Figure struct element(s) -- no /Alt set yet, picked up by the existing alt-text pipeline on the next pass`,
    };
  }

  /**
   * ARTIFACT-HIDES-ACTUALTEXT-SIBLING fix: retags each real-content letter
   * InDesign's own export mis-marked as /Artifact -- confirmed real on
   * T1 (991 occurrences, 156 pages; see
   * findArtifactWrappedActualTextSiblings's own doc comment for the full
   * defect and its discriminating signal). Pure content-stream
   * reclassification: /Span <</ActualText>> is marked-content-level-only
   * accessibility text (confirmed real: this document's own correctly-
   * tagged sibling letters carry no /MCID at all alongside their own
   * /ActualText), so unlike every other fixer in this file, this one
   * never touches the structure tree, /ParentTree, or any struct element
   * -- the entire fix is replacing each candidate's own opening
   * "/Artifact <props>BDC"/"/Artifact BMC" with
   * "/Span <</ActualText (resolved text)>> BDC", letter for letter,
   * matching exactly how the document's own correctly-tagged siblings are
   * already written.
   *
   * Resolves each candidate's real text via the SAME font-aware
   * /ToUnicode-CMap reader this file already built for the LINK-MISSING-
   * ANNOTATION ligature decoder (buildGlyphTextResolver) -- confirmed
   * real and necessary, not hypothetical: a direct check against this
   * exact document found /ToUnicode already resolves every checked case
   * correctly. The decorative/swash glyph substitution InDesign applied
   * never actually lost the real character; it just wasn't exported with
   * an ActualText fallback the way the OTHER letters in the same word
   * were.
   *
   * Deliberately does NOT fall back to a byte's own raw Latin-1
   * interpretation on a /ToUnicode miss, unlike decodeTextShowOperands's
   * own established convention elsewhere in this codebase -- that
   * convention assumes ordinary text, where a byte code usually already
   * roughly IS its ASCII character and a CMap miss is the rare exception
   * (a ligature). Every candidate this method sees, by construction, uses
   * a decorative/swash glyph substitution -- its raw byte code has no
   * reason to resemble the real letter at all, so a miss here means
   * genuinely declining, not guessing, is the only safe choice.
   *
   * All-or-nothing per page: every candidate is resolved BEFORE any
   * content-stream mutation, so a single unresolvable byte declines the
   * whole page's fix with nothing to actually roll back -- the page is
   * simply never touched.
   */
  fixArtifactActualTextSibling(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);

    const candidates = findArtifactWrappedActualTextSiblings(originalContent);
    if (candidates.length === 0) {
      return fail('No Artifact-wrapped letter beside an already-tagged ActualText sibling found on this page -- already fixed, or the page changed since the audit that found it');
    }

    const resolveGlyphText = this.buildGlyphTextResolver(doc, pageNumber);

    const resolved: Array<{ tagStart: number; tagEnd: number; text: string }> = [];
    for (const c of candidates) {
      if (!c.fontResourceName) {
        return fail(`Could not determine the active font for an Artifact-wrapped letter at byte offset ${c.tagStart} -- declining rather than guessing`);
      }
      let text = '';
      for (let i = 0; i < c.rawBytes.length; i++) {
        const byteCode = c.rawBytes.charCodeAt(i);
        let glyph = resolveGlyphText(c.fontResourceName, byteCode);
        // A /ToUnicode miss on a byte whose font CONFIRMS one of the three
        // standard base encodings (WinAnsi/Standard/MacRoman) as its own
        // declared /Encoding isn't actually ambiguous for that byte's
        // code-point identity -- the substituted glyph may be decorative,
        // but the character a screen reader should announce is still
        // whatever that CONFIRMED encoding defines for the code (real,
        // recurring pattern: byte 149/0x95 = U+2022 BULLET under
        // WinAnsiEncoding, confirmed on two different fonts in
        // X6.pdf, 2026-11-10 -- but the SAME
        // byte means 'i-dieresis' under MacRomanEncoding and is unassigned
        // under StandardEncoding, per font-encodings.ts's own tables, so
        // this reads the font's OWN declared encoding rather than assuming
        // WinAnsi universally). Gated on an EXPLICIT /Encoding declaration
        // (fontBaseEncodingName below), never a missing/implicit one -- a
        // symbolic font, or a nonsymbolic one relying on its own built-in
        // encoding with no /Encoding entry at all, stays a genuine decline.
        if (glyph === null) {
          const table = baseEncodingTable(this.fontBaseEncodingName(doc, pageNumber, c.fontResourceName));
          const cp = table?.[byteCode];
          if (cp) glyph = String.fromCodePoint(cp);
        }
        if (glyph === null) {
          return fail(`Font ${c.fontResourceName}'s own /ToUnicode CMap has no entry for byte ${byteCode} at offset ${c.tagStart} -- declining rather than guessing the real letter`);
        }
        text += glyph;
      }
      resolved.push({ tagStart: c.tagStart, tagEnd: c.contentStart, text });
    }

    let newContent = originalContent;
    for (const r of [...resolved].sort((a, b) => b.tagStart - a.tagStart)) {
      const replacement = `/Span <</ActualText ${this.actualTextLiteral(r.text)}>> BDC `;
      newContent = newContent.slice(0, r.tagStart) + replacement + newContent.slice(r.tagEnd);
    }
    writePageContent(doc, pageNumber, newContent);

    return {
      issueId: issue.id,
      success: true,
      before: `${resolved.length} letter(s) on this page hidden as /Artifact beside already-tagged siblings`,
      after: `Retagged ${resolved.length} letter(s) as /Span <</ActualText>> (${resolved.map((r) => r.text).join('')})`,
    };
  }

  /**
   * HYPHENATED-LINE-BREAK fix: a word split by ordinary line-wrap
   * hyphenation ("exam-" / "ple") is announced by a screen reader, and
   * reported by an ActualText-aware PDF/UA validator, as two separate
   * fragments -- "exam dash" then "ple" -- even though both fragments
   * already carry their own real /MCID and are already correctly
   * reachable via /ParentTree (ordinary body text, not the Artifact/
   * missing-MCID defects the two fixers above target). This is the
   * "Hyphenated Words Not Merged Correctly" defect S4 QC flagged
   * (text-extractor.service.ts's joinLinesDehyphenated already fixes the
   * SAME defect for this tool's own internal alt-text/heading-
   * classification text, per that function's own doc comment -- this is
   * the "separate, larger follow-up" it defers: making the PDF's OWN
   * content read correctly to assistive technology, not just our own
   * internal reasoning).
   *
   * IMPORTANT, DELIBERATE SCOPE LIMIT: this overrides /ActualText only --
   * the replacement-text mechanism PDF32000 section 14.9.4 defines for
   * exactly this purpose, the same category this file already uses
   * successfully in fixArtifactActualTextSibling/fixActualTextMissingMcid
   * above. It does NOT rewrite the page's own text-show (Tj/TJ) operators,
   * so it fixes how a screen reader announces the word and how an
   * ActualText-aware validator reports it, but it does NOT fix plain copy/
   * paste or raw text search/extraction (Ctrl+F, pdftotext-style tools) --
   * those read the content stream's raw glyph-to-Unicode text directly and
   * never consult /ActualText at all. True content-stream-level
   * dehyphenation (merging the glyphs themselves into one searchable run)
   * would need to reflow glyph positioning/kerning across what are
   * currently two separate text-positioning contexts -- a substantially
   * larger, higher-risk undertaking that stays out of scope here, the same
   * "separate, larger follow-up" this fix's own sibling comment defers.
   * S4's own observation cites "readability, searchability, and screen
   * reader interpretation" -- this fix addresses only the last of those
   * three.
   *
   * Pairs exactly two ADJACENT top-level spans (no other span in between,
   * same adjacency rigor as findArtifactWrappedActualTextSiblings above):
   * the first ends in a word-final hyphen (the hyphen is the span's own
   * last decoded character), the second starts with a lowercase letter --
   * same heuristic, and the SAME documented "wellknown"-style compound-
   * word trade-off, as joinLinesDehyphenated. Declines (does not guess) a
   * real hyphenated compound that happens to break at a line end; no
   * dictionary lookup is available to disambiguate.
   *
   * Requires BOTH spans to already have a real /MCID and no existing
   * /ActualText of their own -- same "decline rather than guess" posture
   * as every other fixer in this file. Same-page only: a hyphenation that
   * crosses a page boundary (the last word of one page continuing as the
   * first word of the next) is deliberately NOT attempted here --
   * confirming the two fragments are really the same reading-order flow
   * across two separate pages' own content streams is a materially
   * different, riskier check than same-page adjacency, and is left for a
   * future pass.
   *
   * Decodes each candidate span's raw bytes using the ordinary-text
   * convention (falls back to the byte's own Latin-1 code point on a
   * /ToUnicode miss), NOT fixArtifactActualTextSibling's stricter decline-
   * on-miss -- that fixer's decorative/swash-glyph target has no reason to
   * resemble its real letter on a miss, but this fix's target is ordinary
   * body text, where a miss is the rare exception, same distinction that
   * fixer's own doc comment already draws.
   *
   * The first span's /ActualText becomes the corrected, merged word; the
   * second span's /ActualText is set to the empty string to suppress its
   * own fragment from being separately announced/extracted a second time
   * -- an empty /ActualText is a standard, legal way to mark marked
   * content as contributing no accessible text, the same mechanism
   * authoring tools already use for decorative repeated text.
   */
  fixHyphenatedLineBreak(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    const found = this.findHyphenatedLineBreaksOnPage(doc, pageNumber);
    if (found === null) return fail(`Page ${pageNumber} has no content stream`);
    if (found.pairs.length === 0) {
      return fail('No adjacent, already-tagged word-final-hyphen / lowercase-continuation span pair found on this page -- already fixed, or the page changed since the audit that found it');
    }

    // Only the first remaining pair -- one issue, one fix, same one-to-one
    // convention as every other fixer here. findHyphenatedLineBreaksOnPage
    // re-scans fresh each call, and a fixed span no longer qualifies as a
    // candidate (isCandidate excludes hasActualText), so calling this once
    // per HYPHENATED-LINE-BREAK issue the validator emitted for this page
    // naturally converges on all of them without needing to target a
    // specific pair by index.
    const { first, second, mergedWord } = found.pairs[0];
    const edits: Array<{ offset: number; text: string }> = [
      { offset: second.dictOpenEnd as number, text: `/ActualText ${this.actualTextLiteral('')} ` },
      { offset: first.dictOpenEnd as number, text: `/ActualText ${this.actualTextLiteral(mergedWord)} ` },
    ];
    edits.sort((e1, e2) => e2.offset - e1.offset);
    let newContent = found.content;
    for (const e of edits) {
      newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.offset);
    }
    writePageContent(doc, pageNumber, newContent);

    return {
      issueId: issue.id,
      success: true,
      before: 'Word split across a line-wrap hyphen, announced/extracted by AT as two separate fragments',
      after: `Merged via /ActualText override into "${mergedWord}" (first span), with the second span's own ActualText suppressed`,
    };
  }

  /**
   * Read-only detection half of HYPHENATED-LINE-BREAK, shared by
   * pdf-hyphenated-line-break.validator.ts (which calls this once per page
   * to report one issue per pair found) and fixHyphenatedLineBreak above
   * (which calls this fresh on every apply and only ever acts on the first
   * remaining pair). See fixHyphenatedLineBreak's own doc comment for the
   * full scope/heuristic/trade-offs -- this is pure extraction of its
   * detection logic, no behavior change.
   *
   * Pairs are matched greedily, left to right, non-overlapping: once spans
   * i/i+1 match, scanning resumes at i+2, so a run of three+ consecutive
   * hyphenated fragments (rare, but not impossible) is still reported and
   * fixed as however many adjacent pairs it actually decomposes into,
   * rather than double-counting a span in two different pairs.
   *
   * Returns null when the page has no content stream at all (distinct from
   * finding zero pairs, which is the ordinary "nothing left to fix" case).
   */
  findHyphenatedLineBreaksOnPage(
    doc: PDFDocument,
    pageNumber: number
  ): { content: string; pairs: Array<{ first: TopLevelMarkedContentSpan; second: TopLevelMarkedContentSpan; mergedWord: string }> } | null {
    let content: string | null;
    try {
      content = decodePageContent(doc, pageNumber);
    } catch {
      return null;
    }
    if (!content) return null;

    const spans = collectTopLevelMarkedContentSpans(content);
    const resolveGlyphText = this.buildGlyphTextResolver(doc, pageNumber);

    const decodeSpan = (s: TopLevelMarkedContentSpan): string => {
      let text = '';
      for (let i = 0; i < s.rawBytes.length; i++) {
        const byteCode = s.rawBytes.charCodeAt(i);
        let glyph = s.fontResourceName ? resolveGlyphText(s.fontResourceName, byteCode) : null;
        if (glyph === null && s.fontResourceName) {
          const table = baseEncodingTable(this.fontBaseEncodingName(doc, pageNumber, s.fontResourceName));
          const cp = table?.[byteCode];
          if (cp) glyph = String.fromCodePoint(cp);
        }
        // Ordinary-text convention (see fixHyphenatedLineBreak's own doc
        // comment): fall back to the byte's own Latin-1 code point rather
        // than decline the whole span over one unresolved byte.
        text += glyph ?? String.fromCharCode(byteCode);
      }
      return text;
    };

    // A Link span is never part of a pair: a link's text wrapped after a
    // hyphen (a web address or DOI split over two lines, each line its own
    // Link span) keeps the hyphen -- it is part of the address, and merging
    // the halves would drop it from what a screen reader announces.
    const isCandidate = (s: TopLevelMarkedContentSpan): boolean =>
      s.hasMcid && !s.hasActualText && !s.sawOwnET && s.dictOpenEnd !== null && s.rawBytes.length > 0 && s.tagName.replace(/^\//, '') !== 'Link';

    const pairs: Array<{ first: TopLevelMarkedContentSpan; second: TopLevelMarkedContentSpan; mergedWord: string }> = [];
    for (let i = 0; i < spans.length - 1; i++) {
      const a = spans[i];
      const b = spans[i + 1];
      if (!isCandidate(a) || !isCandidate(b)) continue;
      const aText = decodeSpan(a);
      const bText = decodeSpan(b);
      if (!/[a-z]-$/.test(aText) || !/^[a-z]/.test(bText)) continue;
      pairs.push({ first: a, second: b, mergedWord: aText.slice(0, -1) + bText });
      i++; // skip b -- do not let it also start a new pair as a "first" span
    }

    return { content, pairs };
  }

  /** [ref, P(ref), P(P(ref)), ...], stopping at maxDepth entries or wherever the /P chain ends -- see findSharedAncestorAnchor's own doc comment for why this exists. */
  private buildAncestorChain(doc: PDFDocument, ref: PDFRef, maxDepth: number): PDFRef[] {
    const chain: PDFRef[] = [ref];
    let cur: PDFRef = ref;
    for (let i = 0; i < maxDepth; i++) {
      const dict = doc.context.lookup(cur, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      if (!(p instanceof PDFRef)) break;
      chain.push(p);
      cur = p;
    }
    return chain;
  }

  /**
   * Finds the nearest shared ancestor of two struct-tree leaves and returns
   * where a new sibling struct element should be anchored between them --
   * generalizes the "same immediate parent" check fixActualTextMissingMcid
   * used to require before anchoring to a resolved neighbor.
   *
   * Real incident (X5.pdf, confirmed live 2026-11-21): all 121
   * ACTUALTEXT-MISSING-MCID declines on this document were the exact same
   * shape -- a run's left and right tagged neighbors were sibling /LI
   * elements under the SAME /L, not unrelated content. The original check
   * only compared leftEntry's and rightEntry's OWN immediate /P, so it
   * declined every one of these as "ambiguous" even though walking up one
   * more level finds a real, single, unambiguous shared ancestor -- not a
   * guess, just one level deeper than the original check looked.
   *
   * Walks both sides' /P chains (bounded by maxDepth) and returns the pair
   * of nodes -- one from each side -- with the smallest combined distance
   * from their respective leaves whose own immediate parents are the SAME
   * object; that shared parent becomes flowParent, and the right-side node
   * of the pair becomes anchorRef (anchorBefore: true), mirroring the
   * original depth-0 convention of preferring the right neighbor. Depth 0
   * (leftEntry's and rightEntry's own immediate parents already matching)
   * is naturally the first case this checks, so this subsumes the original
   * logic exactly rather than replacing it with different behavior.
   *
   * Returns null if no shared ancestor exists within maxDepth -- preserves
   * the original conservative decline for genuinely disconnected content
   * (e.g. two different, unrelated top-level sections) rather than
   * anchoring under something as unspecific as the Document root.
   */
  private findSharedAncestorAnchor(
    doc: PDFDocument,
    leftEntry: PDFRef,
    rightEntry: PDFRef,
    maxDepth = 6
  ): { flowParent: PDFRef; anchorRef: PDFRef; anchorBefore: boolean } | null {
    const leftChain = this.buildAncestorChain(doc, leftEntry, maxDepth);
    const rightChain = this.buildAncestorChain(doc, rightEntry, maxDepth);

    let best: { i: number; j: number } | null = null;
    for (let i = 0; i < leftChain.length - 1; i++) {
      for (let j = 0; j < rightChain.length - 1; j++) {
        if (leftChain[i + 1].objectNumber === rightChain[j + 1].objectNumber) {
          if (!best || i + j < best.i + best.j) best = { i, j };
        }
      }
    }
    if (!best) return null;
    return { flowParent: rightChain[best.j + 1], anchorRef: rightChain[best.j], anchorBefore: true };
  }

  /**
   * ACTUALTEXT-MISSING-MCID fix: the real fix findArtifactActualTextSibling
   * above turned out NOT to be -- confirmed live after that fix shipped
   * (PR #780) and was deployed, a fresh PAC run on the remediated output
   * still reported "Text object not tagged" on the exact same running-
   * header text, because `/Span <</ActualText>>` with no real `/MCID` is
   * just as invisible to PDF/UA conformance checking as `/Artifact` is --
   * see findArtifactWrappedActualTextSiblings's own CORRECTION doc
   * comment for the full story. This gives genuine struct-tree
   * reachability to every ActualText-no-MCID run findActualTextRunsMissingMcid
   * finds -- BOTH the letters the earlier fix retagged AND the siblings
   * that were already `/Span <</ActualText>>` before this session ever
   * started, since both now look identical: real ActualText content,
   * no MCID.
   *
   * One real struct element PER RUN (per word-fragment-sequence), not one
   * per letter -- PDF32000 allows a struct element's /K to be an array of
   * several bare MCIDs on the SAME page, exactly how a normal multi-run
   * paragraph is already tagged elsewhere in this same document, so this
   * matches the document's own convention rather than fragmenting one
   * semantic word into N separate struct elements in the tree.
   *
   * Document-flow anchoring mirrors fixArtifactSwallowsContentComplex
   * exactly: resolves each run's own nearest EXISTING tagged neighbors by
   * content-stream position, requires left/right agreement, anchors the
   * new struct element as a sibling via insertIntoKidsBefore/After.
   * Confirmed live on T1's own page 12: no
   * tagged content precedes the running header at all (it's the first
   * thing on the page), so every run anchors via its right-hand neighbor
   * (the page's first real body paragraph) -- the left-candidate branch
   * exists for whichever page shape needs it instead.
   *
   * All-or-nothing per page, same rollback convention as
   * fixArtifactSwallowsContentComplex and buildFigureFromImage before it.
   */
  fixActualTextMissingMcid(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);

    const runs = findActualTextRunsMissingMcid(originalContent);
    if (runs.length === 0) {
      return fail('No ActualText-tagged content missing a real /MCID found on this page -- already fixed, or the page changed since the audit that found it');
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return fail('No /StructTreeRoot found');
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return fail(`No /ParentTree entry found for page ${pageNumber}`);
    const pageArrRaw = pageArr.asArray();
    const positionedMcids = orderedPageContentMcids(originalContent);

    const resolveEntry = (mcid: number | undefined): PDFRef | null => {
      if (mcid === undefined) return null;
      const entry = pageArrRaw[mcid];
      return entry instanceof PDFRef ? entry : null;
    };
    const resolveParentOf = (entryRef: PDFRef | null): PDFRef | null => {
      if (!entryRef) return null;
      const dict = doc.context.lookup(entryRef, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };

    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    interface PlannedRun {
      mcids: number[];
      flowParent: PDFRef;
      anchorRef: PDFRef;
      anchorBefore: boolean;
    }

    const allEdits: Array<{ offset: number; text: string }> = [];
    const planned: PlannedRun[] = [];

    for (const run of [...runs].sort((a, b) => a.runStart - b.runStart)) {
      const leftCandidate = [...positionedMcids].reverse().find((p) => p.start < run.runStart);
      const rightCandidate = positionedMcids.find((p) => p.start > run.runEnd);
      const leftEntry = resolveEntry(leftCandidate?.mcid);
      const rightEntry = resolveEntry(rightCandidate?.mcid);

      let flowParent: PDFRef | null = null;
      let anchorRef: PDFRef | null = null;
      let anchorBefore = false;
      if (leftEntry && rightEntry) {
        const shared = this.findSharedAncestorAnchor(doc, leftEntry, rightEntry);
        if (!shared) {
          return fail('Run\'s left/right tagged neighbors resolve to different document-flow parents with no shared ancestor nearby -- ambiguous, declining rather than guessing');
        }
        flowParent = shared.flowParent; anchorRef = shared.anchorRef; anchorBefore = shared.anchorBefore;
      } else if (rightEntry) {
        const rightParent = resolveParentOf(rightEntry);
        if (rightParent) { flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true; }
      } else if (leftEntry) {
        const leftParent = resolveParentOf(leftEntry);
        if (leftParent) { flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false; }
      }

      if (!flowParent || !anchorRef) {
        return fail('Run has no usable tagged neighbor on this page to anchor its document-flow position to -- declining rather than guessing');
      }

      const mcids: number[] = [];
      for (const insertAt of run.mcidInsertPoints) {
        allEdits.push({ offset: insertAt, text: `/MCID ${nextMcid} ` });
        mcids.push(nextMcid);
        nextMcid++;
      }
      planned.push({ mcids, flowParent, anchorRef, anchorBefore });
    }

    allEdits.sort((a, b) => b.offset - a.offset);
    let newContent = originalContent;
    for (const e of allEdits) {
      newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.offset);
    }

    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const createdRefs: PDFRef[] = [];
    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    const lastInsertedByAnchor = new Map<number, PDFRef>();

    try {
      for (const p of planned) {
        const spanObj = doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Span'),
          P: p.flowParent,
          Pg: pageRef,
          K: doc.context.obj(p.mcids.map((m) => PDFNumber.of(m))),
        });
        const spanRef = doc.context.register(spanObj as PDFDict);
        createdRefs.push(spanRef);

        if (p.anchorBefore) {
          this.insertIntoKidsBefore(doc, p.flowParent, p.anchorRef, spanRef);
        } else {
          const insertAfter = lastInsertedByAnchor.get(p.anchorRef.objectNumber) ?? p.anchorRef;
          this.insertIntoKidsAfter(doc, p.flowParent, insertAfter, spanRef);
          lastInsertedByAnchor.set(p.anchorRef.objectNumber, spanRef);
        }

        for (const mcid of p.mcids) {
          parentTreeEntries.push({ mcid, structElementRef: spanRef });
        }
      }

      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      // Same full-rollback reasoning as fixArtifactSwallowsContentComplex above.
      writePageContent(doc, pageNumber, originalContent);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return fail(err instanceof Error ? err.message : String(err));
    }

    const totalFragments = planned.reduce((sum, p) => sum + p.mcids.length, 0);
    return {
      issueId: issue.id,
      success: true,
      before: `${totalFragments} ActualText-tagged fragment(s) in ${planned.length} run(s) on this page with no real /MCID -- invisible to the structure tree`,
      after: `Gave ${totalFragments} fragment(s) a real /MCID, reachable via /ParentTree from ${planned.length} new /Span struct element(s)`,
    };
  }

  /**
   * Attempts to break a genuine left/right-parent tie for one /PlacedPDF
   * span using real on-page geometry, instead of declining outright --
   * the one-line gap this method closes is explicitly flagged in
   * retagPlacedPdfAsFigure's own decline message ("ambiguous, declining
   * rather than guessing"): content-stream TAG ORDER alone can't tell
   * which side is really nearer when both neighbors genuinely resolve to
   * different flow parents (e.g. a real /Sect boundary).
   *
   * The span itself is, by definition, not yet wrapped in its own MCID
   * (that's the whole reason it needs retagging) -- locateByteRangeBoundingBox
   * exists for exactly this (see its own doc comment), keyed by the span's
   * CONTENT byte range (contentStart..closeOpStart — between the BDC and
   * EMC, excluding those operators themselves), not its outer tag range.
   * The two candidates DO already have real MCIDs, so their own boxes come
   * from the existing, already-proven locateMcidBoundingBoxes.
   *
   * Returns null (preserving today's conservative decline) whenever either
   * box can't be located at all, or the two candidate distances aren't
   * clearly decisive -- deliberately asymmetric margins (a relative AND an
   * absolute floor) so a near-tie still declines rather than flipping on
   * measurement noise. NOT yet validated against a real ambiguous
   * /PlacedPDF case: the 5 known live failures on T4 all have this
   * decline for a reason unrelated to a close geometric call (no sample
   * with genuinely close-but-decisive on-page distances has been available
   * to calibrate the margin below against) -- this is a reasoned starting
   * point, not an empirically-tuned one. Revisit the margin once a real
   * document exercises this path.
   */
  private disambiguatePlacedPdfSpanByGeometry(
    doc: PDFDocument,
    pageNumber: number,
    content: string,
    spanContentRange: { start: number; end: number },
    leftMcid: number,
    rightMcid: number,
  ): 'left' | 'right' | null {
    try {
      const resolveFormXObject = buildFormXObjectResolver(doc, pageNumber);
      const spanBox = locateByteRangeBoundingBox(content, spanContentRange, { resolveFormXObject });
      if (!spanBox) return null;

      const neighborBoxes = locateMcidBoundingBoxes(content, new Set([leftMcid, rightMcid]), {
        allowSinglePointBoxes: true,
        resolveFormXObject,
      });
      const leftBox = neighborBoxes.get(leftMcid);
      const rightBox = neighborBoxes.get(rightMcid);
      if (!leftBox || !rightBox) return null;

      const center = (b: DeviceBoundingBox): { x: number; y: number } => ({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });
      const dist = (p: { x: number; y: number }, q: { x: number; y: number }): number => Math.hypot(p.x - q.x, p.y - q.y);
      const spanCenter = center(spanBox);
      const leftDist = dist(spanCenter, center(leftBox));
      const rightDist = dist(spanCenter, center(rightBox));

      const closer: 'left' | 'right' = leftDist <= rightDist ? 'left' : 'right';
      const closerDist = Math.min(leftDist, rightDist);
      const fartherDist = Math.max(leftDist, rightDist);
      // Decisive only when the closer side is BOTH meaningfully nearer in
      // absolute terms (>=10pt -- well above typical single-line-height
      // measurement noise) AND meaningfully nearer in relative terms
      // (<=70% of the farther distance) -- requiring both, not either,
      // keeps a case where the two are merely a few points apart (likely
      // noise, not a real positional preference) from flipping a decline
      // into a guess.
      const decisive = (fartherDist - closerDist) >= 10 && closerDist <= fartherDist * 0.7;
      return decisive ? closer : null;
    } catch {
      return null;
    }
  }

  /**
   * PLACEDPDF-NOT-TAGGED fix: retags every top-level `/PlacedPDF <properties>
   * BDC … EMC` span (see pdf-artifact-tagger.ts's findPlacedPdfSpans for the
   * full forensic trail — Adobe InDesign's own non-standard tag for placed
   * vector art, whose own properties reference resolves to `<< /Metadata
   * ... >>`, never an `/MCID`, so this content has never been reachable from
   * the structure tree at all despite looking tagged) as a fresh `/Figure`
   * with a real MCID, wired into the document flow. Deterministic — no AI
   * judgment needed, since this never decides decorative-vs-informative on
   * its own: every retagged region becomes a real, structure-tree-reachable
   * Figure with NO /Alt set, which the existing alt-text validator/writer
   * pipeline (PdfFigureStructTreeValidator, buildFigureFromImage and
   * friends) already picks up as an ordinary missing-alt-text issue on the
   * next audit pass — the same honest, already-proven hand-off this
   * codebase uses whenever a Figure can't get its alt text resolved in the
   * same step it's created (confirmed live: "buildFigureFromImage: 1/1
   * image(s) could not get a Figure built -- setAltText will fail honestly
   * for these" is already a normal, non-crashing outcome this pipeline
   * handles every day). A block is not marked Artifact on a guess: some of
   * this content (labeled anatomy diagrams, step-by-step instructional
   * figures) is genuinely informative, and silently excluding real content
   * from the accessible tree is worse than leaving it for the alt-text
   * pipeline to judge. The one exception is a block the path-only classifier
   * (path-only-figure-classifier.ts) calls decorative: paths only (no text,
   * image or inline image of its own), every cluster of them a rule, banner,
   * frame around an image, backdrop behind prose or icon beside a heading,
   * and none of the real-drawing signals (labels on it, more than 40 paths in
   * a cluster that is not a frame or backdrop, a caption near it, several
   * boxed texts). That block becomes `/Artifact BMC` with no structure
   * element and no neighbor anchor, and is counted by kind in
   * FixResult.pathOnlyArtifacts.
   *
   * Document-flow insertion mirrors fixArtifactSwallowsContentComplex
   * exactly: resolves each span's own nearest EXISTING tagged neighbors by
   * content-stream position, requires left/right agreement, and chains
   * every span on the same page off their own anchor point in order.
   *
   * All-or-nothing per page, same rollback convention as every other
   * content-stream-plus-struct-tree fix in this file.
   *
   * A block whose contents already include MCID-tagged content is left
   * unchanged (the audit doesn't report it; this is the safety net if it is
   * reached anyway): its new Figure MCID would enclose those sequences, so
   * that content would belong to two structure elements. The page is
   * declined when every block on it is such a block; otherwise the result
   * records how many were left.
   */
  retagPlacedPdfAsFigure(doc: PDFDocument, issue: AuditIssue): FixResult {
    if (!issue.pageNumber) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber' };
    }
    const pageNumber = issue.pageNumber;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!originalContent) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${pageNumber} has no content stream` };
    }

    const spans = findPlacedPdfSpans(originalContent);
    if (spans.length === 0) {
      return { issueId: issue.id, success: false, before: '/PlacedPDF span(s) present', after: 'unknown', error: 'No top-level /PlacedPDF spans found on this page (already fixed or moved)' };
    }

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /StructTreeRoot found' };
    }
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No /ParentTree entry found for page ${pageNumber}` };
    }
    const pageArrRaw = pageArr.asArray();
    const positionedMcids = orderedPageContentMcids(originalContent);

    const resolveEntry = (mcid: number | undefined): PDFRef | null => {
      if (mcid === undefined) return null;
      const entry = pageArrRaw[mcid];
      return entry instanceof PDFRef ? entry : null;
    };
    const resolveParentOf = (entryRef: PDFRef | null): PDFRef | null => {
      if (!entryRef) return null;
      const dict = doc.context.lookup(entryRef, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };

    interface PlannedFigure {
      mcid: number;
      flowParent: PDFRef;
      anchorRef: PDFRef;
      anchorBefore: boolean;
    }

    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    const allEdits: Array<{ offset: number; deleteThrough: number; text: string }> = [];
    const planned: PlannedFigure[] = [];
    // Named-form sequences (`/Tag /Name BDC`) get their MCID from the page's
    // /Properties. If that can't be read, a tagged block would look
    // untagged, so decline rather than risk nesting its content.
    let pageProps: Map<string, number | null>;
    try {
      pageProps = pagePropertyMcids(doc, pageNumber);
    } catch (err) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unchanged',
        error: `Could not read page ${pageNumber}'s /Properties (${err instanceof Error ? err.message : String(err)}) -- ` +
          'declining: a /PlacedPDF block tagged through named property lists would look untagged',
      };
    }
    let leftTagged = 0;
    let taggedInside = 0;
    const pathPage = readPathOnlyPage(doc, pageNumber);
    const artifacted: PathOnlyFigureKind[] = [];

    for (const span of spans) {
      const held = placedPdfSpanContent(originalContent, span, name => pageProps.get(name) ?? null);
      if (held.taggedSequences > 0) {
        leftTagged++;
        taggedInside += held.taggedSequences;
        continue;
      }
      // Decorative path-only art (see the doc comment): an Artifact, needing no structure element or anchor.
      const verdict = pathPage
        ? classifyPathOnlyContentRange(doc, pageNumber, { start: span.contentStart, end: span.closeOpStart }, { page: pathPage, skipArtifacts: true })
        : null;
      if (verdict?.decorative) {
        allEdits.push(buildPlacedPdfArtifactEdit(span));
        artifacted.push(verdict.kind);
        continue;
      }
      const leftCandidate = [...positionedMcids].reverse().find((p) => p.start < span.tagStart);
      const rightCandidate = positionedMcids.find((p) => p.start > span.closeOpEnd);
      const leftEntry = resolveEntry(leftCandidate?.mcid);
      const rightEntry = resolveEntry(rightCandidate?.mcid);
      const leftParent = resolveParentOf(leftEntry);
      const rightParent = resolveParentOf(rightEntry);

      let geometryPick: 'left' | 'right' | null = null;
      if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) {
        geometryPick = this.disambiguatePlacedPdfSpanByGeometry(
          doc, pageNumber, originalContent,
          { start: span.contentStart, end: span.closeOpStart },
          leftCandidate!.mcid, rightCandidate!.mcid,
        );
        if (!geometryPick) {
          return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span\'s left/right tagged neighbors resolve to different document-flow parents -- ambiguous, declining rather than guessing' };
        }
      }

      let flowParent: PDFRef | null = null;
      let anchorRef: PDFRef | null = null;
      let anchorBefore = false;
      if (geometryPick === 'left') {
        flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false;
      } else if (geometryPick === 'right') {
        flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true;
      } else if (rightParent && rightEntry) {
        flowParent = rightParent; anchorRef = rightEntry; anchorBefore = true;
      } else if (leftParent && leftEntry) {
        flowParent = leftParent; anchorRef = leftEntry; anchorBefore = false;
      }

      if (!flowParent || !anchorRef) {
        return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Span has no usable tagged neighbor on this page to anchor its document-flow position to -- declining rather than guessing' };
      }

      const mcid = nextMcid;
      allEdits.push(buildPlacedPdfRetagEdit(span, mcid));
      planned.push({ mcid, flowParent, anchorRef, anchorBefore });
      nextMcid++;
    }

    if (planned.length === 0 && artifacted.length === 0) {
      return {
        issueId: issue.id,
        success: false,
        before: `${spans.length} /PlacedPDF span(s), all already containing MCID-tagged content`,
        after: 'unchanged',
        error: `Every /PlacedPDF block on this page already contains MCID-tagged content (${taggedInside} sequence(s)) -- ` +
          'declining: a Figure MCID around them would give that content two owners (nested MCIDs)',
      };
    }

    allEdits.sort((a, b) => b.offset - a.offset);
    let newContent = originalContent;
    for (const e of allEdits) {
      newContent = newContent.slice(0, e.offset) + e.text + newContent.slice(e.deleteThrough);
    }

    const pageRef = doc.getPages()[pageNumber - 1].ref;
    const createdRefs: PDFRef[] = [];
    const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    const lastInsertedByAnchor = new Map<number, PDFRef>();

    try {
      for (const p of planned) {
        const figureObj = doc.context.obj({
          Type: PDFName.of('StructElem'),
          S: PDFName.of('Figure'),
          P: p.flowParent,
          Pg: pageRef,
          K: PDFNumber.of(p.mcid),
        });
        const figureRef = doc.context.register(figureObj as PDFDict);
        createdRefs.push(figureRef);

        if (p.anchorBefore) {
          this.insertIntoKidsBefore(doc, p.flowParent, p.anchorRef, figureRef);
        } else {
          const insertAfter = lastInsertedByAnchor.get(p.anchorRef.objectNumber) ?? p.anchorRef;
          this.insertIntoKidsAfter(doc, p.flowParent, insertAfter, figureRef);
          lastInsertedByAnchor.set(p.anchorRef.objectNumber, figureRef);
        }

        const figureDict = doc.context.lookup(figureRef, PDFDict);
        figureDict?.set(PDFName.of('P'), p.flowParent);
        figureDict?.set(NINJA_PLACEDPDF_FIGURE_MARK, PDFBool.True);

        parentTreeEntries.push({ mcid: p.mcid, structElementRef: figureRef });
      }

      writePageContent(doc, pageNumber, newContent);
      parentTreeEntries.sort((a, b) => a.mcid - b.mcid);
      if (parentTreeEntries.length > 0) this.extendParentTree(doc, pageNumber, parentTreeEntries);
    } catch (err) {
      // Same full-rollback reasoning as fixArtifactSwallowsContent/Complex above.
      writePageContent(doc, pageNumber, originalContent);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) };
    }

    const leftNote = leftTagged > 0
      ? `; ${leftTagged} block(s) left unchanged because they already contain MCID-tagged content`
      : '';
    return {
      issueId: issue.id,
      success: true,
      before: `${planned.length} /PlacedPDF span(s) with no real MCID, unreachable from the structure tree`,
      after: `${planned.length} span(s) retagged as /Figure with a real MCID, wired into the document flow (alt text to follow via the normal missing-alt-text pipeline)` +
        `${artifacted.length > 0 ? `; ${artifacted.length} decorative path-only block(s) marked as Artifact` : ''}${leftNote}`,
      ...(artifacted.length > 0 ? { pathOnlyArtifacts: countKinds(artifacted) } : {}),
    };
  }

  /**
   * Flattens a number tree (/ParentTree) or name tree (/IDTree) -- same
   * shape, a leaf array of alternating key/value pairs plus an optional
   * /Kids hierarchy of sub-nodes with their own /Limits -- into just its
   * VALUES (every odd-indexed entry), across every leaf. Used by
   * isEmptyTableShell to check "does anything in the document still point
   * at this subtree", where only the values (never the keys, which are
   * MCIDs or standalone /StructParent numbers, not refs) can matter.
   */
  private collectNumberTreeValues(doc: PDFDocument, root: PDFDict, leafKey: 'Nums' | 'Names'): PDFObject[] {
    const values: PDFObject[] = [];
    const visited = new Set<PDFDict>();
    const walk = (node: PDFDict): void => {
      if (visited.has(node)) return; // defensive: malformed cyclic /Kids
      visited.add(node);
      const leafRaw = node.get(PDFName.of(leafKey));
      const leaf = leafRaw instanceof PDFRef ? doc.context.lookup(leafRaw) : leafRaw;
      if (leaf instanceof PDFArray) {
        const arr = leaf.asArray();
        for (let i = 1; i < arr.length; i += 2) values.push(arr[i]);
      }
      const kidsRaw = node.get(PDFName.of('Kids'));
      const kids = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
      if (kids instanceof PDFArray) {
        for (const kidRef of kids.asArray()) {
          const kidDict = kidRef instanceof PDFRef ? doc.context.lookup(kidRef) : kidRef;
          if (kidDict instanceof PDFDict) walk(kidDict);
        }
      }
    };
    walk(root);
    return values;
  }

  /**
   * True when /StructTreeRoot's /ParentTree (page-MCID entries AND
   * standalone-object /StructParent entries both live in this one number
   * tree -- see appendAnnotationParentTreeEntry's own doc comment for why
   * they share a keyspace) or /IDTree has any VALUE -- a struct element
   * ref, or an array of them -- whose object number is in refNums. Used to
   * confirm a subtree genuinely has nothing pointing at it before removing
   * it: a page's content MCIDs and an annotation's /StructParent are both
   * just different key ranges into this same tree, so checking every value
   * covers both without walking pages or annotations separately.
   */
  private anyParentTreeOrIdTreeValueReferences(doc: PDFDocument, refNums: Set<number>): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;

    const matches = (value: PDFObject): boolean => {
      if (value instanceof PDFRef) return refNums.has(value.objectNumber);
      if (value instanceof PDFArray) return value.asArray().some((v) => v instanceof PDFRef && refNums.has(v.objectNumber));
      return false;
    };

    const parentTreeRaw = structRoot.get(PDFName.of('ParentTree'));
    const parentTree = parentTreeRaw instanceof PDFRef ? doc.context.lookup(parentTreeRaw) : parentTreeRaw;
    if (parentTree instanceof PDFDict && this.collectNumberTreeValues(doc, parentTree, 'Nums').some(matches)) return true;

    const idTreeRaw = structRoot.get(PDFName.of('IDTree'));
    const idTree = idTreeRaw instanceof PDFRef ? doc.context.lookup(idTreeRaw) : idTreeRaw;
    if (idTree instanceof PDFDict && this.collectNumberTreeValues(doc, idTree, 'Names').some(matches)) return true;

    return false;
  }

  /**
   * True only when every StructElem in this /Table's subtree has empty /K
   * (no bare MCID, no MCR, no OBJR anywhere) AND nothing anywhere in the
   * document's /ParentTree or /IDTree points at the table or any
   * descendant. Seam-C's struct-tree-builder.ts `case 'table':` branch
   * builds a placeholder Table > TR > TD unconditionally, even for a zone
   * that turned out to hold no real marked content on the page (unlike its
   * `case 'block':` sibling, which already drops such zones) -- this is
   * the detection half of removeEmptyTableShell below, and also what
   * ai-analysis.service.ts's dispatch uses to tell an empty shell apart
   * from a real content-bearing table that merely has no headers (the
   * existing TABLE-STRUCT-NO-HEADERS header-fix path, untouched by this).
   *
   * A dict found inside /K with no /S can only be an MCR (explicit
   * /Type /MCR, or a bare /MCID with no /Type at all -- the same tolerance
   * prepareSplitReparent's own MCR check already applies elsewhere in this
   * file) or an OBJR: either way, real content, so /S presence alone is
   * enough to tell a child StructElem (recurse) from real content (stop).
   * Anything unresolvable is treated as content, not as empty -- this
   * function only ever answers "safe to remove", never "probably empty".
   */
  isEmptyTableShell(doc: PDFDocument, tableRef: PDFRef): boolean {
    const tableDict = doc.context.lookup(tableRef);
    if (!(tableDict instanceof PDFDict)) return false;
    const tag = tableDict.get(PDFName.of('S'));
    if (!tag || tag.toString().replace(/^\//, '') !== 'Table') return false;

    const subtreeRefNums = new Set<number>([tableRef.objectNumber]);
    const visited = new Set<number>([tableRef.objectNumber]);
    let hasContent = false;

    const walk = (dict: PDFDict): void => {
      if (hasContent) return;
      const kRaw = dict.get(PDFName.of('K'));
      const resolvedOnce = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
      const items: PDFObject[] = resolvedOnce instanceof PDFArray ? resolvedOnce.asArray() : kRaw !== undefined ? [kRaw] : [];
      for (const entry of items) {
        if (hasContent) return;
        if (entry instanceof PDFNumber) { hasContent = true; return; }
        const resolved = entry instanceof PDFRef ? doc.context.lookup(entry) : entry;
        if (!(resolved instanceof PDFDict)) { hasContent = true; return; }
        const isStructElem = resolved.get(PDFName.of('S')) !== undefined;
        if (!isStructElem) { hasContent = true; return; }
        if (entry instanceof PDFRef) {
          if (visited.has(entry.objectNumber)) continue; // defensive: malformed cyclic tree
          visited.add(entry.objectNumber);
          subtreeRefNums.add(entry.objectNumber);
        }
        walk(resolved);
      }
    };
    walk(tableDict);
    if (hasContent) return false;

    return !this.anyParentTreeOrIdTreeValueReferences(doc, subtreeRefNums);
  }

  /**
   * Existing-document counterpart to isEmptyTableShell's source-time
   * prevention (a follow-up, not part of this fix): removes a /Table whose
   * whole subtree genuinely has no content and nothing references it, from
   * its parent's /K. Declines on anything else -- a non-/Table element, a
   * table with real content, or one still referenced somewhere -- rather
   * than guessing. Re-finds the target by object number at apply time
   * (same discipline as retagPlacedPdfAsFigure/fixTableInParagraph above),
   * never trusting cached positions from analysis time.
   */
  removeEmptyTableShell(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    const objNum = parseTableStructElementId(issue.element);
    if (objNum === null) return fail(`Unrecognized element id "${issue.element}"`);

    const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
    if (!(catalog instanceof PDFDict)) return fail('No document catalog found');
    const structRootRef = catalog.get(PDFName.of('StructTreeRoot'));
    if (!(structRootRef instanceof PDFRef)) return fail('No /StructTreeRoot found');
    const structRoot = doc.context.lookup(structRootRef);
    if (!(structRoot instanceof PDFDict)) return fail('/StructTreeRoot does not resolve to a dictionary');

    const visited = new Set<number>();
    const searchChildren = (dict: PDFDict, dictRef: PDFRef): { ref: PDFRef; dict: PDFDict; parentRef: PDFRef } | null => {
      const kRaw = dict.get(PDFName.of('K'));
      const resolvedOnce = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
      const items: PDFObject[] = resolvedOnce instanceof PDFArray ? resolvedOnce.asArray() : kRaw !== undefined ? [kRaw] : [];
      for (const item of items) {
        if (!(item instanceof PDFRef) || visited.has(item.objectNumber)) continue;
        const childDict = doc.context.lookup(item);
        if (!(childDict instanceof PDFDict) || childDict.get(PDFName.of('S')) === undefined) continue;
        visited.add(item.objectNumber);
        if (item.objectNumber === objNum) {
          return { ref: item, dict: childDict, parentRef: dictRef };
        }
        const nested = searchChildren(childDict, item);
        if (nested) return nested;
      }
      return null;
    };
    const found = searchChildren(structRoot, structRootRef);

    if (!found) return fail(`No structure element with object number ${objNum} found -- may already be fixed, or the document changed`);
    const { ref: tableRef, dict: tableDict, parentRef } = found;

    const tag = tableDict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
    if (tag !== 'Table') return fail(`Object ${objNum} is a /${tag ?? 'unknown'}, not a /Table -- declining rather than guessing`);

    if (!this.isEmptyTableShell(doc, tableRef)) {
      return fail(`Table (object ${objNum}) has real content, or is still referenced elsewhere in the document -- not a true empty shell, declining rather than removing something that may still matter`);
    }

    const parentDict = doc.context.lookup(parentRef);
    if (!(parentDict instanceof PDFDict)) return fail("The table's recorded parent does not resolve to a dictionary");

    const parentKRaw = parentDict.get(PDFName.of('K'));
    const parentKResolved = parentKRaw instanceof PDFRef ? doc.context.lookup(parentKRaw) : parentKRaw;
    if (parentKResolved instanceof PDFArray) {
      // The table must already be one of this array's entries (searchChildren
      // only returns a match found inside the parent's own /K) -- a single
      // remaining entry means removing it would leave the parent with an
      // empty /K array, i.e. no children at all.
      if (parentKResolved.asArray().length <= 1) {
        return fail(`Removing table (object ${objNum}) would leave its parent with no children -- declining rather than creating an orphan structure element with an empty /K`);
      }
      this.removeFromKids(doc, parentRef, tableRef);
    } else if (parentKRaw instanceof PDFRef && parentKRaw.objectNumber === tableRef.objectNumber) {
      // The table is its parent's ONLY child (a bare, non-array /K pointing
      // straight at it) -- deleting /K here would leave the parent with no
      // /K at all, the same orphan-structure-element failure mode this
      // codebase's Seam-C tagging code explicitly avoids creating elsewhere.
      return fail(`Removing table (object ${objNum}) would leave its parent with no /K at all -- declining rather than creating an orphan structure element`);
    } else {
      return fail("The table is no longer a child of its recorded parent's /K -- may already be fixed, or the document changed");
    }

    return {
      issueId: issue.id,
      success: true,
      before: 'Empty /Table > TR > TD shell with no marked content, unreachable from page content',
      after: 'Empty table shell removed from the structure tree',
    };
  }

  /**
   * Matterhorn 01-005-adjacent fix: wraps a SPECIFIC text run — one whose
   * measured ink color exactly matches its background
   * (pdf-contrast.validator.ts's own "single uniform color" detection) —
   * in /Artifact BMC … EMC, the same convention pdf-artifact-tagger.ts
   * already established for untagged painted paths (BMC, not BDC, to
   * avoid a strict validator looking up /Artifact in /Properties and
   * failing with "Undefined property").
   *
   * Confirmed real on T2.pdf: 55 of 88 real COLOR-CONTRAST
   * issues are print-production slug-line text — Illustrator/InDesign
   * job-tracking codes like "J0000/Author/F02.01/000000/xx-R1", embedded by
   * the layout tool and never meant to be seen by ANY reader, sighted or
   * assistive (one even sits INSIDE a real /Figure's own marked-content
   * span, alongside the Figure's genuine image content). Distinguished
   * from a real, measurable low-contrast defect by the ABSENCE of
   * contrastData on the issue — pdf-contrast.validator.ts never populates
   * it for this detection path, since there's no real foreground/
   * background pair to report a ratio for. The correct fix isn't a
   * contrast-ratio adjustment (there is no real ink color to improve) —
   * it's excluding the run from the accessible content tree entirely,
   * matching what a sighted reader already experiences: nothing.
   *
   * Locates the run the SAME way pdf-contrast-writer.service.ts's own
   * fixColorContrast does — contrast-content-stream.ts's locateTextRun,
   * from the issue's own boundingBox — reusing already-proven,
   * live-validated infrastructure rather than a new detection pass.
   */
  async fixInvisibleTextArtifact(doc: PDFDocument, issues: AuditIssue[]): Promise<FixResult[]> {
    const results: FixResult[] = [];
    for (const issue of issues) {
      results.push(await this.fixOneInvisibleTextArtifact(doc, issue));
    }
    return results;
  }

  private async fixOneInvisibleTextArtifact(doc: PDFDocument, issue: AuditIssue): Promise<FixResult> {
    if (!issue.pageNumber || !issue.boundingBox) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no pageNumber or boundingBox' };
    }

    // A placeholder (a fill-in word, or underscores, dots or dashes) shares
    // its tagged span, and often its text object, with real text: only its
    // own show is marked, by splitting the span. It never takes the
    // relocation path below, which moves the whole text object.
    const placeholder = placeholderOfIssue(issue);
    if (placeholder) return this.fixInvisiblePlaceholder(doc, issue, placeholder);

    let content: string | null;
    try {
      content = decodePageContent(doc, issue.pageNumber);
    } catch (err) {
      return {
        issueId: issue.id, success: false, before: 'unknown', after: 'unknown',
        error: `Could not decode page ${issue.pageNumber}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!content) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Page ${issue.pageNumber} has no content stream` };
    }

    // Same {x, baselineY} derivation pdf-contrast-writer.service.ts's own
    // fixColorContrast uses, for consistent, already-proven matching.
    const target = { x: issue.boundingBox.x, baselineY: issue.boundingBox.pageHeight - issue.boundingBox.y };
    const match = locateTextRun(content, target);
    // Same safety gate pdf-contrast-writer.service.ts's own
    // fixColorContrast enforces (CodeRabbit finding on PR #585, confirmed
    // real): a near-equally-close runner-up, a mixed-color run, or a
    // moderately-off-target low-confidence match is not safe to mutate --
    // wrapping the WRONG run in Artifact would hide real content, not
    // fix anything.
    if (!match || match.ambiguous || match.confidence < MIN_APPLY_CONFIDENCE) {
      return {
        issueId: issue.id, success: false, before: 'invisible text run', after: 'unknown',
        error: match
          ? `Match too uncertain to safely apply (confidence ${match.confidence}${match.ambiguous ? ', ambiguous' : ''})`
          : 'Could not locate the invisible text run on this page (already fixed, or its position no longer matches)',
      };
    }

    // A run sitting at the page's top level (or nested only inside other
    // /Artifact tags) can be wrapped in place -- no real content is being
    // nested inside anything. Confirmed live on T2.pdf: this
    // path alone resolves 0/55 real cases (see relocateAndWrapInvisibleText's
    // own doc comment) -- every real invisible slug-line run sits inside a
    // real /Figure's own tagged content instead.
    const enclosingTag = this.findEnclosingRealTag(content, match.start);
    if (!enclosingTag) {
      const fixed = content.slice(0, match.start) + '/Artifact BMC ' + content.slice(match.start, match.end) + ' EMC ' + content.slice(match.end);
      writePageContent(doc, issue.pageNumber, fixed);
      return {
        issueId: issue.id,
        success: true,
        before: 'invisible text run tagged as real content',
        after: 'text run marked as /Artifact (excluded from assistive-technology reading order)',
      };
    }

    return this.relocateAndWrapInvisibleText(doc, issue, content, match, enclosingTag);
  }

  /**
   * Marks one invisible placeholder show /Artifact by splitting its tagged
   * span around it (invisible-placeholder-artifact.ts): the span closes
   * before the placeholder and reopens after it under a new MCID on the
   * same element, or the span's opening moves after it when nothing comes
   * before it, or its close moves before it when nothing follows. Declines
   * (issue left flagged) unless the show is located exactly, is invisible by
   * page colours and by pixels, and every check after the rewrite holds.
   */
  private async fixInvisiblePlaceholder(doc: PDFDocument, issue: AuditIssue, placeholder: { text: string; kind: PlaceholderKind }): Promise<FixResult> {
    const pageNumber = issue.pageNumber!;
    const bb = issue.boundingBox!;
    const fail = (error: string): FixResult => ({
      issueId: issue.id, success: false, before: 'invisible placeholder text', after: 'unknown',
      error: `Placeholder left flagged: ${error}.`,
    });
    if (doc.getPage(pageNumber - 1).getRotation().angle % 360 !== 0) return fail('the page is rotated');
    let content: string | null;
    try {
      content = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`page ${pageNumber} could not be decoded (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!content || pageContentDecodeIncomplete(doc, pageNumber)) return fail('the page content could not be read in full');

    const before = await this.singlePageBuffer(doc, pageNumber);
    const ops = before ? await operatorListOf(before) : null;
    if (!before || !ops) return fail('the page could not be read by the renderer');
    const planned = planPlaceholderSplit(content, ops, { x: bb.x, y: bb.y, width: bb.width, height: bb.height, pageHeight: bb.pageHeight }, placeholder.text);
    if (!planned.ok) return fail(planned.reason);
    const { plan, showIndex } = planned;
    // Invisible by pixels too: the item's box renders as one flat colour.
    if ((await verifyStillNoDetectableInk(before, 1, bb)) !== true) return fail('the placeholder\'s box does not render as one flat colour');

    const newMcid = plan.kind === 'middle' ? nextFreeMcid(doc, pageNumber, content) : -1;
    const struct = plan.kind === 'middle' ? prepareStructSplit(doc, pageNumber, plan.bdc!.mcid, newMcid) : null;
    if (struct && 'reason' in struct) return fail(struct.reason);
    const rewritten = rewriteForPlan(content, plan, newMcid);
    const problem = verifyRewrite(content, rewritten, plan, newMcid, showIndex);
    if (problem) return fail(problem);

    writePageContent(doc, pageNumber, rewritten);
    if (struct) struct.apply();
    const where = plan.kind === 'untagged' ? 'in place' : plan.kind === 'middle' ? 'span split, the text after it under a new MCID' : plan.kind === 'start' ? 'its span now opens after it' : 'its span now closes before it';
    return {
      issueId: issue.id,
      success: true,
      before: `invisible placeholder (${placeholder.kind}) tagged as real content`,
      after: `placeholder (${placeholder.kind}) marked as /Artifact, ${where}; the rest of the span keeps its tag`,
    };
  }

  /** A one-page copy of `pageNumber` (for pdfjs reading and rendering), or null on failure. */
  private async singlePageBuffer(doc: PDFDocument, pageNumber: number): Promise<Buffer | null> {
    try {
      const one = await PDFDocument.create();
      const [copied] = await one.copyPages(doc, [pageNumber - 1]);
      one.addPage(copied);
      return Buffer.from(await one.save({ useObjectStreams: false }));
    } catch (err) {
      logger.warn(`[StructureWriter] Could not copy page ${pageNumber} for reading: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Handles the run-is-nested-inside-real-tagged-content case
   * fixOneInvisibleTextArtifact refuses to wrap in place (Matterhorn 01-003
   * -- "Content marked as Artifact is present inside tagged content").
   * Simply inserting `/Artifact BMC…EMC` around the run without moving it
   * would still leave it byte-range-nested inside the enclosing real tag's
   * own BDC…EMC span, the exact shape 01-003 flags -- confirmed real and
   * universal on T2.pdf: ALL 55 real invisible-slug-line-text
   * issues sit inside a /Figure's own marked-content span (the Illustrator/
   * InDesign "Place" pipeline embeds print-production job-tracking text
   * alongside the Figure's real image content, under ONE shared MCID), so
   * refusing to relocate would mean 0/55 real yield -- the actual defect
   * this fix exists to resolve would simply never be fixable.
   *
   * Instead: cuts the run's own self-contained text object (its enclosing
   * `BT…ET` -- `q`/`Q` are illegal inside a text object per PDF32000-1:2008
   * Annex A, so this never needs to touch surrounding graphics-state ops)
   * out of its current position and re-inserts an /Artifact-wrapped copy
   * immediately BEFORE the enclosing real tag's own BDC -- fully outside
   * its tagged span, so the run is no longer "inside tagged content" at
   * all. Three independent safety gates, each bailing (never guessing) to
   * "needs struct-tree-level handling instead" on failure:
   *
   * 1. CTM match -- the ambient transform at the insertion point must equal
   *    the one at the run's own original position (computeCtmAt), or the
   *    run's absolute Tm coordinates would render at a different page
   *    position after the move. A sheared/rotated transform at either
   *    position also bails (computeCtmAt/locateEnclosingTextObject's own
   *    convention).
   * 2. Self-contained block -- the text object must contain no drawing/
   *    graphics-state operator of its own beyond text-showing/positioning
   *    (analyzeTextObjectForRelocation) -- true for every real T2
   *    case (a self-contained `BT…ET`, sometimes sharing an OUTER `q…Q`
   *    with unrelated sibling content like a decorative border stroke, but
   *    never containing one itself).
   * 3. Color preservation -- if the block doesn't set its own fill color,
   *    the ambient color at its ORIGINAL position (findPrecedingColor,
   *    same utility pdf-contrast-writer.service.ts's own restore logic
   *    uses) is explicitly written into the relocated copy, wrapped in a
   *    fresh `q…Q` so it can never leak into whatever follows at the new
   *    position -- otherwise the run could render in whatever color
   *    happens to be ambient at the destination instead of the one that
   *    made it genuinely invisible.
   *
   * Even after all three gates pass, the result is re-rendered and
   * verified (verifyStillNoDetectableInk) to still read as uniform,
   * undetectable ink at its new position before being reported as success
   * -- reverted otherwise. This is the only way to catch a wrong
   * restored color or an unmodeled state dependency: once relocated, the
   * run is /Artifact-tagged, so pdf-contrast.validator.ts's own Artifact-
   * awareness (PR #585) means a re-audit will never inspect it again
   * regardless of what it actually renders as.
   */
  private async relocateAndWrapInvisibleText(
    doc: PDFDocument,
    issue: AuditIssue,
    content: string,
    match: TextRunMatch,
    enclosingTag: string,
  ): Promise<FixResult> {
    const pageNumber = issue.pageNumber!;
    const fail = (error: string): FixResult => ({
      issueId: issue.id, success: false, before: 'invisible text run', after: 'unknown',
      error: `${error} Needs struct-tree-level handling instead.`,
    });
    const nested = `Run is nested inside a real /${enclosingTag} structure element's own content, and`;

    const enclosing = locateEnclosingTextObject(content, match.start);
    if (!enclosing) {
      return fail(`${nested} its enclosing text object could not be safely characterized (missing BT, or a sheared/rotated transform in effect).`);
    }

    const outer = this.findOutermostRealTagBounds(content, match.start);
    if (!outer || outer.bdcStart >= enclosing.btStart) {
      return fail(`${nested} its enclosing tagged region's bounds could not be determined.`);
    }

    const destCtm = computeCtmAt(content, outer.bdcStart);
    if (!destCtm || !this.ctmsMatch(enclosing.ctm, destCtm)) {
      return fail(`${nested} the ambient transform there differs from (or could not be matched to) the transform at the only safe place to relocate it to -- relocating would risk rendering it at the wrong page position.`);
    }

    const analysis = this.analyzeTextObjectForRelocation(content, enclosing.btStart);
    if (!analysis) {
      return fail(`${nested} its enclosing text object isn't a simple, self-contained block safe to relocate (contains a graphics-state/drawing operator of its own, or an unbalanced BT/ET).`);
    }

    // The text object's own q…Q may establish a CLIP (e.g. `x y w h re W n`)
    // that clips it out of view entirely -- confirmed real and live on
    // T2.pdf: a run whose baseline sits just below its own clip
    // rectangle's bottom edge renders as fully invisible black ink in its
    // original position, but becomes plainly visible real text once
    // relocated without that clip (caught by this method's own verify step
    // below, on the very first live validation attempt -- see
    // relocateAndWrapInvisibleText's own doc comment). findClipPreamble
    // captures that clip (and any color op sitting alongside it) so it can
    // be reproduced verbatim at the new position, not just the run's color.
    const preamble = this.findClipPreamble(content, enclosing.btStart);
    if (preamble === null) {
      return fail(`${nested} the graphics state established between its enclosing q and its own BT (e.g. a non-rectangular clip, or another operator this fix doesn't recognize as safe to reproduce elsewhere) could not be safely characterized.`);
    }

    const { etEnd, hasOwnColor } = analysis;
    const btStart = enclosing.btStart;
    // The whole text object moves, so it must draw only the located run:
    // a show outside the run would be real text moved out of its tag and
    // marked Artifact with it.
    if (textShowOpStarts(content).some((o) => o >= btStart && o < etEnd && (o < match.start || o >= match.end))) {
      return fail(`${nested} its text object also draws other text, which would be hidden with it.`);
    }
    const PREAMBLE_COLOR_OPS = new Set(['k', 'K', 'rg', 'RG', 'g', 'G', 'sc', 'SC', 'scn', 'SCN']);
    const preambleHasColor = tokenize(preamble).some((tk) => tk.t === 'op' && PREAMBLE_COLOR_OPS.has(tk.v));

    let ambientColorOp = '';
    if (!hasOwnColor && !preambleHasColor) {
      const ambientColor = findPrecedingColor(content, btStart, (csName, nums) => resolveSourceColor(doc, pageNumber, csName, nums));
      if (!ambientColor) {
        return fail(`${nested} the ambient fill color to preserve when relocating it could not be determined (an untracked colorspace was last set).`);
      }
      ambientColorOp = `${ambientColor[0]} ${ambientColor[1]} ${ambientColor[2]} rg\n`;
    }

    const block = content.slice(btStart, etEnd); // always starts with the literal 'BT'
    const wrapped = `/Artifact BMC\nq\n${preamble}${ambientColorOp}${block}\nQ\nEMC\n`;

    const newContent =
      content.slice(0, outer.bdcStart) +
      wrapped +
      content.slice(outer.bdcStart, btStart) +
      content.slice(etEnd);

    writePageContent(doc, pageNumber, newContent);

    const verifyBuffer = Buffer.from(await doc.save());
    const stillInvisible = await verifyStillNoDetectableInk(verifyBuffer, pageNumber, issue.boundingBox!);
    if (!stillInvisible) {
      writePageContent(doc, pageNumber, content); // revert to the pre-relocation content
      return fail(`Relocating this run out of its enclosing /${enclosingTag} produced a different visual result than the original (its new position no longer renders as uniform, undetectable ink) -- reverted rather than risk introducing a new visible artifact.`);
    }

    return {
      issueId: issue.id,
      success: true,
      before: `invisible text run nested inside a real /${enclosingTag} structure element's own content`,
      after: `relocated outside the /${enclosingTag}'s tagged region and marked /Artifact (verified render unchanged)`,
    };
  }

  private ctmsMatch(
    a: { a: number; d: number; e: number; f: number },
    b: { a: number; d: number; e: number; f: number },
  ): boolean {
    const EPS = 1e-6;
    return Math.abs(a.a - b.a) < EPS && Math.abs(a.d - b.d) < EPS && Math.abs(a.e - b.e) < EPS && Math.abs(a.f - b.f) < EPS;
  }

  /**
   * The byte range [bdcStart, emcEnd) of the OUTERMOST real (non-/Artifact)
   * marked-content tag enclosing `position`, or null if none does. Unlike
   * findEnclosingRealTag (which only needs the innermost tag's NAME to
   * decide whether to bail at all), relocateAndWrapInvisibleText needs the
   * full span of the widest real tag involved -- relocating past only the
   * innermost one could still leave the run nested inside an OUTER real
   * tag, if one exists.
   */
  private findOutermostRealTagBounds(content: string, position: number): { bdcStart: number; emcEnd: number; tag: string } | null {
    const tokens = tokenize(content);
    const stack: Array<{ tag: string; start: number }> = [];
    const operands: string[] = [];
    let dictDepth = 0;
    let target: { tag: string; start: number; stackIndex: number } | null = null;
    // The byte offset of this BDC/BMC's own FIRST operand (the tag name,
    // e.g. `/Figure`) -- NOT the operator keyword's own offset, which sits
    // AFTER the tag name and any properties dict in PDF's postfix syntax.
    // Splicing at the operator's offset would leave the tag name itself
    // behind, corrupting the content stream (confirmed live: produced
    // `/Figure <</MCID 0>>/Artifact BMC ... EMC BDC` -- a stray, orphaned
    // BDC with no operands at all).
    let pendingStart: number | null = null;

    for (const tk of tokens) {
      if (dictDepth > 0) {
        if (tk.t === '<<') dictDepth++;
        else if (tk.t === '>>') dictDepth--;
        continue;
      }
      if (tk.t === '<<') { dictDepth = 1; continue; }

      if (target === null && tk.start >= position) {
        const idx = stack.findIndex((f) => f.tag !== 'Artifact');
        if (idx === -1) return null;
        target = { tag: stack[idx].tag, start: stack[idx].start, stackIndex: idx };
      }

      if (tk.t !== 'op') {
        if (pendingStart === null) pendingStart = tk.start;
        operands.push(tk.v);
        continue;
      }
      if (tk.v === 'BDC' || tk.v === 'BMC') {
        stack.push({ tag: (operands[0] ?? '').replace(/^\//, ''), start: pendingStart ?? tk.start });
      } else if (tk.v === 'EMC') {
        stack.pop();
        if (target !== null && stack.length === target.stackIndex) {
          return { bdcStart: target.start, emcEnd: tk.end, tag: target.tag };
        }
      }
      operands.length = 0;
      pendingStart = null;
    }
    return null;
  }

  /**
   * Validates that the text object starting at `btStart` is safe to
   * relocate wholesale: finds its matching `ET` and confirms nothing
   * between them is a graphics-state or drawing operator PDF32000-1:2008
   * Annex A forbids inside a text object anyway (`q`/`Q`/`Do`/`sh`/`EI`/
   * `cm`) -- a defensive check for a malformed document (pdfjs tolerates
   * this silently per spliceColorFix's own doc comment; a stricter reader
   * would not) rather than something expected on a well-formed one.
   * Also reports whether the block sets its own fill color before its
   * first text-showing op, so the caller knows whether an explicit
   * ambient-color restore is needed. Returns null on an unbalanced
   * BT/ET or a disallowed operator.
   */
  private analyzeTextObjectForRelocation(content: string, btStart: number): { etEnd: number; hasOwnColor: boolean } | null {
    const tokens = tokenize(content);
    const DISALLOWED_IN_TEXT_OBJECT = new Set(['q', 'Q', 'Do', 'sh', 'EI', 'cm']);
    const FILL_COLOR_OPS = new Set(['rg', 'g', 'k', 'sc', 'scn']);
    const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

    let depth = 0;
    let hasOwnColor = false;
    let sawTextShow = false;
    for (const tk of tokens) {
      if (tk.start < btStart) continue;
      if (tk.t !== 'op') continue;
      if (tk.v === 'BT') { depth++; continue; }
      if (tk.v === 'ET') {
        depth--;
        if (depth === 0) return { etEnd: tk.end, hasOwnColor };
        continue;
      }
      if (DISALLOWED_IN_TEXT_OBJECT.has(tk.v)) return null;
      if (!sawTextShow && FILL_COLOR_OPS.has(tk.v)) hasOwnColor = true;
      if (TEXT_SHOW_OPS.has(tk.v)) sawTextShow = true;
    }
    return null; // unbalanced BT/ET
  }

  /**
   * The raw bytes between `btStart`'s immediately-enclosing `q` and
   * `btStart` itself -- e.g. a clip-establishing `x y w h re W n` sequence
   * -- or `''` when there's no enclosing `q` at all (nothing to preserve).
   * Returns null when that gap contains anything outside a narrow, known-
   * safe whitelist (a rectangular clip's own re, W, W-star, and n ops, a fill/stroke
   * color op, or a `gs` ExtGState reference -- all position-independent,
   * safe to reproduce verbatim at a relocated position) -- deliberately
   * narrow: a non-rectangular clip path, a `cm`, another `q`, or anything
   * else this fix doesn't specifically recognize bails rather than risk
   * silently dropping or mischaracterizing state relocateAndWrapInvisibleText
   * can't actually reproduce. `cm` in particular is excluded on purpose:
   * that risk is already covered by this method's own CTM-match gate
   * (computeCtmAt/ctmsMatch), not by this whitelist.
   */
  private findClipPreamble(content: string, btStart: number): string | null {
    const tokens = tokenize(content);
    const qStack: number[] = [];
    for (const tk of tokens) {
      if (tk.start >= btStart) break;
      if (tk.t === 'op' && tk.v === 'q') qStack.push(tk.start);
      else if (tk.t === 'op' && tk.v === 'Q') qStack.pop();
    }
    if (qStack.length === 0) return '';
    const qStart = qStack[qStack.length - 1];
    const preambleStart = qStart + 1; // right after the 'q' operator itself

    const ALLOWED = new Set(['re', 'W', 'W*', 'n', 'k', 'K', 'rg', 'RG', 'g', 'G', 'sc', 'SC', 'scn', 'SCN', 'gs']);
    for (const tk of tokens) {
      if (tk.start < preambleStart || tk.start >= btStart) continue;
      if (tk.t === 'op' && !ALLOWED.has(tk.v)) return null;
    }
    return content.slice(preambleStart, btStart);
  }

  /**
   * The nearest enclosing REAL (non-/Artifact) marked-content tag name
   * open at a given byte position, or null if the position is either at
   * the page's top level or nested only inside /Artifact tags. Used by
   * fixInvisibleTextArtifact to refuse creating a NESTED /Artifact when
   * the target is already inside a real tagged element (Matterhorn 01-003
   * territory — see that method's own doc comment).
   *
   * Reuses the same tokenizer mcid-bounding-box.ts already relies on, with
   * the same dict-skipping technique for a BDC's own inline properties
   * dict (so an inline `<</MCID n>>` never gets mistaken for operands of
   * the BDC/BMC operator itself). Only tracks TAG NAMES and nesting depth
   * here — no CTM or geometry needed for this purpose.
   */
  private findEnclosingRealTag(content: string, position: number): string | null {
    const tokens = tokenize(content);
    const stack: string[] = [];
    const operands: string[] = [];
    let dictDepth = 0;

    for (const tk of tokens) {
      if (tk.start >= position) break;

      if (dictDepth > 0) {
        if (tk.t === '<<') dictDepth++;
        else if (tk.t === '>>') dictDepth--;
        continue;
      }
      if (tk.t === '<<') { dictDepth = 1; continue; }

      if (tk.t !== 'op') { operands.push(tk.v); continue; }

      if (tk.v === 'BDC' || tk.v === 'BMC') {
        stack.push((operands[0] ?? '').replace(/^\//, ''));
      } else if (tk.v === 'EMC') {
        stack.pop();
      }
      operands.length = 0;
    }

    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i] !== 'Artifact') return stack[i];
    }
    return null;
  }

  /**
   * Deterministically extracts alt text for a Figure whose entire content
   * is a SINGLE, self-contained text-showing glyph -- e.g. a lone italic
   * variable letter ("V", "d") typeset as its own inline /Figure rather
   * than real paragraph text (an InDesign "PlacedGraphic" convention for
   * embedded math notation). Confirmed real and live on T2.pdf:
   * 219 of 437 struct-tree-only missing-alt Figures (50.1%) are exactly
   * this shape -- always exactly one Tj/TJ call, always exactly one
   * printable-ASCII character once non-printable bytes are excluded.
   *
   * Deliberately narrow: only succeeds when the Figure's marked-content
   * span contains EXACTLY ONE text-showing operator (Tj/TJ/'/"), and the
   * decoded literal-string content -- after dropping bytes outside the
   * printable ASCII range 0x20-0x7E, which are almost certainly a custom
   * symbol font's own remapped glyphs (fraction bars, brackets, drawn via
   * octal-escaped control-range byte values like \037) rather than real
   * characters this can interpret without that font's own Differences
   * array -- is non-empty. Hex-encoded strings (a composite/CID font,
   * confirmed real as a co-occurring prefix glyph alongside the readable
   * one in every single-glyph case sampled) are skipped entirely, never
   * guessed at, for the same reason.
   *
   * A Figure with MULTIPLE text-show calls (confirmed real and equally
   * common -- 218 of 437, a multi-part formula like "negative likelihood
   * ratio" + subscripted table-cell variables "C"/"AC"/"D"/"BD", where
   * naive concatenation loses the formula's own structure and reads as
   * confusing run-on text) is refused rather than guessed at -- that class
   * needs a different, structure-aware approach, not this one.
   *
   * Also refuses when the span contains an XObject invocation (`Do`), a
   * shading (`sh`), or an inline image (`EI`) -- confirmed real and live:
   * page 1's cover-image Figure (MCID 0) has a real embedded image
   * (`/Im0 Do`) AND an UNRELATED, still-uncorrected invisible print-
   * production slug line ("J0000/Author/Front_cover_inside/000001/xx-R1")
   * both inside the same marked-content span -- exactly one readable
   * text-show call, which would otherwise pass every check above and
   * silently become the COVER IMAGE's own alt text. A Figure containing a
   * real embedded image needs a real (image-based) description, never
   * text that merely happens to share its span.
   *
   * Deliberately does NOT exclude plain path-painting operators
   * (fill/stroke) the way pdf-artifact-tagger.ts's own PATH_PAINT_OPS
   * check does for a DIFFERENT purpose -- confirmed real and live: a small
   * stroked line segment directly above the letter is the overline bar for
   * "X̄" (sample mean notation, a font without a precomposed combining-
   * overline glyph draws it as its own short vector stroke), a completely
   * legitimate part of THIS SAME glyph's own visual representation, not
   * unrelated content -- excluding it dropped real yield from 220 to 58 on
   * the very first live check. `Do`/`sh`/`EI` are categorically different:
   * each embeds or invokes a genuinely separate, substantial visual object
   * a plain stroke/fill of a handful of coordinates never does.
   *
   * `content` must already be decoded (decodePageContent); `mcid`
   * identifies the specific Figure by its own marked-content span. Returns
   * null when the shape doesn't qualify or the MCID can't be found --
   * callers should fall back to the existing AI-vision alt-text path, not
   * treat null as a hard failure.
   */
  extractSingleGlyphAltText(content: string, mcid: number): string | null {
    const span = this.findMarkedContentSpanForMcid(content, mcid);
    if (!span) return null;

    const DRAWING_OPS = new Set(['Do', 'sh', 'EI']);
    const tokens = tokenize(content);
    // Counts only text-show ops that carry at least one READABLE (literal-
    // string) operand -- a purely hex-encoded Tj (a composite/CID font's
    // own prefix glyph, confirmed real and common alongside a readable one
    // in the same Figure, e.g. a decorative lead-in glyph before an italic
    // variable letter) is silently skipped for content and does NOT count
    // against the "exactly one fragment" constraint below; only multiple
    // READABLE fragments (the confirmed multi-part-formula shape) refuse.
    let readableTextShowCount = 0;
    let extracted: string | null = null;
    let pendingStrings: Array<{ t: string; v: string }> = [];

    for (const tk of tokens) {
      if (tk.start < span.start || tk.start >= span.end) continue;
      if (tk.t === 'op' && DRAWING_OPS.has(tk.v)) return null;
      if (tk.t === 's' || tk.t === 'h') {
        pendingStrings.push({ t: tk.t, v: content.slice(tk.start, tk.end) });
        continue;
      }
      if (tk.t === '[') { pendingStrings = []; continue; }
      if (tk.t !== 'op') continue;
      if (tk.v === 'Tj' || tk.v === 'TJ' || tk.v === "'" || tk.v === '"') {
        const hasReadable = pendingStrings.some(s => s.t === 's');
        if (hasReadable) {
          readableTextShowCount++;
          if (readableTextShowCount > 1) return null; // more than one readable fragment -- not this fix's shape
          let text = '';
          for (const s of pendingStrings) {
            if (s.t !== 's') continue; // hex/composite-font glyph -- can't interpret without its ToUnicode CMap, skip
            text += this.decodePrintableAsciiOnly(s.v);
          }
          extracted = text;
        }
        pendingStrings = [];
      } else {
        pendingStrings = [];
      }
    }

    if (readableTextShowCount !== 1 || extracted === null) return null;
    const trimmed = extracted.trim();
    // CodeRabbit finding on PR #587, confirmed real (though not a live
    // regression -- every one of the 219 real cases already validated
    // against T2.pdf is exactly one character): this method's
    // own name and doc comment promise a SINGLE glyph, but only checked
    // "non-empty," not "exactly one character" -- a 2+-character fragment
    // (a short run of body text this method has no way to distinguish from
    // a genuine multi-character symbol) would have silently qualified.
    // Tightened to match the documented contract exactly.
    return trimmed.length === 1 ? trimmed : null;
  }

  /**
   * QC brief Theme B1a (internal 2026-11-23 QC brief):
   * does this specific marked-content span contain a real, readable
   * Tj/TJ/'/" text-show op -- used by ai-analysis.service.ts's
   * figureHasOverlaidContent to detect a Figure whose own span wraps BOTH
   * an embedded raster (Do) AND literal text drawn directly over it (the
   * confirmed BATNA-box shape, F-09: raster-only vision only ever sees the
   * background, never the overlaid label). Thin wrapper over
   * extractReadableTextInSpan -- shares its walk rather than re-deriving
   * presence separately from text.
   */
  hasReadableTextInSpan(content: string, mcid: number): boolean {
    return this.extractReadableTextInSpan(content, mcid).length > 0;
  }

  /**
   * All readable text-show content in this specific marked-content span,
   * concatenated with a space between fragments -- used by
   * hasReadableTextInSpan above (B1a) and by ai-analysis.service.ts's
   * Theme B3 generic-text/Caption-echo rejection filter (reading a Caption
   * sibling's own text to compare a drafted short alt against). Returns
   * '' (never null) when the span can't be found or has no readable
   * text-show output -- deliberately does not try to decode or return a
   * hex/symbol marker the way buildFormulaTranscript does (callers here
   * only need plain comparable text, not a faithful transcript), and does
   * NOT refuse on Do/sh/EI (unlike buildFormulaTranscript/
   * extractSingleGlyphAltText) since detecting text alongside other
   * content is the point for both current callers.
   */
  extractReadableTextInSpan(content: string, mcid: number): string {
    const span = this.findMarkedContentSpanForMcid(content, mcid);
    if (!span) return '';

    const tokens = tokenize(content);
    let pendingStrings: Array<{ t: string; v: string }> = [];
    const parts: string[] = [];

    for (const tk of tokens) {
      if (tk.start < span.start || tk.start >= span.end) continue;
      if (tk.t === 's' || tk.t === 'h') {
        pendingStrings.push({ t: tk.t, v: content.slice(tk.start, tk.end) });
        continue;
      }
      if (tk.t !== 'op') continue;
      if (tk.v === 'Tj' || tk.v === 'TJ' || tk.v === "'" || tk.v === '"') {
        for (const s of pendingStrings) {
          if (s.t !== 's') continue;
          const decoded = this.decodePrintableAsciiOnly(s.v).trim();
          if (decoded.length > 0) parts.push(decoded);
        }
        pendingStrings = [];
        continue;
      }
      pendingStrings = [];
    }
    return parts.join(' ');
  }

  /**
   * Builds a compact, position-annotated text transcript of a Figure's own
   * marked-content span, for the ~50% of real missing-alt-text Figures that
   * are NOT extractSingleGlyphAltText's single-glyph shape but a genuine
   * multi-fragment inline math expression -- confirmed real on
   * T2.pdf: subscripted/superscripted statistical notation built
   * from several small Tj/TJ runs, mixed with undecodable custom-symbol-
   * font operator glyphs (SymbolMT, subset-remapped to generic glyph IDs
   * like /g184 with no ToUnicode and no semantic glyph name -- confirmed
   * via direct /Differences inspection, a deterministic per-glyph decode is
   * not possible) and, on a real fraction of cases, a hand-drawn filled-
   * path shape (most often a radical/fraction bar/overline).
   *
   * NOT a rendering-accurate reconstruction -- deliberately coarse, since
   * the goal is giving a text-only AI model useful structural hints, not
   * claiming exact operator identity (which decodePrintableAsciiOnly
   * already can't recover for undecodable glyphs regardless). Each text-
   * show fragment is tagged with one of four labels from two independent,
   * honestly-scoped signals rather than one falsely-precise unified
   * position:
   *   - "raised"/"lowered": this fragment's own Td/TD y-offset, accumulated
   *     since the most recent Tm (which resets the reference to 0 -- matches
   *     the observed real shape of one Tm per sub-expression cluster, small
   *     Td walks between its own fragments), exceeds a small threshold.
   *   - "smaller-script": Y offset alone didn't clear the threshold, but
   *     this fragment's enclosing Tm uses a meaningfully smaller font scale
   *     than the span's own first Tm (ratio < 0.85) -- the OTHER real shape,
   *     a fresh absolute-position Tm per fragment rather than Td deltas,
   *     where a shrunken font size is the clearer signal than Y position.
   *   - "main": neither signal fired.
   * A hex-only (composite/CID font) fragment becomes the literal token
   * "[symbol]" rather than being silently dropped, the same honest-about-
   * uncertainty choice extractSingleGlyphAltText makes for the ones it
   * skips.
   *
   * `content` must already be decoded (decodePageContent); `mcid`
   * identifies the specific Figure by its own marked-content span. Returns
   * null when the span can't be found, contains no text-show output at
   * all, or shares its span with a real embedded image/shading (same
   * DRAWING_OPS refusal extractSingleGlyphAltText uses, for the same
   * reason -- never describe unrelated co-located content as this
   * Figure's own).
   */
  buildFormulaTranscript(content: string, mcid: number): string | null {
    const data = this.computeFormulaTranscriptData(content, mcid);
    if (!data) return null;

    const header = data.hasDrawnPath
      ? 'Transcript of an inline mathematical expression (this figure also contains a drawn line or curve, possibly a radical, fraction bar, or overline):'
      : 'Transcript of an inline mathematical expression:';
    return `${header}\n${data.fragments.join('\n')}`;
  }

  /**
   * Shape signals for the QC brief Theme B2 gate (ai-analysis.service.ts's
   * dispatch, right before it accepts buildFormulaTranscript's own output):
   * distinguishes a genuinely small inline expression from a vector-drawn
   * diagram with several widely-spaced text labels, neither of which
   * buildFormulaTranscript's own DRAWING_OPS refusal catches (a diagram
   * built from fill/line ops only, no Do/sh/EI, sails through it). Shares
   * computeFormulaTranscriptData's single walk rather than re-deriving these
   * from the finished string, so the two can never drift apart on what
   * counts as "this span."
   *
   * `yRange` is the spread between the lowest and highest accumulated Td
   * y-offset across all fragments (each relative to its own nearest Tm) --
   * one inline expression's sub/superscripts stay within a small band of
   * the main baseline; a diagram's axis/quadrant labels, laid out across a
   * real page area, do not.
   */
  getFormulaTranscriptShapeSignals(content: string, mcid: number): { hasDrawnPath: boolean; yRange: number } | null {
    const data = this.computeFormulaTranscriptData(content, mcid);
    if (!data) return null;
    return { hasDrawnPath: data.hasDrawnPath, yRange: data.maxY - data.minY };
  }

  private computeFormulaTranscriptData(
    content: string,
    mcid: number
  ): { fragments: string[]; hasDrawnPath: boolean; minY: number; maxY: number } | null {
    const span = this.findMarkedContentSpanForMcid(content, mcid);
    if (!span) return null;

    const DRAWING_OPS = new Set(['Do', 'sh', 'EI']);
    const FILL_OPS = new Set(['f', 'F', 'f*']);
    const Y_THRESHOLD = 0.3;
    const SCALE_RATIO_THRESHOLD = 0.85;

    const tokens = tokenize(content);
    const fragments: string[] = [];
    let hasDrawnPath = false;
    let baselineScale: number | null = null;
    let curScale: number | null = null;
    let curY = 0;
    let minY = 0;
    let maxY = 0;
    let numOperands: number[] = [];
    let pendingStrings: Array<{ t: string; v: string }> = [];

    for (const tk of tokens) {
      if (tk.start < span.start || tk.start >= span.end) continue;

      if (tk.t === 'n') { numOperands.push(parseFloat(tk.v)); continue; }
      if (tk.t === 's' || tk.t === 'h') {
        pendingStrings.push({ t: tk.t, v: content.slice(tk.start, tk.end) });
        continue;
      }
      if (tk.t !== 'op') continue;

      const op = tk.v;
      if (DRAWING_OPS.has(op)) return null;
      if (FILL_OPS.has(op)) hasDrawnPath = true;

      if (op === 'Tm') {
        // a b c d e f -- d is the font-relevant scale for the common
        // (non-rotated, non-skewed) case every real sample here uses.
        const d = numOperands[3];
        if (typeof d === 'number' && !Number.isNaN(d)) {
          if (baselineScale === null) baselineScale = d;
          curScale = d;
        }
        curY = 0;
        numOperands = [];
        pendingStrings = [];
        continue;
      }
      if (op === 'Td' || op === 'TD') {
        const ty = numOperands[numOperands.length - 1];
        if (typeof ty === 'number' && !Number.isNaN(ty)) curY += ty;
        if (curY < minY) minY = curY;
        if (curY > maxY) maxY = curY;
        numOperands = [];
        continue;
      }

      if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
        // CodeRabbit finding, confirmed real: a single TJ array can mix
        // readable and hex operands (e.g. `[(V) <0037> (X)]TJ`) -- the
        // previous version concatenated all readable text into one string
        // and only tracked hex PRESENCE as a boolean, so a hex operand
        // sitting between two readable ones silently vanished (no [symbol]
        // marker at all) whenever ANY readable text existed in the same
        // array. Building one display token per operand, in source order,
        // preserves both the text and the marker.
        const parts: string[] = [];
        for (const s of pendingStrings) {
          if (s.t === 's') {
            const decoded = this.decodePrintableAsciiOnly(s.v).trim();
            if (decoded.length > 0) parts.push(`"${decoded}"`);
          } else {
            parts.push('[symbol]');
          }
        }
        if (parts.length > 0) {
          const isSmaller = baselineScale !== null && curScale !== null && curScale / baselineScale < SCALE_RATIO_THRESHOLD;
          const label = curY > Y_THRESHOLD ? 'raised'
            : curY < -Y_THRESHOLD ? 'lowered'
            : isSmaller ? 'smaller-script'
            : 'main';
          fragments.push(`[${label}] ${parts.join(' ')}`);
        }
        pendingStrings = [];
        numOperands = [];
        continue;
      }

      pendingStrings = [];
      numOperands = [];
    }

    if (fragments.length === 0) return null;
    return { fragments, hasDrawnPath, minY, maxY };
  }

  /**
   * The byte range [start, end) of the marked-content span (BDC…EMC)
   * carrying a specific /MCID value, searched across the whole `content`
   * string -- unlike this file's other findXAtPosition-style helpers,
   * there's no anchor position to search from here; the caller only knows
   * the MCID it's looking for. Same dict-skip/pendingStart technique as
   * findOutermostRealTagBounds (a BDC's own inline properties dict must
   * never be mistaken for its operands).
   */
  private findMarkedContentSpanForMcid(content: string, mcid: number): { start: number; end: number } | null {
    const tokens = tokenize(content);
    const operands: Array<{ t: string; v: string; start: number; end: number }> = [];
    let dictDepth = 0;
    let dictMcid: number | null = null;
    let pendingStart: number | null = null;

    for (const tk of tokens) {
      if (dictDepth > 0) {
        if (tk.t === '<<') dictDepth++;
        else if (tk.t === '>>') dictDepth--;
        else if (dictDepth === 1 && tk.t === 'n' && operands.length && operands[operands.length - 1].v === '/MCID') {
          dictMcid = parseInt(tk.v, 10);
        } else if (dictDepth === 1) {
          operands.push(tk);
        }
        continue;
      }
      if (tk.t === '<<') { dictDepth = 1; dictMcid = null; continue; }

      if (tk.t !== 'op') {
        if (pendingStart === null) pendingStart = tk.start;
        operands.push(tk);
        continue;
      }
      if ((tk.v === 'BDC' || tk.v === 'BMC') && dictMcid === mcid) {
        const bdcStart = pendingStart ?? tk.start;
        let depth = 1;
        for (const inner of tokens) {
          if (inner.start <= tk.start) continue;
          if (inner.t !== 'op') continue;
          if (inner.v === 'BDC' || inner.v === 'BMC') depth++;
          else if (inner.v === 'EMC') { depth--; if (depth === 0) return { start: bdcStart, end: inner.end }; }
        }
        return null; // unbalanced -- no matching EMC found
      }
      operands.length = 0;
      dictMcid = null;
      pendingStart = null;
    }
    return null;
  }

  /**
   * Decodes a PDF literal-string token's raw source text (including
   * surrounding parens and any backslash escapes -- PDF32000-1:2008
   * 7.3.4.2) into its printable-ASCII-only content, dropping any byte
   * outside 0x20-0x7E. Handles octal escapes (\ddd, 1-3 digits) explicitly
   * -- confirmed real and necessary live: a naive single-char-escape-only
   * decoder mangles \037 into the literal digit characters "0", "3", "7"
   * instead of the single control-range byte 0x1F it actually represents,
   * which this method would then correctly drop as non-printable instead
   * of leaking as garbage digits into the assembled alt text.
   *
   * Dropping non-printable bytes outright (rather than keeping them) is
   * deliberate: a custom symbol/math font's own Encoding/Differences array
   * can remap ANY byte value to ANY glyph (fraction bars, brackets, sized
   * to fit the surrounding formula), and this method has no access to that
   * font's own table -- keeping them would silently fabricate characters
   * that were never really there.
   */
  private decodePrintableAsciiOnly(raw: string): string {
    const inner = raw.slice(1, -1); // strip surrounding ( )
    let out = '';
    for (let i = 0; i < inner.length; i++) {
      let byte: number;
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const c = inner[i + 1];
        if (c >= '0' && c <= '7') {
          let oct = c;
          let j = i + 2;
          for (let k = 0; k < 2 && j < inner.length && inner[j] >= '0' && inner[j] <= '7'; k++, j++) oct += inner[j];
          byte = parseInt(oct, 8) & 0xff;
          i = j - 1;
        } else if (c === 'n') { byte = 10; i++; }
        else if (c === 'r') { byte = 13; i++; }
        else if (c === 't') { byte = 9; i++; }
        else if (c === 'b') { byte = 8; i++; }
        else if (c === 'f') { byte = 12; i++; }
        else if (c === '\n') { i++; continue; } // line continuation, no byte
        else { byte = c.charCodeAt(0); i++; } // \), \(, \\, or any other escaped char -> itself
      } else {
        byte = inner.charCodeAt(i);
      }
      if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    }
    return out;
  }

  /**
   * Resolves the ParentTree "page array" (the flat list of MCID -> real-
   * content-or-StructElem entries for one page) for a given page number,
   * handling BOTH shapes confirmed real across this codebase's own
   * documents: a flat /Nums array on /ParentTree itself (X2), and a
   * hierarchical /Kids number tree with per-node /Limits ranges
   * (T2.pdf) -- unlike resolveParentTreeNumsArray (used by
   * extendParentTree to WRITE a new entry), which deliberately bails on the
   * hierarchical shape since no confirmed-real case needed writing into one
   * yet, this is READ-ONLY and a genuinely different, simpler need: locating
   * an EXISTING entry, not adding a new one. Returns null (never throws) on
   * any resolution failure -- callers already expect a possibly-missing
   * page array.
   */
  private resolveParentTreePageArray(doc: PDFDocument, pageNumber: number): PDFArray | null {
    return parentTreePageArray(doc, pageNumber);
  }

  /**
   * Reattaches a figure caption's /Story wrapper into the structure tree --
   * see pdf-figure-caption-tree.validator.ts's own header comment for the
   * real defect this fixes (confirmed on T2.pdf: 66 of 75 real
   * /fc caption StructElems tagged in the content stream and correctly
   * cross-referenced in /ParentTree, but never linked into any parent's /K
   * array -- invisible to any top-down reader). Handles TWO confirmed-real
   * reading-order conventions, tried in this order:
   *
   * 1. Caption FOLLOWS its figure by MCID (T2.pdf: 66/66 real
   *    cases share one exact shape, verified before writing this fix
   *    rather than assumed):
   *
   *      [[grandparent, K: array, multiple children]]
   *        -> [Sect, K: bare (single child), P: grandparent]
   *             -> [Figure]
   *        -> ... (the /fc's own /Story wrapper belongs HERE, right after Sect)
   *
   *    i.e. the /Figure immediately preceding the caption (by MCID, on the
   *    SAME page) is always wrapped in its own single-child /Sect, and that
   *    /Sect always has a real /P pointing at a genuine multi-child
   *    container -- the correct reattachment point, confirmed identical
   *    across all 66 real cases. Uses insertIntoKidsAfter (already-
   *    established anchor-relative insertion) to splice the /Story in
   *    immediately after its Figure's /Sect, preserving reading-order
   *    proximity, then sets the /Story's own /P (missing entirely on every
   *    real case) to the grandparent.
   *
   * 2. Caption PRECEDES its figure(s) by MCID -- no /Figure appears before
   *    it anywhere on the page (confirmed real on T3: 42
   *    captions, every one of them MCID-numbered before the figure(s) they
   *    caption). This is NOT just the first convention with the search
   *    direction flipped -- the correct target is a different parent
   *    entirely, confirmed from 8/8 already-correctly-attached captions
   *    elsewhere in this SAME document sharing this exact "no preceding
   *    figure" shape: the nearest FOLLOWING /Figure's own direct parent is
   *    a self-contained figure-group /Sect (either a bare ref to one
   *    Figure, or an array of ONLY /Figure children -- no heading or
   *    paragraph siblings mixed in), and the caption's /Story belongs
   *    INSIDE that same /Sect, as the LAST child after all its sibling
   *    /Figure elements -- not beside the /Sect under a grandparent.
   *
   * Bails (does not guess) when: the element id doesn't resolve to a real
   * /fc at the expected position (the document changed since the issue was
   * generated), the /fc's own /P doesn't point at a real /Story, no
   * /Figure exists on the page in either direction, or either convention's
   * parent shape doesn't match exactly what was verified above -- each a
   * genuinely different document shape this fix hasn't been verified
   * against, matching this file's established convention.
   */
  reattachFigureCaption(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const m = /^caption_p(\d+)_mc(\d+)$/.exec(issue.element ?? '');
        if (!m) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` });
          continue;
        }
        const pageNumber = parseInt(m[1], 10);
        const captionMcid = parseInt(m[2], 10);

        const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
        if (!pageArr) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No ParentTree page array found for page ${pageNumber}` });
          continue;
        }
        const pageArrRaw = pageArr.asArray();

        const fcEntry = pageArrRaw[captionMcid];
        if (!(fcEntry instanceof PDFRef)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No real StructElem at MCID ${captionMcid} on page ${pageNumber}` });
          continue;
        }
        const fcDict = doc.context.lookup(fcEntry, PDFDict);
        const fcType = fcDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (fcType !== 'fc') {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `MCID ${captionMcid} on page ${pageNumber} is not a /fc caption (found /${fcType})` });
          continue;
        }

        const storyPRaw = fcDict!.get(PDFName.of('P'));
        if (!(storyPRaw instanceof PDFRef)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Caption /fc has no /P pointing at its /Story wrapper' });
          continue;
        }
        const storyRef = storyPRaw;
        const storyDict = doc.context.lookup(storyRef, PDFDict);
        const storyType = storyDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (!storyDict || storyType !== 'Story') {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Caption's /P does not resolve to a real /Story (found /${storyType})` });
          continue;
        }
        // CodeRabbit finding on PR #592, confirmed real: the /fc -> /Story
        // link was only verified in the UP direction (/fc's own /P) --
        // never cross-checked that /Story's own /K actually references
        // THIS /fc back. /Story /K is a bare ref for a single-caption story
        // (59/66 real cases), but a real /Story can also wrap MULTIPLE /fc
        // children as an array (7/66 real cases -- e.g. a two-part
        // caption split across two /fc paragraphs) -- both confirmed live,
        // so both are accepted; a corrupted or genuinely different shape
        // (neither) still isn't trusted on the /P pointer alone.
        const storyK = storyDict.get(PDFName.of('K'));
        const storyReferencesFc = storyK instanceof PDFRef
          ? storyK.objectNumber === fcEntry.objectNumber
          : storyK instanceof PDFArray
            ? storyK.asArray().some(item => item instanceof PDFRef && item.objectNumber === fcEntry.objectNumber)
            : false;
        if (!storyReferencesFc) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Story\'s /K does not reference this /fc back -- unverified shape, declining rather than guessing' });
          continue;
        }

        // Nearest preceding /Figure on the SAME page, by MCID.
        let bestFigureMcid = -1;
        let bestFigureRef: PDFRef | null = null;
        for (let i = 0; i < Math.min(captionMcid, pageArrRaw.length); i++) {
          const entry = pageArrRaw[i];
          if (!(entry instanceof PDFRef)) continue;
          const resolved = doc.context.lookup(entry);
          if (!(resolved instanceof PDFDict)) continue;
          if (resolved.get(PDFName.of('S'))?.toString() !== '/Figure') continue;
          if (i > bestFigureMcid) { bestFigureMcid = i; bestFigureRef = entry; }
        }

        // Nearest following /Figure on the SAME page, by MCID.
        let fwdFigureRef: PDFRef | null = null;
        for (let i = captionMcid + 1; i < pageArrRaw.length; i++) {
          const entry = pageArrRaw[i];
          if (!(entry instanceof PDFRef)) continue;
          const resolved = doc.context.lookup(entry);
          if (!(resolved instanceof PDFDict)) continue;
          if (resolved.get(PDFName.of('S'))?.toString() !== '/Figure') continue;
          fwdFigureRef = entry;
          break;
        }

        // Four attempts, tried in this priority order, each against
        // whichever neighbor(s) exist. Priorities 1-2 are the two original,
        // separately-verified conventions (T2.pdf's 66/66
        // "caption follows a single-figure /Sect" cases; T3_
        // T3's 42/42 "caption precedes a figure-group /Sect" cases) --
        // this preserves their exact existing priority and mechanics for
        // every already-passing real case. Priority 3 is a NEW
        // generalization confirmed real on 7 further T3
        // cases round 2026-11-22): a multi-figure group's own /Sect is
        // ALREADY correctly captioned by a DIFFERENT /fc elsewhere on the
        // page (visible as an extra, non-Figure child already present), so
        // convention #1/#2 correctly refuse that group as a target -- the
        // caption actually belongs to the OTHER neighbor instead, which may
        // need either convention depending on its own shape (a single-
        // figure /Sect needs grandparent-sibling placement; a multi-figure
        // group needs inside-as-last-child placement, regardless of
        // whether that neighbor is the preceding or following one). Each
        // attempt below is "soft" (falls through to the next on a shape
        // mismatch) except for a confirmed-matching shape whose /Story
        // state is itself corrupted/ambiguous, which stays a hard,
        // immediate decline (trying a different neighbor can't fix a
        // problem with the SAME shared /Story object).
        let fallbackReason: string | null = null;

        if (bestFigureRef) {
          const outcome = this.tryAttachCaptionAsGrandparentSibling(doc, bestFigureRef, storyRef, storyDict);
          if (outcome.kind !== 'soft-decline') {
            results.push({ issueId: issue.id, ...outcome.result });
            continue;
          }
          fallbackReason = outcome.reason;
        }

        if (fwdFigureRef) {
          const outcome = this.tryAttachCaptionInsideFigureGroup(doc, fwdFigureRef, storyRef, storyDict);
          if (outcome.kind !== 'soft-decline') {
            results.push({ issueId: issue.id, ...outcome.result });
            continue;
          }
          fallbackReason = fallbackReason ?? outcome.reason;
        }

        if (bestFigureRef) {
          const outcome = this.tryAttachCaptionInsideFigureGroup(doc, bestFigureRef, storyRef, storyDict);
          if (outcome.kind !== 'soft-decline') {
            results.push({ issueId: issue.id, ...outcome.result });
            continue;
          }
          fallbackReason = fallbackReason ?? outcome.reason;
        }

        results.push({
          issueId: issue.id,
          success: false,
          before: 'unknown',
          after: 'unknown',
          error: fallbackReason ?? `No preceding /Figure found on page ${pageNumber} to anchor the caption near`,
        });
      } catch (err) {
        results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
      }
    }

    return results;
  }

  /**
   * Convention #1 (T2.pdf: 66/66 real cases): candidateFigureRef's
   * own direct parent must be a /Sect wrapping ONLY that figure (bare /K),
   * and that /Sect's own /P must be a genuine multi-child array container.
   * The caption's /Story is spliced in as a sibling immediately after the
   * /Sect, under that grandparent.
   *
   * Returns 'soft-decline' when this candidate's shape simply doesn't match
   * (the caller should try a different candidate/convention), or a
   * definitive 'success'/'hard-decline' once the shape is confirmed to
   * match but the /Story's own attachment state still needs resolving.
   */
  private tryAttachCaptionAsGrandparentSibling(
    doc: PDFDocument,
    candidateFigureRef: PDFRef,
    storyRef: PDFRef,
    storyDict: PDFDict
  ): CaptionAttachOutcome {
    const figureDict = doc.context.lookup(candidateFigureRef, PDFDict);
    const sectPRaw = figureDict?.get(PDFName.of('P'));
    if (!(sectPRaw instanceof PDFRef)) {
      return { kind: 'soft-decline', reason: 'Figure has no /P of its own' };
    }
    const sectRef = sectPRaw;
    const sectDict = doc.context.lookup(sectRef, PDFDict);
    if (!sectDict) {
      return { kind: 'soft-decline', reason: 'Figure\'s /P does not resolve to a real dictionary' };
    }

    // Confirmed real shape: the Figure's own direct parent has EXACTLY one
    // child (itself) -- a genuinely different (already multi-child) parent
    // shape hasn't been verified against real data. CodeRabbit finding on
    // PR #592, confirmed real: the original check only confirmed /Sect /K
    // was NOT an array (a lone-child shape) but never confirmed it's a ref
    // to THIS candidateFigureRef specifically -- subsumed by the stricter
    // exact-match check below (a genuine array still fails the `instanceof
    // PDFRef` half of it).
    const sectK = sectDict.get(PDFName.of('K'));
    if (!(sectK instanceof PDFRef) || sectK.objectNumber !== candidateFigureRef.objectNumber) {
      return { kind: 'soft-decline', reason: 'Figure\'s parent /K does not reference this /Figure (or has multiple children) -- unverified shape, declining rather than guessing' };
    }

    const grandparentPRaw = sectDict.get(PDFName.of('P'));
    if (!(grandparentPRaw instanceof PDFRef)) {
      return { kind: 'soft-decline', reason: 'Figure\'s single-child parent has no /P of its own' };
    }
    const grandparentRef = grandparentPRaw;

    const grandparentDict = doc.context.lookup(grandparentRef, PDFDict);
    const grandparentK = grandparentDict?.get(PDFName.of('K'));
    if (!(grandparentK instanceof PDFArray)) {
      return { kind: 'soft-decline', reason: 'Figure\'s grandparent /K is not an array' };
    }

    // CodeRabbit finding on PR #592, confirmed real: a stale or repeated
    // issue (the same disconnected-caption issue dispatched twice without a
    // fresh audit in between) would previously insert the SAME /Story a
    // second time, corrupting the tree. Idempotent: if the /Story is
    // already exactly where this fix would put it, succeed without
    // mutating; if it's attached ANYWHERE else (a different /P, or present
    // but out of position), decline rather than guess what should happen to
    // it -- a hard decline, since this is about the shared /Story object's
    // OWN state, not about whether this particular candidate qualifies.
    const grandparentKids = grandparentK.asArray();
    const sectIndex = grandparentKids.findIndex(item => item instanceof PDFRef && item.objectNumber === sectRef.objectNumber);
    const storyIndexes = grandparentKids
      .map((item, index) => (item instanceof PDFRef && item.objectNumber === storyRef.objectNumber ? index : -1))
      .filter(index => index >= 0);
    const existingStoryParent = storyDict.get(PDFName.of('P'));
    const alreadyCorrectlyAttached =
      existingStoryParent instanceof PDFRef &&
      existingStoryParent.objectNumber === grandparentRef.objectNumber &&
      sectIndex !== -1 &&
      storyIndexes.length === 1 &&
      storyIndexes[0] === sectIndex + 1;

    if (alreadyCorrectlyAttached) {
      return {
        kind: 'success',
        result: {
          success: true,
          before: 'already attached',
          after: `already attached immediately after its figure's /Sect wrapper (${sectRef.toString()}) under ${grandparentRef.toString()}`,
        },
      };
    }
    if (existingStoryParent !== undefined || storyIndexes.length > 0) {
      return {
        kind: 'hard-decline',
        result: { success: false, before: 'unknown', after: 'unknown', error: 'Story is already attached to the structure tree in an unexpected position -- declining rather than guessing' },
      };
    }

    this.insertIntoKidsAfter(doc, grandparentRef, sectRef, storyRef);
    storyDict.set(PDFName.of('P'), grandparentRef);

    return {
      kind: 'success',
      result: {
        success: true,
        before: 'disconnected from the structure tree',
        after: `reattached as a sibling immediately after its figure's /Sect wrapper (${sectRef.toString()}) under ${grandparentRef.toString()}`,
      },
    };
  }

  /**
   * Convention #2 (T3, confirmed on 42 "caption precedes
   * its figure(s)" cases and 7 further "caption follows a multi-figure
   * group whose /Sect already has a DIFFERENT caption attached" cases):
   * candidateFigureRef's own direct parent must be a self-contained
   * figure-group /Sect -- either a bare ref to one Figure, or an array of
   * ONLY /Figure children (optionally already including this exact /Story
   * in the correct last-child position, for idempotency). The caption's
   * /Story is spliced in INSIDE that same /Sect, as the LAST child.
   *
   * Same soft/hard-decline contract as tryAttachCaptionAsGrandparentSibling
   * above. Deliberately direction-agnostic: the caller may pass either the
   * nearest PRECEDING or the nearest FOLLOWING figure -- the target shape
   * and insertion mechanics are identical either way.
   */
  private tryAttachCaptionInsideFigureGroup(
    doc: PDFDocument,
    candidateFigureRef: PDFRef,
    storyRef: PDFRef,
    storyDict: PDFDict
  ): CaptionAttachOutcome {
    const figureDict = doc.context.lookup(candidateFigureRef, PDFDict);
    const sectPRaw = figureDict?.get(PDFName.of('P'));
    if (!(sectPRaw instanceof PDFRef)) {
      return { kind: 'soft-decline', reason: 'Figure has no /P of its own' };
    }
    const sectRef = sectPRaw;
    const sectDict = doc.context.lookup(sectRef, PDFDict);
    if (!sectDict) {
      return { kind: 'soft-decline', reason: 'Figure\'s /P does not resolve to a real dictionary' };
    }

    const sectK = sectDict.get(PDFName.of('K'));
    let currentKids: PDFRef[];
    if (sectK instanceof PDFRef) {
      if (sectK.objectNumber !== candidateFigureRef.objectNumber) {
        return { kind: 'soft-decline', reason: 'Figure\'s parent /K does not reference this /Figure -- unverified shape, declining rather than guessing' };
      }
      currentKids = [sectK];
    } else if (sectK instanceof PDFArray) {
      const rawKids = sectK.asArray();
      if (rawKids.length === 0 || !rawKids.every((item): item is PDFRef => item instanceof PDFRef)) {
        return { kind: 'soft-decline', reason: 'Figure\'s parent /K is not a pure figure-group container -- unverified shape, declining rather than guessing' };
      }
      currentKids = rawKids as PDFRef[];
    } else {
      return { kind: 'soft-decline', reason: 'Figure\'s parent /K is neither a bare ref nor an array' };
    }

    // Every kid must be a /Figure or (at most one, and only ours) a /Story
    // -- anything else is a genuinely different shape this fix hasn't been
    // verified against.
    const figureKids: PDFRef[] = [];
    const storyKids: PDFRef[] = [];
    let unexpectedKidShape = false;
    for (const kidRef of currentKids) {
      const kidDict = doc.context.lookup(kidRef, PDFDict);
      const kidTag = kidDict?.get(PDFName.of('S'))?.toString();
      if (kidTag === '/Figure') figureKids.push(kidRef);
      else if (kidTag === '/Story') storyKids.push(kidRef);
      else { unexpectedKidShape = true; break; }
    }
    if (unexpectedKidShape || figureKids.length === 0) {
      return { kind: 'soft-decline', reason: 'Figure\'s parent /K is not a pure figure-group container -- unverified shape, declining rather than guessing' };
    }
    if (storyKids.length > 1 || (storyKids.length === 1 && storyKids[0].objectNumber !== storyRef.objectNumber)) {
      return { kind: 'soft-decline', reason: 'Figure group already has a different /Story attached -- unverified shape, declining rather than guessing' };
    }

    const lastKidRef = currentKids[currentKids.length - 1];
    const existingStoryParent = storyDict.get(PDFName.of('P'));

    if (storyKids.length === 1) {
      // Our own /Story is already a kid here -- idempotent only if it's
      // exactly in the last-child position with /P set to this /Sect.
      const alreadyCorrectlyAttached =
        existingStoryParent instanceof PDFRef &&
        existingStoryParent.objectNumber === sectRef.objectNumber &&
        lastKidRef.objectNumber === storyRef.objectNumber;
      if (alreadyCorrectlyAttached) {
        return {
          kind: 'success',
          result: { success: true, before: 'already attached', after: `already attached as the last child of its figure group's /Sect (${sectRef.toString()})` },
        };
      }
      return {
        kind: 'hard-decline',
        result: { success: false, before: 'unknown', after: 'unknown', error: 'Story is already attached to the structure tree in an unexpected position -- declining rather than guessing' },
      };
    }
    if (existingStoryParent !== undefined) {
      return {
        kind: 'hard-decline',
        result: { success: false, before: 'unknown', after: 'unknown', error: 'Story is already attached to the structure tree in an unexpected position -- declining rather than guessing' },
      };
    }

    this.insertIntoKidsAfter(doc, sectRef, lastKidRef, storyRef);
    storyDict.set(PDFName.of('P'), sectRef);

    return {
      kind: 'success',
      result: {
        success: true,
        before: 'disconnected from the structure tree',
        after: `reattached as the last child of its figure group's /Sect (${sectRef.toString()}), covering ${figureKids.length} figure(s)`,
      },
    };
  }

  /**
   * Splices `newRef` into `containerRef`'s own /K array immediately after
   * the bare MCID number `afterMcid` -- the flat-sequence counterpart to
   * insertIntoKidsAfter (which positions relative to a sibling REF's own
   * identity, not a bare MCID value living directly in the array). Throws
   * (never guesses) if containerRef doesn't resolve to a dict, its /K
   * isn't an array, or afterMcid isn't found as a bare number entry in it.
   */
  private insertIntoKidsAfterMcid(doc: PDFDocument, containerRef: PDFRef, afterMcid: number, newRef: PDFRef): void {
    const container = doc.context.lookup(containerRef);
    if (!(container instanceof PDFDict)) {
      throw new Error('insertIntoKidsAfterMcid: container does not resolve to a dictionary');
    }
    const k = container.get(PDFName.of('K'));
    if (!(k instanceof PDFArray)) {
      throw new Error('insertIntoKidsAfterMcid: container /K is not an array -- cannot position relative to a sibling MCID');
    }
    const arr = k.asArray();
    const idx = arr.findIndex(item => item instanceof PDFNumber && item.asNumber() === afterMcid);
    if (idx === -1) {
      throw new Error('insertIntoKidsAfterMcid: afterMcid not found as a bare MCID entry in container /K array');
    }
    k.insert(idx + 1, newRef);
  }

  /**
   * The anchor reattachInlineFigure uses for a disconnected Figure: its
   * numeric MCID neighbours (mcid - 1 and mcid + 1 owned by one element)
   * first; when they give none, content order (disconnected-figure-anchor.ts).
   * Read-only. neighborError carries both reasons when neither gives one.
   */
  private deriveInlineFigureAnchor(
    doc: PDFDocument,
    pageNumber: number,
    figureMcid: number,
    figureEntry: PDFRef,
    figureDict: PDFDict,
    pageArr: PDFArray,
  ): { containerRef: PDFRef | null; contentAnchor: ContentOrderAnchor | null; neighborError: string | null } {
    const pageArrRaw = pageArr.asArray();
    let containerRef: PDFRef | null = null;
    let neighborError: string | null = null;
    if (figureMcid === 0 || figureMcid + 1 >= pageArrRaw.length) {
      neighborError = 'No left and/or right MCID neighbor on this page to anchor reattachment';
    } else {
      const leftEntry = pageArrRaw[figureMcid - 1];
      const rightEntry = pageArrRaw[figureMcid + 1];
      if (!(leftEntry instanceof PDFRef) || !(rightEntry instanceof PDFRef)) {
        neighborError = 'Left or right MCID neighbor does not resolve to a real struct element';
      } else if (leftEntry.objectNumber !== rightEntry.objectNumber) {
        neighborError = 'Left and right MCID neighbors belong to different containers -- ambiguous reattachment point';
      } else {
        containerRef = leftEntry;
      }
    }
    if (!neighborError) return { containerRef, contentAnchor: null, neighborError: null };

    // The numeric neighbours only mean something when the Figure's MCID was
    // numbered in reading order. When they give no anchor, read content
    // order instead: same owner, else the nearest shared ancestor, looking
    // one page over when this page has nothing on a side; else decline.
    const pageRef = doc.getPage(pageNumber - 1).ref;
    const byOrder = contentOrderAnchorForFigure(doc, pageNumber, figureEntry, figureMcidsOnPage(doc, figureDict, pageRef), pageArr);
    if ('anchor' in byOrder) return { containerRef: byOrder.anchor.parentRef, contentAnchor: byOrder.anchor, neighborError: null };
    return { containerRef: null, contentAnchor: null, neighborError: `${neighborError}; by content order: ${byOrder.decline}` };
  }

  /**
   * Which anchor reattachInlineFigure would use for the disconnected Figure
   * an element id names: 'mcid-neighbours', 'content-order', or null (it
   * would decline, or the id doesn't name a disconnected Figure). Read-only;
   * lets the suggestion flag a content-order placement for review.
   */
  inlineFigureAnchorKind(doc: PDFDocument, elementId: string | undefined): 'mcid-neighbours' | 'content-order' | null {
    try {
      const m = /^figure_p(\d+)_mc(\d+)$/.exec(elementId ?? '');
      if (!m) return null;
      const pageNumber = parseInt(m[1], 10);
      const figureMcid = parseInt(m[2], 10);
      const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
      if (!pageArr) return null;
      const figureEntry = pageArr.asArray()[figureMcid];
      if (!(figureEntry instanceof PDFRef)) return null;
      const figureDict = doc.context.lookup(figureEntry, PDFDict);
      if (!figureDict) return null;
      const derived = this.deriveInlineFigureAnchor(doc, pageNumber, figureMcid, figureEntry, figureDict, pageArr);
      if (derived.contentAnchor) return 'content-order';
      return derived.containerRef ? 'mcid-neighbours' : null;
    } catch {
      return null;
    }
  }

  /**
   * Reattaches a small inline /Figure struct element (e.g. an inline math
   * or symbol glyph embedded mid-caption) that's correctly MCID-tagged and
   * ParentTree-cross-referenced but was never linked into any parent's /K
   * array -- the same disconnection SHAPE as reattachFigureCaption's own
   * /fc-caption case, but structurally simpler: no multi-level Sect/Story
   * climb needed. Confirmed real on T2.pdf (round 7 PAC report,
   * pages 73/136/137): all 8 real cases sit inside an already-correct,
   * flat /fc caption /K array (bare MCID numbers interleaved with nested
   * /Span refs, in strict left-to-right reading order) with an exact
   * one-slot gap at the disconnected Figure's own MCID position.
   *
   * Requires BOTH the MCID immediately before and immediately after the
   * gap to resolve (via /ParentTree) to the SAME containing struct
   * element -- confirmed the real, exact shape on all 8 cases -- and that
   * container's own /K array to have a bare-number entry at mcid-1 to
   * splice after. Declines (never guesses) when either neighbor is
   * missing, the two neighbors belong to different containers, or the
   * container's own /K array doesn't have the expected bare MCID entry to
   * anchor on.
   *
   * When the numeric neighbours give no anchor (the Figure's MCID was
   * appended after the page's other MCIDs, so mcid - 1 and mcid + 1 say
   * nothing about its position), the anchor comes from content order
   * instead: see disconnected-figure-anchor.ts. That path also declines
   * rather than guesses.
   */
  reattachInlineFigure(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const m = /^figure_p(\d+)_mc(\d+)$/.exec(issue.element ?? '');
        if (!m) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` }); continue; }
        const pageNumber = parseInt(m[1], 10);
        const figureMcid = parseInt(m[2], 10);

        const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
        if (!pageArr) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No ParentTree page array found for page ${pageNumber}` }); continue; }
        const pageArrRaw = pageArr.asArray();

        const figureEntry = pageArrRaw[figureMcid];
        if (!(figureEntry instanceof PDFRef)) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No struct element found at MCID ${figureMcid} on page ${pageNumber}` }); continue; }
        const figureDict = doc.context.lookup(figureEntry, PDFDict);
        const figureType = figureDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (figureType !== 'Figure') { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Struct element at MCID ${figureMcid} is /${figureType}, not /Figure` }); continue; }

        // Derive the natural reattachment point from this MCID's own left
        // and right neighbors FIRST, independent of the figure's own /P
        // state -- both the idempotency check and the "complete a
        // half-made link" path below need to compare against this same,
        // independently verified target (CodeRabbit finding on PR #594,
        // confirmed real: the original version only ever consulted /P in
        // isolation).
        const derived = this.deriveInlineFigureAnchor(doc, pageNumber, figureMcid, figureEntry, figureDict!, pageArr);
        const containerRef = derived.containerRef;
        const contentAnchor = derived.contentAnchor;
        const neighborError = derived.neighborError;

        const existingP = figureDict!.get(PDFName.of('P'));
        if (existingP instanceof PDFRef) {
          const parentDict = doc.context.lookup(existingP, PDFDict);
          const parentK = parentDict?.get(PDFName.of('K'));
          const parentKids = parentK instanceof PDFArray ? parentK.asArray() : [];
          const alreadyLinked = parentKids.some(item => item instanceof PDFRef && item.objectNumber === figureEntry.objectNumber);

          if (alreadyLinked) {
            // A reciprocal /P <-> /K link only actually fixes reachability
            // if the parent ITSELF is reachable from the structure tree
            // root -- two orphaned elements pointing at each other would
            // otherwise report false success, and a subsequent re-audit
            // would still find the figure disconnected (CodeRabbit finding
            // on PR #594, confirmed real risk).
            if (this.isReachableFromRoot(doc, existingP)) {
              results.push({ issueId: issue.id, success: true, before: 'already attached', after: `already attached under ${existingP.toString()}` });
            } else {
              results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Figure\'s /P and that parent\'s own /K reference each other, but the parent itself is not reachable from the structure tree root -- not actually fixed' });
            }
            continue;
          }

          // /P set but not linked back. Only proceed if it names the SAME
          // container this figure's own MCID neighbors independently
          // derive -- completing a half-made link is safe there (CodeRabbit
          // finding on PR #594, confirmed real: declining outright here was
          // needlessly conservative when the verified anchor point already
          // agrees with the existing /P). Anything else remains an
          // unexpected state this declines rather than guesses.
          if (!containerRef || existingP.objectNumber !== containerRef.objectNumber) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Figure already has a /P, but that parent\'s own /K does not reference it back, and it does not match this figure\'s own natural reattachment point -- declining rather than guessing' });
            continue;
          }
        } else if (!containerRef) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: neighborError! });
          continue;
        }

        if (contentAnchor) {
          const parentDict = doc.context.lookup(contentAnchor.parentRef, PDFDict);
          // /K may be an indirect reference to the array: insert into the array itself.
          const parentKRaw = parentDict?.get(PDFName.of('K'));
          const parentK = parentKRaw instanceof PDFRef ? doc.context.lookup(parentKRaw) : parentKRaw;
          if (!(parentK instanceof PDFArray)) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Container /K is not an array' });
            continue;
          }
          const previousP = figureDict!.get(PDFName.of('P'));
          parentK.insert(contentAnchor.insertIndex, figureEntry);
          figureDict!.set(PDFName.of('P'), contentAnchor.parentRef);
          // Success only when the Figure is now reachable from the root;
          // otherwise undo the insert and say so.
          if (!reachableFromStructRoot(doc, figureEntry)) {
            parentK.remove(contentAnchor.insertIndex);
            if (previousP === undefined) figureDict!.delete(PDFName.of('P'));
            else figureDict!.set(PDFName.of('P'), previousP);
            results.push({ issueId: issue.id, success: false, before: 'disconnected from the structure tree', after: 'unchanged', error: 'Reattached by content order, but the Figure was still not reachable from the structure tree root -- undone' });
            continue;
          }
          results.push({
            issueId: issue.id,
            success: true,
            before: 'disconnected from the structure tree',
            after: contentAnchor.kind === 'same-owner'
              ? `reattached by content order into ${contentAnchor.parentRef.toString()}'s own /K array, between MCIDs ${contentAnchor.leftMcid} and ${contentAnchor.rightMcid}`
              : `reattached by content order into ${contentAnchor.parentRef.toString()}'s own /K array, between the branches holding MCID ${contentAnchor.leftMcid} (page ${contentAnchor.leftPage}) and MCID ${contentAnchor.rightMcid} (page ${contentAnchor.rightPage})`,
          });
          continue;
        }

        // Safety check, CodeRabbit finding on PR #594, confirmed real: the
        // container's own /K array must actually list its bare MCID
        // entries in ascending order for a "found mcid-1, insert right
        // after it" positional splice to mean anything -- an out-of-order
        // array (e.g. [2, 0] with this figure at MCID 1) would otherwise
        // splice into a position that doesn't reflect real reading order.
        const finalContainerRef = containerRef;
        const containerDict = doc.context.lookup(finalContainerRef, PDFDict);
        const containerK = containerDict?.get(PDFName.of('K'));
        if (!(containerK instanceof PDFArray)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Container /K is not an array' });
          continue;
        }
        const bareNumbers = containerK.asArray()
          .filter((item): item is PDFNumber => item instanceof PDFNumber)
          .map(n => n.asNumber());
        const isAscending = bareNumbers.every((n, i) => i === 0 || n > bareNumbers[i - 1]);
        if (!isAscending) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Container /K array\'s own bare MCID entries are not in ascending order -- cannot safely determine a positional insertion point' });
          continue;
        }

        this.insertIntoKidsAfterMcid(doc, finalContainerRef, figureMcid - 1, figureEntry);
        figureDict!.set(PDFName.of('P'), finalContainerRef);

        results.push({
          issueId: issue.id,
          success: true,
          before: 'disconnected from the structure tree',
          after: `reattached into ${finalContainerRef.toString()}'s own /K array, immediately after MCID ${figureMcid - 1}`,
        });
      } catch (err) {
        results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
      }
    }

    return results;
  }

  /**
   * Reattaches a disconnected /TD or /TH table-cell struct element into its
   * containing /TR's own /K array, in correct left-to-right column order --
   * same disconnection SHAPE as reattachInlineFigure above (tagged,
   * ParentTree-cross-referenced, missing from any parent's /K), adapted for
   * one real structural difference: a /TR's own /K array holds TH/TD
   * struct-element REFS (buildTableFromLayout's own column-ordering
   * convention), never bare MCID numbers the way an /fc caption's flat /K
   * array can -- so this anchors splicing on insertIntoKidsAfter's
   * ref-identity shape, not insertIntoKidsAfterMcid's bare-number shape.
   *
   * Confirmed real via direct struct-tree inspection of
   * T4.pdf's remediated output: 5 disconnected /TD
   * elements, each with a clean one-slot gap at its own MCID position.
   *
   * Finding the containing /TR is NOT a direct port of
   * reattachInlineFigure's own "left and right MCID neighbor must be the
   * SAME struct element" technique -- that works for an /fc caption only
   * because multiple MCIDs there funnel to ONE shared owner directly. A
   * table cell owns its OWN MCID, so a row's adjacent cells are naturally
   * DIFFERENT struct elements; requiring them to match would fail on every
   * ordinary multi-column row. Instead: each neighbor cell's own /P is
   * followed to see if it names a /TR, and when both neighbors exist and
   * name one, they must agree -- when only one neighbor exists or only one
   * resolves to a /TR (the orphan is the row's first or last column), that
   * one alone is used. Declines (never guesses) when neither neighbor
   * yields a /TR, the two neighbors disagree, or the row's existing cells'
   * own MCIDs aren't in ascending order.
   */
  reattachTableCell(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const results: FixResult[] = [];

    for (const issue of issues) {
      try {
        const m = /^tablecell_p(\d+)_mc(\d+)$/.exec(issue.element ?? '');
        if (!m) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` }); continue; }
        const pageNumber = parseInt(m[1], 10);
        const cellMcid = parseInt(m[2], 10);

        const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
        if (!pageArr) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No ParentTree page array found for page ${pageNumber}` }); continue; }
        const pageArrRaw = pageArr.asArray();

        const cellEntry = pageArrRaw[cellMcid];
        if (!(cellEntry instanceof PDFRef)) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No struct element found at MCID ${cellMcid} on page ${pageNumber}` }); continue; }
        const cellDict = doc.context.lookup(cellEntry, PDFDict);
        const cellType = cellDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (cellType !== 'TD' && cellType !== 'TH') { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Struct element at MCID ${cellMcid} is /${cellType}, not /TD or /TH` }); continue; }

        // Derive the natural reattachment point from this MCID's own left
        // and right neighbor CELLS' own /TR parent -- see this method's own
        // doc comment for why this differs from reattachInlineFigure's
        // same-ref-on-both-sides technique.
        const trOfNeighbor = (entry: unknown): PDFRef | null => {
          if (!(entry instanceof PDFRef)) return null;
          const neighborDict = doc.context.lookup(entry, PDFDict);
          const p = neighborDict?.get(PDFName.of('P'));
          if (!(p instanceof PDFRef)) return null;
          const pType = doc.context.lookup(p, PDFDict)?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
          return pType === 'TR' ? p : null;
        };

        const leftTr = cellMcid > 0 ? trOfNeighbor(pageArrRaw[cellMcid - 1]) : null;
        const rightTr = cellMcid + 1 < pageArrRaw.length ? trOfNeighbor(pageArrRaw[cellMcid + 1]) : null;

        let containerRef: PDFRef | null = null;
        let neighborError: string | null = null;
        if (leftTr && rightTr) {
          if (leftTr.objectNumber === rightTr.objectNumber) {
            containerRef = leftTr;
          } else {
            neighborError = 'Left and right neighbor cells belong to different rows -- ambiguous reattachment point';
          }
        } else if (leftTr) {
          containerRef = leftTr; // orphan is the row's last column
        } else if (rightTr) {
          containerRef = rightTr; // orphan is the row's first column
        } else {
          neighborError = 'Neither neighbor cell resolves to a /TR-parented sibling to anchor reattachment';
        }

        const existingP = cellDict!.get(PDFName.of('P'));
        if (existingP instanceof PDFRef) {
          const parentDict = doc.context.lookup(existingP, PDFDict);
          const parentK = parentDict?.get(PDFName.of('K'));
          const parentKids = parentK instanceof PDFArray ? parentK.asArray() : [];
          const alreadyLinked = parentKids.some(item => item instanceof PDFRef && item.objectNumber === cellEntry.objectNumber);

          if (alreadyLinked) {
            if (this.isReachableFromRoot(doc, existingP)) {
              results.push({ issueId: issue.id, success: true, before: 'already attached', after: `already attached under ${existingP.toString()}` });
              continue;
            }
            // The cell<->row link is already correct; the row's OWN /P may
            // name a real /Table that's itself just unreachable -- a
            // confirmed real shape on T4 (PR #754's fast-follow, now
            // closed with real recon data -- see
            // reattachOrphanedTableAncestor's own doc comment). A /TR
            // carries no MCID of its own (same reason rowPageAndMcid exists
            // at all -- see its own doc comment), so the repair's anchor
            // position is derived from the row's own TD/TH children, not
            // from any direct ParentTree entry for the /TR itself.
            const trDict = doc.context.lookup(existingP, PDFDict);
            const pageByRef = new Map<string, number>();
            doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
            const rowLocation = trDict ? this.rowPageAndMcid(doc, trDict.get(PDFName.of('K')), pageByRef) : null;
            const tableRef = trDict?.get(PDFName.of('P'));
            const repaired = rowLocation && tableRef instanceof PDFRef
              ? this.reattachOrphanedTableAncestor(doc, tableRef, rowLocation.page, rowLocation.mcid)
              : false;
            if (repaired && tableRef instanceof PDFRef) {
              this.spliceRowIntoTableIfMissing(doc, tableRef, existingP);
            }
            if (repaired && this.isReachableFromRoot(doc, existingP)) {
              results.push({
                issueId: issue.id,
                success: true,
                before: 'disconnected (containing /Table was itself unreachable)',
                after: `cell/row link was already correct; reattached the orphaned /Table ancestor (${(tableRef as PDFRef).toString()}) into the document flow`,
              });
            } else {
              results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Cell\'s /P and that parent\'s own /K reference each other, but the parent itself is not reachable from the structure tree root -- not actually fixed' });
            }
            continue;
          }

          if (!containerRef || existingP.objectNumber !== containerRef.objectNumber) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Cell already has a /P, but that parent\'s own /K does not reference it back, and it does not match this cell\'s own natural reattachment point -- declining rather than guessing' });
            continue;
          }
        } else if (!containerRef) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: neighborError! });
          continue;
        }

        const finalContainerRef = containerRef!;
        const containerDict = doc.context.lookup(finalContainerRef, PDFDict);
        const containerType = containerDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (containerType !== 'TR') {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Natural reattachment point is /${containerType}, not /TR -- declining rather than guessing` });
          continue;
        }
        // Same check the "already linked" branch above already applies
        // before declaring success (:5491) -- this fresh-write branch was
        // missing it, letting it commit a cell<->/TR mutual link that LOOKS
        // internally consistent while the /TR itself is an orphaned island
        // never reachable from /StructTreeRoot. Confirmed live: exactly this
        // shape produced 5 real "Cell's /P and that parent's own /K
        // reference each other, but the parent itself is not reachable"
        // failures on T4, reported by the OTHER branch -- this one
        // never caught its own version of the same defect before writing.
        if (!this.isReachableFromRoot(doc, finalContainerRef)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Natural reattachment point (/TR) is itself not reachable from the structure tree root -- declining rather than reporting a false success' });
          continue;
        }
        const containerK = containerDict?.get(PDFName.of('K'));
        if (!(containerK instanceof PDFArray)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Container (/TR) /K is not an array' });
          continue;
        }

        // Resolve each existing sibling cell's own min-MCID (same technique
        // pdf-table-cell-tree.validator.ts's own bottom-up walk uses), in
        // /K array order -- i.e. column reading order.
        const siblingRefs = containerK.asArray().filter((item): item is PDFRef => item instanceof PDFRef);
        const siblingMcids: Array<{ ref: PDFRef; mcid: number }> = [];
        for (const ref of siblingRefs) {
          const sDict = doc.context.lookup(ref, PDFDict);
          const kRaw = sDict?.get(PDFName.of('K'));
          const mcids: number[] = [];
          if (kRaw instanceof PDFArray) {
            for (const item of kRaw.asArray()) if (item instanceof PDFNumber) mcids.push(item.asNumber());
          } else if (kRaw instanceof PDFNumber) {
            mcids.push(kRaw.asNumber());
          }
          if (mcids.length > 0) siblingMcids.push({ ref, mcid: Math.min(...mcids) });
        }

        // Safety check, same reasoning as reattachInlineFigure's own: a
        // "find the sibling before this MCID" positional splice only means
        // anything if the row's existing cells are themselves in ascending
        // MCID (== column) order.
        const isAscending = siblingMcids.every((s, i) => i === 0 || s.mcid > siblingMcids[i - 1].mcid);
        if (!isAscending) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Row\'s existing cells do not have ascending MCIDs -- cannot safely determine a positional insertion point' });
          continue;
        }

        // Last sibling whose own MCID is still below the orphan's -- insert
        // right after it. None found means the orphan is the row's first
        // column (a case reattachInlineFigure's flat-array splice doesn't
        // need to handle, but a /TD legitimately can be).
        let afterRef: PDFRef | null = null;
        for (const s of siblingMcids) {
          if (s.mcid < cellMcid) afterRef = s.ref; else break;
        }

        if (afterRef) {
          this.insertIntoKidsAfter(doc, finalContainerRef, afterRef, cellEntry);
        } else {
          containerK.insert(0, cellEntry);
        }
        cellDict!.set(PDFName.of('P'), finalContainerRef);

        results.push({
          issueId: issue.id,
          success: true,
          before: 'disconnected from the structure tree',
          after: `reattached into its containing /TR's own /K array (${finalContainerRef.toString()}), in column order`,
        });
      } catch (err) {
        results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
      }
    }

    return results;
  }

  /**
   * Reattaches an existing, fully-built /Table-family element that is
   * itself unreachable from /StructTreeRoot -- NOT creating a new wrapper,
   * splicing the real one back in. Confirmed real shape on
   * T4.pdf (PR #754's own fast-follow, now completed
   * with real recon data): 5 /Table elements with NO /P at all (never
   * linked to anything), each correctly pointed at BY their own /TR (whose
   * own /P already names the table), but never listed back in the table's
   * own /K -- a broken one-way splice on top of a genuinely orphaned
   * table, not two unrelated problems. Both reattachTableCell's
   * "already linked" branch and reattachTableRow's own "existing /P"
   * decline hit this identical shape and, before this method existed,
   * could only decline -- correctly conservative given what each could see
   * in isolation, but now recognized as a safe, specific case to repair.
   *
   * Anchors the reattachment point using the SAME left/right tagged-
   * neighbor technique every other top-level reattach* method in this file
   * uses (retagPlacedPdfAsFigure, reattachTableRow's own wrapper-creation
   * fallback), anchored at the table's own row's (page, MCID) position --
   * the caller's responsibility to supply, since a /Table has no MCID of
   * its own to derive one from.
   *
   * Declines (returns false) rather than guessing whenever: the ref isn't
   * a real /Table-family element, it already has a /P (a different,
   * deeper break this targeted repair doesn't attempt), no safe single
   * neighbor-anchor can be found, or the left/right neighbors disagree --
   * same "decline rather than guess" discipline as every sibling method.
   */
  private reattachOrphanedTableAncestor(
    doc: PDFDocument,
    tableRef: PDFRef,
    anchorPageNumber: number,
    anchorMcid: number,
  ): boolean {
    if (this.isReachableFromRoot(doc, tableRef)) return true;

    const tableDict = doc.context.lookup(tableRef, PDFDict);
    const tableType = tableDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
    if (!tableDict || !tableType || !['Table', 'THead', 'TBody', 'TFoot'].includes(tableType)) return false;

    // A non-empty /P that still isn't reachable is a DIFFERENT, deeper
    // break (e.g. an orphaned THead/TBody wrapper one level further up) --
    // out of scope for this targeted repair; decline rather than guess at
    // an unknown-depth chain.
    if (tableDict.get(PDFName.of('P')) !== undefined) return false;

    const pageArr = this.resolveParentTreePageArray(doc, anchorPageNumber);
    const pageArrRaw = pageArr?.asArray() ?? [];
    const neighborParent = (entry: unknown): PDFRef | null => {
      if (!(entry instanceof PDFRef)) return null;
      const dict = doc.context.lookup(entry, PDFDict);
      const p = dict?.get(PDFName.of('P'));
      return p instanceof PDFRef ? p : null;
    };
    const leftEntry = anchorMcid > 0 ? pageArrRaw[anchorMcid - 1] : undefined;
    const rightEntry = anchorMcid + 1 < pageArrRaw.length ? pageArrRaw[anchorMcid + 1] : undefined;
    const leftParent = neighborParent(leftEntry);
    const rightParent = neighborParent(rightEntry);

    if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) return false;

    let flowParent: PDFRef | null = null;
    let anchorRef: PDFRef | null = null;
    let anchorBefore = false;
    if (rightParent) {
      flowParent = rightParent; anchorRef = rightEntry as PDFRef; anchorBefore = true;
    } else if (leftParent) {
      flowParent = leftParent; anchorRef = leftEntry as PDFRef; anchorBefore = false;
    }
    if (!flowParent || !anchorRef) return false;

    const flowParentK = doc.context.lookup(flowParent, PDFDict)?.get(PDFName.of('K'));
    if (!(flowParentK instanceof PDFArray)) return false;

    if (anchorBefore) {
      this.insertIntoKidsBefore(doc, flowParent, anchorRef, tableRef);
    } else {
      this.insertIntoKidsAfter(doc, flowParent, anchorRef, tableRef);
    }
    tableDict.set(PDFName.of('P'), flowParent);
    return true;
  }

  /**
   * Ensures `trRef` is listed in `tableRef`'s own /K, in correct row order
   * among existing siblings on the same page -- the other half of the
   * broken-splice shape reattachOrphanedTableAncestor's own doc comment
   * describes (the /TR's own /P already names the table; the table's own
   * /K just never listed the /TR back). Reuses rowPageAndMcid for
   * positional ordering, same technique reattachTableRow's own candidates-
   * length-1 success path uses one level up. Builds its own page-ref map
   * rather than taking one from the caller, since both current callers
   * (reattachTableCell, reattachTableRow) don't otherwise need one.
   *
   * Falls back to a plain append (still correct membership-wise, just not
   * guaranteed perfectly ordered) when the row's own position can't be
   * determined or existing siblings aren't cleanly ordered -- never
   * declines outright, since appending a real row to a real table's /K is
   * always safe, just not always optimally placed.
   */
  private spliceRowIntoTableIfMissing(doc: PDFDocument, tableRef: PDFRef, trRef: PDFRef): void {
    const tableDict = doc.context.lookup(tableRef, PDFDict);
    if (!tableDict) return;
    const tableKRaw = tableDict.get(PDFName.of('K'));
    const resolvedK = tableKRaw instanceof PDFRef ? doc.context.lookup(tableKRaw) : tableKRaw;

    // Confirmed real shape on T4: a genuinely never-linked /Table's own
    // /K is MISSING entirely (tableDict.get('K') is undefined), not even
    // an empty array -- it was never given one in the first place, not
    // emptied. Create a fresh one rather than bailing out.
    if (resolvedK === undefined) {
      tableDict.set(PDFName.of('K'), doc.context.obj([trRef]));
      return;
    }
    if (!(resolvedK instanceof PDFArray)) return; // a single bare child or other unexpected shape -- decline rather than guess how to merge it
    const tableK = resolvedK;
    const existing = tableK.asArray();
    if (existing.some((item) => item instanceof PDFRef && item.objectNumber === trRef.objectNumber)) return;

    const pageByRef = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));

    const trDict = doc.context.lookup(trRef, PDFDict);
    const located = trDict ? this.rowPageAndMcid(doc, trDict.get(PDFName.of('K')), pageByRef) : null;
    if (!located) { tableK.push(trRef); return; }

    const siblingMcids: Array<{ ref: PDFRef; mcid: number }> = [];
    for (const ref of existing) {
      if (!(ref instanceof PDFRef)) continue;
      const sDict = doc.context.lookup(ref, PDFDict);
      if (sDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '') !== 'TR') continue;
      const sLocated = this.rowPageAndMcid(doc, sDict.get(PDFName.of('K')), pageByRef);
      if (sLocated && sLocated.page === located.page) siblingMcids.push({ ref, mcid: sLocated.mcid });
    }
    const isAscending = siblingMcids.every((s, i) => i === 0 || s.mcid > siblingMcids[i - 1].mcid);
    if (!isAscending) { tableK.push(trRef); return; }

    let afterRef: PDFRef | null = null;
    for (const s of siblingMcids) {
      if (s.mcid < located.mcid) afterRef = s.ref; else break;
    }
    if (afterRef) {
      this.insertIntoKidsAfter(doc, tableRef, afterRef, trRef);
    } else {
      tableK.insert(0, trRef);
    }
  }

  /**
   * Finds the first (page, MCID) pair reachable from a struct element's
   * own /K subtree -- same technique and same reason as
   * pdf-table-cell-tree.validator.ts's own `firstPageAndMcid` (duplicated
   * locally rather than imported, matching this file's own established
   * convention of keeping structure-tree-walking helpers self-contained
   * per file): a /TR carries neither /Pg nor an own MCID in the
   * confirmed-real document shape, so both detecting it (the validator)
   * and re-locating it later (this writer) have to derive its identity
   * from its TD/TH children the same way.
   */
  private rowPageAndMcid(
    doc: PDFDocument,
    node: unknown,
    pageByRef: Map<string, number>,
    depth = 0,
  ): { page: number; mcid: number } | null {
    if (depth > 10) return null;
    const resolved = node instanceof PDFRef ? doc.context.lookup(node) : node;
    if (resolved instanceof PDFArray) {
      for (const item of resolved.asArray()) {
        const found = this.rowPageAndMcid(doc, item, pageByRef, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (!(resolved instanceof PDFDict)) return null;
    const pgRaw = resolved.get(PDFName.of('Pg'));
    const page = pgRaw instanceof PDFRef ? pageByRef.get(pgRaw.toString()) : undefined;
    const kRaw = resolved.get(PDFName.of('K'));
    const mcids: number[] = [];
    const collectMcids = (n: unknown): void => {
      const r = n instanceof PDFRef ? doc.context.lookup(n) : n;
      if (r instanceof PDFNumber) { mcids.push(r.asNumber()); return; }
      if (r instanceof PDFArray) { for (const item of r.asArray()) collectMcids(item); }
    };
    if (kRaw !== undefined) collectMcids(kRaw);
    if (page !== undefined && mcids.length > 0) return { page, mcid: Math.min(...mcids) };
    if (kRaw !== undefined) {
      const found = this.rowPageAndMcid(doc, kRaw, pageByRef, depth + 1);
      if (found) return found;
    }
    return null;
  }

  /**
   * Reattaches a disconnected /TR table-row struct element into its
   * containing /Table's own /K array, in correct row order -- one level
   * up from reattachTableCell's own /TD-into-/TR case, for the SAME
   * underlying defect: this document's 5 disconnected /TD cells are each
   * already correctly linked to their own /TR (reattachTableCell finds
   * nothing to fix there), but the /TR itself was never linked into its
   * /Table's own /K array. Confirmed real via direct struct-tree
   * inspection of T4.pdf's remediated output: of 5
   * orphaned /TR elements (one per orphaned /TD's own row), 4 are cleanly
   * the missing FIRST (header) row of an otherwise fully-connected,
   * reachable /Table -- this writer's own scope. The 5th (a table with no
   * reachable /Table sibling rows on its page at all) is a genuinely
   * different, harder shape left for manual review rather than guessed at.
   *
   * Locating the orphan is NOT a /ParentTree lookup the way
   * reattachInlineFigure/reattachTableCell/reattachFigureCaption all do --
   * a /TR has no own MCID to be cross-referenced by, so this re-derives
   * each orphan's (page, MCID) identity from its own TD/TH children (via
   * rowPageAndMcid), the same technique
   * pdf-table-cell-tree.validator.ts's own /TR detection pass used to
   * build the issue's `element` id in the first place, and matches
   * against the ENTIRE set of real /TR StructElems in the file (not just
   * currently-orphaned ones) so an already-fixed row re-dispatched without
   * a fresh audit reports a clean "already attached" rather than a
   * confusing "not found".
   *
   * Finding the containing /Table is done by locating every reachable
   * /Table whose own descendant subtree contains a TD/TH on the orphan's
   * page -- requiring EXACTLY ONE match (zero or multiple candidates
   * decline rather than guess, same philosophy as every other bail-out in
   * this file). Within that Table, the insertion point is the last
   * existing /TR sibling whose own min-MCID is still below the orphan's
   * (or index 0 if none -- the orphan is the table's first row), with the
   * same ascending-order safety check reattachTableCell/reattachInlineFigure
   * both already apply to their own siblings before trusting a positional
   * splice.
   */
  reattachTableRow(doc: PDFDocument, issues: AuditIssue[]): FixResult[] {
    const results: FixResult[] = [];

    // A /TR can only ever legitimately have one of these as its /P (PDF/UA
    // requires every /TR to sit inside a /Table or THead/TBody/TFoot
    // ancestor, never bare in document flow -- see both "declining rather
    // than guessing" bail-outs below). Used to recognize the ONE specific,
    // now-identified legacy shape safe to auto-repair: the original, pre-
    // #746 version of this fix spliced orphaned rows straight into a
    // document-flow parent's own /K (a real PAC-caught bug, fixed going
    // forward by #746, but never cleaned up on documents that already had
    // the bad /P written). A /P that resolves to one of THESE types instead
    // is some other, genuinely different /Table-family element -- not this
    // bug's signature -- and still correctly declines.
    const TABLE_FAMILY_TYPES = new Set(['Table', 'THead', 'TBody', 'TFoot']);

    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) {
      return issues.map(issue => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'No /StructTreeRoot found' }));
    }

    const pageByRef = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));

    // Top-down reachable set, built once up front (not per-issue/per-target
    // the way isReachableFromRoot is elsewhere) -- this method needs to
    // classify EVERY real /TR in the file as connected or orphaned, not
    // check one target ref at a time.
    const reachable = new Set<string>();
    const seenWalk = new Set<string>();
    const visitTopDown = (nodeRef: unknown): void => {
      if (nodeRef instanceof PDFRef) {
        const key = nodeRef.toString();
        if (seenWalk.has(key)) return;
        seenWalk.add(key);
        reachable.add(key);
      }
      const node = nodeRef instanceof PDFRef ? doc.context.lookup(nodeRef) : nodeRef;
      if (node instanceof PDFArray) { for (const item of node.asArray()) visitTopDown(item); return; }
      if (!(node instanceof PDFDict)) return;
      const k = node.get(PDFName.of('K'));
      if (k !== undefined) visitTopDown(k);
    };
    visitTopDown(structRoot.get(PDFName.of('K')));

    // Every real /TR in the file, by its derived (page, MCID) identity --
    // reachable or not, so a re-dispatched already-fixed issue resolves to
    // a real, now-reachable row instead of "not found".
    const rowsByKey = new Map<string, PDFRef>();
    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFDict)) continue;
      if (obj.get(PDFName.of('Type'))?.toString() !== '/StructElem') continue;
      if (obj.get(PDFName.of('S'))?.toString().replace(/^\//, '') !== 'TR') continue;
      const located = this.rowPageAndMcid(doc, obj.get(PDFName.of('K')), pageByRef);
      if (!located) continue;
      rowsByKey.set(`${located.page}:${located.mcid}`, ref);
    }

    for (const issue of issues) {
      try {
        const m = /^tablerow_p(\d+)_mc(\d+)$/.exec(issue.element ?? '');
        if (!m) { results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `Unrecognized element id "${issue.element}"` }); continue; }
        const pageNumber = parseInt(m[1], 10);
        const rowMcid = parseInt(m[2], 10);

        const trRef = rowsByKey.get(`${pageNumber}:${rowMcid}`);
        if (!trRef) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No /TR found at page ${pageNumber}, MCID ${rowMcid} -- document may have changed since the issue was generated` });
          continue;
        }
        const trDict = doc.context.lookup(trRef, PDFDict);

        if (reachable.has(trRef.toString())) {
          results.push({ issueId: issue.id, success: true, before: 'already attached', after: 'already attached and reachable from the structure tree root' });
          continue;
        }

        // Find every reachable /Table whose own descendant subtree
        // contains a TD/TH on this exact page -- requiring exactly one
        // match, same "decline rather than guess" philosophy as every
        // other ambiguity check in this file.
        const candidates: PDFRef[] = [];
        const seenTables = new Set<string>();
        const findTables = (nodeRef: unknown): void => {
          if (nodeRef instanceof PDFRef) {
            const key = nodeRef.toString();
            if (seenTables.has(key)) return;
            seenTables.add(key);
          }
          const node = nodeRef instanceof PDFRef ? doc.context.lookup(nodeRef) : nodeRef;
          if (node instanceof PDFArray) { for (const item of node.asArray()) findTables(item); return; }
          if (!(node instanceof PDFDict)) return;
          const s = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
          if (s === 'Table' && nodeRef instanceof PDFRef) {
            let hasMatch = false;
            const seenSub = new Set<string>();
            const scanSubtree = (n2: unknown): void => {
              if (hasMatch) return;
              if (n2 instanceof PDFRef) {
                const key2 = n2.toString();
                if (seenSub.has(key2)) return;
                seenSub.add(key2);
              }
              const nd = n2 instanceof PDFRef ? doc.context.lookup(n2) : n2;
              if (nd instanceof PDFArray) { for (const item of nd.asArray()) scanSubtree(item); return; }
              if (!(nd instanceof PDFDict)) return;
              const ss = nd.get(PDFName.of('S'))?.toString().replace(/^\//, '');
              if (ss === 'TD' || ss === 'TH') {
                const pgRaw = nd.get(PDFName.of('Pg'));
                const pg = pgRaw instanceof PDFRef ? pageByRef.get(pgRaw.toString()) : undefined;
                if (pg === pageNumber) hasMatch = true;
              }
              const kk = nd.get(PDFName.of('K'));
              if (kk !== undefined) scanSubtree(kk);
            };
            scanSubtree(node.get(PDFName.of('K')));
            if (hasMatch) candidates.push(nodeRef);
          }
          const k = node.get(PDFName.of('K'));
          if (k !== undefined) findTables(k);
        };
        findTables(structRoot.get(PDFName.of('K')));

        if (candidates.length === 0) {
          // Document-flow fallback: this row may never have been wrapped in
          // a dedicated /Table at all. Confirmed real case: T4 page 15
          // has a single-cell "table" whose content-stream BDC tag name is
          // informally /Table (the same tag-name-isn't-authoritative
          // pattern this file's Matterhorn 01-004 fix already had to
          // account for), with its real H6/P document-flow neighbors
          // sharing one common parent and no /Table wrapper ever created.
          // Locating that document-flow position uses the same "resolve
          // each neighbor's own parent, require agreement (or use whichever
          // one resolves)" technique reattachTableCell/reattachInlineFigure
          // already use one level down, just without requiring the
          // neighbors to share a TYPE the way those do -- but a /TR can
          // never be inserted AT that position directly: PDF/UA requires
          // every /TR to sit inside a /Table (or THead/TBody/TFoot)
          // ancestor, never bare in document flow alongside /H6/P siblings.
          // A real PAC report caught exactly this: the first version of
          // this fallback inserted the bare /TR straight into the
          // document-flow parent's own /K, which PAC correctly flagged as
          // "Invalid use of a TR structure element" even though the row was
          // technically reachable (this method's own `reachable` check,
          // same as every reachability-only validator in this codebase,
          // has no way to see that). Fixed by creating a minimal single-row
          // /Table wrapper AT that position instead, and reattaching the
          // orphaned /TR as ITS sole child -- the wrapper is new, 1-cell,
          // and real (it wraps genuinely orphaned row content), so none of
          // markTableAsArtifact's "always-empty decorative box" assumptions
          // apply to it.
          const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
          const pageArrRaw = pageArr?.asArray() ?? [];
          const neighborParent = (entry: unknown): PDFRef | null => {
            if (!(entry instanceof PDFRef)) return null;
            const dict = doc.context.lookup(entry, PDFDict);
            const p = dict?.get(PDFName.of('P'));
            return p instanceof PDFRef ? p : null;
          };
          const leftEntry = rowMcid > 0 ? pageArrRaw[rowMcid - 1] : undefined;
          const rightEntry = rowMcid + 1 < pageArrRaw.length ? pageArrRaw[rowMcid + 1] : undefined;
          const leftParent = neighborParent(leftEntry);
          const rightParent = neighborParent(rightEntry);

          let flowParent: PDFRef | null = null;
          let anchorRef: PDFRef | null = null;
          let anchorBefore = false;
          if (leftParent && rightParent && leftParent.objectNumber !== rightParent.objectNumber) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No reachable /Table found with any content on page ${pageNumber}, and its left/right MCID neighbors resolve to different document-flow parents -- ambiguous, declining rather than guessing` });
            continue;
          }
          if (leftParent && rightParent) {
            flowParent = rightParent;
            anchorRef = rightEntry as PDFRef;
            anchorBefore = true;
          } else if (rightParent) {
            flowParent = rightParent;
            anchorRef = rightEntry as PDFRef;
            anchorBefore = true;
          } else if (leftParent) {
            flowParent = leftParent;
            anchorRef = leftEntry as PDFRef;
            anchorBefore = false;
          }

          if (!flowParent || !anchorRef) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `No reachable /Table found with any content on page ${pageNumber}, and its MCID neighbors don't resolve to a usable document-flow parent either -- declining rather than guessing` });
            continue;
          }
          const flowParentDict = doc.context.lookup(flowParent, PDFDict);
          const flowParentK = flowParentDict?.get(PDFName.of('K'));
          if (!(flowParentK instanceof PDFArray)) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Document-flow parent /K is not an array' });
            continue;
          }

          // A /TR can only ever legitimately have a /Table-family /P (never
          // a bare document-flow container like /Document) -- so unlike the
          // positional /Table path below, an orphan's own pre-existing /P
          // is never trustworthy here: it's either unset (a genuine first
          // attempt) or a leftover bare-document-flow link from before this
          // fix existed (exactly the invalid shape being corrected). A /P
          // whose own /S resolves to a NON-table-family type is confirmed
          // to be exactly that legacy signature -- see TABLE_FAMILY_TYPES'
          // own doc comment above -- so it's safe to clear (removeFromKids
          // from its stale parent) and proceed below as if unset, rather
          // than leaving the document permanently stuck. Anything else
          // (unresolvable, or a genuine /Table-family /P) still declines,
          // matching every other reattach* method's "unexpected existing
          // /P" bail-out in this file.
          const existingFlowP = trDict?.get(PDFName.of('P'));
          if (existingFlowP instanceof PDFRef) {
            const existingParentType = doc.context.lookup(existingFlowP, PDFDict)?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
            if (existingParentType && TABLE_FAMILY_TYPES.has(existingParentType)) {
              // A real /Table-family parent that just isn't reachable yet --
              // the same confirmed shape reattachOrphanedTableAncestor's own
              // doc comment describes, now recognized and repaired instead
              // of declined (PR #754's fast-follow, closed with real recon
              // data from this exact document).
              const repaired = this.reattachOrphanedTableAncestor(doc, existingFlowP, pageNumber, rowMcid);
              if (repaired) {
                this.spliceRowIntoTableIfMissing(doc, existingFlowP, trRef);
                if (this.isReachableFromRoot(doc, existingFlowP)) {
                  results.push({
                    issueId: issue.id,
                    success: true,
                    before: 'disconnected (containing /Table was itself unreachable)',
                    after: `row's existing /P was already correct; reattached the orphaned /Table ancestor (${existingFlowP.toString()}) into the document flow`,
                  });
                  continue;
                }
              }
              results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Row already has a /P from a previous attempt -- declining rather than guessing whether it\'s safe to replace' });
              continue;
            }
            if (!existingParentType) {
              results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Row already has a /P from a previous attempt -- declining rather than guessing whether it\'s safe to replace' });
              continue;
            }
            this.removeFromKids(doc, existingFlowP, trRef);
          }

          const pageRef = doc.getPages()[pageNumber - 1]?.ref;
          const wrapperTableObj = doc.context.obj({
            Type: PDFName.of('StructElem'),
            S: PDFName.of('Table'),
            P: flowParent,
            ...(pageRef ? { Pg: pageRef } : {}),
          });
          const wrapperTableRef = doc.context.register(wrapperTableObj as PDFDict);

          if (anchorBefore) {
            this.insertIntoKidsBefore(doc, flowParent, anchorRef, wrapperTableRef);
          } else {
            this.insertIntoKidsAfter(doc, flowParent, anchorRef, wrapperTableRef);
          }
          (doc.context.lookup(wrapperTableRef) as PDFDict).set(PDFName.of('K'), doc.context.obj([trRef]));
          trDict!.set(PDFName.of('P'), wrapperTableRef);

          results.push({
            issueId: issue.id,
            success: true,
            before: 'disconnected from the structure tree',
            after: `reattached inside a new single-row /Table wrapper (${wrapperTableRef.toString()}), spliced into its enclosing document-flow container's own /K array (${flowParent.toString()}) between its confirmed reading-order neighbors`,
          });
          continue;
        }
        if (candidates.length > 1) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: `${candidates.length} reachable /Table candidates found with content on page ${pageNumber} -- ambiguous, declining rather than guessing` });
          continue;
        }
        const tableRef = candidates[0];
        const tableDict = doc.context.lookup(tableRef, PDFDict);
        const tableK = tableDict?.get(PDFName.of('K'));
        if (!(tableK instanceof PDFArray)) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Table /K is not an array' });
          continue;
        }

        // Resolve each existing sibling /TR's own min-MCID, in /K array
        // order -- same technique reattachTableCell uses for its own TD
        // siblings, one level up.
        const siblingRefs = tableK.asArray().filter((item): item is PDFRef => item instanceof PDFRef);
        const siblingMcids: Array<{ ref: PDFRef; mcid: number }> = [];
        for (const ref of siblingRefs) {
          const sDict = doc.context.lookup(ref, PDFDict);
          if (sDict?.get(PDFName.of('S'))?.toString().replace(/^\//, '') !== 'TR') continue;
          const located = this.rowPageAndMcid(doc, sDict.get(PDFName.of('K')), pageByRef);
          if (located && located.page === pageNumber) siblingMcids.push({ ref, mcid: located.mcid });
        }

        const isAscending = siblingMcids.every((s, i) => i === 0 || s.mcid > siblingMcids[i - 1].mcid);
        if (!isAscending) {
          results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Table\'s existing rows on this page do not have ascending MCIDs -- cannot safely determine a positional insertion point' });
          continue;
        }

        // An orphan (not in `reachable`) can still have its own /P already
        // set, e.g. a half-made link from a previous partial write -- only
        // trust it when it already names this SAME determined table,
        // otherwise decline rather than silently overwrite an unexpected
        // existing value, same convention as every other reattach* method
        // in this file. One exception: a /P whose own /S is NOT
        // table-family is the same confirmed legacy signature as the
        // document-flow fallback above (see TABLE_FAMILY_TYPES' own doc
        // comment) -- safe to clear and proceed. A /P naming some OTHER
        // real /Table-family element still declines: moving a row between
        // two genuinely different tables is a real structural judgment
        // call this method should not make on its own.
        const existingP = trDict?.get(PDFName.of('P'));
        if (existingP instanceof PDFRef && existingP.objectNumber !== tableRef.objectNumber) {
          const existingParentType = doc.context.lookup(existingP, PDFDict)?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
          if (!existingParentType || TABLE_FAMILY_TYPES.has(existingParentType)) {
            results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Row already has a /P, but it does not match this row\'s own natural reattachment point -- declining rather than guessing' });
            continue;
          }
          this.removeFromKids(doc, existingP, trRef);
        }

        let afterRef: PDFRef | null = null;
        for (const s of siblingMcids) {
          if (s.mcid < rowMcid) afterRef = s.ref; else break;
        }

        if (afterRef) {
          this.insertIntoKidsAfter(doc, tableRef, afterRef, trRef);
        } else {
          tableK.insert(0, trRef);
        }
        trDict!.set(PDFName.of('P'), tableRef);

        results.push({
          issueId: issue.id,
          success: true,
          before: 'disconnected from the structure tree',
          after: `reattached into its containing /Table's own /K array (${tableRef.toString()}), in row order`,
        });
      } catch (err) {
        results.push({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: err instanceof Error ? err.message : String(err) });
      }
    }

    return results;
  }

  /**
   * True if `targetRef` is reachable via a top-down /K walk from
   * /StructTreeRoot -- the same traversal a screen reader or compliance
   * checker uses, and the same check pdf-inline-figure-tree.validator.ts's
   * own `reachable` set performs. Used by reattachInlineFigure's own
   * idempotency check (see its own doc comment for the CodeRabbit finding
   * this closes): a reciprocal /P <-> /K link between a figure and its
   * parent is not a real fix if the parent itself is still disconnected.
   */
  private isReachableFromRoot(doc: PDFDocument, targetRef: PDFRef): boolean {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return false;
    const targetKey = targetRef.toString();
    const seen = new Set<string>();
    const visit = (nodeRef: unknown): boolean => {
      if (nodeRef instanceof PDFRef) {
        const key = nodeRef.toString();
        if (key === targetKey) return true;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      const node = nodeRef instanceof PDFRef ? doc.context.lookup(nodeRef) : nodeRef;
      if (node instanceof PDFArray) {
        return node.asArray().some(item => visit(item));
      }
      if (!(node instanceof PDFDict)) return false;
      const k = node.get(PDFName.of('K'));
      if (k === undefined) return false;
      return visit(k);
    };
    return visit(structRoot.get(PDFName.of('K')));
  }

  /**
   * Escapes a literal PDF string's special characters per PDF32000-1:2008
   * SS7.3.4.2 -- same exact escaping, and same reason, as pdf-modifier.
   * service.ts's own escapePdfString (not imported from there: that one is
   * private to its own file, and duplicating 2 lines is cheaper than
   * exporting a single-purpose helper across an otherwise-unrelated file
   * boundary -- same tradeoff pdf-link-completeness-writer.ts's own
   * decodePdfStringLiteral already made, in the opposite direction).
   * pdf-lib's own PDFString.of(...) does NOT escape parens/backslashes
   * itself; this fixer's new /Link annotation is the first place in THIS
   * file that writes free text (a URL, extracted from the document's own
   * prose, not fully trusted) into a PDFString.
   */
  private escapeLinkPdfString(text: string): string {
    return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }

  /**
   * Renders a resolved ActualText value for content-stream splicing
   * (fixArtifactActualTextSibling above) as either a plain literal string
   * (escaped) when every character fits in a single Latin-1 byte, or a
   * UTF-16BE hex string (<FEFF...>, the exact convention this codebase's
   * own correctly-tagged ActualText siblings already use -- see that
   * fixer's own test fixture) when it doesn't. A plain literal string
   * byte-truncates anything above U+00FF (0x2022 BULLET & 0xFF = 0x22 =
   * '"') -- latent since this fixer only ever resolved Latin-1-range
   * letters before; surfaced once its own confirmed-encoding ToUnicode
   * fallback started resolving real, confirmed non-Latin-1 characters
   * like bullet (X6.pdf, 2026-11-10).
   * charCodeAt-based iteration already yields correct UTF-16BE code units
   * for an astral (surrogate-pair) character too -- no extra handling
   * needed.
   */
  private actualTextLiteral(text: string): string {
    if (/^[\x00-\xff]*$/.test(text)) {
      return `(${this.escapeLinkPdfString(text)})`;
    }
    let hex = '';
    for (let i = 0; i < text.length; i++) {
      hex += text.charCodeAt(i).toString(16).padStart(4, '0');
    }
    return `<FEFF${hex}>`;
  }

  /**
   * Allocates the next free STANDALONE-object /StructParent key and
   * appends [key, structElementRef] to /StructTreeRoot's own top-level
   * /ParentTree /Nums array -- a SEPARATE PDF mechanism from a page's own
   * MCID-indexed ParentTree array (extendParentTree's own doc comment
   * explains the distinction in full; confirmed via zone-extractor/seam-c/
   * struct-tree-builder.ts's real usage, the only other place in this
   * codebase that assigns a standalone object's /StructParent). Needed
   * because a brand-new annotation (unlike every existing fix in this
   * file, which only ever adds page-content MCIDs) needs its OWN key in
   * this separate space.
   *
   * Calls resolveParentTreeNumsArray purely for its validation side effects
   * (page has /StructParents, struct tree root exists) -- NOT for its
   * returned numsArr/pageKey, which (since findParentTreeLeafNums started
   * walking /Kids) are scoped to whichever ONE leaf covers pageNumber's own
   * key. That scope is wrong for this method's actual job: a brand-new
   * STANDALONE /StructParent key lives in a document-wide keyspace shared
   * across every leaf, unrelated to any one page's own MCID-indexed
   * entries (see this method's own header doc comment on the two-
   * mechanisms distinction) -- collectParentTreeLeaves below walks every
   * leaf, not just one.
   *
   * The key is computed as max(existing /ParentTreeNextKey, 1 + the
   * highest key anywhere in ANY leaf's /Nums) -- self-healing against a
   * stale or missing counter rather than trusting it blindly, since this
   * is the first place in this codebase that both READS and WRITES this
   * specific counter for a brand-new standalone key (extendParentTree only
   * ever reads it, and only ever raises it defensively). Validates the
   * computed key isn't already present in ANY leaf before mutating
   * anything -- should never actually fire given the computation above,
   * but costs nothing and matches this file's established paranoia.
   *
   * On a hierarchical tree, the new [key, ref] pair is appended into
   * whichever leaf currently has the HIGHEST /Limits upper bound -- since
   * `key` is, by construction, guaranteed to exceed every existing key
   * anywhere in the tree, it always belongs "after" everything, i.e. in
   * that trailing leaf, whose own /Limits[1] is widened to `key` first
   * (a minimal, always-valid local repair -- never overlaps a sibling
   * leaf's range, since every sibling's own upper bound is, by definition,
   * lower). Only on the single-leaf (flat, non-hierarchical) shape is this
   * exactly the original behavior, unchanged. Confirmed as a real,
   * necessary fix, not a hypothetical: without it, this method silently
   * wrote a new key into whatever ONE leaf resolveParentTreeNumsArray
   * happened to resolve for pageNumber, producing a leaf whose own /Nums
   * violated its own /Limits -- reproduced against a synthetic multi-leaf
   * tree mirroring T1's real shape before this fix existed.
   */
  private appendAnnotationParentTreeEntry(doc: PDFDocument, pageNumber: number, structElementRef: PDFRef): number {
    this.resolveParentTreeNumsArray(doc, pageNumber);
    const structRoot = this.getStructTreeRoot(doc)!;

    const parentTreeRaw = structRoot.get(PDFName.of('ParentTree'));
    const parentTreeLooked = parentTreeRaw instanceof PDFRef ? doc.context.lookup(parentTreeRaw) : parentTreeRaw;
    if (!(parentTreeLooked instanceof PDFDict)) {
      throw new Error('appendAnnotationParentTreeEntry: /StructTreeRoot /ParentTree does not resolve to a dictionary');
    }
    const leaves = this.collectParentTreeLeaves(doc, parentTreeLooked);
    if (leaves.length === 0) {
      throw new Error('appendAnnotationParentTreeEntry: /ParentTree has no leaf (/Nums-bearing) node to append into');
    }

    let highestKey = -1;
    for (const leaf of leaves) {
      const leafNumsRaw = leaf.dict.get(PDFName.of('Nums'));
      const leafNums = leafNumsRaw instanceof PDFRef ? doc.context.lookup(leafNumsRaw) : leafNumsRaw;
      if (!(leafNums instanceof PDFArray)) continue;
      const raw = leafNums.asArray();
      for (let i = 0; i < raw.length; i += 2) {
        const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
        if (keyObj instanceof PDFNumber && keyObj.asNumber() > highestKey) highestKey = keyObj.asNumber();
      }
    }
    const nextKeyRaw = structRoot.get(PDFName.of('ParentTreeNextKey'));
    const nextKeyResolved = nextKeyRaw instanceof PDFRef ? doc.context.lookup(nextKeyRaw) : nextKeyRaw;
    const counterKey = nextKeyResolved instanceof PDFNumber ? nextKeyResolved.asNumber() : 0;
    const key = Math.max(counterKey, highestKey + 1);

    for (const leaf of leaves) {
      const leafNumsRaw = leaf.dict.get(PDFName.of('Nums'));
      const leafNums = leafNumsRaw instanceof PDFRef ? doc.context.lookup(leafNumsRaw) : leafNumsRaw;
      if (!(leafNums instanceof PDFArray)) continue;
      const raw = leafNums.asArray();
      for (let i = 0; i < raw.length; i += 2) {
        const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
        if (keyObj instanceof PDFNumber && keyObj.asNumber() === key) {
          throw new Error(`appendAnnotationParentTreeEntry: ParentTree already has an entry at key ${key} -- computed key was not actually free`);
        }
      }
    }

    // Pick the target leaf: the single leaf when the tree isn't
    // hierarchical at all, otherwise whichever leaf's /Limits reaches
    // highest -- the new key, exceeding every existing key, always
    // belongs there. A hierarchical leaf with no /Limits of its own is a
    // malformed shape this method declines on rather than guesses at.
    let targetLeaf = leaves[0];
    if (leaves.length > 1) {
      for (const leaf of leaves) {
        if (!leaf.limits) {
          throw new Error("appendAnnotationParentTreeEntry: a /ParentTree leaf node has no /Limits -- can't determine ordering among several leaves");
        }
        if (!targetLeaf.limits || leaf.limits[1] > targetLeaf.limits[1]) targetLeaf = leaf;
      }
    }

    const targetNumsRaw = targetLeaf.dict.get(PDFName.of('Nums'));
    const targetNums = (targetNumsRaw instanceof PDFRef ? doc.context.lookup(targetNumsRaw) : targetNumsRaw) as PDFArray;
    const raw = targetNums.asArray();

    let insertPos = raw.length;
    for (let i = 0; i < raw.length; i += 2) {
      const keyObj = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
      if (keyObj instanceof PDFNumber && keyObj.asNumber() > key) { insertPos = i; break; }
    }
    targetNums.insert(insertPos, structElementRef);
    targetNums.insert(insertPos, PDFNumber.of(key));

    if (targetLeaf.limits && key > targetLeaf.limits[1]) {
      targetLeaf.dict.set(PDFName.of('Limits'), doc.context.obj([targetLeaf.limits[0], key]));
    }
    structRoot.set(PDFName.of('ParentTreeNextKey'), PDFNumber.of(key + 1));

    return key;
  }

  /**
   * Every leaf (/Nums-bearing) node reachable from a /ParentTree (sub)tree,
   * in /Kids order, recursing through any depth of intermediate nodes --
   * the read side appendAnnotationParentTreeEntry needs to compute a
   * document-wide highest key and pick the trailing leaf, unlike
   * findParentTreeLeafNums's single-target walk (which stops at the first
   * /Limits-matching leaf for one specific page key). `limits` is null
   * when the node carries no /Limits of its own (legal and expected for
   * the single root leaf of a flat, non-hierarchical tree, which has
   * nothing to bound against) or when /Limits is present but malformed.
   */
  private collectParentTreeLeaves(doc: PDFDocument, node: PDFDict): Array<{ dict: PDFDict; limits: [number, number] | null }> {
    const readLimits = (): [number, number] | null => {
      const limitsRaw = node.get(PDFName.of('Limits'));
      const limits = limitsRaw instanceof PDFRef ? doc.context.lookup(limitsRaw) : limitsRaw;
      if (!(limits instanceof PDFArray) || limits.size() !== 2) return null;
      const lo = limits.get(0);
      const hi = limits.get(1);
      const loResolved = lo instanceof PDFRef ? doc.context.lookup(lo) : lo;
      const hiResolved = hi instanceof PDFRef ? doc.context.lookup(hi) : hi;
      if (!(loResolved instanceof PDFNumber) || !(hiResolved instanceof PDFNumber)) return null;
      return [loResolved.asNumber(), hiResolved.asNumber()];
    };

    if (node.get(PDFName.of('Nums'))) {
      return [{ dict: node, limits: readLimits() }];
    }

    const kidsRaw = node.get(PDFName.of('Kids'));
    if (!kidsRaw) return [];
    const kidsLooked = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
    if (!(kidsLooked instanceof PDFArray)) return [];

    const leaves: Array<{ dict: PDFDict; limits: [number, number] | null }> = [];
    for (const kidRaw of kidsLooked.asArray()) {
      const kidDict = kidRaw instanceof PDFRef ? doc.context.lookup(kidRaw) : kidRaw;
      if (!(kidDict instanceof PDFDict)) continue;
      leaves.push(...this.collectParentTreeLeaves(doc, kidDict));
    }
    return leaves;
  }

  /**
   * Parses a /ToUnicode CMap's own bfchar/bfrange blocks into a real
   * byte-code -> decoded-Unicode-TEXT map -- NOT just which codes are
   * covered (unlike font-tounicode.service.ts's own parseExistingCMapCodes,
   * built for a different purpose: checking coverage, not reading values).
   * A destination value is one or more UTF-16BE code units per
   * PDF32000-1:2008's own CMap spec -- exactly how a single glyph code can
   * represent a multi-character ligature (e.g. "fi" decodes as the TWO-
   * character destination <0066 0069>, not one). Single-byte (0x00-0xFF)
   * source codes only, matching pdf-link-completeness-writer.ts's own
   * simple-font-only scope. Same regex-based parsing style as
   * font-tounicode.service.ts's own parseExistingCMapCodes (not a full
   * CMap-language parser) -- an established, already-proven-in-production
   * approach in this codebase for reading a real embedded font's real
   * CMap.
   */
  private parseToUnicodeCMapValues(cmapText: string): Map<number, string> {
    const map = new Map<number, string>();
    const decodeHexDest = (hex: string): string => {
      let out = '';
      for (let i = 0; i + 4 <= hex.length; i += 4) {
        out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
      }
      return out;
    };

    for (const m of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of m[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        if (pair[1].length > 2) continue; // multi-byte source code -- out of scope (simple fonts only)
        map.set(parseInt(pair[1], 16), decodeHexDest(pair[2]));
      }
    }
    for (const m of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      // Array form: <lo> <hi> [<d0> <d1> ...] -- each source code gets its OWN explicit destination.
      for (const rangeArr of m[1].matchAll(/<([0-9a-fA-F]{1,2})>\s*<([0-9a-fA-F]{1,2})>\s*\[([\s\S]*?)\]/g)) {
        const lo = parseInt(rangeArr[1], 16);
        const dests = [...rangeArr[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((d) => decodeHexDest(d[1]));
        dests.forEach((text, i) => map.set(lo + i, text));
      }
      // Scalar form: <lo> <hi> <dest> -- dest's LAST UTF-16 unit increments per source code.
      for (const rangeScalar of m[1].matchAll(/<([0-9a-fA-F]{1,2})>\s*<([0-9a-fA-F]{1,2})>\s*<([0-9a-fA-F]+)>/g)) {
        const lo = parseInt(rangeScalar[1], 16);
        const hi = parseInt(rangeScalar[2], 16);
        if (hi < lo || hi - lo > 0xff) continue; // malformed/unexpectedly huge range -- ignore rather than loop forever
        const destHex = rangeScalar[3];
        const prefix = decodeHexDest(destHex.slice(0, -4));
        const lastUnit = parseInt(destHex.slice(-4), 16);
        for (let c = lo; c <= hi; c++) map.set(c, prefix + String.fromCharCode(lastUnit + (c - lo)));
      }
    }
    return map;
  }

  /**
   * Builds a GlyphTextResolver (pdf-link-completeness-writer.ts's own
   * type) for a single page: given a font's own resource-dictionary tag
   * name (e.g. "/T1_2", the SAME name a `Tf` operator references) and a
   * single byte code, returns that font's own /ToUnicode-CMap-mapped
   * Unicode text for that code, or null when the font has no usable
   * /ToUnicode CMap, or the code isn't covered by it -- callers fall back
   * to the raw byte's own Latin-1 interpretation in that case (today's
   * existing behavior, unchanged for any document/font that doesn't need
   * this). Each font's own map is built at most once per call to this
   * method (cached by tag name) -- cheap insurance against a page with
   * several LINK-MISSING-ANNOTATION issues re-parsing the SAME font's CMap
   * once per issue (real shape: X3.pdf's own page 102 has
   * 6).
   *
   * Real incident this exists to fix: X3.pdf's own
   * embedded Type1 subset fonts (ACaslonPro Regular/Italic) encode
   * typographic ligatures (fi, fl, ff, Th) as custom single-byte glyph
   * codes -- standard PDF subsetting, confirmed live (and confirmed NOT a
   * fixed, reusable table: the SAME ligature maps to a DIFFERENT byte code
   * in the Regular vs Italic subset, each subsetted font getting its own
   * independent encoding). Reading each font's own, already-present
   * /ToUnicode CMap (PDF32000-1:2008's own designed-for-this-exact-purpose
   * mechanism) is both simpler and more broadly correct than re-deriving
   * glyph names via /Differences + the Adobe Glyph List, which
   * font-tounicode.service.ts's OWN buildCodeMap does for the OPPOSITE
   * direction (writing a NEW CMap for a font that lacks one entirely) --
   * that reverse-engineering doesn't apply here, since these fonts already
   * have a real CMap to just read.
   */
  private buildGlyphTextResolver(doc: PDFDocument, pageNumber: number): GlyphTextResolver {
    const page = doc.getPage(pageNumber - 1);
    const resourcesRaw = page.node.get(PDFName.of('Resources'));
    const resources = resourcesRaw instanceof PDFRef ? doc.context.lookup(resourcesRaw, PDFDict) : resourcesRaw instanceof PDFDict ? resourcesRaw : null;
    const fontsRaw = resources?.get(PDFName.of('Font'));
    const fonts = fontsRaw instanceof PDFRef ? doc.context.lookup(fontsRaw, PDFDict) : fontsRaw instanceof PDFDict ? fontsRaw : null;

    const cache = new Map<string, Map<number, string> | null>();

    const buildMapFor = (fontTag: string): Map<number, string> | null => {
      const fontRef = fonts?.get(PDFName.of(fontTag.replace(/^\//, '')));
      const fontDict = fontRef instanceof PDFRef ? doc.context.lookup(fontRef, PDFDict) : fontRef instanceof PDFDict ? fontRef : null;
      if (!fontDict) return null;
      const toUnicodeRaw = fontDict.get(PDFName.of('ToUnicode'));
      const toUnicodeStream = toUnicodeRaw instanceof PDFRef ? doc.context.lookup(toUnicodeRaw) : toUnicodeRaw;
      if (!(toUnicodeStream instanceof PDFRawStream)) return null;
      let cmapText: string;
      try {
        cmapText = Buffer.from(decodePDFRawStream(toUnicodeStream).decode()).toString('latin1');
      } catch {
        return null;
      }
      return this.parseToUnicodeCMapValues(cmapText);
    };

    return (fontTag: string, byteCode: number): string | null => {
      let map = cache.get(fontTag);
      if (map === undefined) {
        map = buildMapFor(fontTag);
        cache.set(fontTag, map);
      }
      return map?.get(byteCode) ?? null;
    };
  }

  /**
   * A page font's own declared base encoding name (e.g. "/WinAnsiEncoding"),
   * read directly from its /Encoding entry -- either a bare Name, or an
   * Encoding dictionary's own /BaseEncoding. Returns undefined when there's
   * no explicit declaration at all (a symbolic font, or a nonsymbolic one
   * relying on its own built-in encoding per PDF32000 9.6.6.2) -- NOT a
   * guessed default, since StandardEncoding/MacRomanEncoding/WinAnsiEncoding
   * disagree on what several byte codes mean (confirmed via
   * font-encodings.ts's own tables: byte 149 alone is bullet under
   * WinAnsiEncoding, unassigned under StandardEncoding, and 'i-dieresis'
   * under MacRomanEncoding) -- only an EXPLICIT declaration makes a
   * byte-code's meaning a confirmed fact rather than an assumption. Used by
   * fixArtifactActualTextSibling's own confirmed-encoding ToUnicode-miss
   * fallback above.
   */
  private fontBaseEncodingName(doc: PDFDocument, pageNumber: number, fontTag: string): string | undefined {
    try {
      const page = doc.getPage(pageNumber - 1);
      const resourcesRaw = page.node.get(PDFName.of('Resources'));
      const resources = resourcesRaw instanceof PDFRef ? doc.context.lookup(resourcesRaw, PDFDict) : resourcesRaw instanceof PDFDict ? resourcesRaw : null;
      const fontsRaw = resources?.get(PDFName.of('Font'));
      const fonts = fontsRaw instanceof PDFRef ? doc.context.lookup(fontsRaw, PDFDict) : fontsRaw instanceof PDFDict ? fontsRaw : null;
      const fontRef = fonts?.get(PDFName.of(fontTag.replace(/^\//, '')));
      const fontDict = fontRef instanceof PDFRef ? doc.context.lookup(fontRef, PDFDict) : fontRef instanceof PDFDict ? fontRef : null;
      if (!fontDict) return undefined;
      let encRaw = fontDict.get(PDFName.of('Encoding'));
      if (encRaw instanceof PDFRef) encRaw = doc.context.lookup(encRaw);
      if (encRaw instanceof PDFName) return encRaw.toString();
      if (encRaw instanceof PDFDict) {
        const base = encRaw.get(PDFName.of('BaseEncoding'));
        return base instanceof PDFName ? base.toString() : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Companion to buildGlyphTextResolver, for the same-operand URL
   * splitter's own font-safety guard (pdf-link-completeness-writer.ts's
   * findUrlSubstringRun): reports whether a font tag resolves to a simple
   * (single-byte) font subtype -- the ONLY kind that module's byte-level
   * cut logic is safe to attempt on. Same SIMPLE_FONT_SUBTYPES set
   * font-tounicode.service.ts already uses for the identical distinction,
   * duplicated locally rather than imported -- a 4-string Set, and this
   * file already duplicates small, self-contained lookups rather than
   * couple to that file's own class (see e.g. parseToUnicodeCMapValues's
   * own doc comment). An unresolvable font tag (missing /Resources, no
   * matching entry, no /Subtype) reports false -- decline rather than
   * guess, matching every other "can't verify" gate in this same fixer.
   */
  private buildSimpleFontChecker(doc: PDFDocument, pageNumber: number): (fontTag: string) => boolean {
    const SIMPLE_FONT_SUBTYPES = new Set(['/Type1', '/TrueType', '/MMType1', '/Type3']);
    const page = doc.getPage(pageNumber - 1);
    const resourcesRaw = page.node.get(PDFName.of('Resources'));
    const resources = resourcesRaw instanceof PDFRef ? doc.context.lookup(resourcesRaw, PDFDict) : resourcesRaw instanceof PDFDict ? resourcesRaw : null;
    const fontsRaw = resources?.get(PDFName.of('Font'));
    const fonts = fontsRaw instanceof PDFRef ? doc.context.lookup(fontsRaw, PDFDict) : fontsRaw instanceof PDFDict ? fontsRaw : null;

    return (fontTag: string): boolean => {
      const fontRef = fonts?.get(PDFName.of(fontTag.replace(/^\//, '')));
      const fontDict = fontRef instanceof PDFRef ? doc.context.lookup(fontRef, PDFDict) : fontRef instanceof PDFDict ? fontRef : null;
      const subtype = fontDict?.get(PDFName.of('Subtype'))?.toString();
      return subtype !== undefined && SIMPLE_FONT_SUBTYPES.has(subtype);
    };
  }

  /**
   * Shared core for LINK-MISSING-ANNOTATION (Matterhorn 28-011) and
   * CROSS-REFERENCE-MISSING-LINK's fixers -- everything from locating
   * `searchText` as a content-stream run through annotation/struct-element
   * creation and rollback is identical regardless of which produced it;
   * only the Action dict attached to the annotation differs (a URI action
   * for a literal URL vs. a GoTo action for an internal destination). See
   * fixLinkMissingAnnotation's own doc comment (below) for the full
   * rationale behind every step -- this extraction changes none of it,
   * only parameterizes `url`/`A` so fixCrossReferenceLink can reuse the
   * exact same, already-proven splicing/ParentTree/rollback logic rather
   * than duplicating it.
   */
  private buildLinkAnnotationFix(
    doc: PDFDocument,
    issue: AuditIssue,
    searchText: string,
    bbox: NonNullable<AuditIssue['boundingBox']>,
    action: { S: PDFName; URI?: PDFString; D?: PDFArray },
    resultAfterLabel: string,
  ): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);

    const resolveGlyphText = this.buildGlyphTextResolver(doc, pageNumber);
    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    let splice: LinkCompletenessSplice | UrlSubstringSplice | null = null;
    let method: 'clean' | 'substring' = 'clean';

    const run = findUrlOperatorRun(originalContent, 0, originalContent.length, searchText, resolveGlyphText);
    if (run) {
      splice = buildLinkCompletenessSplice(originalContent, run, nextMcid);
    } else {
      // Fallback: the text shares its own text-show operand with other
      // prose (the 35.4% bucket the clean path above declines on by
      // design) -- try the same-operand splitter before giving up.
      const isSimpleFont = this.buildSimpleFontChecker(doc, pageNumber);
      const substringRun = findUrlSubstringRun(originalContent, 0, originalContent.length, searchText, resolveGlyphText, isSimpleFont);
      if (substringRun) {
        method = 'substring';
        splice = buildUrlSubstringSplice(originalContent, substringRun, nextMcid);
      }
    }

    if (!splice) {
      return fail(
        'Could not locate this text as a clean run of text-show operators, or safely carve it out of an operand it ' +
        'shares with other prose, on this page -- either already fixed, or a genuinely unsafe shape (a non-simple ' +
        'font at the needed cut point, or a position landing inside a ligature\'s own multi-character expansion) ' +
        'that this fixer declines rather than guesses on -- see pdf-link-completeness-writer.ts'
      );
    }

    return this.applyLinkSplice(
      doc, issue, pageNumber, originalContent, splice, bbox, action,
      resultAfterLabel + (method === 'substring' ? ' (carved out of a shared operand via the same-operand splitter)' : ''),
    );
  }

  /**
   * Derives a meaningful /Contents accessible description for a newly
   * created Link annotation directly from its own /A action -- a URI
   * action describes its real target URL, a GoTo action resolves its
   * destination page ref to that page's own 1-based number among
   * doc.getPages(). Never the page's own visible text (none of applyLinkSplice's
   * 4 callers touch that either). Falls back to a generic description
   * only if the destination page ref genuinely can't be found among the
   * document's own pages -- shouldn't happen given every caller resolves
   * its own dest from this same doc, but declining to guess is still
   * better than a wrong page number.
   */
  private describeLinkDestination(doc: PDFDocument, action: { S: PDFName; URI?: PDFString; D?: PDFArray }): string {
    if (action.URI) {
      return `Link to ${action.URI.decodeText()}`;
    }
    if (action.D) {
      const destPageRef = action.D.get(0);
      if (destPageRef instanceof PDFRef) {
        const pages = doc.getPages();
        const index = pages.findIndex((p) => p.ref.toString() === destPageRef.toString());
        if (index !== -1) return `Link to page ${index + 1}`;
      }
    }
    return 'Link to another location in this document';
  }

  /**
   * Shared tail of buildLinkAnnotationFix -- extracted so fixTocEntryLink
   * (below) can reuse the EXACT same annotation/struct-element creation and
   * rollback logic via a direct-MCID splice (it already knows exactly
   * which MCID to target, via the structure tree rather than a text
   * search -- see fixTocEntryLink's own doc comment), without duplicating
   * ~190 lines of proven, already-shipped splicing code. Pure mechanical
   * extraction: every statement below is unchanged from buildLinkAnnotationFix's
   * own previous single-function body, just taking `pageNumber`/
   * `originalContent`/`splice` as parameters instead of closure locals.
   */
  private applyLinkSplice(
    doc: PDFDocument,
    issue: AuditIssue,
    pageNumber: number,
    originalContent: string,
    splice: LinkCompletenessSplice | UrlSubstringSplice,
    bbox: NonNullable<AuditIssue['boundingBox']>,
    action: { S: PDFName; URI?: PDFString; D?: PDFArray },
    resultAfterLabel: string,
  ): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    // Splitting a span with /ActualText would leave its replacement text on
    // only part of the glyphs (or on none, when the whole span moves into
    // the Link) -- same decline as spliceLinkFragments.
    if (splice.insideActualText) {
      return fail('Text is inside a span with /ActualText (replacement text) -- declining rather than split it');
    }
    if (splice.enclosingMcid === null) {
      return fail(
        'Enclosing content is an untagged /Artifact span (no MCID of its own) -- no natural structure-tree parent ' +
        'to attach the new /Link under; declining rather than guessing'
      );
    }
    const enclosingMcid = splice.enclosingMcid;

    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return fail(`No /ParentTree entry found for page ${pageNumber}`);
    const enclosingRef = pageArr.asArray()[enclosingMcid];
    if (!(enclosingRef instanceof PDFRef)) {
      return fail(`Page ${pageNumber}'s /ParentTree has no struct element at MCID ${enclosingMcid}`);
    }
    const enclosingDict = doc.context.lookup(enclosingRef);
    if (!(enclosingDict instanceof PDFDict)) {
      return fail('Enclosing struct element ref does not resolve to a dictionary');
    }
    // Deliberately NOT cross-checking the enclosing struct element's own /S
    // against splice.enclosingTag (the content-stream's own cosmetic BDC
    // tag-name literal) -- tried first, then removed as a real false-
    // positive source, confirmed live on 34/209 of X3.pdf's
    // own real cases. renameElement (used by fixHeadingHierarchy/
    // fixMultipleH1 to correct a heading-level gap) only ever updates the
    // struct dict's own /S -- it never touches the content stream's BDC tag
    // name, so a heading that's been renamed (e.g. struct /S now /H3, BDC
    // literal still /H6) legitimately disagrees with no actual inconsistency
    // at all: nothing else in this codebase (grepped every validator) ever
    // reads a content-stream tag-name operand for role determination --
    // only a struct element's own /S is spec-authoritative (PDF32000's tag
    // name operand has no defined accessibility semantics beyond marked-
    // content scoping). The /K check right below is the real safety gate:
    // it confirms the struct element pageArr[enclosingMcid] resolves to is,
    // by construction, the UNIQUE element whose own /K still points back at
    // exactly this MCID -- that's sufficient to prove it's the right
    // element to splice into, independent of what its /S happens to say.
    const originalK = enclosingDict.get(PDFName.of('K'));
    // Paragraph-ceiling follow-on (2026-11-06): confirmed live on
    // X3.pdf that all 209 real issues sit in only 28
    // unique paragraphs, so requiring /K to STILL be a bare scalar meant
    // only the first URL per paragraph could ever be fixed -- every other
    // URL in the same paragraph declined here once the first fix widened
    // /K to an array. The invariant that actually matters is unchanged
    // either way: enclosingMcid must be the UNIQUE entry (a bare number,
    // OR the equally-valid MCR-dict form -- see the array branch below)
    // marking exactly where this content sits in the element's own
    // reading order -- whether /K is still that scalar itself, or (an
    // earlier fix on this same paragraph already ran) one entry inside an
    // array of several. Either way the new /Link (and remainder, if any)
    // splice in immediately after that entry's own position.
    let kidsArrayIndex: number | null = null;
    if (originalK instanceof PDFNumber) {
      if (originalK.asNumber() !== enclosingMcid) {
        return fail(
          `Enclosing struct element's own /K is the bare MCID ${originalK.asNumber()}, not the ${enclosingMcid} ` +
          'the splice was built against -- declining rather than guessing at how to merge with whatever else is there now'
        );
      }
    } else if (originalK instanceof PDFArray) {
      const kArr = originalK.asArray();
      const matchingIndices = kArr.reduce<number[]>((acc, item, i) => {
        const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
        if (resolved instanceof PDFNumber && resolved.asNumber() === enclosingMcid) {
          acc.push(i);
        } else if (resolved instanceof PDFDict) {
          // An MCR (Marked Content Reference) dict -- <</Type /MCR /Pg ref
          // /MCID n>>, PDF32000 14.7.4.4 -- carries the same MCID a bare
          // number would, just in the explicit form some authoring tools
          // (confirmed real: Adobe InDesign's own /Story -> /TX export,
          // T1's real MCID 1844) use for content whose own
          // page can differ from the struct element's default /Pg.
          // Matching on /MCID alone, no extra /Pg cross-check, mirrors
          // this file's own established structElemHasMcid -- the page
          // this MCID lives on was already pinned by resolveParentTreePageArray
          // resolving `enclosingRef` out of THIS SPECIFIC page's own
          // /ParentTree entry, before this /K check ever runs, so the
          // MCID value alone is already page-disambiguated.
          const mcidRaw = resolved.get(PDFName.of('MCID'));
          const mcidResolved = mcidRaw instanceof PDFRef ? doc.context.lookup(mcidRaw) : mcidRaw;
          if (mcidResolved instanceof PDFNumber && mcidResolved.asNumber() === enclosingMcid) acc.push(i);
        }
        return acc;
      }, []);
      if (matchingIndices.length !== 1) {
        return fail(
          `Enclosing struct element's own /K is an array containing MCID ${enclosingMcid} ` +
          `${matchingIndices.length} time(s) (expected exactly 1) -- declining rather than guessing where to splice`
        );
      }
      kidsArrayIndex = matchingIndices[0];
    } else {
      return fail(
        'Enclosing struct element\'s own /K is neither a bare MCID nor an array containing one -- declining ' +
        'rather than guessing'
      );
    }

    const page = doc.getPage(pageNumber - 1);
    const pageRef = page.ref;
    const originalAnnotsRaw = page.node.get(PDFName.of('Annots'));
    const existingAnnots = originalAnnotsRaw instanceof PDFRef ? doc.context.lookup(originalAnnotsRaw) : originalAnnotsRaw;
    const existingAnnotRefs = existingAnnots instanceof PDFArray ? existingAnnots.asArray() : [];

    const rect = [
      bbox.x,
      bbox.pageHeight - bbox.y - bbox.height,
      bbox.x + bbox.width,
      bbox.pageHeight - bbox.y,
    ];

    const createdRefs: PDFRef[] = [];
    try {
      const annotDict = doc.context.obj({
        Type: PDFName.of('Annot'),
        Subtype: PDFName.of('Link'),
        Rect: rect,
        Border: [0, 0, 0],
        A: action,
        // Real gap, found live (T1's corpus run, 2026-11-28): every one of
        // this method's 4 callers created the annotation itself but never
        // gave it a /Contents accessible description -- MATTERHORN-28-004's
        // own "neither /Contents nor an /Alt on the enclosing structure
        // element" condition, confirmed on T1's 30 real TOC-link-fix
        // annotations (links_without_contents measured 30, not 0). Derived
        // from `action` itself so it covers all 4 callers from one place.
        Contents: PDFHexString.fromText(this.describeLinkDestination(doc, action)),
      }) as PDFDict;
      const annotRef = doc.context.register(annotDict);
      createdRefs.push(annotRef);

      const objrDict = doc.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef, Pg: pageRef }) as PDFDict;
      const objrRef = doc.context.register(objrDict);
      createdRefs.push(objrRef);

      const linkElemDict = doc.context.obj({
        Type: PDFName.of('StructElem'),
        S: PDFName.of('Link'),
        P: enclosingRef,
        Pg: pageRef,
        K: [PDFNumber.of(splice.linkMcid), objrRef],
      }) as PDFDict;
      const linkRef = doc.context.register(linkElemDict);
      createdRefs.push(linkRef);

      page.node.set(PDFName.of('Annots'), doc.context.obj([...existingAnnotRefs, annotRef]));

      // QC F-21 (Matterhorn 28-008/28-009, PDF32000-1:2008 §12.5/§14.8.4.2):
      // any page getting its first-ever annotation needs /Tabs=/S too, or
      // keyboard/screen-reader tab order is undefined on it -- confirmed
      // real on T2 (T2.pdf, 2026-11-27): every one of the link-
      // creation fixes below used to leave this unset, so the very
      // annotation meant to resolve one Matterhorn checkpoint tripped
      // TAB-ORDER-NOT-STRUCTURE on re-audit. Shared by every caller of this
      // method (buildLinkAnnotationFix and the direct-MCID callers alike),
      // same mechanical set fixTabOrder itself performs.
      page.node.set(PDFName.of('Tabs'), PDFName.of('S'));

      let newContent = originalContent;
      for (const edit of [...splice.edits].sort((a, b) => b.offset - a.offset)) {
        newContent = newContent.slice(0, edit.offset) + edit.text + newContent.slice(edit.offset);
      }
      writePageContent(doc, pageNumber, newContent);

      const newEntries: PDFObject[] = [linkRef];
      if (splice.remainderMcid !== null) newEntries.push(PDFNumber.of(splice.remainderMcid));
      if (kidsArrayIndex !== null) {
        // /K was already an array (a prior fix on this same paragraph) --
        // splice the new entries in right after the existing enclosingMcid
        // entry, preserving reading order, WITHOUT mutating the array
        // object `originalK` itself holds -- so the catch block's plain
        // `enclosingDict.set(..., originalK)` below is still a correct,
        // untouched rollback.
        const existingArr = (originalK as PDFArray).asArray();
        const updatedArr = [
          ...existingArr.slice(0, kidsArrayIndex + 1),
          ...newEntries,
          ...existingArr.slice(kidsArrayIndex + 1),
        ];
        enclosingDict.set(PDFName.of('K'), doc.context.obj(updatedArr));
      } else {
        enclosingDict.set(PDFName.of('K'), doc.context.obj([PDFNumber.of(enclosingMcid), ...newEntries]));
      }

      if (!this.isReachableFromRoot(doc, enclosingRef)) {
        throw new Error('Enclosing struct element is no longer reachable from the structure tree root after splicing -- not committing');
      }

      const parentTreeEntries: Array<{ mcid: number; structElementRef: PDFRef }> = [{ mcid: splice.linkMcid, structElementRef: linkRef }];
      if (splice.remainderMcid !== null) parentTreeEntries.push({ mcid: splice.remainderMcid, structElementRef: enclosingRef });
      this.extendParentTree(doc, pageNumber, parentTreeEntries);

      const structParentKey = this.appendAnnotationParentTreeEntry(doc, pageNumber, linkRef);
      annotDict.set(PDFName.of('StructParent'), PDFNumber.of(structParentKey));
    } catch (err) {
      writePageContent(doc, pageNumber, originalContent);
      if (originalAnnotsRaw !== undefined) page.node.set(PDFName.of('Annots'), originalAnnotsRaw);
      else page.node.delete(PDFName.of('Annots'));
      enclosingDict.set(PDFName.of('K'), originalK);
      for (const ref of createdRefs) this.deleteElement(doc, ref);
      return fail(err instanceof Error ? err.message : String(err));
    }

    return {
      issueId: issue.id,
      success: true,
      before: 'Text with no Link annotation',
      after: resultAfterLabel,
    };
  }

  /**
   * Splices each fragment's text out into its own Link-tagged MCID and
   * puts all of them in ONE Link structure element, placed in the
   * fragments' common parent element right after the first fragment's
   * original MCID entry (Matterhorn 28-001: the Link element holds the
   * link's text, in reading order).
   *
   * Fragments are found by text, in content-stream order: the page must
   * hold exactly `occurrences` matches of the fragment text (see
   * findAllTextRuns) and the one at `ordinal` must have safe cut points.
   * Otherwise the fix declines as stale -- the page changed since the
   * audit, or the stream splits the text differently from pdfjs.
   *
   * `link.kind === 'create'`: a new Link element plus one annotation per
   * fragment rect, all with the same action (multiple OBJRs per Link
   * element are allowed, and one /Rect per line never covers the other
   * column's text the way a union rect would).
   * `link.kind === 'existing'`: an existing Link element (holding only its
   * OBJR(s)) is detached from wherever it was and moved here; its
   * annotations and their /StructParent entries are untouched.
   *
   * All or nothing: any failure restores the page content, /Annots, /Tabs,
   * every /K this touched and the moved element's /P, and clears created
   * objects, and trims the page's ParentTree array back to its length.
   */
  private spliceLinkFragments(
    doc: PDFDocument,
    pageNumber: number,
    fragments: Array<{ text: string; ordinal: number; occurrences: number }>,
    link:
      | { kind: 'create'; action: { S: PDFName; URI?: PDFString; D?: PDFArray }; rects: Array<[number, number, number, number]> }
      | { kind: 'existing'; linkRef: PDFRef },
  ): { ok: true; linkRef: PDFRef } | { ok: false; error: string; thrown?: boolean } {
    if (fragments.length === 0) return { ok: false, error: 'No fragments' };
    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return { ok: false, error: `Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!originalContent) return { ok: false, error: `Page ${pageNumber} has no content stream` };
    const original: string = originalContent;

    const page = doc.getPage(pageNumber - 1);
    const originalAnnots = page.node.get(PDFName.of('Annots'));
    const originalTabs = page.node.get(PDFName.of('Tabs'));
    // The raw /Contents entry (a multi-stream array stays an array) and the
    // ParentTree number tree (annotation keys, /Limits, /ParentTreeNextKey):
    // a decline restores both exactly.
    const originalContents = page.node.get(PDFName.of('Contents'));
    const parentTreeSnapshot = this.snapshotParentTreeNumbers(doc);
    const resolveGlyphText = this.buildGlyphTextResolver(doc, pageNumber);
    const isSimpleFont = this.buildSimpleFontChecker(doc, pageNumber);
    const savedK = new Map<string, { dict: PDFDict; k: PDFObject | undefined }>();
    const saveK = (ref: PDFRef, dict: PDFDict): void => {
      if (!savedK.has(ref.toString())) savedK.set(ref.toString(), { dict, k: dict.get(PDFName.of('K')) });
    };
    const created: PDFRef[] = [];
    const kidsOf = (d: PDFDict): PDFObject[] => {
      const k = d.get(PDFName.of('K'));
      const r = k instanceof PDFRef ? doc.context.lookup(k) : k;
      return r instanceof PDFArray ? r.asArray() : k !== undefined ? [k] : [];
    };
    // The page's ParentTree array, and its length now: rollback trims it
    // back, so a declined fix leaves no trailing slots that would make the
    // next fix on this page fail extendParentTree's contiguity check.
    const pageArrAtStart = this.resolveParentTreePageArray(doc, pageNumber);
    const pageArrSizeAtStart = pageArrAtStart?.size() ?? 0;

    let linkRef: PDFRef;
    let linkDict: PDFDict;
    let linkOriginalP: PDFObject | undefined;
    const existingObjrs: PDFObject[] = [];
    if (link.kind === 'existing') {
      const d = doc.context.lookup(link.linkRef);
      if (!(d instanceof PDFDict)) return { ok: false, error: 'Link element does not resolve to a dictionary' };
      linkRef = link.linkRef;
      linkDict = d;
      linkOriginalP = d.get(PDFName.of('P'));
      saveK(linkRef, linkDict);
      for (const kid of kidsOf(d)) {
        if (!this.isObjrKid(doc, kid)) {
          return { ok: false, error: 'Link element already holds content other than OBJRs -- nothing to move' };
        }
        existingObjrs.push(kid);
      }
    } else {
      linkDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Link') }) as PDFDict;
      linkRef = doc.context.register(linkDict);
      created.push(linkRef);
    }

    const rollback = (error: string): { ok: false; error: string } => {
      if (originalContents !== undefined) page.node.set(PDFName.of('Contents'), originalContents);
      else writePageContent(doc, pageNumber, original);
      parentTreeSnapshot?.restore();
      if (pageArrAtStart) while (pageArrAtStart.size() > pageArrSizeAtStart) pageArrAtStart.remove(pageArrAtStart.size() - 1);
      if (originalAnnots !== undefined) page.node.set(PDFName.of('Annots'), originalAnnots);
      else page.node.delete(PDFName.of('Annots'));
      if (originalTabs !== undefined) page.node.set(PDFName.of('Tabs'), originalTabs);
      else page.node.delete(PDFName.of('Tabs'));
      for (const { dict, k } of savedK.values()) {
        if (k !== undefined) dict.set(PDFName.of('K'), k);
        else dict.delete(PDFName.of('K'));
      }
      if (link.kind === 'existing' && linkOriginalP !== undefined) linkDict.set(PDFName.of('P'), linkOriginalP);
      for (const ref of created) {
        const d = doc.context.lookup(ref);
        if (d instanceof PDFDict) { d.delete(PDFName.of('K')); d.delete(PDFName.of('P')); }
      }
      return { ok: false, error };
    };

    try {
      let content = original;
      let parentRef: PDFRef | null = null;
      const linkMcids: number[] = [];

      for (const frag of fragments) {
        const runs = findAllTextRuns(content, frag.text, resolveGlyphText, isSimpleFont, { ignoreWhitespace: /\s/.test(frag.text), excludeArtifact: true });
        if (runs.length !== frag.occurrences) {
          return rollback(`Text found ${runs.length} time(s) on page ${pageNumber}, the audit saw ${frag.occurrences} -- stale or split differently; declining`);
        }
        const run = runs[frag.ordinal];
        if (!run) return rollback('This occurrence cannot be cut safely (CID font or ligature at an edge) -- declining');

        const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
        if (!pageArr) return rollback(`No /ParentTree entry for page ${pageNumber}`);
        // New MCIDs go after both the highest one in the content and the end
        // of the ParentTree array (which may carry trailing slots from other
        // fixers), and the array is padded up to them with nulls.
        const mcids = pageContentMcids(doc, pageNumber) ?? new Set<number>();
        const nextMcid = Math.max(mcids.size > 0 ? Math.max(...mcids) + 1 : 0, pageArr.size());
        while (pageArr.size() < nextMcid) pageArr.push(PDFNull);
        const splice = buildUrlSubstringSplice(content, run, nextMcid);
        if (!splice) return rollback('Text is not inside one marked-content span -- declining');
        if (splice.insideActualText) return rollback('Text is inside a span with /ActualText (replacement text) -- declining rather than split it');
        if (splice.enclosingMcid === null) return rollback('Text is in untagged (Artifact) content -- declining');
        if (splice.enclosingTag === 'Link') return rollback('Text is already inside a Link span -- declining');

        const encRef = pageArr.asArray()[splice.enclosingMcid];
        if (!(encRef instanceof PDFRef)) return rollback(`No structure element for MCID ${splice.enclosingMcid}`);
        const encDict = doc.context.lookup(encRef);
        if (!(encDict instanceof PDFDict)) return rollback('Enclosing structure element is not a dictionary');
        if (this.linkInAncestry(doc, encRef, linkRef)) return rollback('Text is already in a Link element -- declining (a Link never nests in a Link)');
        if (!parentRef) parentRef = encRef;
        else if (encRef.toString() !== parentRef.toString()) {
          return rollback('Link text is in more than one structure element -- declining rather than merge them');
        }
        saveK(encRef, encDict);

        // Moving an existing Link element within its own parent: drop its old
        // entry before inserting it at the text, so the one left is the new one.
        const mine = (x: PDFObject): boolean => x instanceof PDFRef && x.toString() === linkRef.toString();
        const kids = link.kind === 'existing' && linkMcids.length === 0 ? kidsOf(encDict).filter((x) => !mine(x)) : kidsOf(encDict);
        const encPg = encDict.get(PDFName.of('Pg'));
        const at = kids.flatMap((kid, i) => (this.kidMcidOnPage(doc, kid, encPg, page.ref) === splice.enclosingMcid ? [i] : []));
        if (at.length !== 1) return rollback(`MCID ${splice.enclosingMcid} appears ${at.length} time(s) in its element's /K -- declining`);

        for (const edit of [...splice.edits].sort((a, b) => b.offset - a.offset)) {
          content = content.slice(0, edit.offset) + edit.text + content.slice(edit.offset);
        }
        writePageContent(doc, pageNumber, content);

        const insert: PDFObject[] = [];
        if (linkMcids.length === 0) insert.push(linkRef);
        if (splice.remainderMcid !== null) insert.push(PDFNumber.of(splice.remainderMcid));
        encDict.set(PDFName.of('K'), doc.context.obj([...kids.slice(0, at[0] + 1), ...insert, ...kids.slice(at[0] + 1)]));
        linkMcids.push(splice.linkMcid);

        const entries = [{ mcid: splice.linkMcid, structElementRef: linkRef }];
        if (splice.remainderMcid !== null) entries.push({ mcid: splice.remainderMcid, structElementRef: encRef });
        this.extendParentTree(doc, pageNumber, entries);
      }

      if (!parentRef) return rollback('No fragment placed');
      const newParent: PDFRef = parentRef;

      let objrs: PDFObject[] = existingObjrs;
      if (link.kind === 'existing') {
        if (linkOriginalP instanceof PDFRef) {
          const oldParent = doc.context.lookup(linkOriginalP);
          // Same parent: the old entry was already dropped when the new one
          // was inserted (above).
          if (oldParent instanceof PDFDict && linkOriginalP.toString() !== newParent.toString()) {
            saveK(linkOriginalP, oldParent);
            oldParent.set(PDFName.of('K'), doc.context.obj(kidsOf(oldParent).filter((x) => !(x instanceof PDFRef && x.toString() === linkRef.toString()))));
          }
        }
      } else {
        objrs = [];
        const annotRefs: PDFRef[] = [];
        const contents = PDFHexString.fromText(this.describeLinkDestination(doc, link.action));
        for (const rect of link.rects) {
          const annotDict = doc.context.obj({
            Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: rect, Border: [0, 0, 0], A: link.action, Contents: contents,
          }) as PDFDict;
          const annotRef = doc.context.register(annotDict);
          created.push(annotRef);
          const objrRef = doc.context.register(doc.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef, Pg: page.ref }) as PDFDict);
          created.push(objrRef);
          objrs.push(objrRef);
          annotRefs.push(annotRef);
        }
        const annotsNow = originalAnnots instanceof PDFRef ? doc.context.lookup(originalAnnots) : originalAnnots;
        const existing = annotsNow instanceof PDFArray ? annotsNow.asArray() : [];
        page.node.set(PDFName.of('Annots'), doc.context.obj([...existing, ...annotRefs]));
        for (const annotRef of annotRefs) {
          const key = this.appendAnnotationParentTreeEntry(doc, pageNumber, linkRef);
          (doc.context.lookup(annotRef) as PDFDict).set(PDFName.of('StructParent'), PDFNumber.of(key));
        }
      }
      linkDict.set(PDFName.of('K'), doc.context.obj([...linkMcids.map((m) => PDFNumber.of(m)), ...objrs]));
      linkDict.set(PDFName.of('P'), newParent);
      linkDict.set(PDFName.of('Pg'), page.ref);
      page.node.set(PDFName.of('Tabs'), PDFName.of('S'));

      if (!this.isReachableFromRoot(doc, linkRef)) return rollback('Link element is not reachable from the structure tree root after the splice');
      return { ok: true, linkRef };
    } catch (err) {
      return { ...rollback(err instanceof Error ? err.message : String(err)), thrown: true };
    }
  }

  /** The MCID a /K entry marks (a bare number or an MCR dict), else null. */
  private kidMcid(doc: PDFDocument, kid: PDFObject): number | null {
    const r = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
    if (r instanceof PDFNumber) return r.asNumber();
    if (r instanceof PDFDict) {
      const t = r.get(PDFName.of('Type'));
      if (t instanceof PDFName && t.decodeText() === 'MCR') {
        const m = r.get(PDFName.of('MCID'));
        const mr = m instanceof PDFRef ? doc.context.lookup(m) : m;
        return mr instanceof PDFNumber ? mr.asNumber() : null;
      }
    }
    return null;
  }

  /**
   * The MCID a /K entry marks on `pageRef`, else null: an MCR's page is its
   * own /Pg, else the element's (`elementPg`); a bare number's is the
   * element's. An entry with no page anywhere is taken to be on `pageRef`.
   */
  private kidMcidOnPage(doc: PDFDocument, kid: PDFObject, elementPg: PDFObject | undefined, pageRef: PDFRef): number | null {
    const m = this.kidMcid(doc, kid);
    if (m === null) return null;
    const r = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
    const pg = (r instanceof PDFDict ? r.get(PDFName.of('Pg')) : undefined) ?? elementPg;
    return pg === undefined || String(pg) === String(pageRef) ? m : null;
  }

  private isObjrKid(doc: PDFDocument, kid: PDFObject): boolean {
    const r = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
    const t = r instanceof PDFDict ? r.get(PDFName.of('Type')) : undefined;
    return t instanceof PDFName && t.decodeText() === 'OBJR';
  }

  /**
   * LINK-MISSING-ANNOTATION with matcher fragments (links/uri-candidates.ts):
   * one annotation per printed line of the address, all in one Link
   * element holding the address text. See spliceLinkFragments.
   */
  private fixUriLinkFromFragments(doc: PDFDocument, issue: AuditIssue): FixResult {
    const data = issue.linkCompletenessData;
    const fail = (error: string, thrown = false): FixResult => (thrown
      ? { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error }
      : { issueId: issue.id, success: false, declined: true, before: 'unknown', after: 'unknown', error: `${LINK_FIX_DECLINED_MARKER}: ${error}` });
    if (!data?.fragments?.length || !issue.pageNumber) return fail('Issue has no link fragments');
    const url = data.url;
    const result = this.spliceLinkFragments(
      doc, issue.pageNumber, data.fragments,
      { kind: 'create', action: { S: PDFName.of('URI'), URI: PDFString.of(this.escapeLinkPdfString(url)) }, rects: data.fragments.map((f) => f.rect) },
    );
    if (!result.ok) return fail(result.error, result.thrown);
    return {
      issueId: issue.id,
      success: true,
      before: 'Printed web address with no Link annotation',
      after: `Created ${data.fragments.length > 1 ? `${data.fragments.length} Link annotations (one per line)` : 'a Link annotation'} and a Link element for "${url.slice(0, 80)}"`,
    };
  }

  /**
   * LINK-ANNOT-READING-ORDER (Matterhorn 28-001): a Link element holding
   * only its OBJR(s), so the link's text is elsewhere in the reading order
   * (the shape an auto-tagger leaves when it appends Link elements at the
   * end of the document). Moves the Link element to the link's text, using
   * the plan the audit computed (links/link-placement.ts):
   *
   *   whole-mcid  the MCIDs move into the Link element, which takes their
   *               place in their parent; ParentTree entries re-point to it.
   *   splice      spliceLinkFragments with the existing Link element.
   *
   * Declines when the plan is a decline, the annotation is not owned by an
   * OBJR-only Link element any more, or the plan no longer matches the page.
   */
  fixLinkAnnotPlacement(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string, thrown = false): FixResult => (thrown
      ? { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error }
      : { issueId: issue.id, success: false, declined: true, before: 'unknown', after: 'unknown', error: `${LINK_FIX_DECLINED_MARKER}: ${error}` });
    let plan = issue.linkPlacementData;
    const ref = issue.linkAnnotRef;
    if (!plan || !issue.pageNumber || ref?.objNum === undefined) return fail('Issue has no placement plan or annotation reference');
    if (plan.mode === 'decline') return fail(`No placement: ${plan.reason}`);
    const pageNumber = issue.pageNumber;

    const annotRef = PDFRef.of(ref.objNum, ref.gen ?? 0);
    const linkRef = this.findAnnotOwner(doc, annotRef);
    if (!linkRef) return fail('Annotation has no owning structure element any more');
    const linkDict = doc.context.lookup(linkRef);
    if (!(linkDict instanceof PDFDict)) return fail('Owning element is not a dictionary');
    if (!this.isLinkElement(doc, linkDict)) return fail('Owning element is not a Link element');

    // Link text in more than one structure element (a contents entry whose
    // wrapped line was tagged elsewhere, an entry split in two): the Link
    // element takes only the part in the element holding most of the text
    // (>= 60%); the rest stays where it is. Nothing moves between elements
    // and the target never changes; no clear majority = decline.
    const majority = this.majorityOwnerPlan(doc, pageNumber, plan);
    if (!majority) return fail('Link text is split across structure elements with no clear majority -- declining');
    plan = majority;

    // The text is already in another Link element, directly or through a
    // descendant such as a Span (a second annotation over the same words,
    // e.g. a contents entry linked twice): decline -- a Link never nests in
    // a Link, and the two are not merged automatically.
    const planMcids = plan.mode === 'whole-mcid' ? plan.mcids : plan.fragments.map((f) => f.mcid);
    if (this.existingLinkHolding(doc, pageNumber, planMcids, linkRef)) {
      return fail('The text is already in another Link element -- declining');
    }

    if (plan.mode === 'splice') {
      const r = this.spliceLinkFragments(doc, pageNumber, plan.fragments, { kind: 'existing', linkRef });
      if (r.ok) return { issueId: issue.id, success: true, before: 'Link element with no link text', after: `Moved the Link element to its text (${plan.fragments.length} fragment(s))` };
      return fail(r.error, r.thrown);
    }
    return this.moveMcidsIntoLink(doc, issue, pageNumber, linkRef, linkDict, plan.mcids, plan.spanFingerprints);
  }

  /**
   * The plan restricted to the MCIDs of the structure element holding most
   * of the link text (by covered characters; by MCID count for an older plan without them),
   * when that is at least 60% of it. Unchanged when one element owns all;
   * null when there is no clear majority or an MCID has no owner.
   */
  private majorityOwnerPlan(
    doc: PDFDocument,
    pageNumber: number,
    plan: Exclude<NonNullable<AuditIssue['linkPlacementData']>, { mode: 'decline' }>,
  ): Exclude<NonNullable<AuditIssue['linkPlacementData']>, { mode: 'decline' }> | null {
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return plan;
    const ownerOf = (m: number): string | null => { const o = pageArr.get(m); return o instanceof PDFRef ? o.toString() : null; };
    const weights = new Map<string, number>();
    const items = plan.mode === 'whole-mcid'
      ? plan.mcids.map((m, i) => ({ m, w: plan.chars?.[i] ?? 1 }))
      : plan.fragments.map((f) => ({ m: f.mcid, w: f.text.replace(/\s/g, '').length }));
    for (const { m, w } of items) {
      const o = ownerOf(m);
      if (o === null) return null;
      weights.set(o, (weights.get(o) ?? 0) + w);
    }
    if (weights.size <= 1) return plan;
    const total = [...weights.values()].reduce((a, b) => a + b, 0);
    const [best, bestW] = [...weights.entries()].sort((a, b) => b[1] - a[1])[0];
    if (bestW < 0.6 * total) return null;
    if (plan.mode === 'whole-mcid') {
      const keep = plan.mcids.map((m, i) => ({ m, c: plan.chars?.[i], h: plan.spanFingerprints?.[i] })).filter(({ m }) => ownerOf(m) === best);
      return {
        mode: 'whole-mcid',
        mcids: keep.map((k) => k.m),
        chars: plan.chars ? keep.map((k) => k.c ?? 0) : undefined,
        spanFingerprints: plan.spanFingerprints ? keep.map((k) => k.h ?? null) : undefined,
      };
    }
    return { mode: 'splice', fragments: plan.fragments.filter((f) => ownerOf(f.mcid) === best) };
  }

  /**
   * A Link element (not `self`) that owns one of `mcids` or is an ancestor
   * of its owner (a Link holding its text through a child Span), else null.
   */
  private existingLinkHolding(doc: PDFDocument, pageNumber: number, mcids: number[], self: PDFRef): PDFRef | null {
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return null;
    for (const m of new Set(mcids)) {
      const o = pageArr.get(m);
      if (!(o instanceof PDFRef)) continue;
      const held = this.linkInAncestry(doc, o, self);
      if (held) return held;
    }
    return null;
  }

  /** True when the element's role, followed through the /RoleMap, is Link. */
  private isLinkElement(doc: PDFDocument, d: PDFDict): boolean {
    const s = d.get(PDFName.of('S'));
    if (!(s instanceof PDFName)) return false;
    const raw = s.decodeText();
    if (raw === 'Link') return true;
    const root = this.getStructTreeRoot(doc);
    return root ? this.resolveRoleMapChain(this.buildRoleMap(doc, root), raw) === 'Link' : false;
  }

  /** The first Link element (other than `self`) at `ref` or above it, following /P. */
  private linkInAncestry(doc: PDFDocument, ref: PDFRef, self: PDFRef): PDFRef | null {
    const seen = new Set<string>();
    let cur: PDFObject | undefined = ref;
    for (let depth = 0; cur instanceof PDFRef && depth < 200 && !seen.has(cur.toString()); depth++) {
      seen.add(cur.toString());
      const d: PDFObject | undefined = doc.context.lookup(cur);
      if (!(d instanceof PDFDict)) return null;
      const t = d.get(PDFName.of('Type'));
      if (t instanceof PDFName && t.decodeText() === 'StructTreeRoot') return null;
      if (cur.toString() !== self.toString() && this.isLinkElement(doc, d)) return cur;
      cur = d.get(PDFName.of('P'));
    }
    return null;
  }

  /**
   * MCIDs marked inside Form XObjects drawn on the page (recursively).
   * pdfjs reports their text with the page's own MCID numbering, so a plan
   * for one of these numbers cannot tell the two apart.
   */
  private formXObjectMcids(doc: PDFDocument, pageNumber: number): Set<number> {
    const out = new Set<number>();
    const seen = new Set<string>();
    const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
    const visitResources = (res: PDFObject | undefined, depth: number): void => {
      const r = look(res);
      if (!(r instanceof PDFDict) || depth > 10) return;
      const xo = look(r.get(PDFName.of('XObject')));
      if (!(xo instanceof PDFDict)) return;
      for (const [, v] of xo.entries()) {
        if (v instanceof PDFRef) { if (seen.has(v.toString())) continue; seen.add(v.toString()); }
        const stream = look(v);
        if (!(stream instanceof PDFRawStream)) continue;
        const st = stream.dict.get(PDFName.of('Subtype'));
        if (!(st instanceof PDFName && st.decodeText() === 'Form')) continue;
        let text = '';
        try { text = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1'); } catch { /* undecodable: no MCIDs seen */ }
        for (const m of text.matchAll(/\/MCID\s+(\d+)/g)) out.add(Number(m[1]));
        visitResources(stream.dict.get(PDFName.of('Resources')), depth + 1);
      }
    };
    visitResources(doc.getPage(pageNumber - 1).node.Resources(), 0);
    return out;
  }

  /**
   * A snapshot of every ParentTree leaf's /Nums entries and /Limits and of
   * /ParentTreeNextKey, with a restore() that puts them back in place (the
   * same array objects, so references to them stay valid).
   */
  private snapshotParentTreeNumbers(doc: PDFDocument): { restore: () => void } | null {
    const root = this.getStructTreeRoot(doc);
    if (!root) return null;
    const ptRaw = root.get(PDFName.of('ParentTree'));
    const pt = ptRaw instanceof PDFRef ? doc.context.lookup(ptRaw) : ptRaw;
    if (!(pt instanceof PDFDict)) return null;
    const leaves = this.collectParentTreeLeaves(doc, pt).map((leaf) => {
      const numsRaw = leaf.dict.get(PDFName.of('Nums'));
      const nums = numsRaw instanceof PDFRef ? doc.context.lookup(numsRaw) : numsRaw;
      return { dict: leaf.dict, nums: nums instanceof PDFArray ? nums : null, entries: nums instanceof PDFArray ? nums.asArray().slice() : [], limits: leaf.dict.get(PDFName.of('Limits')) };
    });
    const nextKey = root.get(PDFName.of('ParentTreeNextKey'));
    return {
      restore: () => {
        for (const l of leaves) {
          if (l.nums) {
            while (l.nums.size() > 0) l.nums.remove(l.nums.size() - 1);
            for (const e of l.entries) l.nums.push(e);
          }
          if (l.limits !== undefined) l.dict.set(PDFName.of('Limits'), l.limits);
          else l.dict.delete(PDFName.of('Limits'));
        }
        if (nextKey !== undefined) root.set(PDFName.of('ParentTreeNextKey'), nextKey);
        else root.delete(PDFName.of('ParentTreeNextKey'));
      },
    };
  }

  /** whole-mcid placement: see fixLinkAnnotPlacement. */
  private moveMcidsIntoLink(
    doc: PDFDocument, issue: AuditIssue, pageNumber: number, linkRef: PDFRef, linkDict: PDFDict, mcids: number[],
    spanFingerprints: Array<string | null> | undefined,
  ): FixResult {
    const fail = (error: string, thrown = false): FixResult => (thrown
      ? { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error }
      : { issueId: issue.id, success: false, declined: true, before: 'unknown', after: 'unknown', error: `${LINK_FIX_DECLINED_MARKER}: ${error}` });
    const kidsOf = (d: PDFDict): PDFObject[] => {
      const k = d.get(PDFName.of('K'));
      const r = k instanceof PDFRef ? doc.context.lookup(k) : k;
      return r instanceof PDFArray ? r.asArray() : k !== undefined ? [k] : [];
    };
    const pageArr = this.resolveParentTreePageArray(doc, pageNumber);
    if (!pageArr) return fail(`No /ParentTree entry for page ${pageNumber}`);
    // The plan must still describe the page: every MCID's span unchanged
    // since the audit (an earlier fix may have cut text out of it), and
    // none of them a number also used inside a Form XObject, whose text
    // pdfjs reports under the same MCID numbers as the page's own.
    const content = decodePageContent(doc, pageNumber);
    if (!content) return fail(`Page ${pageNumber} has no content stream`);
    if (!spanFingerprints || spanFingerprints.length !== mcids.length) return fail('The plan has no content fingerprint -- declining');
    const now = mcidSpanFingerprints(content, mcids);
    if (now.some((h, i) => h === null || h !== spanFingerprints[i])) return fail('The link text changed since the audit -- stale plan, declining');
    const inForms = this.formXObjectMcids(doc, pageNumber);
    if (mcids.some((m) => inForms.has(m))) return fail('An MCID number of the link text is also used inside a Form XObject -- declining');
    const page = doc.getPage(pageNumber - 1);
    const owners = mcids.map((m) => pageArr.asArray()[m]);
    if (owners.some((o) => !(o instanceof PDFRef)) || new Set(owners.map((o) => String(o))).size !== 1) {
      return fail('The link text MCIDs do not belong to one structure element -- declining');
    }
    const parentRef = owners[0] as PDFRef;
    if (parentRef.toString() === linkRef.toString()) return fail('Already in place');
    const parentDict = doc.context.lookup(parentRef);
    if (!(parentDict instanceof PDFDict)) return fail('Parent element is not a dictionary');
    const pkids = kidsOf(parentDict);
    // Match by page as well as number: an element can own MCID 0 on two pages.
    const parentPg = parentDict.get(PDFName.of('Pg'));
    const matches = mcids.map((m) => pkids.flatMap((kid, i) => (this.kidMcidOnPage(doc, kid, parentPg, page.ref) === m ? [i] : [])));
    if (matches.some((ms) => ms.length === 0)) return fail('A link text MCID is no longer in its element -- stale');
    if (matches.some((ms) => ms.length > 1)) return fail('A link text MCID appears more than once in its element for this page -- declining');
    const idx = matches.map((ms) => ms[0]);
    const sorted = [...idx].sort((a, b) => a - b);
    if (sorted.some((v, i) => i > 0 && v !== sorted[i - 1] + 1)) return fail('Link text MCIDs are not adjacent in their element -- declining');
    const lkids = kidsOf(linkDict);
    if (lkids.some((kid) => !this.isObjrKid(doc, kid))) return fail('Link element already holds content other than OBJRs');
    // Bare MCIDs take their page from the element holding them: the Link
    // element gets this page as its /Pg (its OBJRs must carry their own).
    const linkPg = linkDict.get(PDFName.of('Pg'));
    const movesBare = sorted.some((i) => pkids[i] instanceof PDFNumber);
    if (movesBare && linkPg !== undefined && String(linkPg) !== String(page.ref)) {
      const objrWithoutPg = lkids.some((kid) => { const d = kid instanceof PDFRef ? doc.context.lookup(kid) : kid; return d instanceof PDFDict && d.get(PDFName.of('Pg')) === undefined; });
      if (objrWithoutPg) return fail('The Link element is on another page and its OBJR has no /Pg -- declining');
    }

    const oldParentRaw = linkDict.get(PDFName.of('P'));
    const oldParent = oldParentRaw instanceof PDFRef ? doc.context.lookup(oldParentRaw) : undefined;
    const saved = {
      pk: parentDict.get(PDFName.of('K')),
      lk: linkDict.get(PDFName.of('K')),
      lp: oldParentRaw,
      lpg: linkPg,
      ok: oldParent instanceof PDFDict ? oldParent.get(PDFName.of('K')) : undefined,
      slots: mcids.map((m) => pageArr.get(m)),
    };
    try {
      if (oldParent instanceof PDFDict) {
        oldParent.set(PDFName.of('K'), doc.context.obj(kidsOf(oldParent).filter((x) => !(x instanceof PDFRef && x.toString() === linkRef.toString()))));
      }
      const fresh = kidsOf(parentDict);
      const moved = sorted.map((i) => pkids[i]);
      const first = fresh.indexOf(moved[0]);
      if (first < 0) throw new Error('Parent /K changed while moving');
      parentDict.set(PDFName.of('K'), doc.context.obj([...fresh.slice(0, first), linkRef, ...fresh.slice(first + moved.length)]));
      linkDict.set(PDFName.of('K'), doc.context.obj([...moved, ...lkids]));
      linkDict.set(PDFName.of('P'), parentRef);
      if (movesBare) linkDict.set(PDFName.of('Pg'), page.ref);
      for (const m of mcids) pageArr.set(m, linkRef);
      if (!this.isReachableFromRoot(doc, linkRef)) throw new Error('Link element is not reachable from the structure tree root after the move');
    } catch (err) {
      if (saved.pk !== undefined) parentDict.set(PDFName.of('K'), saved.pk);
      if (saved.lk !== undefined) linkDict.set(PDFName.of('K'), saved.lk);
      if (saved.lp !== undefined) linkDict.set(PDFName.of('P'), saved.lp);
      if (saved.lpg !== undefined) linkDict.set(PDFName.of('Pg'), saved.lpg);
      else linkDict.delete(PDFName.of('Pg'));
      if (oldParent instanceof PDFDict && saved.ok !== undefined) oldParent.set(PDFName.of('K'), saved.ok);
      mcids.forEach((m, i) => pageArr.set(m, saved.slots[i]));
      return fail(err instanceof Error ? err.message : String(err), true);
    }
    return { issueId: issue.id, success: true, before: 'Link element with no link text', after: `Moved ${mcids.length} marked-content span(s) into the Link element` };
  }

  /**
   * The structure element owning an annotation: via its /StructParent
   * ParentTree entry when present, else by finding its OBJR in the tree
   * (indexed once per document; an element keeps its identity when moved,
   * so the index stays valid across placement fixes).
   */
  private findAnnotOwner(doc: PDFDocument, annotRef: PDFRef): PDFRef | null {
    const annot = doc.context.lookup(annotRef);
    if (!(annot instanceof PDFDict)) return null;
    const sp = annot.get(PDFName.of('StructParent'));
    const spn = sp instanceof PDFRef ? doc.context.lookup(sp) : sp;
    if (spn instanceof PDFNumber) {
      const v = this.lookupParentTreeValue(doc, spn.asNumber());
      if (v instanceof PDFRef) return v;
    }
    let index = this.objrOwnerIndex.get(doc);
    if (!index) {
      const built = new Map<string, PDFRef>();
      const seen = new Set<string>();
      const walk = (elemRef: PDFRef, depth: number): void => {
        if (depth > 200 || seen.has(elemRef.toString())) return;
        seen.add(elemRef.toString());
        const d = doc.context.lookup(elemRef);
        if (!(d instanceof PDFDict)) return;
        const k = d.get(PDFName.of('K'));
        const kr = k instanceof PDFRef ? doc.context.lookup(k) : k;
        const kids = kr instanceof PDFArray ? kr.asArray() : k !== undefined ? [k] : [];
        for (const kid of kids) {
          const r = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
          if (!(r instanceof PDFDict)) continue;
          if (this.isObjrKid(doc, kid)) {
            const o = r.get(PDFName.of('Obj'));
            if (o instanceof PDFRef) built.set(o.toString(), elemRef);
          } else if (kid instanceof PDFRef) {
            walk(kid, depth + 1);
          }
        }
      };
      const root = this.getStructTreeRoot(doc);
      const rk = root?.get(PDFName.of('K'));
      const rkr = rk instanceof PDFRef ? doc.context.lookup(rk) : rk;
      const top = rkr instanceof PDFArray ? rkr.asArray() : rk !== undefined ? [rk] : [];
      for (const t of top) if (t instanceof PDFRef) walk(t, 0);
      index = built;
      this.objrOwnerIndex.set(doc, index);
    }
    return index.get(annotRef.toString()) ?? null;
  }

  private readonly objrOwnerIndex = new WeakMap<PDFDocument, Map<string, PDFRef>>();

  /** A ParentTree value by key (number tree with /Nums and /Kids). */
  private lookupParentTreeValue(doc: PDFDocument, key: number): PDFObject | undefined {
    const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
    const visit = (n: PDFObject | undefined, depth: number): PDFObject | undefined => {
      const d = look(n);
      if (!(d instanceof PDFDict) || depth > 30) return undefined;
      const na = look(d.get(PDFName.of('Nums')));
      if (na instanceof PDFArray) {
        const a = na.asArray();
        for (let i = 0; i + 1 < a.length; i += 2) {
          const kk = look(a[i]);
          if (kk instanceof PDFNumber && kk.asNumber() === key) return a[i + 1];
        }
        return undefined;
      }
      const ka = look(d.get(PDFName.of('Kids')));
      if (!(ka instanceof PDFArray)) return undefined;
      for (const kid of ka.asArray()) {
        const la = look(look(kid) instanceof PDFDict ? (look(kid) as PDFDict).get(PDFName.of('Limits')) : undefined);
        if (la instanceof PDFArray && la.size() === 2) {
          const lo = look(la.get(0));
          const hi = look(la.get(1));
          if (lo instanceof PDFNumber && hi instanceof PDFNumber && (key < lo.asNumber() || key > hi.asNumber())) continue;
        }
        const v = visit(kid, depth + 1);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    return visit(this.getStructTreeRoot(doc)?.get(PDFName.of('ParentTree')), 0);
  }

  /**
   * LINK-MISSING-ANNOTATION fix (Matterhorn 28-011), Slice 3 -- wires
   * slices 1-2's pure content-stream splice (pdf-link-completeness-
   * writer.ts's findUrlOperatorRun/buildLinkCompletenessSplice), AND the
   * same-operand URL splitter (findUrlSubstringRun/buildUrlSubstringSplice,
   * tried as a fallback when the clean path declines), into a real
   * PDFDocument via buildLinkAnnotationFix (shared core, see its own doc
   * comment -- this method is now a thin wrapper supplying the URL as both
   * the content-stream search text and the Action's own URI target).
   *
   * Scoped to real, measured data: a full sweep of
   * X3.pdf's own 209 real LINK-MISSING-ANNOTATION issues
   * found the URL arrives as a clean, findUrlOperatorRun-locatable run in
   * 135/209 (64.6%) of cases, and findUrlSubstringRun locates a run (with a
   * real, verified-exact splice) for the remaining 74/209 (35.4%) --
   * confirmed live, every one of those 74 produced a /Link span whose own
   * content, precisely re-decoded, is exactly the target URL. Both
   * functions still decline (return null) on a genuinely unsafe shape --
   * a non-simple (CID/Type0) font at a cut point, or a target position
   * landing strictly inside a ligature's own multi-character expansion --
   * rather than guess; see pdf-link-completeness-writer.ts's own header
   * comment for the full breakdown. Also declines when the enclosing
   * content has no MCID of its own (a bare /Artifact) -- no natural
   * struct-tree parent to attach the new /Link under, the same
   * "ambiguous, no natural parent" shape this file already declines
   * elsewhere (reattachTableCell, retagPlacedPdfAsFigure) rather than
   * invent one; not hit by any of the 135 real clean matches above (every
   * one sits inside a real, MCID-bound /P).
   *
   * Rollback on any failure (inside buildLinkAnnotationFix) restores the
   * page's original content bytes, /Annots, and the enclosing element's
   * /K, and clears every newly registered object's /K and /P
   * (deleteElement) -- same discipline as fixArtifactSwallowsContent. One
   * accepted, documented residual: if extendParentTree or
   * appendAnnotationParentTreeEntry (the unconditional last two
   * statements, after everything else has already succeeded) throws, the
   * OTHER of the two may have already committed its own insertion with
   * nothing to explicitly undo it -- left as-is rather than hand-rolling
   * an undo for a tree insert at a known position, since any leftover
   * entry would point at content this rollback already deletes (an inert,
   * never-looked-up trailing slot, not a corruption) and this matches
   * every other fix method in this file, each of which treats its own
   * single extendParentTree call as the true last, no-further-rollback
   * statement in its own try block.
   */
  fixLinkMissingAnnotation(doc: PDFDocument, issue: AuditIssue): FixResult {
    if (issue.linkCompletenessData?.fragments?.length) return this.fixUriLinkFromFragments(doc, issue);
    if (!issue.linkCompletenessData?.url) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no linkCompletenessData.url' };
    }
    if (!issue.boundingBox) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no boundingBox -- cannot place a Link annotation without one' };
    }
    const url = issue.linkCompletenessData.url;
    return this.buildLinkAnnotationFix(
      doc, issue, url, issue.boundingBox,
      { S: PDFName.of('URI'), URI: PDFString.of(this.escapeLinkPdfString(url)) },
      `Created a /Link annotation + structure element for "${url.slice(0, 80)}"`,
    );
  }

  /**
   * CROSS-REFERENCE-MISSING-LINK fix -- builds a real internal link (a
   * /Link annotation with a GoTo action, same annotation+struct-element
   * machinery as fixLinkMissingAnnotation/buildLinkAnnotationFix above) for
   * a prose cross-reference ("see Chapter 3", "see p. 45") ONLY when its
   * target can be resolved UNAMBIGUOUSLY -- see
   * resolveCrossReferenceDestination's own doc comment for exactly what
   * "unambiguous" means for each reference shape. Declines (does not even
   * attempt the content-stream splice) rather than build a confidently
   * WRONG link: per this feature's own design investigation, a /GoTo
   * pointing an AT user at the wrong page is worse than no link at all,
   * since nothing signals the destination might be unreliable -- this
   * codebase's established "bail rather than guess" convention
   * (findPrecedingColor, locateXObjectInvocation, generateBookmarksFromHeadings)
   * applies identically here.
   *
   * `parsedPdf`, when the caller has one on hand, lets a "chapter"/"section"
   * reference resolve against a heading's own REAL text via
   * resolveRealHeadingInfo's pdfjs fallback, not just its /ActualText/Alt --
   * see that method's own doc comment for the real incident this closes.
   * Optional and defaults to null (today's direct-extraction-only
   * behavior) since not every caller has a fresh ParsedPDF in hand.
   */
  async fixCrossReferenceLink(doc: PDFDocument, issue: AuditIssue, parsedPdf: ParsedPDF | null = null): Promise<FixResult> {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.crossReferenceData) return fail('Issue has no crossReferenceData');
    if (!issue.boundingBox) return fail('Issue has no boundingBox -- cannot place a Link annotation without one');

    const dest = await this.resolveCrossReferenceDestination(doc, issue.crossReferenceData, parsedPdf);
    if (!dest) {
      return fail(
        `Could not unambiguously resolve "${issue.crossReferenceData.fullText}" to a single real destination -- ` +
        'declining rather than guessing (see resolveCrossReferenceDestination\'s own doc comment for what counts as unambiguous)'
      );
    }

    return this.buildLinkAnnotationFix(
      doc, issue, issue.crossReferenceData.fullText, issue.boundingBox,
      { S: PDFName.of('GoTo'), D: dest },
      `Created a /Link annotation + structure element pointing at the resolved destination for "${issue.crossReferenceData.fullText}"`,
    );
  }

  /**
   * Resolves a cross-reference's target page to a real /Dest array
   * ([pageRef /XYZ null null null], same format buildOutlineTree already
   * uses), or null when the match isn't unambiguous enough to trust --
   * see fixCrossReferenceLink's own doc comment for why ambiguity means
   * decline, not a best-effort guess. Two independent resolution paths,
   * gated per this feature's own design investigation:
   *
   * - "page"/"pg"/"p" + a number: resolves via the document's real
   *   /PageLabels (pdfParserService.extractPageLabels, the SAME number-
   *   tree/roman-numeral parsing pdf-parser.service.ts's own parse() already
   *   uses -- not duplicated here). Requires /PageLabels to actually be
   *   present (most real documents have none at all, and a bare arabic-
   *   digit guess against page INDEX would be wrong for any document with
   *   unlabeled front matter) AND the label to match EXACTLY ONE page.
   * - "chapter"/"section" + a number: resolves via this document's own
   *   tagged heading text (same RoleMap-aware structure-tree walk
   *   generateBookmarksFromHeadings/regenerateGenericBookmarkTitles already
   *   use), matching "keyword number" as a case-insensitive prefix of a
   *   real (non-fallback) heading's extracted text. Requires EXACTLY ONE
   *   heading to match.
   * - "figure"/"fig"/"table": no resolution path exists yet (matching
   *   "Figure 2" to a specific numbered Figure struct element wasn't
   *   investigated) -- always returns null, same as any other unresolvable
   *   case.
   */
  private async resolveCrossReferenceDestination(
    doc: PDFDocument,
    data: NonNullable<AuditIssue['crossReferenceData']>,
    parsedPdf: ParsedPDF | null,
  ): Promise<PDFArray | null> {
    const pages = doc.getPages();
    const { keyword, number } = data;

    if (keyword === 'page' || keyword === 'pg' || keyword === 'p') {
      const pageLabels = pdfParserService.extractPageLabels(doc, pages.length);
      if (!pageLabels) return null; // no /PageLabels -- a blind arabic-index guess is the dominant real-world failure mode, decline
      const matchingIndices = pageLabels.reduce<number[]>((acc, label, i) => {
        if (label === number) acc.push(i);
        return acc;
      }, []);
      if (matchingIndices.length !== 1) return null;
      return doc.context.obj([pages[matchingIndices[0]].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;
    }

    if (keyword === 'chapter' || keyword === 'section') {
      const structRoot = this.getStructTreeRoot(doc);
      if (!structRoot) return null;
      const roleMap = this.buildRoleMap(doc, structRoot);
      const pageRefToIndex = new Map<number, number>();
      pages.forEach((p, idx) => pageRefToIndex.set(p.ref.objectNumber, idx));

      // Case-insensitive, requires the heading text to actually start with
      // "keyword number" (e.g. "Chapter 3: Financial Risk Assessment"
      // matches "see Chapter 3") -- a heading that merely CONTAINS "3"
      // somewhere unrelated must not match. A bare .startsWith(needle)
      // isn't enough on its own, though: "chapter 1" is also a string-
      // prefix of "chapter 10", "chapter 11", etc. Confirmed real on
      // T1.pdf -- its own "CHAPTER 1" (page 21)
      // and "CHAPTER 10" (page 143) headings both matched a "chapter 1"
      // reference, so it declined as ambiguous even though only one heading
      // was ever the real target. needleBoundaryRe requires the character
      // right after the number to NOT be another digit -- same "word
      // boundary right after the matched text" requirement
      // resolveCitationDestination's own referenceEntryMatches already
      // enforces for author-surname matching ("Smith" must not match
      // "Smithson").
      const needle = `${keyword} ${number}`.toLowerCase();
      const needleBoundaryRe = new RegExp(`^${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`);

      // Pass 1 (sync): collect candidate H1-H9 headings in document order --
      // resolveRealHeadingInfo needs an async pdfjs page read, which
      // traverseStructTree's own synchronous visitor can't do inline (same
      // two-pass split generateBookmarksFromHeadings already uses).
      const candidates: Array<{ node: PDFDict; pageIndex: number }> = [];
      this.traverseStructTree(doc, structRoot, (node, ref) => {
        if (!ref) return;
        const rawTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
        if (!rawTag) return;
        const sTag = this.resolveRoleMapChain(roleMap, rawTag);
        if (!/^H[1-9]$/.test(sTag)) return;

        const pgRaw = node.get(PDFName.of('Pg'));
        if (!(pgRaw instanceof PDFRef)) return;
        const pageIndex = pageRefToIndex.get(pgRaw.objectNumber);
        if (pageIndex === undefined) return;

        candidates.push({ node, pageIndex });
      });

      // Pass 2 (async): resolve each candidate's REAL text. Real incident
      // (T3, confirmed live): this branch used to call
      // extractTextFromStructElem alone, the same incomplete lookup
      // generateBookmarksFromHeadings' own doc comment documents as unable
      // to read ordinary rendered-glyph text (no /ActualText or /Alt on an
      // ordinary heading) -- on this document NONE of its real H1-H4
      // headings carry either attribute. resolveRealHeadingInfo (parsedPdf's
      // own pdfjs MCID->text fallback) is the same fix already proven for
      // bookmark generation/title-regeneration on this exact class of
      // document -- confirmed to genuinely turn declines into real matches
      // on T1.pdf (0/10 chapters resolved
      // before this fix, 9/10 after). T3's own 55
      // remaining "in chapter N" references are a SEPARATE, correctly-
      // declined case this fix does not touch: that document's real
      // chapters are headed "PART I" / "OBJECTIVES" etc., never literally
      // "Chapter N" at all, so no heading text could ever match regardless
      // of extraction quality -- genuinely unresolvable by this keyword-
      // prefix strategy, not a bug. Skipped entirely (falls back to the
      // direct-only extraction, same as before) when no parsedPdf is
      // available, so a caller without one still gets today's behavior
      // rather than an error.
      const matches: number[] = [];
      const pageMapsCache = new Map<number, ContentIdMaps>();
      for (const { node, pageIndex } of candidates) {
        const extracted = parsedPdf
          ? (await this.resolveRealHeadingInfo(doc, parsedPdf, node, pageIndex, pageMapsCache)).text
          : this.extractTextFromStructElem(doc, node);
        if (!extracted) continue;
        if (needleBoundaryRe.test(extracted.trim().toLowerCase())) matches.push(pageIndex);
      }

      if (matches.length !== 1) return null;
      return doc.context.obj([pages[matches[0]].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;
    }

    return null; // figure/fig/table -- no resolution path yet, decline
  }

  /**
   * TOC-LINK-MISSING fix -- builds a real internal link (a /Link annotation
   * with a GoTo action, same annotation+struct-element machinery as
   * fixLinkMissingAnnotation/fixCrossReferenceLink above, via the shared
   * applyLinkSplice tail) from a TOC entry's own trailing page-number/
   * roman-numeral label to its resolved target page.
   *
   * Unlike fixLinkMissingAnnotation/fixCrossReferenceLink, this does NOT
   * call findUrlOperatorRun/findUrlSubstringRun to LOCATE the span to
   * splice -- pdf-toc.validator.ts's own tocLinkData.mcid already names the
   * exact MCID (toc-entry-extractor.ts's own extractTocRowCandidates found
   * it directly via the structure tree, not a text search), and every real
   * sample confirms that MCID's own span is ALREADY completely isolated
   * (nothing else shares it -- see toc-entry-extractor.ts's own header
   * comment), so the "whole enclosing span IS the run" shape
   * buildLinkCompletenessSplice already supports natively (no text search
   * needed to discover start/end when they're already known to equal the
   * enclosing span's own contentStart/closeOpStart). findBdcTagSpanForMcid
   * + findEnclosingTagSpan together resolve that span's exact byte range
   * from the MCID alone.
   *
   * Declines (rather than guesses) when: the MCID's own BDC can no longer
   * be found (page already rewritten by an earlier fix in a way that moved
   * it -- shouldn't happen within one apply batch, but checked anyway,
   * same discipline as every other fixer in this file); the span found at
   * that position doesn't actually carry this exact MCID (defensive -- see
   * findEnclosingTagSpan's own doc comment for why this should be
   * impossible by construction, not just unlikely); or
   * buildLinkCompletenessSplice itself declines (e.g. the span's own
   * content somehow extends past its enclosing tag's close -- a shape this
   * method's own callers never produce, but not assumed away here either).
   */
  fixTocEntryLink(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.tocLinkData) return fail('Issue has no tocLinkData');
    if (!issue.boundingBox) return fail('Issue has no boundingBox -- cannot place a Link annotation without one');
    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;
    const { mcid, label, targetPageIndex } = issue.tocLinkData;

    let originalContent: string | null;
    try {
      originalContent = decodePageContent(doc, pageNumber);
    } catch (err) {
      return fail(`Could not decode page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!originalContent) return fail(`Page ${pageNumber} has no content stream`);

    const bdcSpan = findBdcTagSpanForMcid(originalContent, mcid);
    if (!bdcSpan) {
      return fail(`No BDC opens MCID ${mcid} on page ${pageNumber} -- already changed, or this MCID no longer exists`);
    }
    const enclosing = findEnclosingTagSpan(originalContent, bdcSpan.end);
    if (!enclosing || !enclosing.tag || enclosing.mcid !== mcid) {
      return fail(`Could not resolve a clean, isolated span for MCID ${mcid} on page ${pageNumber} -- declining rather than guessing`);
    }

    const run: UrlOperatorRun = { start: enclosing.contentStart, end: enclosing.closeOpStart, matchedText: label };
    let nextMcid: number;
    try {
      nextMcid = this.allocateNextMcidForPage(doc, pageNumber);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    const splice = buildLinkCompletenessSplice(originalContent, run, nextMcid);
    if (!splice) {
      return fail(`Could not build a content-stream splice for MCID ${mcid} on page ${pageNumber} -- declining rather than guessing`);
    }

    const pages = doc.getPages();
    if (targetPageIndex < 0 || targetPageIndex >= pages.length) {
      return fail(`Resolved target page index ${targetPageIndex} is out of range (document has ${pages.length} pages)`);
    }
    const dest = doc.context.obj([pages[targetPageIndex].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;

    return this.applyLinkSplice(
      doc, issue, pageNumber, originalContent, splice, issue.boundingBox,
      { S: PDFName.of('GoTo'), D: dest },
      `Created a /Link annotation + structure element from this TOC entry's own page-number label ("${label}") to its resolved target page (page ${targetPageIndex + 1})`,
    );
  }

  /**
   * LINK-ANNOTATION-NO-TARGET / LINK-ANNOTATION-EXTERNAL-FILE-TARGET fix --
   * retargets an EXISTING Link annotation's own /A in place. Unlike every
   * other link fixer in this file, the clickable control already exists
   * (no content-stream splice, no new structure element): only its
   * destination is missing (no /A, no /Dest) or wrong (/GoToR to a
   * different file). AuditIssue.deadLinkRetargetData is a direct
   * /Annots-index handle (pdfModifierService.resolveLinkAnnotationByIndex,
   * same re-resolution convention as linkMissingContentsRef).
   *
   * Two independent resolution signals, never trusted alone when they can
   * be cross-checked against each other:
   *
   * 1. Row match (findTocRowForAnnotation + resolveTocRowDestination): the
   *    annotation's own /Rect is matched against this page's real
   *    Contents-style rows (toc-entry-extractor.ts's
   *    extractTocRowCandidates). A matched row's own trailing page-label is
   *    resolved via this document's real /PageLabels (same mechanism
   *    resolveCrossReferenceDestination's own "page" branch already uses),
   *    or, failing that, via a "chapter N"/"section N" prefix match on the
   *    row's own title text.
   * 2. Offset arithmetic (resolveGoToROffsetDestination): this file's own
   *    /D=0 anchor printed-page number, plus this annotation's own /D
   *    offset, mapped through /PageLabels.
   *
   * Measured on a real corpus document (800+ pages, merged from per-chapter
   * print-production files) against a position-only ground truth (the
   * printed number on the text line actually under each rect, read
   * independent of both signals above): row match alone is effectively
   * exact (0 real misses in 344 checked annotations once its own row-
   * grouping bugs were fixed -- see findTocRowForAnnotation's and
   * extractTocRowCandidates' own doc comments). Offset arithmetic alone is
   * NOT reliable enough to trust unconditionally: 65 of 325 cases it
   * resolved (20%) landed on the wrong physical page against that same
   * ground truth, even with the row-matcher fixes in place -- the anchor
   * for a given file can be a real, consistently-printed number and the
   * arithmetic still miss, apparently because a file's own internal
   * pagination isn't always a flat, uninterrupted run from its /D=0 point.
   *
   * So: row match is PRIMARY. Offset arithmetic is used only as a
   * corroborating cross-check, never as its own resolution path --
   *   - row found, no offset result (or offset agrees) -> resolve via the
   *     row.
   *   - row found, offset result DISAGREES on the physical page -> decline;
   *     neither signal wins a disagreement.
   *   - no row found, offset result exists -> resolve via the offset ONLY
   *     if an independent, row-grouping-free read of the printed label
   *     directly under this rect (readPrintedLabelNearestY, pattern-based
   *     via trailingLabelInText, never via extractTocRowCandidates) maps
   *     through /PageLabels to the SAME physical page the offset computed.
   *     Otherwise decline.
   *   - neither signal -> decline.
   *
   * deadLinkRetargetData.externalDestPageIndex (the GoToR action's own /D
   * page-number component) is deliberately NEVER trusted as a direct index
   * into THIS document, even when in bounds -- tried and measured, not
   * assumed unsafe: on a real corpus document it is a page index into the
   * ORIGINAL, SEPARATE per-chapter file each GoToR was authored against,
   * confirmed via two independent checks. First, most of that document's
   * GoToR links land in range purely by chance (small per-chapter-file
   * page counts happen to fit inside an 800+-page document) --
   * spot-checking those against this method's own
   * TOC-row-resolved pages for the SAME chapter showed them off by dozens
   * to hundreds of pages. Second, a more forgiving per-chapter-file
   * calibration was tried (computing a real (resolvedPage - rawDestIndex)
   * offset from the trusted TOC-row anchors sharing an external filename,
   * then applying that SAME offset to every other link targeting that
   * file): all 9 chapter files with >=2 anchors produced internally
   * INCONSISTENT offsets, so even a same-file corroborated guess isn't
   * safe here. Kept on the issue (surfaced in the validator's own
   * `context`) purely as diagnostic information for manual review, never
   * as a fix input.
   *
   * Declines (stays flagged, same "bail rather than guess" discipline as
   * every other fixer in this file) whenever neither signal resolves, or
   * the two signals disagree.
   */
  async fixDeadLinkRetarget(doc: PDFDocument, issue: AuditIssue, parsedPdf: ParsedPDF | null = null): Promise<FixResult> {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    const ref = issue.deadLinkRetargetData;
    if (!ref) return fail('Issue has no deadLinkRetargetData');
    if (!issue.pageNumber) return fail('Issue has no pageNumber');
    const pageNumber = issue.pageNumber;

    const annot = pdfModifierService.resolveLinkAnnotationByIndex(doc, pageNumber, ref.annotIndex);
    if (!annot) {
      return fail(`deadLinkRetargetData.annotIndex=${ref.annotIndex} no longer resolves to a /Link annotation on page ${pageNumber} -- already changed, or this annotation no longer exists`);
    }

    let dest: PDFArray | null = null;
    let resolvedVia = '';
    let declineReason: string | null = null;

    const rectRaw = annot.get(PDFName.of('Rect'));
    if (rectRaw instanceof PDFArray && rectRaw.size() === 4) {
      const coords = [0, 1, 2, 3].map((i) => {
        const n = rectRaw.get(i);
        return n instanceof PDFNumber ? n.asNumber() : null;
      });
      if (coords.every((n) => n !== null)) {
        const [x0, y0, x1, y1] = coords as number[];
        const llx = Math.min(x0, x1), lly = Math.min(y0, y1), urx = Math.max(x0, x1), ury = Math.max(y0, y1);
        const rectCenterY = (lly + ury) / 2;

        const row = this.findTocRowForAnnotation(doc, pageNumber, llx, lly, urx, ury);
        const rowDest = row ? await this.resolveTocRowDestination(doc, row, parsedPdf) : null;
        const offsetResult = await this.resolveGoToROffsetDestination(doc, annot);

        const samePhysicalPage = (a: PDFArray, b: PDFArray): boolean => {
          const refA = a.get(0), refB = b.get(0);
          return refA instanceof PDFRef && refB instanceof PDFRef && refA.objectNumber === refB.objectNumber;
        };

        if (rowDest && offsetResult) {
          if (samePhysicalPage(rowDest, offsetResult.dest)) {
            dest = rowDest;
            resolvedVia = `this document's own Contents-page entry ("${row!.label}"), corroborated by ${offsetResult.via}`;
          } else {
            declineReason =
              `the Contents-row match (label "${row!.label}") and the file's own printed-page arithmetic disagree on ` +
              'the target page -- declining rather than picking one over the other';
          }
        } else if (rowDest) {
          dest = rowDest;
          resolvedVia = `this document's own Contents-page entry ("${row!.label}")`;
        } else if (offsetResult) {
          const independentLabel = this.readPrintedLabelNearestY(doc, pageNumber, rectCenterY);
          const independentPageIndex = independentLabel !== null
            ? this.resolvePhysicalPageIndexForLabel(doc, independentLabel)
            : null;
          const pages = doc.getPages();
          const offsetPageRef = offsetResult.dest.get(0);
          if (
            independentPageIndex !== null && offsetPageRef instanceof PDFRef &&
            pages[independentPageIndex]?.ref.objectNumber === offsetPageRef.objectNumber
          ) {
            dest = offsetResult.dest;
            resolvedVia = `${offsetResult.via}, corroborated by the printed page number directly under this annotation`;
          } else {
            declineReason =
              'the file\'s own printed-page arithmetic found no Contents-row match to corroborate it, and the printed ' +
              'label directly under this annotation (read independent of any row-matching) does not confirm the same page';
          }
        }
      }
    }

    if (!dest) {
      return fail(
        declineReason ??
        'Could not unambiguously resolve a real internal destination for this link -- declining rather than guessing ' +
        '(no matching Contents-page entry resolved via /PageLabels or a chapter/section heading, and no corroborated ' +
        'printed-page arithmetic either; the GoToR action\'s own destination page, if any, is never trusted directly ' +
        '-- see this method\'s own doc comment for why)'
      );
    }

    const hadAction = annot.get(PDFName.of('A')) !== undefined;
    const before = hadAction ? 'GoToR action targeting a different file' : 'no /A action and no /Dest';
    annot.set(PDFName.of('A'), doc.context.obj({ S: PDFName.of('GoTo'), D: dest }));
    annot.delete(PDFName.of('Dest'));

    return {
      issueId: issue.id,
      success: true,
      before,
      after: `Retargeted to an internal /GoTo destination via ${resolvedVia}`,
    };
  }

  /**
   * Matches a Link annotation's own /Rect (already normalized to
   * llx<=urx, lly<=ury by this method's only caller -- confirmed on a
   * real corpus document: at least one raw /Rect there stores its corners
   * as [llx, URY, urx, LLY], not sorted low-to-high, so the caller must
   * not skip that step) against this page's own real Contents-style rows.
   * Native PDF device space throughout (bottom-left origin) -- the SAME
   * space TocSpan.originX/Y is already in (see its own doc comment), no
   * flip needed, unlike this file's boundingBox (top-left) fields. A
   * small margin tolerates the label glyph's own baseline sitting a few
   * points inside the annotation's own (typically slightly larger)
   * clickable Rect.
   *
   * Three layered strategies, tried in order, each strictly narrower in
   * scope than the last -- never a relaxation of what counts as a match,
   * only more places to look for one:
   *
   * 1. Exact: the row's OWN label sits inside this rect (original
   *    behavior, unchanged).
   * 2. Continuation line: a per-chapter print-production file routinely
   *    gives EACH physical line of a wrapped multi-line title its own
   *    separate Link annotation, even though toc-entry-extractor.ts's row
   *    model (correctly) merges all of those lines' MCIDs into the ONE
   *    row that owns them (see TocRowCandidate.mcids' own doc comment).
   *    So: find any real span whose origin sits inside this rect, then
   *    find the row whose own `mcids` already includes that span's MCID.
   *    Confirmed real: on a real corpus document, a wrapped title's
   *    continuation line sits several lines above the row's own label (the
   *    label only appears once, on the title's LAST line), so step 1's
   *    point-match on the label's own origin alone could never have found
   *    it. Only resolves when every span inside the rect traces back to
   *    the SAME single row -- a rect spanning spans from two different
   *    rows, or spans that belong to no closed row at all (a real but
   *    non-TOC-shaped text block -- confirmed real: some pages near this
   *    one hold ordinary paragraph text, not a Contents listing, and a
   *    handful of its own leftover GoToR annotations land there too),
   *    declines rather than guessing.
   *
   *    MCID-ownership / leading content: TocRowCandidate.mcids' own doc
   *    comment documents that row #1 of a page can carry a LEADING prefix
   *    (the page's own heading, swept in because nothing closed a row
   *    before it) ahead of that row's real content. In principle a stray
   *    annotation sitting over that heading's own span could misattribute
   *    via this same ownership check. Measured directly against this
   *    corpus rather than assumed away: every one of the real continuation
   *    matches found (including the single largest span-to-label gap seen,
   *    far bigger than an ordinary line height) independently checks out
   *    correct against position-based ground truth, and neither the gap
   *    between a span and its row's label nor the span's own font size
   *    (checked as a possible "this looks like a different kind of text"
   *    signal) separates a genuine multi-line wrapped title from this
   *    theoretical leading-content case -- there's no real occurrence here
   *    to fix, and any heuristic narrow enough to guard against the
   *    theoretical case would also decline real wrapped titles that
   *    legitimately span just as wide a gap. Left as syntax rather than
   *    sole arbiter: resolveTocRowDestination's own label/PageLabels cross-
   *    check, and fixDeadLinkRetarget's own offset cross-check when an
   *    offset signal exists, both still have to independently agree before
   *    any retarget this strategy finds is actually applied.
   * 3. Same-line proximity: nothing extractable sits under the rect at all
   *    (no span's origin falls inside it) -- confirmed real causes: an
   *    untagged dot-leader run (routinely emitted with no enclosing marked
   *    content at all, so extractTocSpans never sees it), or the rect
   *    simply not reaching any tagged content on its own line. Finds the
   *    row(s) whose own label sits on the SAME real line as this rect,
   *    using THIS page's own observed row-to-row spacing (never a guessed
   *    constant) as the tolerance: half the median gap between adjacent
   *    rows' label origins, so a rect can only match the row sharing its
   *    own line, never spill onto an adjacent one. Only resolves when
   *    exactly one row falls in that band.
   */
  private findTocRowForAnnotation(doc: PDFDocument, pageNumber: number, llx: number, lly: number, urx: number, ury: number): TocRowCandidate | null {
    const content = decodePageContent(doc, pageNumber);
    if (!content) return null;
    const MARGIN = 6;
    const inRect = (x: number, y: number): boolean =>
      x >= llx - MARGIN && x <= urx + MARGIN && y >= lly - MARGIN && y <= ury + MARGIN;

    const rows = extractTocRowCandidates(content);

    // A rect's own height (~10pt on a real corpus page) plus this MARGIN on
    // both edges routinely exceeds the real row-to-row spacing (~11pt),
    // so more than one row's label origin can legitimately fall inside the
    // SAME rect's window -- confirmed real: ~40% of this page's own rects
    // overlap both their own true row and the row immediately above it.
    // Picking array order (.find()'s own original behavior) silently
    // picked whichever row happened to come first in content-stream order
    // -- always the one above, since rows are extracted top-to-bottom --
    // rather than the row the rect is actually drawn over. Breaking the
    // tie by distance to the rect's own vertical center fixes this without
    // having to guess a smaller, more fragile margin.
    const exactCandidates = rows.filter((r) => inRect(r.labelOriginX, r.labelOriginY));
    if (exactCandidates.length > 0) {
      const rectCenterY = (lly + ury) / 2;
      const exact = exactCandidates.reduce((best, r) =>
        Math.abs(r.labelOriginY - rectCenterY) < Math.abs(best.labelOriginY - rectCenterY) ? r : best
      );
      return exact;
    }

    const spans = extractTocSpans(content);
    const spansInRect = spans.filter((s) => inRect(s.originX, s.originY));
    if (spansInRect.length > 0) {
      const owningRows = new Set<TocRowCandidate>();
      for (const s of spansInRect) {
        const owner = rows.find((r) => r.mcids.includes(s.mcid));
        // A span inside the rect that traces back to NO closed row at all is
        // itself ambiguous evidence -- some other span in this SAME rect
        // tracing to a real row doesn't make the unowned one go away, so
        // this must decline rather than silently ignore it (confirmed real:
        // every actual case measured on this corpus has every in-rect span
        // owned, so this never fires there today -- it's a safety net for a
        // shape that hasn't happened yet, not a guessed-away one).
        if (!owner) return null;
        owningRows.add(owner);
      }
      return owningRows.size === 1 ? [...owningRows][0] : null;
    }

    if (rows.length >= 2) {
      const sortedY = rows.map((r) => r.labelOriginY).sort((a, b) => b - a);
      const gaps: number[] = [];
      for (let i = 1; i < sortedY.length; i++) gaps.push(sortedY[i - 1] - sortedY[i]);
      gaps.sort((a, b) => a - b);
      const medianGap = gaps[Math.floor(gaps.length / 2)];
      if (medianGap > 0) {
        const tolerance = medianGap / 2;
        const rectCenterY = (lly + ury) / 2;
        const nearby = rows.filter((r) => Math.abs(r.labelOriginY - rectCenterY) <= tolerance);
        if (nearby.length === 1) {
          const row = nearby[0];
          // Y-proximity alone can't tell this row's own real line apart from
          // an unrelated block that happens to sit at the same height (a
          // running head, a footnote, a second column) -- also require the
          // rect to overlap this row's own real horizontal extent (every
          // span belonging to its own tracked mcids, title through label),
          // not a guessed width.
          const rowSpans = spans.filter((s) => row.mcids.includes(s.mcid));
          if (rowSpans.length === 0) return null;
          const rowMinX = Math.min(...rowSpans.map((s) => s.originX));
          const rowMaxX = Math.max(...rowSpans.map((s) => s.originX));
          if (urx >= rowMinX - MARGIN && llx <= rowMaxX + MARGIN) return row;
        }
      }
    }

    return null;
  }

  /**
   * Resolves a matched Contents-page row to a real /Dest array via TWO
   * independent signals, retargeting only when they agree or one is
   * unambiguous and the other doesn't actively contradict it (same "decline
   * rather than guess" posture as every other fixer in this file -- an
   * inconclusive/unavailable signal is fine, a signal that points somewhere
   * ELSE is not):
   *
   * - the row's own trailing page-label, via this document's real
   *   /PageLabels (resolveCrossReferenceDestination's own "page" branch,
   *   reused directly) -- EXACT match required, may resolve to zero, one,
   *   or (rare) several physical pages sharing that label.
   * - the row's own title text, matched against this document's real
   *   headings (findHeadingPageMatches below) -- normalized for case,
   *   punctuation, dot-leader remnants, and a leading numbering/"Chapter N"
   *   prefix, so a Contents entry whose formatting differs cosmetically
   *   from the heading it names (e.g. "3.2 Overview" vs a heading literally
   *   reading "Overview") still matches. Falls back to the narrower literal
   *   "chapter N"/"section N" prefix match (resolveCrossReferenceDestination's
   *   existing branch) when the broader normalized match finds nothing --
   *   that branch requires only a PREFIX, not whole-title equality, so it
   *   still catches a bare "Chapter 3" entry pointing at a longer real
   *   heading like "Chapter 3: Financial Risk Assessment".
   */
  private async resolveTocRowDestination(doc: PDFDocument, row: TocRowCandidate, parsedPdf: ParsedPDF | null): Promise<PDFArray | null> {
    const pages = doc.getPages();
    const pageLabels = pdfParserService.extractPageLabels(doc, pages.length);
    const byLabelIndices = pageLabels
      ? pageLabels.reduce<number[]>((acc, label, i) => { if (label === row.label) acc.push(i); return acc; }, [])
      : [];

    let headingIndices = await this.findHeadingPageMatches(doc, parsedPdf, row.titleText);
    if (headingIndices.length === 0) {
      const literalMatch = row.titleText.trim().match(/^(chapter|section)\s+(\d+(?:\.\d+)?)\b/i);
      if (literalMatch) {
        const dest = await this.resolveCrossReferenceDestination(
          doc, { keyword: literalMatch[1].toLowerCase(), number: literalMatch[2], fullText: row.titleText }, parsedPdf,
        );
        const pageRef = dest?.get(0);
        if (pageRef instanceof PDFRef) {
          const idx = pages.findIndex((p) => p.ref.objectNumber === pageRef.objectNumber);
          if (idx >= 0) headingIndices = [idx];
        }
      }
    }

    const toDest = (pageIndex: number): PDFArray =>
      doc.context.obj([pages[pageIndex].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;

    // A heading match that's itself ambiguous (a short, generic title like
    // "Overview" or "Summary" repeated across several unrelated sections)
    // is noise, not a signal -- confirmed real: without this, a document-
    // wide generic-title collision silently BLOCKED an otherwise-clean
    // unique /PageLabels match purely because the heading side happened to
    // match a dozen+ unrelated pages, none of them the real target. Only a
    // SINGLE confident heading match counts as "pointing somewhere else" for
    // the contradiction check below; more than one is treated the same as
    // zero (inconclusive, doesn't block the other signal).
    const headingPage = headingIndices.length === 1 ? headingIndices[0] : null;

    if (byLabelIndices.length === 1 && (headingPage === null || headingPage === byLabelIndices[0])) {
      return toDest(byLabelIndices[0]);
    }
    if (headingPage !== null && (byLabelIndices.length === 0 || byLabelIndices.includes(headingPage))) {
      return toDest(headingPage);
    }
    return null;
  }

  /**
   * PRIMARY resolution for a GoToR issue, tried before the row-based
   * (exact/continuation/proximity + heading) methods below -- confirmed
   * directly against this corpus's own real printed page numbers (not a
   * heuristic): a target file's own /D=0 row prints one page number, and
   * every other link into that SAME file lands on the page printed
   * exactly that-number-plus-its-own-/D-offset (e.g. one file's /D=0 row
   * prints "11"; its own /D=3 and /D=8 links land on the pages printed
   * "14" and "19" -- exactly 11+3 and 11+8). So
   * `target printed page = file's own /D=0 row's own printed label +
   * this link's own /D offset`, purely arithmetic on PRINTED labels, then
   * an EXACT /PageLabels string match turns that back into a real
   * physical page -- never resolveTocRowDestination's heading-text
   * heuristic, which answers a different question and can legitimately
   * point elsewhere (see getFileOffsetAnchors' own doc comment: SOME
   * files have a second, independent /D=0 row -- e.g. a separate
   * author-byline/subtopics block distinct from the chapter-title row --
   * each with its own equally real zero-point; arithmetic against the
   * WRONG one would silently misfire, which is exactly why
   * getFileOffsetAnchors declines a file outright the moment its own
   * /D=0 rows don't all print the same number, rather than guessing which
   * one is "the real" anchor).
   */
  private async resolveGoToROffsetDestination(
    doc: PDFDocument,
    annot: PDFDict,
  ): Promise<{ dest: PDFArray; via: string } | null> {
    const fileName = pdfModifierService.getLinkExternalFileName(doc, annot);
    if (!fileName) return null;

    const offset = pdfModifierService.getGoToRDestPageIndex(doc, annot);
    if (offset === null) return null;

    const anchors = await this.getFileOffsetAnchors(doc);
    const anchorPrinted = anchors.get(fileName);
    if (anchorPrinted === undefined) return null;

    const targetPrinted = anchorPrinted + offset;
    const pageIndex = this.resolvePhysicalPageIndexForLabel(doc, String(targetPrinted));
    if (pageIndex === null) return null;

    const dest = doc.context.obj([doc.getPages()[pageIndex].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;
    return {
      dest,
      via: `this file's own printed-page arithmetic (anchor printed page ${anchorPrinted} + offset ${offset} = printed page ${targetPrinted})`,
    };
  }

  /**
   * The sole physical page index whose own /PageLabels entry exactly equals
   * `label` -- null when zero or more than one page carries it (an
   * ambiguous label is never guessed at). Shared by
   * resolveGoToROffsetDestination above and fixDeadLinkRetarget's own
   * offset-corroboration branch.
   */
  private resolvePhysicalPageIndexForLabel(doc: PDFDocument, label: string): number | null {
    const pages = doc.getPages();
    const pageLabels = pdfParserService.extractPageLabels(doc, pages.length);
    if (!pageLabels) return null;

    const matches: number[] = [];
    for (let i = 0; i < pageLabels.length; i++) {
      if (pageLabels[i] === label) matches.push(i);
    }
    return matches.length === 1 ? matches[0] : null;
  }

  /**
   * The printed page-label on the text line nearest a given Y position on
   * a page, read by pure text-layer geometry: spans are grouped into lines
   * purely by Y-proximity. This never calls extractTocRowCandidates or
   * findTocRowForAnnotation -- it has no notion of MCID ownership or row
   * boundaries at all, deliberately, so it can serve as an INDEPENDENT
   * corroborating signal for the offset-arithmetic rule in
   * fixDeadLinkRetarget, one that can't inherit a row-matcher bug the way a
   * second call to findTocRowForAnnotation could. trailingLabelInText only
   * recognizes a real label shape (bare label, or dot-leaders then a
   * label), so a line ending in an ordinary number that isn't a page label
   * (e.g. the last word of a wrapped sentence) is never mistaken for one.
   */
  private readPrintedLabelNearestY(doc: PDFDocument, pageNumber: number, targetY: number): string | null {
    const content = decodePageContent(doc, pageNumber);
    if (!content) return null;
    const spans = extractTocSpans(content);
    if (spans.length === 0) return null;

    const sorted = [...spans].sort((a, b) => b.originY - a.originY || a.originX - b.originX);
    const lines: Array<{ y: number; text: string }> = [];
    for (const s of sorted) {
      const existing = lines.find((l) => Math.abs(l.y - s.originY) <= 1.5);
      if (existing) {
        existing.text += s.text;
      } else {
        lines.push({ y: s.originY, text: s.text });
      }
    }

    let best: { y: number; text: string } | null = null;
    let bestDist = Infinity;
    for (const line of lines) {
      const d = Math.abs(line.y - targetY);
      if (d < bestDist) { bestDist = d; best = line; }
    }
    return best ? trailingLabelInText(best.text) : null;
  }

  /**
   * Document-wide, cached (fileOffsetAnchorCache) map of GoToR target file
   * name -> the PRINTED page number on that file's own /D=0 row(s). Built
   * by walking every Link annotation on every page, keeping only the ones
   * whose own /D offset is exactly 0, finding THAT annotation's own row
   * the ordinary way (row-match only -- never resolveTocRowDestination;
   * the row's own `label` field, the literal text printed next to it, IS
   * the answer here, not a physical-page resolution of it), and parsing
   * that row's label as a plain decimal integer. A file whose /D=0 rows
   * all print the SAME number gets that number as its anchor. A file
   * whose /D=0 rows print DIFFERENT numbers (confirmed real: a chapter's
   * own title row and a separate author-byline/subtopics row can each
   * carry /D=0 against their own distinct zero-point, printing two
   * genuinely different page numbers) is deliberately left OUT of the
   * returned map entirely -- resolveGoToROffsetDestination above must
   * then decline every link into that file rather than guess which /D=0
   * row is the "real" one.
   */
  private async getFileOffsetAnchors(doc: PDFDocument): Promise<Map<string, number>> {
    const cached = this.fileOffsetAnchorCache.get(doc);
    if (cached) return cached;

    const candidatesByFile = new Map<string, Set<number>>();
    const pages = doc.getPages();

    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const pageNumber = pageIndex + 1;
      const annotsRaw = pages[pageIndex].node.get(PDFName.of('Annots'));
      const annots = annotsRaw instanceof PDFArray ? annotsRaw : annotsRaw ? doc.context.lookup(annotsRaw) : null;
      if (!(annots instanceof PDFArray)) continue;

      for (let a = 0; a < annots.size(); a++) {
        const annotRef = annots.get(a);
        const annot = annotRef instanceof PDFRef ? doc.context.lookup(annotRef) : annotRef;
        if (!(annot instanceof PDFDict)) continue;
        if (annot.get(PDFName.of('Subtype'))?.toString() !== '/Link') continue;

        const fileName = pdfModifierService.getLinkExternalFileName(doc, annot);
        if (!fileName) continue;
        const offset = pdfModifierService.getGoToRDestPageIndex(doc, annot);
        if (offset !== 0) continue;

        const rectRaw = annot.get(PDFName.of('Rect'));
        if (!(rectRaw instanceof PDFArray) || rectRaw.size() !== 4) continue;
        const coords = [0, 1, 2, 3].map((i) => {
          const n = rectRaw.get(i);
          return n instanceof PDFNumber ? n.asNumber() : null;
        });
        if (!coords.every((n) => n !== null)) continue;
        const [x0, y0, x1, y1] = coords as number[];

        const row = this.findTocRowForAnnotation(
          doc, pageNumber, Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1),
        );
        if (!row || !row.label) continue;
        const trimmed = row.label.trim();
        const printed = parseInt(trimmed, 10);
        if (!Number.isFinite(printed) || String(printed) !== trimmed) continue;

        if (!candidatesByFile.has(fileName)) candidatesByFile.set(fileName, new Set());
        candidatesByFile.get(fileName)!.add(printed);
      }
    }

    const result = new Map<string, number>();
    for (const [fileName, printedSet] of candidatesByFile) {
      if (printedSet.size === 1) result.set(fileName, [...printedSet][0]);
    }

    this.fileOffsetAnchorCache.set(doc, result);
    return result;
  }

  /**
   * Normalizes a title for comparing a Contents-row entry against a real
   * heading's own text: case, punctuation, and dot-leader remnants left
   * over from a row whose title/label split didn't fully isolate them,
   * ALWAYS; a leading numbering prefix ("1.2", "Chapter 3:", "Part II --")
   * only when `stripNumberingPrefix` is true. Two separate tiers, not one
   * unconditional strip, because a numbered heading's own number is a real
   * disambiguating signal, not just formatting noise: two DIFFERENT
   * subsections genuinely can share one generic title ("Overview", "Summary")
   * across different chapters, and stripping their number unconditionally
   * would make them collide. findHeadingPageMatches below tries the
   * number-preserving comparison FIRST, falling back to the number-stripped
   * one only when that finds nothing -- so the two sides' numbering is only
   * ever ignored when it's genuinely necessary (the two sides format it
   * differently), never when keeping it would have disambiguated correctly.
   */
  private normalizeTitleForMatch(text: string, stripNumberingPrefix: boolean): string {
    let t = text.toLowerCase().replace(/^[.\s·•…]+|[.\s·•…]+$/g, '');
    if (stripNumberingPrefix) {
      t = t
        .replace(/^(chapter|section|part)\s+[ivxlcdm\d]+(?:\.\d+)*\s*[:.\-–—]?\s*/i, '')
        .replace(/^\d+(?:\.\d+)*\s*[:.\-–—]?\s*/, '');
    }
    return t.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Every real page whose own H1-H9 heading, once normalized, equals the
   * given Contents-row title text (also normalized) -- whole-title equality,
   * not a substring/prefix match, to avoid a short title spuriously matching
   * an unrelated longer heading. Tries the number-preserving comparison
   * first and only falls back to the number-stripped one when that finds
   * nothing -- see normalizeTitleForMatch's own doc comment for why. Same
   * document-wide struct-tree walk and resolveRealHeadingInfo text
   * resolution as resolveCrossReferenceDestination's own "chapter"/"section"
   * branch (not duplicated: this just broadens WHICH headings are
   * considered and HOW they're compared). Returns every matching page
   * (deduped) rather than failing closed on >1 match -- the caller's own
   * decision rule, not this method, decides what counts as unambiguous.
   * Returns [] without walking anything when there's no parsedPdf
   * (resolveRealHeadingInfo needs it for real glyph text on an ordinary
   * heading with no /ActualText or /Alt) or the title normalizes to nothing
   * under BOTH tiers (an empty needle must never "match" every heading).
   */
  private async findHeadingPageMatches(doc: PDFDocument, parsedPdf: ParsedPDF | null, titleText: string): Promise<number[]> {
    if (!parsedPdf) return [];
    const needleFull = this.normalizeTitleForMatch(titleText, false);
    const needleStripped = this.normalizeTitleForMatch(titleText, true);
    if (!needleFull && !needleStripped) return [];

    let headings = this.headingMatchCache.get(doc);
    if (!headings) {
      headings = await this.buildNormalizedHeadingIndex(doc, parsedPdf);
      this.headingMatchCache.set(doc, headings);
    }

    if (needleFull) {
      const exact = headings.filter((h) => h.full === needleFull).map((h) => h.pageIndex);
      if (exact.length > 0) return [...new Set(exact)];
    }
    if (!needleStripped) return [];
    return [...new Set(headings.filter((h) => h.stripped === needleStripped).map((h) => h.pageIndex))];
  }

  /** The document-wide heading walk findHeadingPageMatches caches -- see
   *  headingMatchCache's own doc comment for why this must run at most
   *  once per document, not once per dead-link issue. */
  private async buildNormalizedHeadingIndex(doc: PDFDocument, parsedPdf: ParsedPDF): Promise<Array<{ pageIndex: number; full: string; stripped: string }>> {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return [];
    const pages = doc.getPages();
    const pageRefToIndex = new Map<number, number>();
    pages.forEach((p, idx) => pageRefToIndex.set(p.ref.objectNumber, idx));
    const roleMap = this.buildRoleMap(doc, structRoot);

    const candidates: Array<{ node: PDFDict; pageIndex: number }> = [];
    this.traverseStructTree(doc, structRoot, (node, ref) => {
      if (!ref) return;
      const rawTag = node.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (!rawTag) return;
      const sTag = this.resolveRoleMapChain(roleMap, rawTag);
      if (!/^H[1-9]$/.test(sTag)) return;
      const pgRaw = node.get(PDFName.of('Pg'));
      if (!(pgRaw instanceof PDFRef)) return;
      const pageIndex = pageRefToIndex.get(pgRaw.objectNumber);
      if (pageIndex === undefined) return;
      candidates.push({ node, pageIndex });
    });

    const pageMapsCache = new Map<number, ContentIdMaps>();
    const index: Array<{ pageIndex: number; full: string; stripped: string }> = [];
    for (const { node, pageIndex } of candidates) {
      const { text } = await this.resolveRealHeadingInfo(doc, parsedPdf, node, pageIndex, pageMapsCache);
      if (!text) continue;
      const full = this.normalizeTitleForMatch(text, false);
      const stripped = this.normalizeTitleForMatch(text, true);
      if (full || stripped) index.push({ pageIndex, full, stripped });
    }
    return index;
  }

  /**
   * Same content-stream decode shape as decodeMcidText (locate the MCID's
   * own BDC via findBdcTagSpanForMcid, bound the scan with
   * findMatchingEmcEnd, per-page content cached once) but through
   * extractDecodedTextInRange's GLYPH-AWARE decoder instead of pdf-
   * artifact-tagger.ts's plain extractArtifactTextRuns -- see
   * resolveCitationDestination's own doc comment for why CITATION-MISSING-
   * LINK's own matching need (recovering a /REF entry's real author-name
   * text, ligatures included) can't tolerate decodeMcidText's existing
   * non-font-aware decode. A separate method, not a behavior change to
   * decodeMcidText itself, since decodeFootnoteEntryText already depends
   * on decodeMcidText's current (undecoded-ligature) output and changing
   * that shared method's own text out from under it is outside this
   * feature's scope.
   */
  private decodeMcidTextWithGlyphs(
    doc: PDFDocument,
    mcid: number,
    pageRef: PDFRef,
    pageByRef: Map<string, number>,
    contentCache: Map<number, string>,
    resolveGlyphText?: GlyphTextResolver,
  ): string | null {
    const pageNumber = pageByRef.get(pageRef.toString());
    if (!pageNumber) return null;

    let content = contentCache.get(pageNumber);
    if (content === undefined) {
      content = decodePageContent(doc, pageNumber) ?? '';
      contentCache.set(pageNumber, content);
    }
    if (!content) return null;

    const span = findBdcTagSpanForMcid(content, mcid);
    if (!span) return null;

    const emcEnd = this.findMatchingEmcEnd(content, span.end);
    const text = extractDecodedTextInRange(content, span.end, emcEnd, resolveGlyphText);
    return text || null;
  }

  /**
   * CITATION-MISSING-LINK fix -- builds a real internal link (the same
   * /Link annotation + structure element machinery as
   * fixLinkMissingAnnotation/fixCrossReferenceLink, via
   * buildLinkAnnotationFix) for an in-text citation ("(Author 2017)")
   * ONLY when it matches EXACTLY ONE raw /REF-tagged (case-insensitive --
   * see findRawTaggedElementsCaseInsensitive's own doc comment)
   * bibliography entry, document-wide -- same "bail rather than guess"
   * posture as fixCrossReferenceLink: a citation whose own author+year
   * matches zero or more than one reference-list entry is declined, never
   * guessed.
   */
  fixCitationLink(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    if (!issue.citationData) return fail('Issue has no citationData');
    if (!issue.boundingBox) return fail('Issue has no boundingBox -- cannot place a Link annotation without one');

    const dest = this.resolveCitationDestination(doc, issue.citationData);
    if (!dest) {
      return fail(
        `Could not unambiguously resolve "${issue.citationData.fullText}" to a single real reference-list entry -- ` +
        'declining rather than guessing'
      );
    }

    return this.buildLinkAnnotationFix(
      doc, issue, issue.citationData.fullText, issue.boundingBox,
      { S: PDFName.of('GoTo'), D: dest },
      `Created a /Link annotation + structure element pointing at the resolved reference-list entry for "${issue.citationData.fullText}"`,
    );
  }

  /**
   * Resolves a citation's target reference-list entry to a real /Dest
   * array ([pageRef /XYZ null null null], same format
   * resolveCrossReferenceDestination/buildOutlineTree already use), or
   * null when the match isn't unambiguous enough to trust.
   *
   * Finds every raw /REF-tagged struct element document-wide
   * (findRawTaggedElements -- the same InDesign custom-style convention
   * pdf-rolemap-integrity.validator.ts's own classifyDegenerateRoleMapEntry
   * already recognizes for a bibliography entry), recovers each one's own
   * text (extractTextFromStructElem's cheap /ActualText/Alt path first,
   * since this document -- like essentially every real body paragraph --
   * carries neither on an ordinary reference entry, that path routinely
   * returns null and this falls back to decodeMcidTextWithGlyphs over the
   * entry's own leaf MCIDs, collectLeafMcids), and checks it against
   * referenceEntryMatches. Declines (returns null) whenever zero or more
   * than one /REF entry matches -- confirmed live on
   * T1.pdf's own real bibliography that EVERY
   * one of its 20 real citations matches exactly one entry this way (its
   * own ~7 "T1" entries are disambiguated by year alone, no two
   * sharing one), but this method still treats a collision as a genuine
   * decline, not an assumption that can't happen on some OTHER document.
   */
  private resolveCitationDestination(
    doc: PDFDocument,
    data: NonNullable<AuditIssue['citationData']>,
  ): PDFArray | null {
    const structRoot = this.getStructTreeRoot(doc);
    if (!structRoot) return null;

    const firstAuthorLastName = data.authorText.split(/\s+(?:and|&)\s+/)[0];
    const yearMatch = data.year.match(/^(\d{4})([a-z]?)$/);
    if (!yearMatch) return null;
    const yearBase = yearMatch[1];
    const yearSuffix = yearMatch[2] ?? '';

    const refElements = this.findRawTaggedElementsCaseInsensitive(doc, structRoot, 'REF');
    if (refElements.length === 0) return null;

    const pageByRef = new Map<string, number>();
    doc.getPages().forEach((p, idx) => pageByRef.set(p.ref.toString(), idx + 1));
    const contentCache = new Map<number, string>();
    const resolverCache = new Map<number, GlyphTextResolver>();
    const getResolver = (pageNumber: number): GlyphTextResolver => {
      let resolver = resolverCache.get(pageNumber);
      if (!resolver) {
        resolver = this.buildGlyphTextResolver(doc, pageNumber);
        resolverCache.set(pageNumber, resolver);
      }
      return resolver;
    };

    // Counts MATCHING ENTRIES, not distinct pages -- two different /REF
    // entries routinely sit on the SAME page (confirmed real: T1
    //'s own bibliography averages ~15 entries per
    // page), so an earlier version of this method that deduped on page
    // number alone would have treated "2 different entries both matched,
    // both happen to live on page 182" as a single, unambiguous match --
    // wrong: that is exactly the genuine-collision shape this method must
    // decline, not silently resolve via whichever entry happened to be
    // visited last.
    let matchCount = 0;
    let matchedPageNumber: number | null = null;
    for (const { dict } of refElements) {
      const pageRef = this.resolveElementPageRef(doc, dict);
      if (!pageRef) continue;
      const pageNumber = pageByRef.get(pageRef.toString());
      if (!pageNumber) continue;

      let text = this.extractTextFromStructElem(doc, dict);
      if (!text) {
        const mcids = this.collectLeafMcids(doc, dict);
        if (mcids.length === 0) continue;
        const resolver = getResolver(pageNumber);
        const parts = mcids.map(
          (m) => this.decodeMcidTextWithGlyphs(doc, m, pageRef, pageByRef, contentCache, resolver) ?? ''
        );
        text = parts.join('');
      }
      if (!text) continue;

      if (this.referenceEntryMatches(text, firstAuthorLastName, yearBase, yearSuffix)) {
        matchCount++;
        matchedPageNumber = pageNumber;
      }
    }

    if (matchCount !== 1 || matchedPageNumber === null) return null;

    const pages = doc.getPages();
    const pageIndex = matchedPageNumber - 1;
    if (pageIndex < 0 || pageIndex >= pages.length) return null;
    return doc.context.obj([pages[pageIndex].ref, PDFName.of('XYZ'), null, null, null]) as PDFArray;
  }

  /**
   * True when `entryText` (one /REF element's own decoded text) is the
   * reference-list entry a citation naming `firstAuthorLastName` +
   * `yearBase`/`yearSuffix` refers to. Requires the entry's own text to
   * START with the author's last name immediately followed by a word
   * boundary (never a longer name that merely CONTAINS this one as a
   * substring) AND to contain that exact year with that exact suffix (or
   * no suffix at all when the citation carried none -- a bare "(T1
   * 2025)" must not match a "2025b"/"2025a"-suffixed entry, since the
   * citation itself gave no way to pick which one is meant).
   */
  private referenceEntryMatches(entryText: string, firstAuthorLastName: string, yearBase: string, yearSuffix: string): boolean {
    const trimmed = entryText.trim();
    const escapedName = firstAuthorLastName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`^${escapedName}\\b`).test(trimmed)) return false;

    const escapedYear = `${yearBase}${yearSuffix}`;
    return new RegExp(`\\b${escapedYear}\\b`).test(trimmed);
  }

  /**
   * Existing-document counterpart to the as-yet-unbuilt source-time
   * prevention in struct-tree-builder.ts (a follow-up, not part of this
   * fix): retags a misdetected one-row one-cell Table > TR > TD as /P or
   * as /L > /LI > /LBody when table-prose-list-retag.ts's detection clearly
   * confirms a prose callout or a numbered/bulleted list, by repurposing
   * the existing TD dict in place (keeping its /Pg and content MCIDs
   * untouched) rather than moving content between objects. The Table and
   * TR StructElems are left unreferenced once the replacement lands in the
   * parent's /K -- same "harmless garbage, never freed" convention as
   * every other dissolve/retag fixer in this file. Re-resolves the target
   * and re-confirms the detection fresh at apply time, never trusting an
   * audit-time snapshot (same discipline as fixSpanIllegalNesting above).
   */
  retagMisdetectedTableAsProse(doc: PDFDocument, issue: AuditIssue): FixResult {
    const fail = (error: string): FixResult => ({ issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error });

    const objNum = parseTableStructElementId(issue.element);
    if (objNum === null) return fail(`Unrecognized element id "${issue.element}"`);

    const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
    if (!(catalog instanceof PDFDict)) return fail('No document catalog found');
    const structRootRef = catalog.get(PDFName.of('StructTreeRoot'));
    if (!(structRootRef instanceof PDFRef)) return fail('No /StructTreeRoot found');
    const structRoot = doc.context.lookup(structRootRef);
    if (!(structRoot instanceof PDFDict)) return fail('/StructTreeRoot does not resolve to a dictionary');

    const visited = new Set<number>();
    const searchChildren = (dict: PDFDict, dictRef: PDFRef): { ref: PDFRef; dict: PDFDict; parentRef: PDFRef } | null => {
      const kRaw = dict.get(PDFName.of('K'));
      const resolvedOnce = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
      const items: PDFObject[] = resolvedOnce instanceof PDFArray ? resolvedOnce.asArray() : kRaw !== undefined ? [kRaw] : [];
      for (const item of items) {
        if (!(item instanceof PDFRef) || visited.has(item.objectNumber)) continue;
        const childDict = doc.context.lookup(item);
        if (!(childDict instanceof PDFDict) || childDict.get(PDFName.of('S')) === undefined) continue;
        visited.add(item.objectNumber);
        if (item.objectNumber === objNum) return { ref: item, dict: childDict, parentRef: dictRef };
        const nested = searchChildren(childDict, item);
        if (nested) return nested;
      }
      return null;
    };
    const found = searchChildren(structRoot, structRootRef);
    if (!found) return fail(`No structure element with object number ${objNum} found -- may already be fixed, or the document changed`);
    const { ref: tableRef, dict: tableDict, parentRef } = found;

    const tag = tableDict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
    if (tag !== 'Table') return fail(`Object ${objNum} is a /${tag ?? 'unknown'}, not a /Table -- declining rather than guessing`);

    const target: TableRetagTarget | null = resolveTableRetagTarget(doc, tableRef);
    if (!target) return fail('Table is not the simple one-row one-cell shape this fix handles, or its content could not be re-confirmed -- declining rather than guessing');

    // detectTableRetagPlan declines on both of these too; named here so the decline says why.
    if (issue.fullWidthRuleInBbox === undefined) {
      return fail('This issue has no stored full-width rule check (an older audit report, or a table with no Layout bbox) -- re-audit before retagging; declining rather than guessing');
    }
    if (issue.fullWidthRuleInBbox) {
      return fail("A full-width rule is drawn inside the table's bbox, so it reads as a real table -- declining rather than retagging it as prose or a list");
    }

    const plan = detectTableRetagPlan(doc, target, issue.fullWidthRuleInBbox);
    if (!plan) return fail('Could not re-confirm a clear prose or list signal for this table -- declining rather than guessing');

    const parentDict = doc.context.lookup(parentRef);
    if (!(parentDict instanceof PDFDict)) return fail("The table's recorded parent does not resolve to a dictionary");

    const replaceInParentKids = (newRefs: PDFRef[]): boolean => {
      const kRaw = parentDict.get(PDFName.of('K'));
      if (kRaw instanceof PDFRef && kRaw.objectNumber === tableRef.objectNumber) {
        parentDict.set(PDFName.of('K'), newRefs.length === 1 ? newRefs[0] : doc.context.obj(newRefs as unknown as PDFObject[]));
        return true;
      }
      const resolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
      if (resolved instanceof PDFArray) {
        const arr = resolved.asArray();
        const idx = arr.findIndex((item) => item instanceof PDFRef && item.objectNumber === tableRef.objectNumber);
        if (idx === -1) return false;
        const newArr = [...arr.slice(0, idx), ...newRefs, ...arr.slice(idx + 1)];
        parentDict.set(PDFName.of('K'), doc.context.obj(newArr as unknown as PDFObject[]));
        return true;
      }
      return false;
    };

    const { tdRef, tdDict } = target;

    // Bug fix (found live on #1068 via a QC run): none of the three
    // branches below used to clear the OLD /Table's and /TR's own /K
    // (and /P) once the content moved out from under them. replaceInParentKids
    // correctly removes top-down reachability TO the Table, but the
    // orphaned Table/TR's own downward /K pointer still resolved to the
    // relocated, now-live content ('P'/single-LBody: the SAME tdRef,
    // repurposed in place; per-item: the untouched original TD, still a
    // valid TD-shaped dict) -- so pdf-table-cell-tree.validator.ts's
    // TABLE-ROW-DISCONNECTED check (which resolves a disconnected /TR's
    // own /K to confirm it's worth reporting) fired on every retag.
    // Clearing both /K and /P on the orphans (per decision, not just /K)
    // means nothing in the tree reaches them in either direction.
    const clearOrphanTableAndTr = (): void => {
      const trDict = doc.context.lookup(target.trRef);
      if (trDict instanceof PDFDict) {
        trDict.delete(PDFName.of('K'));
        trDict.delete(PDFName.of('P'));
      }
      target.tableDict.delete(PDFName.of('K'));
      target.tableDict.delete(PDFName.of('P'));
    };

    if (plan.kind === 'P') {
      tdDict.set(PDFName.of('S'), PDFName.of('P'));
      tdDict.delete(PDFName.of('A'));
      tdDict.set(PDFName.of('P'), parentRef);
      if (!replaceInParentKids([tdRef])) {
        return fail("The table is no longer a child of its recorded parent's /K -- may already be fixed, or the document changed");
      }
      clearOrphanTableAndTr();
      return {
        issueId: issue.id,
        success: true,
        before: 'Misdetected one-cell /Table > TR > TD wrapping a prose callout',
        after: `Retagged as /P (${plan.reason})`,
      };
    }

    if (!plan.items) {
      // Markers detected via the whole-line text fraction (LIST_MARKER_RE):
      // one merged LI/LBody, repurposing the existing TD in place.
      const lDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('L'), P: parentRef }) as PDFDict;
      const lRef = doc.context.register(lDict);
      const liDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), P: lRef }) as PDFDict;
      const liRef = doc.context.register(liDict);

      tdDict.set(PDFName.of('S'), PDFName.of('LBody'));
      tdDict.delete(PDFName.of('A'));
      tdDict.set(PDFName.of('P'), liRef);

      liDict.set(PDFName.of('K'), tdRef);
      lDict.set(PDFName.of('K'), liRef);

      if (!replaceInParentKids([lRef])) {
        return fail("The table is no longer a child of its recorded parent's /K -- may already be fixed, or the document changed");
      }
      clearOrphanTableAndTr();

      return {
        issueId: issue.id,
        success: true,
        before: 'Misdetected one-cell /Table > TR > TD wrapping a numbered/bulleted list',
        after: `Retagged as /L > /LI > /LBody (${plan.reason})`,
      };
    }

    // Markers isolated in their own MCID (detectMcidIsolatedListItems):
    // a full /LI > (/Lbl, /LBody) per item, each new Lbl/LBody carrying the
    // original TD's /Pg. The TD itself is left behind unreferenced, same
    // "harmless garbage, never freed" convention as the Table/TR above --
    // there's no single item to repurpose it into once there's more than one.
    const tdPg = tdDict.get(PDFName.of('Pg'));
    const lDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('L'), P: parentRef }) as PDFDict;
    const lRef = doc.context.register(lDict);

    const liRefs: PDFRef[] = [];
    // Repoint entries for any MCID the page's /ParentTree already cross-
    // referenced against the now-orphaned TD -- each new Lbl/LBody takes
    // over exactly the MCIDs it was given, so the tree's own bottom-up
    // index must point at them instead, or pdf-table-cell-tree.validator.ts's
    // TABLE-CELL-DISCONNECTED check (a separate ParentTree-driven walk,
    // not the /Table//TR-K-clearing above) would newly flag the orphaned
    // TD once it's unreachable top-down.
    const parentTreeRepoints: Array<{ mcid: number; structElementRef: PDFRef }> = [];
    for (const item of plan.items) {
      const lblDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Lbl'), Pg: tdPg, K: PDFNumber.of(item.markerMcid) }) as PDFDict;
      const lblRef = doc.context.register(lblDict);
      const lBodyK = item.bodyMcids.length === 1
        ? PDFNumber.of(item.bodyMcids[0])
        : doc.context.obj(item.bodyMcids.map((m) => PDFNumber.of(m)) as unknown as PDFObject[]);
      const lBodyDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LBody'), Pg: tdPg, K: lBodyK }) as PDFDict;
      const lBodyRef = doc.context.register(lBodyDict);
      const liDict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), P: lRef, K: doc.context.obj([lblRef, lBodyRef]) }) as PDFDict;
      const liRef = doc.context.register(liDict);
      lblDict.set(PDFName.of('P'), liRef);
      lBodyDict.set(PDFName.of('P'), liRef);
      liRefs.push(liRef);
      parentTreeRepoints.push({ mcid: item.markerMcid, structElementRef: lblRef });
      for (const bodyMcid of item.bodyMcids) parentTreeRepoints.push({ mcid: bodyMcid, structElementRef: lBodyRef });
    }
    lDict.set(PDFName.of('K'), liRefs.length === 1 ? liRefs[0] : doc.context.obj(liRefs as unknown as PDFObject[]));

    if (!replaceInParentKids([lRef])) {
      return fail("The table is no longer a child of its recorded parent's /K -- may already be fixed, or the document changed");
    }
    clearOrphanTableAndTr();
    this.repointParentTreeEntries(doc, target.pageNumber, parentTreeRepoints);

    return {
      issueId: issue.id,
      success: true,
      before: 'Misdetected one-cell /Table > TR > TD wrapping a numbered/bulleted list',
      after: `Retagged as /L > ${plan.items.length} /LI > (/Lbl, /LBody) (${plan.reason})`,
    };
  }
}

export const pdfStructureWriterService = new PdfStructureWriterService();
