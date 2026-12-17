/**
 * Reading-Order Float-Interruption Detection
 *
 * Real incident (T1.pdf): structural siblings whose content sits near
 * the front of the document were positioned after the document's main
 * flow container in the struct tree, so a reader walking the tree in
 * logical order would reach them only after the entire body, not near
 * their visual location, even though no literal /Highlight structure
 * type or annotation exists anywhere in the file (both exhaustively
 * ruled out). The symptom was visible in Acrobat's Tags panel on page
 * 15, where <CT> and <TXL> selected an italicized pull-quote informally
 * called a "highlight" at the time -- the real defect is structural,
 * not a literal Highlight tag.
 *
 * The quote's own 4 lines (content-stream MCIDs 265-268 on page 15) are
 * split across THREE struct elements: MCID 265 is /CT and MCID 268 is
 * /TXL, both correctly inline inside the book's one big flat /Story flow
 * container (direct children indices 73/74 of 772) -- but MCID 266-267 is
 * a separate /EPI (epigraph) element whose own parent is a SEPARATE,
 * dedicated two-element /Story wrapper that is itself a TOP-LEVEL sibling
 * of the big flow container, positioned to come AFTER the big flow
 * container's own ~770 remaining children in struct-tree (= logical
 * reading) order -- even though the epigraph's own content sits on page
 * 15, right between CT and TXL. Confirmed this is not a one-off: the SAME
 * top-level parent has 27 such "detached" siblings (epigraphs, standalone
 * tables, floated figure+caption groups, cover-page figures), EVERY ONE of
 * whose own page range falls entirely inside the big flow container's own
 * page range (1-185) despite being array-positioned after it, so a reader
 * that walks the struct tree in order reads the ENTIRE 185-page body
 * first, then ALL of these detached pieces afterward, right before the
 * back-matter Index, matching the originally reported symptom. 20 of
 * the 27 have an unambiguous MCID-interpolated splice point back into
 * the flow container (auto-fixable); 8 do not (their MCID
 * range is nested inside a single flow-container SIBLING's own range
 * rather than falling cleanly between two siblings -- e.g. a standalone
 * table whose content was fully carved out of what is, on the page, one
 * continuous /TX text run) and are declined rather than guessed at.
 *
 * This fills a real, previously-unimplemented gap: `ReadingOrderInfo`
 * (structure-analyzer.service.ts) has long declared a 'float-interruption'
 * issue type in its own type union, and this exact shape is Matterhorn
 * Protocol Checkpoint 09, failure condition 09-001 ("Tags are not in
 * logical reading order") -- confirmed via the PDF Association's own
 * Matterhorn 1.1 checklist (reproduced by powermapper.com's PDF/UA-1
 * Matterhorn rule list), which also confirms 09-001 is human-testing-only
 * (no automated rule), consistent with this being a human-testing-only
 * finding rather than something an automated checker would catch. NOTE:
 * this codebase's existing
 * 'MATTERHORN-09-004' references (ai-analysis.service.ts's
 * READING_ORDER_CODES, pdf-fix-classification.ts, smart-triage.service.ts,
 * validators/README.md) are a pre-existing mislabeling -- checkpoint 09-004
 * is actually about table structure syntax (ISO 32000-1 Table 337), not
 * reading order, and is never actually produced by any validator (dead
 * code). Deliberately NOT touched here (out of this task's scope) -- this
 * module uses its own, correctly-verified 09-001 checkpoint and its own,
 * non-colliding issue codes instead of reusing that mislabeled constant.
 *
 * findFloatInterruptions is the single source of truth for this check --
 * shared by pdf-reading-order-float.validator.ts (maps each result to an
 * AuditIssue) and PdfStructureWriterService.fixReadingOrderFloatInterruption
 * (re-runs this same function fresh at apply time rather than trusting a
 * stale analysis-time result), matching mcid-page-mismatch.ts's own
 * established convention for this codebase.
 *
 * Deliberately conservative, same "bail rather than guess" discipline as
 * mcid-page-mismatch.ts: a sibling is only flagged when its own full
 * subtree page range falls STRICTLY inside another sibling's own page
 * range under the SAME parent (never guessed from outside that parent's
 * own stated set), and an auto-fix anchor is only ever offered when there
 * exists an unambiguous, immediately-consecutive pair of the containing
 * sibling's OWN direct children that brackets the misplaced element's
 * page+MCID range exactly -- anything else (the range doesn't fit cleanly
 * between two consecutive children, e.g. because it is nested inside one
 * of them) is reported detect-only with anchor === null.
 *
 * One exception, added for QC finding F-24 (2026-11-29): a float carved out
 * of the middle of ONE host element's own content -- T1's SWOT table and
 * four figures, each inside a single /TX or /TXL paragraph that usually
 * continues across a page break -- goes immediately after that whole host
 * (afterInterruptedHost), the nearest position that keeps both intact, and
 * is not re-flagged once there (isSettledAfterHost). Ordering decisions
 * compare (page, MCID) positions, honouring each MCR's own /Pg, and ignore a
 * float's leading running head (anchoringRange).
 *
 * Second exception, added for QC finding F-34 (2026-12-11): a between-two-
 * siblings split (findAnchor) or its MCID-resorted fallback
 * (tryGeometricAnchor) is never accepted when BOTH bracketing siblings are
 * themselves inline-only types (PDF32000 Table 332 -- Span, Quote, etc, see
 * isInlineOnlySplit). Confirmed real on T1: a /Sect wrapping a floated
 * figure on the title's list page (with its own Alt and Caption) was
 * spliced directly into an /LBody's own /K, between two /Span siblings that
 * are the two literal halves of a word split by hyphenation across a page
 * break -- a screen reader read the
 * figure's own announcement out in the middle of that one word. Two /Span
 * (or other inline-only) siblings are never independently a paragraph-level
 * unit a float may safely sit between; declining there falls through to
 * afterInterruptedHost one level up, which places the float after the
 * whole enclosing block (the /LBody, /LI or /P) instead of inside it.
 *
 * A third exception, added for the #1020 follow-up (2026-12-11): that same
 * fallback can itself land ILLEGALLY when it climbs as far as an /LI --
 * canHoldDirectly previously had no restriction there, so the floated
 * figure's /Sect above ended up spliced directly into the /LI, right after
 * its own /LBody, which is exactly the shape measure.py's li_illegal_children flags
 * and list-structure-legality.ts's own header describes as illegal (an /LI
 * may only hold /Lbl or /LBody). With the new /L, /LI, /TR whitelist below,
 * canSpliceHere is false at that level, so afterInterruptedHost's own
 * canHoldDirectly check (see its F-34 kidsSurround gate) correctly declines
 * there too. Confirmed real on T1 (whole-book proof, 2026-12-11): this
 * specific instance has no legal anchor at ANY depth INSIDE the list (the
 * /LBody's own direct children are all /Span, so isInlineOnlySplit blocks a
 * split there too) -- same "bail rather than guess" outcome as a /P with no
 * legal split. Where a list genuinely does offer a legal destination
 * somewhere inside it, the recursive search still finds it same as always;
 * this exception only ever removes an illegal one, never adds a new path.
 * See the fourth exception below for what happens once every depth inside
 * the list has been correctly ruled out this way.
 *
 * A fourth exception, added for the #1026 follow-up (2026-12-11):
 * beforeListFallback places a float that the third exception above
 * correctly ruled out of every depth inside a /L in a new, LEGAL position
 * immediately BEFORE that whole list instead of declining outright --
 * closer to its real content than #1020's own afterInterruptedHost would
 * have placed it (after the list), and not the same "manual review, no
 * auto-fix" outcome QC finding F-24's afterInterruptedHost exception
 * settles for with an ordinary paragraph host. Confirmed real on T1
 * (whole-book proof, 2026-12-11): the undecided float from the third
 * exception above was previously declining into a position 10 pages from
 * its own content (reported READING-ORDER-FLOAT-INTERRUPTION-MANUAL); it
 * now lands immediately before the list on its own page instead, a
 * genuine auto-fix. Deliberately BEFORE the list, not after -- see
 * beforeListFallback's own doc comment for why that specific choice is
 * also what keeps this from oscillating the way an earlier, never-shipped
 * "escape outside the list" prototype did when multiple floats targeted
 * the same list in one round (filed as #1025, not fixed by this exception).
 *
 * A fifth rule, added for QC finding D-17: a float goes at a paragraph
 * boundary on its own page, never mid-sentence. When afterInterruptedHost's
 * host runs on past the float's page, "after the whole host" is a boundary in
 * one long linear read but not on the float's page: anything that reads a
 * page's tags in order reaches the float right after the page's last line,
 * mid-sentence. Such a float goes right after the paragraph on its page that
 * cites it ("Figure 7.1"), otherwise right before the host when the host
 * starts on that page (see pageBoundaryAnchor). With neither, the after-host
 * placement is kept and the settled float is reported for manual review
 * (anchor null) on the next scan. Likewise a lead-in ending in ":" and its
 * list are one sentence, so beforeListFallback places the float after such a
 * list instead of between the two, or before the lead-in when the list runs
 * on past the float's page.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import { decodePageContent, extractMcidText } from './pdf-content-stream-io';
import { locateMcidBoundingBoxes, tokenizeContent, type ContentTokens } from './mcid-bounding-box';

export interface FloatInterruption {
  /** The misplaced struct element (currently a direct child of parentRef). */
  misplacedRef: PDFRef;
  misplacedS: string;
  /** The parent whose /K array currently holds misplacedRef. */
  parentRef: PDFRef;
  /** The sibling (also a direct child of parentRef) whose own page range contains misplacedRef's. */
  containerRef: PDFRef;
  containerS: string;
  minMcid: number;
  maxMcid: number;
  minPage: number;
  maxPage: number;
  /**
   * Where the float's own content starts, as [page, MCID], ignoring a
   * leading running head (the same range placement uses, see
   * anchoringRange). Orders floats by content position when a round
   * applies several of them from one scan (reading-order-float-batch.ts).
   */
  first: readonly [number, number];
  /**
   * An unambiguous position to insert misplacedRef immediately after, or
   * null when none exists at any depth tried (see findAnchorRecursive's own
   * doc comment). `spliceParent` is whichever element's own /K the fix
   * actually splices into -- containerRef itself when the split point is
   * found among its own direct children, or a descendant of containerRef
   * when misplacedRef's range is nested one or more levels deeper and the
   * split point is only found there. insertIntoKidsAfter only ever needs
   * the one ref to splice after; a `beforeRef` isn't separately required by
   * the fixer, so isn't carried here.
   *
   * `mode` is 'after-interrupted-host' when the float was carved out of one
   * paragraph's own content and is placed after that whole paragraph (see
   * afterInterruptedHost); 'before-list' when it was stuck inside a /L that
   * offered no legal anchor anywhere inside it and is placed immediately
   * before that whole list instead (see beforeListFallback); absent for an
   * ordinary between-two-siblings split.
   */
  anchor: { afterRef: PDFRef; spliceParent: PDFRef; mode?: AnchorMode } | null;
  /**
   * Why the element is reported for manual review; set whenever `anchor` is
   * null. A float that is already placed (D-17): it sits after a paragraph
   * that runs on past its page ('no-paragraph-boundary-on-page'), or between
   * a lead-in ending in ":" and a list that runs on past its page
   * ('list-runs-past-page'), and its page offers no paragraph boundary.
   * Otherwise: it sits among the items of a list whose items are not listed
   * in content order ('list-items-out-of-order'), or no safe position was
   * found ('no-safe-position').
   */
  reviewReason?: FloatReviewReason;
}

