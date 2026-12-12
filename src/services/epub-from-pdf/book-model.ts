/**
 * Book Model (EPUB-from-certified-PDF, Phase 1, PR 2): the format-neutral
 * intermediate representation between a source adapter (v1: the tagged PDF
 * reader + pdf-to-book-model) and the EPUB writer (PR 4).
 *
 * Plain JSON throughout, so it can cross a worker-thread boundary (PR 5b
 * runs reading and conversion in a worker thread and only the model comes
 * back).
 *
 * What the model deliberately does not hold:
 *   - publisher metadata (creators, publisher, EPUB ISBN): job settings, added
 *     by the build orchestrator, not read from the PDF;
 *   - conformance claims (dcterms:conformsTo, a11y:certifiedBy): added at
 *     release, never by the converter;
 *   - image bytes: a figure carries an ImageRef that PR 3 resolves.
 *
 * Heading levels are the certified PDF's own. Any per-file renumbering is a
 * writer decision; the nav needs the source levels either way.
 */

import type { OutlineEntry } from './tagged-pdf-tree-reader';

// ─── Inlines ─────────────────────────────────────────────────────────────

export type LinkTarget =
  | { kind: 'uri'; uri: string }
  /** An internal destination; the writer resolves it to an anchor after the chapter split. */
  | { kind: 'page'; pageIndex: number };

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'strong'; children: Inline[] }
  /** A change of language (the element's /Lang differs from its context). */
  | { kind: 'span'; lang: string; children: Inline[] }
  /** An abbreviation with its expansion (/E). */
  | { kind: 'abbr'; title: string; children: Inline[] }
  | { kind: 'link'; target: LinkTarget; children: Inline[] }
  /**
   * A note reference (a Reference element; Phase 2, PR D). `ref` numbers it
   * in the book; `note` is the matched note's number (AsideBlock.note), or
   * null when no note matched (the converter then keeps only its text).
   */
  | { kind: 'noteref'; ref: number; note: number | null; children: Inline[] }
  /** Where a printed page starts, inside running text (Phase 2, PR B). The writer gives it its label and id. */
  | { kind: 'pagebreak'; pageIndex: number }
  /**
   * A line break (<br/>): between a table's title and its source note in one
   * caption. children is always empty, so walkers that recurse into children
   * need no case for it.
   */
  | { kind: 'break'; children: [] };

// ─── Blocks ──────────────────────────────────────────────────────────────

interface BlockBase {
  /** An XML id: the element's own /ID (sanitised) or, for headings, a generated one. */
  id: string | null;
  /** The page the block's content starts on (for page-list and internal links). */
  pageIndex: number | null;
  /** Set only where it differs from the enclosing language. */
  lang: string | null;
}

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface HeadingBlock extends BlockBase {
  kind: 'heading';
  level: HeadingLevel;
  inlines: Inline[];
  /** Tag names of the grouping elements around the heading, innermost first (the raw tag; "Index" for an Index element). */
  sectionTags?: string[];
}

export interface ParaBlock extends BlockBase {
  kind: 'para';
  inlines: Inline[];
}

export interface BlockQuoteBlock extends BlockBase {
  kind: 'blockquote';
  blocks: Block[];
}

export type ListNumbering = 'decimal' | 'upper-roman' | 'lower-roman' | 'upper-alpha' | 'lower-alpha' | 'disc' | 'circle' | 'square' | 'none';

export interface ListItem {
  /** The item's label (Lbl) as printed, e.g. "1." or "•"; null when untagged. */
  label: string | null;
  blocks: Block[];
}

export interface ListBlock extends BlockBase {
  kind: 'list';
  ordered: boolean;
  /** From /ListNumbering when the PDF gives it, else null (ordered was inferred from labels). */
  numbering: ListNumbering | null;
  items: ListItem[];
}

