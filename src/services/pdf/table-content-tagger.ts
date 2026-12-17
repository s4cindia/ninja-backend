// Slice 2b of the MATTERHORN-15-001 from-scratch retagger: matches each
// TableCell's source content to real content-stream ranges, then inserts
// new marked-content (BDC/EMC) sequences around them, allocating MCIDs that
// don't collide with a page's existing ones.
//
// Two distinct steps, kept in this one file since they're always used
// together but have different concerns:
//   - matchCellRanges: WHERE in the content stream does a cell's content
//     live? Position-based, reusing locateTextRun (contrast-content-
//     stream.ts) per source TextItem -- deliberately NOT a content-stream
//     text decoder (see matchCellRanges' own doc comment for why).
//   - insertMarkedContentSpans: given a set of already-resolved ranges,
//     allocate MCIDs and splice BDC/EMC around them. Generic -- has no
//     notion of "cell" or table structure; a caller (Slice 2d's skeleton
//     assembly) owns correlating the returned MCIDs back to struct-tree
//     leaves.
//
// This is a distinct operation from pdf-contrast-writer.service.ts's
// content-stream splicing: that module OVERWRITES a color op inside an
// already-located, already-tagged-or-not-relevant run. This module INSERTS
// new marked-content boundaries around content that has none today --
// higher-risk in a different way (getting insertion offsets right when
// nothing is there yet to anchor against, and keeping a whole page's worth
// of insertions consistent when they shift every later offset on that
// page). Reuses decodePageContent/writePageContent/pageContentMcids
// (pdf-content-stream-io.ts) as-is, and the same "collect all insertions,
// apply strictly right-to-left by byte offset" discipline already proven
// twice in this codebase (Seam-C's content-stream.ts, and this file's own
// pdf-contrast-writer.service.ts).

import { PDFDocument, PDFName, PDFDict, PDFNumber, PDFRef } from 'pdf-lib';
import { locateTextRun, TextRunMatch } from './contrast-content-stream';
import { decodePageContent, writePageContent } from './pdf-content-stream-io';
import { tokenize } from '../zone-extractor/seam-c/content-stream';
import type { TableCell } from './structure-analyzer.service';
import type { TextItem } from './text-extractor.service';
import { markedContentStacksAt, markedContentOpenings, effectiveMcid, type OpenMarkedContent } from './figure-content-tagger';

// Same threshold pdf-contrast-writer.service.ts applies fixes at -- below
// this, locateTextRun's own match isn't reliable enough to act on. Kept as
// a literal here rather than importing MIN_APPLY_CONFIDENCE from that
// module: that constant is private to a fix-application decision this
// module has nothing to do with (color overwriting), and the two
// thresholds are only coincidentally the same value today -- duplicating a
// primitive constant is preferable to coupling two unrelated features'
// tuning knobs together.
const MIN_APPLY_CONFIDENCE = 0.8;

// locateTextRun's own default.
const DEFAULT_TOLERANCE_PT = 12;

export interface ContentRange {
  start: number;
  end: number;
}

export type CellCoverageStatus = 'full' | 'partial' | 'unresolved';

export interface CellCoverageResult {
  /**
   * 'full': every source TextItem resolved to a high-confidence content-
   * stream match. 'partial': some did, some didn't -- `ranges` covers only
   * the resolved subset; tagging just these ranges is honest (correctly
   * tagged content) but incomplete (some of the cell's visible text stays
   * untagged) -- a caller must decide whether that's acceptable or whether
   * this cell should fall back to a lower-fidelity treatment instead of
   * partial full-fidelity tagging. 'unresolved': nothing matched (or the
   * cell has no source items at all).
   */
  status: CellCoverageStatus;
  /** Merged, deduped content-stream ranges this cell's resolved items map to -- zero or more per cell, since content commonly spans multiple runs. */
  ranges: ContentRange[];
  matchedItemCount: number;
  totalItemCount: number;
  /**
   * The cell's source items with no high-confidence match (their text is not
   * in `ranges`), each with its nearest low-confidence run, if any: where
   * the item's text probably is, to tell which leftover text it accounts for.
   */
  unmatchedItems: UnmatchedCellItem[];
}

export interface UnmatchedCellItem {
  item: TextItem;
  nearest: ContentRange | null;
}