export type FloatReviewReason =
  | 'no-paragraph-boundary-on-page'
  | 'list-runs-past-page'
  | 'list-items-out-of-order'
  | 'no-safe-position';

/**
 * How a fallback anchor was chosen (absent for an ordinary between-two-siblings
 * split). See afterInterruptedHost, pageBoundaryAnchor and beforeListFallback.
 */
export type AnchorMode =
  | 'after-interrupted-host'
  | 'after-citing-paragraph'
  | 'before-interrupted-host'
  | 'before-list'
  | 'after-list'
  | 'before-lead-in';

/** A float's own label, e.g. Figure 7.1: the kind (Fig. counts as Figure) and its number. */
interface FloatLabel {
  kind: string;
  num: string;
}

const LABEL_RE = /\b(Figure|Fig\.|Table|Exhibit|Box)\s*(\d+(?:\.\d+)*)/i;

function labelKind(word: string): string {
  const w = word.toLowerCase();
  return w === 'fig.' ? 'figure' : w;
}

/** True when `text` mentions `label` with the same kind and exactly the same number. */
export function citesLabel(text: string, label: FloatLabel): boolean {
  const re = new RegExp(LABEL_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length);
    // "Figure 1.1" must not match inside "Figure 1.12" or "Figure 1.1.3".
    if (/^(\d|\.\d)/.test(after)) continue;
    if (labelKind(m[1]) === label.kind && m[2] === label.num) return true;
  }
  return false;
}

/**
 * A PDF literal string's backslash escapes, decoded (ISO 32000-1 7.3.4.2):
 * \n \r \t \b \f, \( \) \\, octal \ddd (one to three digits), and a
 * backslash before a line break (dropped). Used only by the wording checks
 * below (label, colon, sentence end), so "\072" reads as ":" there.
 */
function decodePdfLiteral(s: string): string {
  return s.replace(/\\(?:([0-7]{1,3})|(\r\n|\r|\n)|(.))/g, (_m, oct: string | undefined, eol: string | undefined, ch: string | undefined) => {
    if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8) & 0xff);
    if (eol !== undefined) return '';
    switch (ch) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      default: return ch ?? '';
    }
  });
}