export interface TableCell {
  header: boolean;
  /** TH /Scope: Row, Column or Both. */
  scope: 'row' | 'col' | 'both' | null;
  rowSpan: number;
  colSpan: number;
  /** /Headers: ids of the header cells (sanitised the same way as every other id). */
  headers: string[];
  id: string | null;
  blocks: Block[];
}

export interface TableRow {
  cells: TableCell[];
}

export interface TableBlock extends BlockBase {
  kind: 'table';
  caption: Inline[] | null;
  /** Table /Summary attribute. */
  summary: string | null;
  head: TableRow[];
  body: TableRow[];
  foot: TableRow[];
}

/** Where a figure's image is in the PDF; PR 3 extracts or renders it. */
export interface ImageRef {
  /** Unique within the book, e.g. "img-0001". */
  id: string;
  pageIndex: number | null;
  /** The figure's marked content, in order. Empty: render the element's region instead. */
  content: { pageIndex: number | null; mcid: number; inXObject: boolean }[];
}

export interface FigureBlock extends BlockBase {
  kind: 'figure';
  /** The certified alt text (/Alt, else /ActualText). Null or empty: no alt (reported as an error). */
  alt: string | null;
  /** From a Formula element: an image with alt text in v1 (MathML is v2). */
  formula: boolean;
  caption: Inline[] | null;
  image: ImageRef;
  /**
   * The certified /Alt, when it is a stored long description and a short
   * alt was stored next to it (PR J, figure-long-descriptions.ts); alt is
   * then that short alt. Written as a <details> the image points to.
   */
  longDescription?: string;
}

export interface AsideBlock extends BlockBase {
  kind: 'aside';
  /** sidebar: an Aside element; note: a Note/FENote. */
  role: 'sidebar' | 'note';
  blocks: Block[];
  /** Notes: their number in the book (Phase 2, PR D). */
  note?: number;
  /**
   * A note a reference links to: a footnote (after its paragraph) or an
   * endnote (in a run of notes ending its division). Unset: an unmatched
   * note, written as a plain role="note" aside.
   */
  placement?: 'footnote' | 'endnote';
  /** The first reference to this note (its `ref`), for the backlink. */
  backlinkRef?: number;
}

/**
 * Where a printed page starts, between blocks (Phase 2, PR B): before a
 * heading, figure or table that opens the page. Only ever in a list of
 * blocks (a division, aside, quote, list item or table cell), never
 * directly in a list or table.
 */
export interface PageBreakBlock extends BlockBase {
  kind: 'pagebreak';
  pageIndex: number;
}

export type Block = HeadingBlock | ParaBlock | BlockQuoteBlock | ListBlock | TableBlock | FigureBlock | AsideBlock | PageBreakBlock;

// ─── Divisions (one XHTML file each) ─────────────────────────────────────

/** What a division is (book-model-semantics.ts); the writer maps it to a DPUB-ARIA role and epub:type. */
export type DivisionType =
  | 'preface' | 'foreword' | 'introduction' | 'prologue' | 'acknowledgments' | 'dedication'
  | 'part' | 'chapter' | 'conclusion' | 'epilogue' | 'afterword'
  | 'appendix' | 'glossary' | 'bibliography' | 'index' | 'colophon';

export type DivisionMatter = 'front' | 'body' | 'back';

export interface BookDivision {
  /** "d001", "d002", ... in reading order. */
  id: string;
  /** Plain text of the division's first heading, or null (front matter before any heading, or a continuation). */
  title: string | null;
  /** A part of an over-long division split by the size cap; it continues the previous one. */
  continuation: boolean;
  startPageIndex: number | null;
  blocks: Block[];
  /** Set by classifyDivisions; null when neither its tags nor its heading say (and always for a continuation). */
  type?: DivisionType | null;
  /** Where `type` came from. */
  typeSource?: 'tag' | 'heading' | null;
  matter?: DivisionMatter;
}

// ─── Report ──────────────────────────────────────────────────────────────