// Exact-anchor rule (see isExactAnchor). An item this close to a run's
// anchor is that run's own first glyph; a different run would need its
// anchor within the same quarter point.
const EXACT_ANCHOR_MAX_PT = 0.25;
// How much further than the match the next-closest run must start, so two
// runs anchored on (nearly) the same point stay ambiguous.
const EXACT_ANCHOR_MIN_GAP_PT = 0.5;

/**
 * True when the item sits exactly on the matched run's anchor and no other
 * run starts at nearly the same point.
 *
 * locateTextRun's ambiguity margin (4 pt) was built for contrast fixes,
 * where a target's position is a rendered box and a near neighbour is a
 * real doubt. Formulas, symbols and units are often set one glyph (or short
 * group) at a time, each with its own positioning operator, so every
 * glyph's run has a neighbour 1-4 pt away -- often in the next cell. The
 * item is still exactly on its own run (distance 0), yet the margin marks
 * it ambiguous and drops it below the 0.8 floor, which leaves whole cells
 * unmatched and declines the table. This rule accepts those matches.
 *
 * It ignores locateTextRun's mixed-color flag too: that flag guards which
 * color op a contrast fix overwrites, and this module never touches color
 * (see matchCellRanges' own doc comment).
 */
function isExactAnchor(match: TextRunMatch): boolean {
  const { distance, runnerUpDistance } = match;
  if (distance === undefined || distance > EXACT_ANCHOR_MAX_PT) return false;
  return runnerUpDistance === undefined || runnerUpDistance >= distance + EXACT_ANCHOR_MIN_GAP_PT;
}

function isHighConfidence(match: TextRunMatch | null): match is TextRunMatch {
  if (!match) return false;
  return (!match.ambiguous && match.confidence >= MIN_APPLY_CONFIDENCE) || isExactAnchor(match);
}

/**
 * Merges overlapping or touching ranges into their union, sorted by start.
 * Only valid to apply WITHIN a single cell's own ranges (all of which
 * legitimately belong to the same struct-tree leaf) -- never across
 * different cells' ranges, which insertMarkedContentSpans deliberately does
 * NOT do (see its own doc comment): two different cells' content happening
 * to sit adjacent in the content stream must stay two separate MCIDs, not
 * get silently combined into one.
 */