/** Sentence-ending punctuation, optionally followed by closing quotes or brackets. */
const SENTENCE_END_RE = /[.!?]["'\u2019\u201D)\]]*$/;

interface SubtreeRange {
  minMcid: number;
  maxMcid: number;
  minPage: number;
  maxPage: number;
  /**
   * Earliest and latest content position, ordered by (page, MCID). MCIDs
   * are only comparable within one page (ISO 32000-1 14.7.4.2), so ordering
   * decisions compare these, never the pooled min/max MCIDs above: for a
   * sibling spanning a page break under a producer that restarts MCIDs per
   * page, the pooled maxMcid can come from the EARLIER page and wrongly
   * appear to end after a target that starts on the later one.
   */
  first: Position;
  last: Position;
}

/** A content position: [page number, MCID]. */
type Position = readonly [number, number];

function comparePositions(a: Position, b: Position): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

// Header/footer bands, as fractions of the page height (same ratios as
// smart-triage/artifact-marker.ts).
const HEADER_BAND_RATIO = 0.12;
const FOOTER_BAND_RATIO = 0.10;
// How many leading/trailing positions of a float to test for page furniture.
const MAX_FURNITURE_PROBE = 3;

// PDF32000-1:2008 Table 332's inline-level structure types -- the only
// types a /P (or another inline type) may legally hold as a struct-element
// child. Confirmed real on T2/T3/T6 (QC follow-up, 2026-12-09): with no
// role check at all, findAnchorRecursive below previously spliced a
// misplaced heading, list, table, Sect subtree or figure into whichever
// sibling's own range happened to contain it, even when that sibling was
// this document's own big flow /P -- see heading-in-paragraph.ts's own doc
// comment for the real-world shape this produced. canHoldDirectly gates
// every splice candidate this function offers so a /P (or another
// inline-only type) is never returned as a legal spliceParent for
// block-level content again.
const INLINE_STRUCT_TYPES = new Set(['Span', 'Quote', 'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot']);
const INLINE_ONLY_CONTAINER_TYPES = new Set(['P', ...INLINE_STRUCT_TYPES]);

// ISO 32000-1 14.8.4.3.3 (lists) and Table 337 (table rows), and Acrobat's
// own "List items"/"Lists"/"Table rows" rules: unlike an inline-only
// container (which rejects only non-inline content), these three roles each
// have a short, fixed whitelist of legal direct children and reject
// EVERYTHING else -- confirmed real on T1 (QC #1020 follow-up,
// 2026-12-11): with no check at all, findAnchorRecursive (and, after F-34,
// afterInterruptedHost's own kidsSurround fallback) previously spliced a
// misplaced /Sect (wrapping a floated /Figure) directly into an /LI's own
// /K, right after its /LBody, producing exactly the illegal shape
// list-structure-legality.ts's own header describes (measure.py's
// li_illegal_children). A /TR holding only /TD/TH is the same shape for
// table rows, not yet seen misplaced into but declined the same way.
const LEGAL_CHILDREN_BY_ROLE: Readonly<Record<string, ReadonlySet<string>>> = {
  L: new Set(['LI', 'L', 'Caption']),
  LI: new Set(['Lbl', 'LBody']),
  TR: new Set(['TD', 'TH']),
};

/** Struct roles treated as a "float" for isInlineOnlySplit/kidsSurround
 *  below (QC finding F-34) -- see subtreeContainsFloat's own doc comment
 *  for why this is deliberately narrow. */
const FLOAT_ROLES = new Set(['Figure', 'Table']);

/** True when a struct element tagged `containerRole` may legally hold one
 *  tagged `childRole` as a direct struct-element child. Conservative: only
 *  declines the confirmed-bad shapes above (an inline-only container, e.g.
 *  /P, holding non-inline content; or /L, /LI, /TR holding anything outside
 *  their own fixed whitelist); every other container role is assumed able
 *  to hold anything, since this function relocates many different roles
 *  (Story/Figure/TX/H2/TXL per this file's own header) and a full
 *  containment matrix for every PDF32000 role pair is well beyond what any
 *  real instance so far has required. */
function canHoldDirectly(containerRole: string | undefined, childRole: string): boolean {
  if (!containerRole) return true;
  const whitelist = LEGAL_CHILDREN_BY_ROLE[containerRole];
  if (whitelist) return whitelist.has(childRole);
  if (!INLINE_ONLY_CONTAINER_TYPES.has(containerRole)) return true;
  return INLINE_STRUCT_TYPES.has(childRole);
}

/**
 * True when `beforeRole` and `afterRole` -- the two siblings a
 * between-two-siblings split (findAnchor, tryGeometricAnchor) would
 * bracket a float between -- are BOTH themselves inline-only types
 * (PDF32000 Table 332). A different question from canHoldDirectly above:
 * that gates the CONTAINER a float would become a child of; this gates the
 * SPLIT POINT within an otherwise-legal container, between two of its own
 * direct children. Two Spans (or other inline-only siblings) are fragments
 * of ONE continuous inline run -- one per font change, or one per
 * page-break-induced restart -- never independently a paragraph-level unit
 * a float may safely sit between. Confirmed real on T1 (QC finding F-34):
 * an /LBody's own three /Span children are exactly this shape, two of them
 * the literal halves of a word split by hyphenation across a page break,
 * with a misplaced /Sect (wrapping a Figure) spliced directly between the
 * wrong pair. Requires BOTH sides inline, not just one: a float correctly
 * sits between an ordinary paragraph-level sibling (/TX, /P, /Sect, ...)
 * and an inline one all the time (e.g. a trailing /Span caption fragment),
 * and no real instance confirmed so far needs the broader, one-sided rule.
 */
function isInlineOnlySplit(beforeRole: string | undefined, afterRole: string | undefined): boolean {
  return !!beforeRole && !!afterRole && INLINE_STRUCT_TYPES.has(beforeRole) && INLINE_STRUCT_TYPES.has(afterRole);
}

function getStructTreeRoot(doc: PDFDocument): PDFDict | undefined {
  const root = doc.catalog.get(PDFName.of('StructTreeRoot'));
  const resolved = root instanceof PDFRef ? doc.context.lookup(root) : root;
  return resolved instanceof PDFDict ? resolved : undefined;
}

function nameStr(n: ReturnType<PDFDict['get']>): string | undefined {
  return n ? n.toString().replace(/^\//, '') : undefined;
}

export function findFloatInterruptions(doc: PDFDocument): FloatInterruption[] {
  const structRoot = getStructTreeRoot(doc);
  if (!structRoot) return [];

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));

  // Bottom-up, memoized (by ref string) subtree range -- computed once per
  // struct element regardless of how many ancestors/pairs end up consulting
  // it, since the same element can be a candidate "container" and a
  // candidate "misplaced child" for different pairs.
  const rangeCache = new Map<string, SubtreeRange | null>();
  const visiting = new Set<string>(); // cycle guard

  // Decoded on demand (only when tryGeometricAnchor below actually needs a
  // specific page's content), and cached per page number since several
  // declining candidates can land on the same page.
  const pageContentCache = new Map<number, string | null>();
  function getPageContent(pageNumber: number): string | null {
    if (pageContentCache.has(pageNumber)) return pageContentCache.get(pageNumber) ?? null;
    const content = decodePageContent(doc, pageNumber);
    pageContentCache.set(pageNumber, content);
    return content;
  }

  // Each page's content stream is also parsed once per scan, not once per
  // MCID probed: isFurniture can probe many MCIDs on one page, and
  // re-tokenizing the whole page for each probe was most of the scan's
  // time (about 4 s on T6). Discarded with the rest of this call's state.
  const pageTokensCache = new Map<number, ContentTokens>();
  function getPageTokens(pageNumber: number, content: string): ContentTokens {
    let tokens = pageTokensCache.get(pageNumber);
    if (!tokens) {
      tokens = tokenizeContent(content);
      pageTokensCache.set(pageNumber, tokens);
    }
    return tokens;
  }

  // Text of one content position, as the content stream shows it. Only read
  // for the few floats whose placement depends on wording (pageBoundaryAnchor,
  // beforeListFallback); empty when the page or MCID can't be read.
  const textCache = new Map<string, string>();
  function positionText([page, mcid]: Position): string {
    const key = `${page}:${mcid}`;
    let text = textCache.get(key);
    if (text === undefined) {
      const content = getPageContent(page);
      text = content ? extractMcidText(content, mcid, decodePdfLiteral) : '';
      textCache.set(key, text);
    }
    return text;
  }

  function elementText(dict: PDFDict): string {
    return subtreePositions(dict, null).map(positionText).join(' ').replace(/\s+/g, ' ').trim();
  }

  /** The float's own label (Figure 7.1, Table 4.1, ...), from its own text; null when none can be read. */
  function floatLabel(dict: PDFDict): FloatLabel | null {
    const m = LABEL_RE.exec(elementText(dict));
    return m ? { kind: labelKind(m[1]), num: m[2] } : null;
  }

  /**
   * True when the gap between `before` and `after` is mid-sentence: `before`
   * has no sentence-ending punctuation and `after` starts lower-case. Both are
   * required, so an unreadable text never declines on its own.
   */
  function isMidSentenceGap(before: PDFDict, after: PDFDict): boolean {
    const a = elementText(before);
    const b = elementText(after);
    if (!a || !b) return false;
    return !SENTENCE_END_RE.test(a) && /^[a-z]/.test(b);
  }

  function computeRange(ref: PDFRef, dict: PDFDict, inheritedPage: number | null): SubtreeRange | null {
    const key = ref.toString();
    if (rangeCache.has(key)) return rangeCache.get(key) ?? null;
    if (visiting.has(key)) return null; // cyclic/malformed tree -- bail
    visiting.add(key);

    let minMcid = Infinity, maxMcid = -Infinity, minPage = Infinity, maxPage = -Infinity;
    const bounds: { first: Position | null; last: Position | null } = { first: null, last: null };
    const extend = (p: Position): void => {
      if (!bounds.first || comparePositions(p, bounds.first) < 0) bounds.first = p;
      if (!bounds.last || comparePositions(p, bounds.last) > 0) bounds.last = p;
    };

    const effectivePage = pageOf(dict, inheritedPage);

    // Own content, each MCID on ITS page: a marked-content reference (MCR)
    // dict carries its own /Pg, which is how one paragraph's content spans a
    // page break. Assigning every MCID to the element's /Pg (or dropping them
    // all when the element has none) put the continuation on the wrong page.
    for (const [page, m] of ownPositions(dict, inheritedPage)) {
      minMcid = Math.min(minMcid, m);
      maxMcid = Math.max(maxMcid, m);
      minPage = Math.min(minPage, page);
      maxPage = Math.max(maxPage, page);
      extend([page, m]);
    }

    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const children: PDFRef[] = [];
    if (kResolved instanceof PDFArray) {
      for (const item of kResolved.asArray()) if (item instanceof PDFRef) children.push(item);
    } else if (kRaw instanceof PDFRef) {
      // A single-child struct element legitimately has a bare (non-array)
      // /K per spec -- kRaw (the original reference) is the child to
      // recurse into, NOT kResolved (already dereferenced to the child's
      // own dict two lines up, which can never itself be a PDFRef again).
      children.push(kRaw);
    }
    for (const childRef of children) {
      const childDict = doc.context.lookup(childRef);
      if (!(childDict instanceof PDFDict)) continue;
      if (childDict.get(PDFName.of('S')) === undefined) continue; // not a struct element
      const childRange = computeRange(childRef, childDict, effectivePage);
      if (childRange) {
        minMcid = Math.min(minMcid, childRange.minMcid);
        maxMcid = Math.max(maxMcid, childRange.maxMcid);
        minPage = Math.min(minPage, childRange.minPage);
        maxPage = Math.max(maxPage, childRange.maxPage);
        extend(childRange.first);
        extend(childRange.last);
      }
    }

    visiting.delete(key);
    const { first, last } = bounds;
    const result: SubtreeRange | null =
      minMcid === Infinity || !first || !last ? null : { minMcid, maxMcid, minPage, maxPage, first, last };
    rangeCache.set(key, result);
    return result;
  }

  function pageOf(dict: PDFDict, inheritedPage: number | null): number | null {
    const pg = dict.get(PDFName.of('Pg'));
    return (pg instanceof PDFRef ? pageByRef.get(pg.toString()) : undefined) ?? inheritedPage;
  }

  /** Positions of an element's OWN marked content (direct MCIDs / MCRs), not its children's. */
  function ownPositions(dict: PDFDict, inheritedPage: number | null): Position[] {
    const page = pageOf(dict, inheritedPage);
    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const items = kResolved instanceof PDFArray ? kResolved.asArray() : kRaw !== undefined ? [kRaw] : [];
    const out: Position[] = [];
    for (const item of items) {
      const r = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (r instanceof PDFNumber) {
        if (page !== null) out.push([page, r.asNumber()]);
      } else if (r instanceof PDFDict && r.get(PDFName.of('S')) === undefined) {
        const mcidRaw = r.get(PDFName.of('MCID'));
        const mcid = mcidRaw instanceof PDFRef ? doc.context.lookup(mcidRaw) : mcidRaw;
        const mcrPage = pageOf(r, page);
        if (mcid instanceof PDFNumber && mcrPage !== null) out.push([mcrPage, mcid.asNumber()]);
      }
    }
    return out;
  }

  /** Every content position in an element's subtree, in (page, MCID) order. */
  function subtreePositions(dict: PDFDict, inheritedPage: number | null, depth = 0): Position[] {
    if (depth > 16) return [];
    const page = pageOf(dict, inheritedPage);
    const out = ownPositions(dict, inheritedPage);
    for (const child of directStructChildren(dict)) out.push(...subtreePositions(child.dict, page, depth + 1));
    return out.sort(comparePositions);
  }

  const furnitureCache = new Map<string, boolean>();
  /**
   * True when the MCID's content sits in the page's header or footer band --
   * a running head or folio tagged as real content. Unlocatable content is
   * not furniture (never guessed).
   */
  function isFurniture([page, mcid]: Position): boolean {
    const key = `${page}:${mcid}`;
    const cached = furnitureCache.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    const content = getPageContent(page);
    if (content) {
      const box = locateMcidBoundingBoxes(content, new Set([mcid]), {
        allowSinglePointBoxes: true,
        tokens: getPageTokens(page, content),
      }).get(mcid);
      if (box) {
        const media = doc.getPage(page - 1).getMediaBox();
        const top = media.y + media.height;
        result = box.minY >= top - media.height * HEADER_BAND_RATIO || box.maxY <= media.y + media.height * FOOTER_BAND_RATIO;
      }
    }
    furnitureCache.set(key, result);
    return result;
  }

  /**
   * The float's range for ANCHORING, ignoring a few leading
   * positions that are page furniture (a running head or folio tagged as
   * content and swept into the float's block -- the shape QC finding F-24
   * first showed on T1). Such content belongs to the page, not the float, and
   * would otherwise make the float appear to start before the paragraph it
   * actually follows. Detection is unchanged; only placement uses this.
   */
  function anchoringRange(dict: PDFDict, range: SubtreeRange): SubtreeRange {
    const positions = subtreePositions(dict, null);
    if (positions.length < 2) return range;
    // Leading positions only: a running head opens the page, so it is what
    // makes a float appear to start too early. Trimming trailing content too
    // could turn a genuinely multi-page float into a single-page one and
    // slip it past tryGeometricAnchor's multi-page decline.
    let start = 0;
    while (start < Math.min(MAX_FURNITURE_PROBE, positions.length - 1) && isFurniture(positions[start])) start++;
    if (start === 0) return range;
    const kept = positions.slice(start);
    return {
      minMcid: Math.min(...kept.map((p) => p[1])),
      maxMcid: Math.max(...kept.map((p) => p[1])),
      minPage: kept[0][0],
      maxPage: kept[kept.length - 1][0],
      first: kept[0],
      last: kept[kept.length - 1],
    };
  }

  /**
   * Fallback for a float carved out of the middle of ONE host element's own
   * content -- the case findAnchorRecursive otherwise declines (QC finding
   * F-24: T1's SWOT table and four figures each sit inside a single /TX or
   * /TXL paragraph's own MCID run, typically one that continues across a
   * page break, so no split point exists between two of the container's
   * children). A paragraph can't be split structurally without rewriting its
   * content, so the float goes immediately AFTER the whole host paragraph:
   * the nearest position that keeps both the paragraph and the float intact.
   *
   * Only when the host genuinely surrounds the float with its OWN content
   * (own MCIDs both before the float's first position and after its last)
   * -- OR, added for QC finding F-34 (2026-12-11), when `isFloat` and its
   * own DIRECT STRUCT-ELEMENT CHILDREN include an adjacent (array-order-
   * consecutive) pair that itself cleanly brackets target (e.g. an /LBody
   * whose "own content" is entirely wrapped in /Span children, never a raw
   * MCID directly under its own /K -- T1's real shape): exactly the
   * bracket findAnchor would otherwise have found one level down, declined
   * only by isInlineOnlySplit, so it's already confirmed to surround
   * target -- this is what turns that decline into an actual placement
   * (after the whole /LBody or /LI, never inside it) instead of a bare
   * detect-only null.
   *
   * This children-bracket signal is deliberately narrower than it could be
   * in three ways, each one closing a real regression this file's own
   * tests (or a whole-book proof) caught:
   *   - Requires an ADJACENT pair (hasAdjacentBracket), not independently
   *     "some child ends before target" and "some child starts after
   *     target" -- those can be satisfied by two DIFFERENT, non-adjacent
   *     children when a host's own kids aren't listed in MCID order (the
   *     same real T1 shape tryGeometricAnchor's own doc comment
   *     documents), wrongly treating a geometry-contradicted pair as
   *     surrounding.
   *   - Requires canHoldDirectly(hostRole, misplacedRole): a /P (or other
   *     inline-only container) must stay just as unreachable as a
   *     PLACEMENT ancestor as it already is as a spliceParent -- otherwise
   *     this reintroduces the exact T2/T3/T6 heading-in-/P incident
   *     canHoldDirectly was built to close, just one level removed (after
   *     the /P instead of inside it).
   *   - Requires `isFloat` (subtreeContainsFloat on the misplaced element):
   *     without it, an ordinary misplaced /TX or /H3 sitting among a run of
   *     /Span siblings under a /TXL would ALSO get pulled into this
   *     fallback -- real regression on T6 (poorly tagged: many ordinary
   *     paragraphs/headings sit under a /TXL whose own children are all
   *     /Span, one per font-change run within a single line), where their
   *     own plain between-two-siblings placement was already correct.
   *
   * Floats from the same host that were already relocated after it, and
   * whose content comes earlier, are stepped over, so several floats from
   * one paragraph end up in content order. Declines when the sibling that
   * would follow the float starts before the float ends (overlap).
   */
  function afterInterruptedHost(
    containerRef: PDFRef,
    children: Array<{ ref: PDFRef; dict: PDFDict; range: SubtreeRange | null }>,
    hostIndex: number,
    target: SubtreeRange,
    misplacedRole: string,
    isFloat: boolean,
    label: FloatLabel | null,
  ): { afterRef: PDFRef; spliceParent: PDFRef; mode: AnchorMode } | null {
    const host = children[hostIndex];
    if (!host.range) return null;
    const ownPos = ownPositions(host.dict, null);
    const ownSurrounds =
      ownPos.some((p) => comparePositions(p, target.first) < 0) && ownPos.some((p) => comparePositions(p, target.last) > 0);
    const hostRole = nameStr(host.dict.get(PDFName.of('S')));
    const kidsSurround =
      isFloat &&
      canHoldDirectly(hostRole, misplacedRole) &&
      hasAdjacentBracket(
        directStructChildren(host.dict).map((c) => ({ range: computeRange(c.ref, c.dict, null) })),
        target,
      );
    if (!ownSurrounds && !kidsSurround) return null;

    let k = hostIndex;
    while (k + 1 < children.length) {
      const r = children[k + 1].range;
      if (r && comparePositions(r.first, target.first) < 0 && comparePositions(r.last, host.range.last) <= 0) k++;
      else break;
    }
    const next = children[k + 1]?.range;
    if (next && comparePositions(next.first, target.last) <= 0) return null;
    // The host runs on past the float's page: after it is mid-sentence for
    // that page (D-17). Prefer a paragraph boundary on the float's own page;
    // with none, keep the after-host placement (reported for review once
    // settled, see visitParent).
    if (k === hostIndex && host.range.last[0] > target.first[0]) {
      const onPage = pageBoundaryAnchor(containerRef, children, hostIndex, target, label);
      if (onPage) return onPage;
    }
    return { afterRef: children[k].ref, spliceParent: containerRef, mode: 'after-interrupted-host' };
  }

  /**
   * A paragraph boundary on the float's own page, for a float carved out of a
   * host that starts on or before that page and runs on past it (D-17):
   *   1. right after the paragraph that cites the float's label, when that
   *      paragraph ends on the float's page, before the float's content;
   *   2. otherwise right before the host, when the host starts on the float's
   *      page and that gap is a real paragraph boundary (isParagraphBoundary).
   * Null when neither exists (the whole page is one paragraph's middle).
   */
  /**
   * Whether the gap between two adjacent siblings is a real paragraph
   * boundary a float may sit in: not between two fragments of one inline run
   * (isInlineOnlySplit), not mid-sentence (isMidSentenceGap), and not after a
   * lead-in ending in ":" (it belongs with what follows, e.g. its list).
   * Both rules of pageBoundaryAnchor use it, and so does the gap before a
   * lead-in whose list runs past the float's page (beforeListFallback).
   */
  function isParagraphBoundary(before: PDFDict, after: PDFDict): boolean {
    const roleOf = (d: PDFDict) => nameStr(d.get(PDFName.of('S')));
    return !isInlineOnlySplit(roleOf(before), roleOf(after)) && !isMidSentenceGap(before, after) && !endsWithColon(before);
  }

  function pageBoundaryAnchor(
    containerRef: PDFRef,
    children: Array<{ ref: PDFRef; dict: PDFDict; range: SubtreeRange | null }>,
    hostIndex: number,
    target: SubtreeRange,
    label: FloatLabel | null,
  ): { afterRef: PDFRef; spliceParent: PDFRef; mode: 'after-citing-paragraph' | 'before-interrupted-host' } | null {
    const page = target.first[0];
    const host = children[hostIndex];
    if (label) {
      for (let i = hostIndex - 1; i >= 0; i--) {
        const r = children[i].range;
        if (!r) continue;
        if (r.last[0] < page) break;
        if (r.last[0] !== page || comparePositions(r.last, target.first) >= 0) continue;
        if (citesLabel(elementText(children[i].dict), label)) {
          // Only at a real paragraph boundary; otherwise fall through to rule 2.
          if (isParagraphBoundary(children[i].dict, children[i + 1].dict)) {
            return { afterRef: children[i].ref, spliceParent: containerRef, mode: 'after-citing-paragraph' };
          }
          break;
        }
      }
    }
    const prev = children[hostIndex - 1];
    if (hostIndex > 0 && prev.range && host.range && host.range.first[0] === page && comparePositions(prev.range.last, target.first) < 0) {
      if (isParagraphBoundary(prev.dict, host.dict)) {
        return { afterRef: prev.ref, spliceParent: containerRef, mode: 'before-interrupted-host' };
      }
    }
    return null;
  }

  /**
   * Fallback for a float whose interruption point is nested inside a /L
   * that offers no legal anchor at any depth inside it -- #1026 closed the
   * illegal-splice shape (the /L, /LI, /TR whitelist in canHoldDirectly),
   * but a genuinely undecidable list still just declines outright, like
   * every other undecidable shape in this file. Confirmed real and
   * reading-order-suboptimal on T1 (whole-book proof, 2026-12-11): the
   * declined float lands 10 pages from its own content (the preceding
   * sibling's own content ends 2 pages before it; the following sibling's
   * own content doesn't resume until 10 pages after it) instead of right
   * next to where it visually sits.
   *
   * Places the float as a new, LEGAL direct sibling of the /L itself,
   * immediately BEFORE it, in the /L's own parent's /K array (containerRef
   * here -- never inside the list). Requires canSpliceHere (containerRef
   * itself must legally hold the float's role, the same gate every other
   * splice candidate in this file goes through) and a preceding sibling to
   * anchor after (hostIndex > 0 -- there is no "insert as the very first
   * child" this file's afterRef-only anchor shape can express, so that
   * edge case still declines, same discipline as everywhere else here).
   * Scoped to isFloat (Figure/Table content only, see subtreeContainsFloat)
   * -- same discipline as every other F-34-adjacent check in this file, to
   * avoid reopening the T6 regression (ordinary misplaced /TX/H3 content
   * under a /TXL) role-scoping was built to close.
   *
   * Deliberately BEFORE, not after: this is also what keeps the fix from
   * oscillating the way an earlier, never-shipped "escape outside the
   * list" prototype did (filed as #1025) when two or more floats targeted
   * the same list in one round. The pairing loop below (visitParent) only
   * ever considers a (container, target) pair with the target coming AFTER
   * the container in array order (j > i); once the float sits before the
   * list, nested one level deeper under containerRef, it is no longer
   * parentRef's own later sibling for that exact pairing to find a second
   * time -- the (container, target) pair that found it in the first place
   * can never form again on a later scan. Placing it AFTER the list
   * instead would have kept the list eligible to be picked as "container"
   * for it forever, same as #1025's prototype.
   */
  function beforeListFallback(
    containerRef: PDFRef,
    canSpliceHere: boolean,
    children: Array<{ ref: PDFRef; dict: PDFDict; range: SubtreeRange | null }>,
    hostIndex: number,
    isFloat: boolean,
    target: SubtreeRange,
  ): { afterRef: PDFRef; spliceParent: PDFRef; mode: 'before-list' | 'after-list' | 'before-lead-in' } | null {
    if (!canSpliceHere || !isFloat || hostIndex === 0) return null;
    if (nameStr(children[hostIndex].dict.get(PDFName.of('S'))) !== 'L') return null;
    // A lead-in ending in ":" and its list are one sentence (D-17): the float
    // goes after the whole list instead, unless the next sibling starts
    // before the float ends. When the list runs on past the float's page,
    // "after the list" is not on the float's page either: the float goes
    // before the lead-in instead, when the lead-in starts on the float's
    // page and that gap is a real paragraph boundary (isParagraphBoundary).
    // Otherwise it keeps the before-list placement, and the next scan
    // reports it for review.
    if (endsWithColon(children[hostIndex - 1].dict)) {
      const list = children[hostIndex].range;
      if (list && list.last[0] > target.first[0]) {
        const lead = children[hostIndex - 1];
        const prev = children[hostIndex - 2];
        if (
          prev?.range && lead.range &&
          lead.range.first[0] === target.first[0] &&
          comparePositions(prev.range.last, target.first) < 0 &&
          isParagraphBoundary(prev.dict, lead.dict)
        ) {
          return { afterRef: prev.ref, spliceParent: containerRef, mode: 'before-lead-in' };
        }
        return { afterRef: lead.ref, spliceParent: containerRef, mode: 'before-list' };
      }
      const next = children[hostIndex + 1]?.range;
      if (next && comparePositions(next.first, target.last) <= 0) return null;
      return { afterRef: children[hostIndex].ref, spliceParent: containerRef, mode: 'after-list' };
    }
    return { afterRef: children[hostIndex - 1].ref, spliceParent: containerRef, mode: 'before-list' };
  }

  function endsWithColon(dict: PDFDict): boolean {
    return /:["'\u2019\u201D)\]]*$/.test(elementText(dict));
  }

  // Resolve a container's own DIRECT struct-element children (refs + dicts,
  // in /K array order), needed both to find containment pairs under a
  // shared parent and to find an anchor within a confirmed container.
  function directStructChildren(dict: PDFDict): Array<{ ref: PDFRef; dict: PDFDict }> {
    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const out: Array<{ ref: PDFRef; dict: PDFDict }> = [];
    const consider = (item: unknown): void => {
      if (!(item instanceof PDFRef)) return;
      const childDict = doc.context.lookup(item);
      if (childDict instanceof PDFDict && childDict.get(PDFName.of('S')) !== undefined) {
        out.push({ ref: item, dict: childDict });
      }
    };
    if (kResolved instanceof PDFArray) {
      for (const item of kResolved.asArray()) consider(item);
    } else {
      // Bare (non-array) /K, a legitimate single-child shape -- consider
      // the ORIGINAL reference (kRaw), not kResolved (already dereferenced
      // to the child's own dict above, which can never itself be a
      // PDFRef, so passing it here would always silently find nothing).
      consider(kRaw);
    }
    return out;
  }

  /**
   * True when `dict`'s own subtree -- itself or any descendant -- includes
   * a /Figure or /Table. Scopes the isInlineOnlySplit/kidsSurround checks
   * below (QC finding F-34) to the "floated figure/table" shape they were
   * actually confirmed on, never widening them to this function's many
   * OTHER misplaced-content roles (Story/TX/H2/TXL per this file's own
   * header, canHoldDirectly's own doc comment). Real regression found on
   * T6 (poorly tagged): several of its own ordinary, already-correctly-
   * anchored misplaced /TX and /H3 elements sit under a /TXL whose own
   * direct children are ALL /Span (one per font-change run within a single
   * line) -- gating by role keeps their own plain between-two-siblings
   * splice untouched, exactly as before this fix, while still catching the
   * real /Figure and /Table instances spliced into that exact same shape.
   * Depth-bounded, matching this file's own established convention
   * elsewhere (afterInterruptedHost's own step-over loop, findAnchorRecursive's
   * depth>4 bound).
   */
  function subtreeContainsFloat(dict: PDFDict, depth = 0): boolean {
    if (depth > 8) return false;
    const role = nameStr(dict.get(PDFName.of('S')));
    if (role && FLOAT_ROLES.has(role)) return true;
    return directStructChildren(dict).some((c) => subtreeContainsFloat(c.dict, depth + 1));
  }

  /**
   * Finds an unambiguous position for `target` among `siblings` (a
   * container's own direct children, each with its own cached range) to
   * insert immediately after -- page-primary, MCID only as a same-page
   * tiebreak (MCIDs are only spec-guaranteed comparable within one page;
   * this producer's own globally-increasing MCID convention, confirmed
   * empirically across this document, is used only as a secondary
   * confirmation, never the sole signal). `target` must fall cleanly
   * BETWEEN two consecutive siblings (20 of the 27 real instances on
   * T1.pdf -- e.g. an epigraph pull-quote
   * sandwiched between two body paragraphs). Returns null for anything
   * else, including nested-inside-a-single-sibling (6 of the 27).
   *
   * Deliberately does NOT also treat "exactly adjacent to the container's
   * own first/last child" as a safe anchor, even though that shape is
   * ALSO real (the document's own 27th instance, a cover-page Figure whose
   * MCID is exactly one past the flow's own final MCID) -- tried and
   * reverted: this producer's own globally-increasing MCID convention
   * makes "my own maxMcid + 1 equals your minMcid" trivially true for
   * almost EVERY genuinely-correct pair of adjacent siblings anywhere in
   * the tree (confirmed real: generalizing this rule turned 26 correct
   * detections into 95, the other 69 being false positives at unrelated
   * nesting levels throughout the document). The strict "between two"
   * requirement is what keeps false positives near zero; this one real
   * boundary case is accepted as an undetected residual rather than
   * loosening the rule.
   *
   * A qualifying gap is still skipped (not accepted) when `isFloat` and
   * isInlineOnlySplit says the two bracketing siblings are themselves
   * fragments of one inline run (QC finding F-34) -- scanning continues
   * past it rather than failing outright, in case a different, legitimate
   * gap exists elsewhere in the same sibling list. `isFloat` (true only
   * when the misplaced element's own subtree contains a /Figure or
   * /Table, see subtreeContainsFloat) keeps this scoped to the shape it
   * was actually confirmed on -- never declining an ordinary misplaced
   * heading or paragraph's own, already-correct placement among a run of
   * /Span siblings (real regression caught on T6).
   */
  function findAnchor(
    siblings: Array<{ ref: PDFRef; role?: string; range: SubtreeRange | null }>,
    target: SubtreeRange,
    isFloat: boolean,
  ): { afterRef: PDFRef } | null {
    for (let k = 0; k < siblings.length - 1; k++) {
      const before = siblings[k].range;
      const after = siblings[k + 1].range;
      if (!before || !after) continue;

      // Ordered (page, MCID) positions -- see SubtreeRange.first/last.
      const beforeEndsBeforeTarget = comparePositions(before.last, target.first) < 0;
      const afterStartsAfterTarget = comparePositions(after.first, target.last) > 0;

      if (beforeEndsBeforeTarget && afterStartsAfterTarget) {
        if (isFloat && isInlineOnlySplit(siblings[k].role, siblings[k + 1].role)) continue;
        return { afterRef: siblings[k].ref };
      }
    }
    return null;
  }

  /** Same adjacency test as findAnchor's own between-two check above,
   *  without the role lookup or isInlineOnlySplit decline -- used by
   *  afterInterruptedHost (QC finding F-34) to recognize that a host's own
   *  direct children already bracket target, the exact shape findAnchor
   *  itself would otherwise have accepted one level down. Deliberately
   *  requires an ADJACENT (array-order-consecutive) pair, not independently
   *  "some child ends before" and "some child starts after" -- those can be
   *  satisfied by two different, non-adjacent children when a host's own
   *  kids aren't listed in MCID order (see tryGeometricAnchor's own doc
   *  comment for the confirmed real T1 shape this guards against). */
  function hasAdjacentBracket(children: Array<{ range: SubtreeRange | null }>, target: SubtreeRange): boolean {
    for (let k = 0; k < children.length - 1; k++) {
      const before = children[k].range;
      const after = children[k + 1].range;
      if (!before || !after) continue;
      if (comparePositions(before.last, target.first) < 0 && comparePositions(after.first, target.last) > 0) return true;
    }
    return false;
  }

  /** True when `inner` falls entirely inside `outer` on both page and MCID
   *  bounds -- the exact same containment test the top-level pairing loop
   *  below uses, factored out so findAnchorRecursive can reuse it one or
   *  more levels deeper without drifting out of sync with it. */
  function isContained(outer: SubtreeRange, inner: SubtreeRange): boolean {
    return (
      outer.minPage <= inner.minPage &&
      inner.maxPage <= outer.maxPage &&
      outer.minMcid <= inner.minMcid &&
      inner.maxMcid <= outer.maxMcid
    );
  }

  /** True when `dict` is a /L whose direct children are not listed in
   *  content order (a child starts before the one listed ahead of it). An
   *  element between such a list's items has no reliable reading position. */
  function isListOutOfOrder(dict: PDFDict): boolean {
    if (nameStr(dict.get(PDFName.of('S'))) !== 'L') return false;
    let prev: Position | null = null;
    for (const c of directStructChildren(dict)) {
      const r = computeRange(c.ref, c.dict, null);
      if (!r) continue;
      if (prev && comparePositions(r.first, prev) < 0) return true;
      prev = r.first;
    }
    return false;
  }

  /**
   * Last-resort fallback tried only at the exact point findAnchorRecursive
   * is about to give up (neither an array-order "between two" split nor an
   * unambiguous single containing child was found at this level -- see
   * findAnchorRecursive's own doc comment for why this is the right, narrow
   * place to try it, not a tree-wide scan).
   *
   * Real root cause confirmed on T1.pdf (page
   * 40, /H4 obj376 nested inside /LI > /Lbl): this producer's own siblings
   * are NOT always listed in MCID order -- one /Lbl's own two children carry
   * MCIDs 1263-1276 and 1216 respectively (array order does not match
   * content order, apparently from an earlier remediation round's own
   * structural edit), so target's true position (MCID 1223-1224, i.e.
   * between them) can never satisfy findAnchor's array-order-based
   * between-two check no matter how deep the recursion goes.
   *
   * Re-sorts `children` by their own minMcid and retries the same
   * between-two test in THAT order instead of array order. This is
   * deliberately NOT the same "my own maxMcid + 1 equals your minMcid"
   * heuristic findAnchor's own doc comment documents as tried-and-reverted
   * (69 false positives from a blind, containment-free, tree-wide scan) --
   * this one only ever runs on a `children` set already proven, via
   * findAnchorRecursive's own containment checks at every level above it, to
   * be the exact host for THIS specific, already-confirmed-misplaced target;
   * it is never used to decide whether something is misplaced, only where
   * to put it once that's already settled.
   *
   * Because MCID order on this producer still doesn't reliably match real
   * on-page order (confirmed on the SAME real example -- the higher-MCID
   * child, 1263-1276, is actually drawn ABOVE the lower-MCID one on the
   * page, not below), an MCID-sorted bracket is only trusted after a
   * decisive geometric confirmation: `before`'s own trailing content must
   * sit clearly above target, and `after`'s own leading content clearly
   * below, on the actual page (same "require a real, non-marginal margin
   * before trusting a close call" discipline as
   * disambiguatePlacedPdfSpanByGeometry elsewhere in this codebase). On that
   * same real example this correctly DECLINES (the MCID-sorted bracket's
   * geometry contradicts the MCID inference), rather than splicing into a
   * visually wrong position -- confirmed empirically, not merely designed
   * for.
   *
   * Same isInlineOnlySplit skip as findAnchor above, gated by the same
   * `isFloat` (QC finding F-34) -- this is the other of the two routes to
   * a between-two-siblings acceptance, so it needs the identical guard or
   * a float could still reach the same wrong position via this fallback
   * alone.
   */
  function tryGeometricAnchor(
    containerRef: PDFRef,
    children: Array<{ ref: PDFRef; role?: string; range: SubtreeRange | null }>,
    target: SubtreeRange,
    isFloat: boolean,
  ): { afterRef: PDFRef; spliceParent: PDFRef } | null {
    if (target.minPage !== target.maxPage) return null; // keep to the simple, common shape only

    const page = target.minPage;
    const onPage = children.filter(
      (c): c is { ref: PDFRef; role?: string; range: SubtreeRange } =>
        !!c.range && c.range.minPage === page && c.range.maxPage === page,
    );
    if (onPage.length < 2) return null;

    const sorted = [...onPage].sort((a, b) => a.range.minMcid - b.range.minMcid);
    let foundAt = -1;
    for (let k = 0; k < sorted.length - 1; k++) {
      const before = sorted[k].range;
      const after = sorted[k + 1].range;
      if (before.maxMcid < target.minMcid && after.minMcid > target.maxMcid) {
        if (isFloat && isInlineOnlySplit(sorted[k].role, sorted[k + 1].role)) continue; // not a valid gap -- keep scanning
        if (foundAt !== -1) return null; // ambiguous -- more than one gap fits
        foundAt = k;
      }
    }
    if (foundAt === -1) return null;
    const before = sorted[foundAt];
    const after = sorted[foundAt + 1];

    const content = getPageContent(page);
    if (!content) return null;

    const boxes = locateMcidBoundingBoxes(
      content,
      new Set([before.range.maxMcid, after.range.minMcid, target.minMcid, target.maxMcid]),
      { allowSinglePointBoxes: true, tokens: getPageTokens(page, content) },
    );
    const beforeBox = boxes.get(before.range.maxMcid);
    const afterBox = boxes.get(after.range.minMcid);
    const targetStartBox = boxes.get(target.minMcid);
    const targetEndBox = boxes.get(target.maxMcid);
    if (!beforeBox || !afterBox || !targetStartBox || !targetEndBox) return null;

    const MARGIN = 2; // points -- excludes exact ties/overlap, not a close-call tiebreak
    const targetTopY = Math.max(targetStartBox.maxY, targetEndBox.maxY);
    const targetBottomY = Math.min(targetStartBox.minY, targetEndBox.minY);
    // Device space is Y-up; reading order flows high Y (top of page) to low
    // Y (bottom). `before` must sit decisively above target, and `after`
    // decisively below, or this is declined rather than guessed at.
    if (!(beforeBox.minY - targetTopY > MARGIN)) return null;
    if (!(targetBottomY - afterBox.maxY > MARGIN)) return null;

    return { afterRef: before.ref, spliceParent: containerRef };
  }

  /**
   * Recursive generalization of findAnchor: when `target` doesn't fall
   * cleanly between two of `containerRef`'s own direct children, but IS
   * fully nested inside exactly one of them, descends into that one
   * child's own direct children and retries there -- continuing to
   * descend as long as target stays nested inside exactly one child at
   * each level, until either a valid between-two-siblings split point is
   * found at some depth, or the nesting stops being unambiguous (target's
   * range isn't fully contained in any single child there, or is
   * contained in more than one -- an overlapping/malformed shape no real
   * instance has shown).
   *
   * Confirmed real and necessary on T1.pdf:
   * every one of its 24 currently-reconfirmed float interruptions declined
   * at the single-level findAnchor check, and every one of those is nested
   * exactly one level deep (e.g. inside one specific /TX of a /TX run, or --
   * before canHoldDirectly's /L, /LI, /TR whitelist, see below -- one
   * specific /LI of an /L list) with a clean between-two-siblings split
   * point available at that next level down -- not a hypothetical shape.
   *
   * Depth-bounded (not unbounded) as a defensive bound against a malformed
   * or cyclic tree, matching this file's own established convention
   * elsewhere in this codebase (collectCellMcids's maxDepth=4,
   * collectLeafMcids's maxDepth=8) -- every real instance confirmed so far
   * resolves at depth 1.
   *
   * `misplacedRole` gates every splice point this function can return
   * against canHoldDirectly: a /P (or other inline-only container), or an
   * /L/LI/TR outside their own fixed whitelist, is never offered as a
   * spliceParent for illegal content, regardless of which of the four
   * strategies below (a direct between-two-siblings split,
   * tryGeometricAnchor's fallback, afterInterruptedHost, or
   * beforeListFallback, the latter two tried one level up from `hostIndex`)
   * would otherwise have found one there. Recursing one level deeper into
   * `hostIndex` is still always tried even when THIS level is gated --
   * illegal here doesn't imply illegal everywhere -- so a nested /P inside
   * an otherwise-legal container correctly falls back to
   * afterInterruptedHost (or beforeListFallback, added for the #1026
   * follow-up, 2026-12-11) at the shallower, legal level instead of being
   * spliced into the /P itself. A list that offers no legal home at any
   * depth AND no legal parent to escape before (hostIndex === 0 one level
   * up, or that level isn't itself splice-legal either) still simply
   * declines, same as any other undecidable shape here.
   *
   * `isFloat` (subtreeContainsFloat on the originally misplaced element,
   * computed once by the caller) threads through unchanged at every depth
   * and gates the F-34 inline-run checks in findAnchor, tryGeometricAnchor
   * and afterInterruptedHost -- see subtreeContainsFloat's own doc comment
   * for why this is scoped to float content only.
   */
  function findAnchorRecursive(
    containerRef: PDFRef,
    containerDict: PDFDict,
    target: SubtreeRange,
    depth: number,
    misplacedRole: string,
    isFloat: boolean,
    label: FloatLabel | null,
  ): FloatInterruption["anchor"] {
    if (depth > 4) return null;

    const children = directStructChildren(containerDict).map(c => ({
      ref: c.ref,
      dict: c.dict,
      role: nameStr(c.dict.get(PDFName.of('S'))),
      range: computeRange(c.ref, c.dict, null),
    }));

    const containerRole = nameStr(containerDict.get(PDFName.of('S')));
    const canSpliceHere = canHoldDirectly(containerRole, misplacedRole);

    if (canSpliceHere) {
      const direct = findAnchor(children.map(c => ({ ref: c.ref, role: c.role, range: c.range })), target, isFloat);
      if (direct) return { afterRef: direct.afterRef, spliceParent: containerRef };
    }

    let hostIndex = -1;
    for (let i = 0; i < children.length; i++) {
      const childRange = children[i].range;
      if (!childRange || !isContained(childRange, target)) continue;
      if (hostIndex !== -1) return null; // contained in more than one -- ambiguous, bail
      hostIndex = i;
    }
    if (hostIndex === -1) {
      return canSpliceHere
        ? tryGeometricAnchor(containerRef, children.map(c => ({ ref: c.ref, role: c.role, range: c.range })), target, isFloat)
        : null;
    }

    const nested = findAnchorRecursive(children[hostIndex].ref, children[hostIndex].dict, target, depth + 1, misplacedRole, isFloat, label);
    if (nested) return nested;
    if (!canSpliceHere) return null;
    return (
      afterInterruptedHost(containerRef, children, hostIndex, target, misplacedRole, isFloat, label) ??
      beforeListFallback(containerRef, canSpliceHere, children, hostIndex, isFloat, target)
    );
  }

  const results: FloatInterruption[] = [];
  const visitedParents = new Set<string>();

  function visitParent(parentRef: PDFRef | null, parentDict: PDFDict): void {
    const key = parentRef ? parentRef.toString() : '(root)';
    if (visitedParents.has(key)) return;
    visitedParents.add(key);

    const children = directStructChildren(parentDict);
    if (children.length >= 2 && parentRef) {
      // inheritedPage=null here is intentional and safe, not a shortcut:
      // these are container-level ranges requested from the TOP of each
      // child's own subtree, with no page context from further up the
      // tree. A child that carries no /Pg ANYWHERE in its own subtree
      // (relying solely on inheritance from an ancestor above this point)
      // would come back with range===null and simply be skipped -- a
      // missed detection, never a wrong one, consistent with this
      // module's "bail rather than guess" discipline. Every real instance
      // confirmed on T1.pdf carries its own
      // direct /Pg at this exact level (Figure, and the Story/Sect
      // wrappers whose own child -- EPI, FGC, etc. -- carries /Pg
      // directly), so this doesn't affect any case this module was built
      // from.
      const ranges = children.map(c => ({ ref: c.ref, range: computeRange(c.ref, c.dict, null) }));
      // Tracks target indices already claimed by an earlier (smaller i,
      // so array-earlier/"more likely the real flow") container, so the
      // same misplaced child is never reported twice under two different
      // containers -- NOT a reason to stop scanning the REST of this
      // container's own later siblings for containment (a real bug caught
      // here: an earlier version `break`d out of the j-loop after the
      // FIRST match, silently missing every other misplaced sibling under
      // the same container -- confirmed real via a round-trip check
      // against T1.pdf, which found only 1 of
      // its own 27 real instances before this fix).
      const claimed = new Set<number>();

      const isSettledAfterHost = (hostIdx: number, targetIdx: number): boolean => {
        const host = ranges[hostIdx].range;
        const target = ranges[targetIdx].range;
        if (!host || !target) return false;
        for (let k = hostIdx + 1; k < targetIdx; k++) {
          const between = ranges[k].range;
          if (!between || !isContained(host, between)) return false;
        }
        const own = ownPositions(children[hostIdx].dict, null);
        return (
          own.some((p) => comparePositions(p, target.first) < 0) &&
          own.some((p) => comparePositions(p, target.last) > 0)
        );
      };

      // Already where beforeListFallback's "after-list" rule puts it: right
      // after a list (only other floats in between) whose lead-in ends in ":"
      // and which ends on the float's own page.
      const isSettledAfterList = (listIdx: number, targetIdx: number): boolean => {
        const list = ranges[listIdx].range;
        if (!list || listIdx === 0) return false;
        if (nameStr(children[listIdx].dict.get(PDFName.of('S'))) !== 'L') return false;
        for (let k = listIdx + 1; k < targetIdx; k++) {
          const between = ranges[k].range;
          if (!between || !isContained(list, between)) return false;
        }
        const target = ranges[targetIdx].range;
        return !!target && list.last[0] <= target.first[0] && endsWithColon(children[listIdx - 1].dict);
      };

      for (let i = 0; i < ranges.length; i++) {
        const container = ranges[i];
        if (!container.range) continue;
        // Only a genuine multi-page flow can legitimately "contain" another
        // top-level sibling in reading order -- a single-page sibling
        // containing another single-page sibling isn't this shape.
        if (container.range.maxPage <= container.range.minPage) continue;

        for (let j = i + 1; j < ranges.length; j++) {
          if (claimed.has(j)) continue;
          const target = ranges[j];
          if (!target.range) continue;
          // Fully nested inside container's own range -- see findAnchor's
          // own doc comment for why a looser "exactly adjacent" shape is
          // deliberately NOT also accepted here (tried and reverted: real
          // false-positive flood at unrelated nesting levels).
          if (!isContained(container.range, target.range)) continue;
          // Already in the position afterInterruptedHost places it: right
          // after the paragraph it was carved out of (only other floats from
          // that same paragraph in between). Flagging it again would undo
          // nothing and loop every round. Only when the host offers no
          // better, nested position (a host with both own MCIDs and child
          // paragraphs can bracket the float between two of its children --
          // review finding on #924), which is reported as usual.
          const placementRange = anchoringRange(children[j].dict, target.range);
          const misplacedRole = nameStr(children[j].dict.get(PDFName.of('S'))) ?? 'Unknown';
          const isFloat = subtreeContainsFloat(children[j].dict);
          const label = floatLabel(children[j].dict);
          let reviewReason: FloatReviewReason | undefined;
          const anchor = findAnchorRecursive(container.ref, children[i].dict, placementRange, 0, misplacedRole, isFloat, label);
          if (!anchor && isSettledAfterList(i, j)) {
            claimed.add(j);
            continue;
          }
          if (!anchor && isSettledAfterHost(i, j)) {
            // Settled after a host that runs on past the float's page with no
            // paragraph boundary on that page (D-17): kept, but reported for
            // review (anchor null). When a boundary does exist, this is a
            // float an older version placed; it is left as it is.
            const crossesPage = container.range.last[0] > placementRange.first[0];
            const withDicts = children.map((c, k) => ({ ref: c.ref, dict: c.dict, range: ranges[k].range }));
            if (!crossesPage || pageBoundaryAnchor(parentRef, withDicts, i, placementRange, label)) {
              claimed.add(j);
              continue;
            }
            reviewReason = 'no-paragraph-boundary-on-page';
          }
          // Every manual item carries a reason.
          if (!anchor && !reviewReason) {
            reviewReason = isListOutOfOrder(children[i].dict) ? 'list-items-out-of-order' : 'no-safe-position';
          }

          results.push({
            misplacedRef: target.ref,
            misplacedS: misplacedRole,
            parentRef,
            containerRef: container.ref,
            containerS: nameStr(children[i].dict.get(PDFName.of('S'))) ?? 'Unknown',
            minMcid: target.range.minMcid,
            maxMcid: target.range.maxMcid,
            minPage: target.range.minPage,
            maxPage: target.range.maxPage,
            first: placementRange.first,
            anchor,
            ...(reviewReason ? { reviewReason } : {}),
          });
          claimed.add(j);
        }
      }

      // A float already sitting between a lead-in ending in ":" and the list
      // it was carved out of, where that list runs on past the float's page
      // and no paragraph boundary exists before the lead-in on that page
      // (beforeListFallback's last resort, D-17): reported for review. When
      // such a boundary exists, an older version placed it; left as it is.
      // Several floats can share that spot ([lead-in, F1, F2, list]): the
      // lead-in and the list are found across the whole run of floats, and
      // each float is checked on its own.
      const isFloatSibling = (k: number): boolean =>
        nameStr(children[k].dict.get(PDFName.of('S'))) !== 'L' && subtreeContainsFloat(children[k].dict);
      for (let j = 1; j + 1 < children.length; j++) {
        if (claimed.has(j) || !isFloatSibling(j)) continue;
        let leadIdx = j - 1;
        while (leadIdx >= 0 && isFloatSibling(leadIdx)) leadIdx--;
        let listIdx = j + 1;
        while (listIdx < children.length && isFloatSibling(listIdx)) listIdx++;
        if (leadIdx < 0 || listIdx >= children.length) continue;
        const float = ranges[j].range;
        const list = ranges[listIdx].range;
        if (!float || !list) continue;
        if (nameStr(children[listIdx].dict.get(PDFName.of('S'))) !== 'L') continue;
        if (!isContained(list, float)) continue;
        if (list.last[0] <= float.first[0] || !endsWithColon(children[leadIdx].dict)) continue;
        const lead = ranges[leadIdx].range;
        const prev = leadIdx >= 1 ? ranges[leadIdx - 1].range : null;
        const boundaryBeforeLead =
          !!prev && !!lead && lead.first[0] === float.first[0] &&
          comparePositions(prev.last, float.first) < 0 &&
          isParagraphBoundary(children[leadIdx - 1].dict, children[leadIdx].dict);
        if (boundaryBeforeLead) continue;
        results.push({
          misplacedRef: children[j].ref,
          misplacedS: nameStr(children[j].dict.get(PDFName.of('S'))) ?? 'Unknown',
          parentRef,
          containerRef: children[listIdx].ref,
          containerS: 'L',
          minMcid: float.minMcid,
          maxMcid: float.maxMcid,
          minPage: float.minPage,
          maxPage: float.maxPage,
          first: float.first,
          anchor: null,
          reviewReason: 'list-runs-past-page',
        });
      }
    }

    for (const child of children) {
      visitParent(child.ref, child.dict);
    }
  }

  visitParent(null, structRoot);

  return results;
}