/** error: blocks the build (enforced by the orchestrator); warning: shown for review; info: logged. */
export type IssueSeverity = 'error' | 'warning' | 'info';

export interface ConversionIssue {
  code: string;
  severity: IssueSeverity;
  message: string;
  count: number;
  /** Up to a few examples (page, id or tag), never document text beyond a short excerpt. */
  samples: string[];
}

export interface TextCoverage {
  /** Non-whitespace characters in all tagged content. */
  sourceChars: number;
  /** ...that ended up in the model (text replaced by /ActualText counts as converted). */
  convertedChars: number;
  /** ...inside figures and formulas, replaced by alt text. */
  figureChars: number;
  /** ...in TOC/TOCI (the nav is generated), Artifact elements and form fields. */
  droppedChars: number;
  /** convertedChars / (sourceChars - figureChars - droppedChars); 1 when there is nothing to convert. */
  ratio: number;
}

export interface PageBreakStats {
  /** Markers in the model: one per labelled page. */
  markers: number;
  /** Placed where the page's first content is. */
  atContent: number;
  /** Pages with no converted content of their own (blank, or only a dropped TOC), stacked before the next page's marker. */
  stacked: number;
  /** Stacked at the end of the book (no later page has a marker). */
  atEnd: number;
}

export interface IndexLinkStats {
  /** Index divisions (with their continuations). */
  divisions: number;
  /** Entry paragraphs read. */
  entries: number;
  /** Locators found after the terms. */
  locators: number;
  /** Locators linked to their page. */
  linked: number;
  /** Locators left as text, by shape (arabic, roman, range, suffix) or "already-linked". */
  unmatched: Record<string, number>;
}

export interface NoteStats {
  /** Note/FENote elements. */
  notes: number;
  /** Reference elements. */
  references: number;
  /** References linked to a note, by the route that matched: /Ref, a link annotation + label, or the label in the division. */
  matched: { ref: number; link: number; label: number };
  unmatchedReferences: number;
  unmatchedNotes: number;
  footnotes: number;
  endnotes: number;
}

export interface ConversionStats {
  divisions: number;
  /** The heading level chapters were split at, or null (no level occurs more than once). */
  splitLevel: HeadingLevel | null;
  headingsByLevel: Record<string, number>;
  paragraphs: number;
  lists: number;
  tables: number;
  figures: number;
  links: number;
  asides: number;
  /** Raw tags converted as paragraphs (or passed through inline) because they map to no standard type. */
  unknownTags: Record<string, number>;
  /** Divisions by type ("none": no type), continuations not counted. */
  divisionTypes: Record<string, number>;
  /** Page-break markers (none when the PDF has no page labels). */
  pageBreaks: PageBreakStats;
  /** Index locators linked to pages (Phase 2, PR C). */
  index: IndexLinkStats;
  /** Note references linked to notes (Phase 2, PR D). */
  notes: NoteStats;
  coverage: TextCoverage;
}

export interface ConversionReport {
  stats: ConversionStats;
  issues: ConversionIssue[];
}

// ─── The model ───────────────────────────────────────────────────────────

export interface BookModel {
  metadata: {
    /** XMP dc:title, else the Info title; null when neither is set (reported). */
    title: string | null;
    /** The PDF's /Lang, as a BCP 47 tag. Required: a PDF without it is refused. */
    language: string;
  };
  divisions: BookDivision[];
  source: {
    pageCount: number;
    pageLabels: string[] | null;
    /** The PDF's bookmarks, for comparison with the heading-built nav. */
    outline: OutlineEntry[];
    /** XMP xmpMM:DocumentID (else InstanceID): identifies the source PDF when no print ISBN is known (pageBreakSource). */
    documentId: string | null;
    /** XMP dc:creator entries: the prefill for the EPUB's creators (Phase 2, PR E). */
    creators: string[];
  };
  report: ConversionReport;
}