export function mergeRanges(ranges: ContentRange[]): ContentRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: ContentRange[] = [{ ...sorted[0] }];
  for (const r of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * Resolves a TableCell's content-stream location(s) by matching each of its
 * source TextItems individually via locateTextRun, then merging the
 * resulting ranges.
 *
 * Deliberately position-based, not a content-stream text decoder. An
 * earlier diagnostic (Slice 2a) needed real text decoding, since its whole
 * point was independently verifying whether position-matching could be
 * trusted at all. This function doesn't have that problem: `cell.text` /
 * each TextItem's own text already came from pdfjs's own font/encoding-
 * aware extraction (text-extractor.service.ts) -- trustworthy ground truth,
 * no need to re-derive it from raw content-stream bytes. A general-purpose
 * show-operator-to-text decoder would additionally need real font/encoding
 * resolution (simple encodings, CID/Type0 fonts, /Differences, ToUnicode
 * CMaps) to be correct on arbitrary real PDFs -- a materially larger
 * undertaking than this whole slice, and unnecessary here. Coverage is
 * instead a purely positional proxy: did every TextItem get a confident
 * match, not "does the matched run's decoded text equal cell.text".
 *
 * Known imprecision inherited from locateTextRun: its confidence scoring
 * zeroes out a run with more than one internal fill-color operator
 * (`mixedColor`) -- built for pdf-contrast-writer.service.ts's own
 * recoloring use case, where a multi-color run is genuinely ambiguous
 * about WHICH color to overwrite. That reasoning doesn't apply to tagging
 * (this module never touches color), so a multi-colored cell (e.g. styled
 * math notation) can be scored lower confidence than its position match
 * alone would warrant. Its 4 pt ambiguity margin has the same effect on
 * glyph-by-glyph runs. Both are bypassed only for an item sitting exactly
 * on its run's anchor (isExactAnchor); otherwise the scoring is reused
 * as is.
 */
export function matchCellRanges(
  content: string,
  cell: TableCell,
  tolerancePt = DEFAULT_TOLERANCE_PT
): CellCoverageResult {
  const items = cell.sourceItems ?? [];
  const rawRanges: ContentRange[] = [];
  let matchedItemCount = 0;
  const unmatchedItems: UnmatchedCellItem[] = [];

  for (const item of items) {
    const anchor = { x: item.position.x, baselineY: item.transform[5] };
    const match = locateTextRun(content, anchor, tolerancePt);
    const nearest: ContentRange | null = match ? { start: match.start, end: match.lastShowEnd } : null;
    if (isHighConfidence(match)) {
      matchedItemCount++;
      // lastShowEnd, not end: `end` can extend into trailing graphics-state
      // setup for whatever the NEXT run shows (see TextRunMatch's own doc
      // comment) -- closing this span there would swallow that unrelated
      // setup inside this cell's MCID. Same reasoning this codebase's own
      // spliceColorFix already applies for its restore-color insertion.
      rawRanges.push({ start: match.start, end: match.lastShowEnd });
    } else {
      unmatchedItems.push({ item, nearest });
    }
  }

  const ranges = mergeRanges(rawRanges);
  const status: CellCoverageStatus =
    items.length === 0 || matchedItemCount === 0
      ? 'unresolved'
      : matchedItemCount === items.length
        ? 'full'
        : 'partial';

  return { status, ranges, matchedItemCount, totalItemCount: items.length, unmatchedItems };
}

/**
 * Every named property list on the page's /Resources /Properties, mapped to
 * the /MCID it carries, or null when it resolves but carries none. A name
 * missing from the map can't be resolved at all.
 *
 * /Resources is an inheritable page-tree attribute -- a page can omit it
 * locally and rely on a /Pages ancestor's copy. A direct page.node.get()
 * would miss that. page.node.Resources() (pdf-lib) walks the page tree via
 * getInheritableAttribute/ascend, matching how a real PDF consumer resolves
 * it (CodeRabbit finding on PR #550, confirmed real via pdf-lib's own
 * source).
 */
export function pagePropertyMcids(doc: PDFDocument, pageNumber: number): Map<string, number | null> {
  const page = doc.getPage(pageNumber - 1);
  const resources = page.node.Resources();
  const propsRaw = resources instanceof PDFDict ? resources.get(PDFName.of('Properties')) : undefined;
  const props = propsRaw instanceof PDFRef ? doc.context.lookup(propsRaw) : propsRaw;
  const propertyMcid = new Map<string, number | null>();
  if (props instanceof PDFDict) {
    for (const [key, valueRaw] of props.entries()) {
      const value = valueRaw instanceof PDFRef ? doc.context.lookup(valueRaw) : valueRaw;
      const name = key instanceof PDFName ? key.decodeText() : String(key);
      const mcidObj = value instanceof PDFDict ? value.get(PDFName.of('MCID')) : undefined;
      const mcid = mcidObj instanceof PDFRef ? doc.context.lookup(mcidObj) : mcidObj;
      propertyMcid.set(name, mcid instanceof PDFNumber ? mcid.asNumber() : null);
    }
  }
  return propertyMcid;
}

/** Where one content range sits relative to the page's MCID-bearing marked content. */
export interface RangeEnclosure {
  /** MCIDs of the sequences open at the range's start, outermost first. */
  mcidsAtStart: number[];
  /** MCIDs of the sequences open at the range's end, outermost first. */
  mcidsAtEnd: number[];
  /** An MCID-bearing sequence opens inside the range. */
  opensMcidInside: boolean;
  /** A named property list open at the start or end can't be resolved (its MCID is unknown). */
  unresolvedProperty: boolean;
}

/**
 * For each range, which MCID-bearing marked-content sequences enclose it and
 * whether one opens inside it: one pass for the stacks, one for the openings.
 * Named-form sequences (`/Tag /Name BDC`) are resolved through the page's
 * /Properties. Wrapping a range in a new MCID sequence nests one MCID inside
 * another unless all three are empty/false.
 */
export function rangeEnclosures(
  doc: PDFDocument, pageNumber: number, content: string, ranges: readonly ContentRange[],
  props: ReadonlyMap<string, number | null> = pagePropertyMcids(doc, pageNumber),
): RangeEnclosure[] {
  if (ranges.length === 0) return [];
  let unresolved = false;
  const resolve = (name: string): number | null => {
    if (!props.has(name)) { unresolved = true; return null; }
    return props.get(name) ?? null;
  };
  const mcidsOf = (stack: readonly OpenMarkedContent[] | undefined): { mcids: number[]; unresolved: boolean } => {
    unresolved = false;
    const mcids: number[] = [];
    for (const entry of stack ?? []) {
      const m = effectiveMcid(entry, resolve);
      if (m !== null) mcids.push(m);
    }
    return { mcids, unresolved };
  };
  const stacks = markedContentStacksAt(content, ranges.flatMap(r => [r.start, r.end]));
  const mcidOpenings: number[] = [];
  for (const o of markedContentOpenings(content)) {
    if (effectiveMcid(o.opened, resolve) !== null) mcidOpenings.push(o.offset);
  }
  return ranges.map(r => {
    const atStart = mcidsOf(stacks.get(r.start));
    const atEnd = mcidsOf(stacks.get(r.end));
    return {
      mcidsAtStart: atStart.mcids,
      mcidsAtEnd: atEnd.mcids,
      opensMcidInside: mcidOpenings.some(o => o >= r.start && o < r.end),
      unresolvedProperty: atStart.unresolved || atEnd.unresolved,
    };
  });
}

/**
 * pageContentMcids (pdf-content-stream-io.ts) only recognizes the inline
 * `<<...>> BDC` form -- a real PDF can also open marked content via a named
 * /Resources /Properties reference (`/Tag /PropertyName BDC`), and that
 * property's own dict can carry /MCID just like an inline one would. Missing
 * those makes nextMcid allocation below start too low and collide with an
 * MCID this module simply couldn't see (Codex finding on PR #550, confirmed
 * real). pageContentMcids's own doc comment already accepts this as a known
 * gap for ITS original purpose -- there, a missed MCID just means "can't
 * help this page-resolution fallback," never a wrong answer -- but that
 * reasoning does not transfer here, where an incomplete set actively causes
 * a real MCID collision, not just a missed opportunity.
 *
 * Resolves every named-form BDC's referenced property against this page's
 * own /Resources /Properties directly, extracting the property's actual
 * MCID value where present. Not reused from strip-marked-content.ts's
 * resolvePagePropertyMcidStates: that function's return shape only carries
 * a resolved/unresolved *state* per property name, discarding the numeric
 * /MCID value this allocator needs to avoid a collision -- same detection
 * logic (mirrors that module's own BDC-operand-shape check), different
 * output. Returns null when any named-form BDC's property can't be
 * confirmed either way (missing from /Properties, or /Properties/Resources
 * absent altogether) -- bail rather than guess, matching this file's and
 * this codebase's established convention throughout.
 */
function namedFormMcids(doc: PDFDocument, pageNumber: number, content: string): Set<number> | null {
  const propertyMcid = pagePropertyMcids(doc, pageNumber);
  const tokens = tokenize(content);
  const operands: ReturnType<typeof tokenize> = [];
  const found = new Set<number>();

  for (const tk of tokens) {
    if (tk.t !== 'op') { operands.push(tk); continue; }
    if (tk.v === 'BDC') {
      // Inline-dict form's operand immediately before BDC is always `>>`;
      // the named-properties-resource form is instead two plain names
      // (tag, property) -- same shape check strip-marked-content.ts uses.
      const propOperand = operands[operands.length - 1];
      const tagOperand = operands[operands.length - 2];
      if (propOperand?.t === 'name' && tagOperand?.t === 'name') {
        const propName = propOperand.v.replace(/^\//, '');
        if (!propertyMcid.has(propName)) return null; // unresolvable -- bail
        const mcid = propertyMcid.get(propName);
        if (mcid !== null && mcid !== undefined) found.add(mcid);
      }
    }
    operands.length = 0;
  }
  return found;
}

export interface RangeInsertionRequest {
  range: ContentRange;
  /**
   * Opaque caller-supplied correlation id (e.g. a cell's `row_column`),
   * returned unchanged on the matching InsertedSpan so a caller can map
   * assigned MCIDs back to whatever it requested tagging for. Not
   * interpreted, validated, or deduplicated by this function.
   */
  id?: string;
}

export interface InsertedSpan {
  mcid: number;
  range: ContentRange;
  id?: string;
}

/**
 * Allocates MCIDs and splices new `/Tag <</MCID n>> BDC ... EMC` marked-
 * content sequences around each requested range, on one page, in one batch.
 *
 * MCID allocation extends the page's existing usage (via pageContentMcids)
 * rather than assuming a blank page -- unlike Seam-C's struct-tree-builder.ts,
 * which always starts at 0 and owns a page's entire MCID space. The optional
 * `minNextMcid` floor lets a caller that already knows the page's real
 * /ParentTree-array length correct for cases where that content-stream scan
 * alone would undercount -- see the allocation site's own comment below for
 * the real incident this covers.
 *
 * Deliberately does NOT merge across the input ranges (unlike
 * matchCellRanges, which merges WITHIN one cell's own ranges) -- this
 * function has no notion of which ranges came from the same cell, so
 * merging here could wrongly combine two different cells' adjacent content
 * under one MCID. Instead, any two requests whose ranges overlap OR touch
 * (share a boundary) are rejected outright (throws) rather than silently
 * double-wrapped, merged, or emitted with crossing BDC/EMC nesting --
 * touching ranges are unsafe too, not just genuine overlaps: two
 * insertions landing at the exact same byte offset (one range's `end`
 * equalling another's `start`) have no correctness-preserving insertion
 * order, since applying them at that shared offset can interleave one
 * mark's close with the other's open (`BDC_A ... BDC_B ... EMC_A ... EMC_B`),
 * which is invalid marked-content nesting regardless of insertion order
 * (Codex finding on PR #550, confirmed real -- the original check only
 * caught byte-IDENTICAL ranges, missing both the overlap and the touch
 * case). Slice 2a's diagnostic found zero cross-cell range collisions in a
 * real sample, so this should be rare in practice; if it ever happens, it
 * needs resolution at the caller's level (which cell genuinely owns this
 * content), not a guess here -- matches this codebase's established "bail
 * rather than guess" convention for structure-tree mutation.
 *
 * All insertions for the page are collected first and applied strictly
 * right-to-left by byte offset (same proven discipline as Seam-C's
 * content-stream.ts and pdf-contrast-writer.service.ts's own splice logic)
 * so an earlier insertion's offset never gets invalidated by a later one.
 */
// Conservative bare-PDF-name allowlist for the tag actually interpolated
// into inserted content-stream text. PDF name syntax technically permits
// far more (via #XX hex escapes), but every real caller of this function
// only ever needs plain struct-tree tag names (Span, P, TD, TH, ...) --
// scoping validation to what's actually used, not full PDF name escaping.
const SAFE_TAG_RE = /^[A-Za-z][A-Za-z0-9]*$/;

export function insertMarkedContentSpans(
  doc: PDFDocument,
  pageNumber: number,
  requests: RangeInsertionRequest[],
  tag = 'Span',
  minNextMcid?: number
): InsertedSpan[] {
  if (requests.length === 0) return [];

  if (!SAFE_TAG_RE.test(tag)) {
    // Interpolated directly into the inserted BDC text below -- an
    // unvalidated tag containing PDF delimiters/whitespace could inject
    // malformed or unintended content-stream tokens (CodeRabbit finding on
    // PR #550, confirmed real: only ever called with the default 'Span'
    // today, but the public signature accepts any string).
    throw new Error(`insertMarkedContentSpans: unsafe tag "${tag}" -- must match ${SAFE_TAG_RE}.`);
  }

  const content = decodePageContent(doc, pageNumber);
  if (content === null) {
    throw new Error(`insertMarkedContentSpans: no readable content stream for page ${pageNumber}`);
  }

  // Checking only sorted-adjacent pairs is sufficient (not just cheaper
  // than all-pairs): for sorted non-overlapping-and-non-touching intervals,
  // transitivity guarantees no non-adjacent pair overlaps either. Validated
  // BEFORE this check runs (immediately below) since the overlap
  // comparisons assume well-formed, in-bounds integers.
  const ordered = [...requests].sort((a, b) => a.range.start - b.range.start);

  for (const { range } of ordered) {
    // String.slice silently clamps/coerces out-of-range or non-integer
    // indices instead of throwing -- an upstream bug (bad match data, bad
    // merge logic) could otherwise corrupt the content stream instead of
    // failing loudly, inconsistent with this function's own "bail rather
    // than guess" convention used everywhere else here (CodeRabbit finding
    // on PR #550, confirmed real).
    if (
      !Number.isInteger(range.start) ||
      !Number.isInteger(range.end) ||
      range.start < 0 ||
      range.start >= range.end ||
      range.end > content.length
    ) {
      throw new Error(
        `insertMarkedContentSpans: invalid range [${range.start},${range.end}) for page ${pageNumber} ` +
        `(content length ${content.length}).`
      );
    }
  }

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1].range;
    const cur = ordered[i].range;
    if (cur.start <= prev.end) {
      throw new Error(
        `insertMarkedContentSpans: requested ranges overlap or touch on page ${pageNumber} ` +
        `([${prev.start},${prev.end}) and [${cur.start},${cur.end})) -- this must be resolved by the ` +
        `caller (which cell genuinely owns this content), not guessed here.`
      );
    }
  }

  // The page's inline MCIDs, read by the same marked-content scanner the
  // callers' preflights use (only a property list's own top-level /MCID
  // counts, not "/MCID 99" inside an /ActualText string), so the allocation
  // here and those checks agree (QC D-24 review).
  const existingMcids = new Set<number>();
  for (const o of markedContentOpenings(content)) if (o.opened.mcid !== null) existingMcids.add(o.opened.mcid);
  const namedForm = namedFormMcids(doc, pageNumber, content);
  if (namedForm === null) {
    throw new Error(
      `insertMarkedContentSpans: page ${pageNumber} uses a named-properties-resource BDC form this module ` +
      `can't confirm carries no MCID -- bailing rather than risking an MCID collision.`
    );
  }
  for (const m of namedForm) existingMcids.add(m);

  // Never nest one MCID sequence inside another (QC D-24). In PDF 2.0
  // (ISO 32000-2) content items are the leaf nodes of the structure tree: a
  // new MCID sequence opened inside one that already carries an MCID (or
  // around one) makes one content item contain another, and gives that
  // content two owning structure elements. Every caller has to settle such a
  // range itself first (reuse the enclosing MCID, or decline), before any
  // change: buildTableFromLayout and buildFigureFromImage both do. Checked
  // here, before the content stream is touched, so a future caller can't
  // reintroduce it.
  const enclosures = rangeEnclosures(doc, pageNumber, content, ordered.map(r => r.range));
  enclosures.forEach((enc, i) => {
    if (enc.mcidsAtStart.length > 0 || enc.mcidsAtEnd.length > 0 || enc.opensMcidInside || enc.unresolvedProperty) {
      const { start, end } = ordered[i].range;
      const where = enc.mcidsAtStart.length > 0
        ? `inside marked content carrying MCID ${enc.mcidsAtStart[enc.mcidsAtStart.length - 1]}`
        : enc.mcidsAtEnd.length > 0
          ? `ending inside marked content carrying MCID ${enc.mcidsAtEnd[enc.mcidsAtEnd.length - 1]}`
          : enc.opensMcidInside ? 'around marked content that carries an MCID' : 'inside marked content whose property list can\'t be resolved';
      throw new Error(
        `insertMarkedContentSpans: range [${start},${end}) on page ${pageNumber} is ${where} -- wrapping it would ` +
        `nest one MCID sequence inside another; the caller must reuse or decline it.`
      );
    }
  });

  const contentDerivedNext = existingMcids.size > 0 ? Math.max(...existingMcids) + 1 : 0;
  // /ParentTree is the real, authoritative record of every MCID slot a page
  // has ever used -- a struct element can occupy a slot without ever
  // writing a literal "/MCID n" BDC span into the content stream (e.g. one
  // registered directly by extendParentTree elsewhere), so a content-
  // stream-only scan can undercount. Real incident
  // (T1.pdf, page 74, 2026-11-09): this scan
  // alone computed 2557 as the next free MCID, but the page's real
  // /ParentTree array already had 2559 entries (slots 2557/2558 claimed by
  // an earlier ACTUALTEXT-MISSING-MCID fix that never wrote a matching
  // literal BDC span) -- extendParentTree's own contiguity guard then
  // correctly refused the mismatch rather than silently misaligning the
  // array, failing the whole caller. Callers that already know the real
  // count (buildFigureFromImage resolves it for its own preflight) pass it
  // as a floor; callers that don't keep this function's original content-
  // stream-only behavior unchanged.
  let nextMcid = Math.max(contentDerivedNext, minNextMcid ?? 0);

  const spans: InsertedSpan[] = [];
  const insertions: Array<{ offset: number; text: string }> = [];

  for (const req of ordered) {
    const mcid = nextMcid++;
    insertions.push({ offset: req.range.start, text: `/${tag} <</MCID ${mcid}>> BDC ` });
    insertions.push({ offset: req.range.end, text: ` EMC ` });
    spans.push({ mcid, range: req.range, id: req.id });
  }

  insertions.sort((a, b) => b.offset - a.offset);
  let out = content;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);
  }

  writePageContent(doc, pageNumber, out);
  return spans;
}
