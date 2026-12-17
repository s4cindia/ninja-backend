// Content-stream + position correlation primitives for building real /Figure
// tagging around genuinely-untagged images (the "no /Figure anywhere on the
// page" half of the alt-text Figure-indexing investigation -- see the plan
// at the session's own plan file). Two distinct concerns, kept in one file
// since they're always used together but have different shapes, mirroring
// table-content-tagger.ts's own split:
//   - locateXObjectInvocation: WHERE in the content stream does a specific
//     image's `Do` invocation live? Exact-match, not fuzzy -- an XObject
//     resource name is a literal token, not an approximate position, so this
//     is deliberately simpler than locateTextRun's tolerance-based matching.
//     Modeled on pdf-modifier.service.ts's existing mcidForXObject, which
//     already does this same `/name Do` regex walk for the READ direction
//     (find the MCID that already wraps a Do) -- this is the INSERT
//     direction (find the byte range to wrap with a NEW MCID).
//   - findNearestMcidForPosition: given a target page position (the same
//     top-down {x, y} convention image-extractor.service.ts's own
//     ImageInfo.position already uses), which EXISTING MCID-bound content on
//     that page is nearest? Used to find a real, already-tagged struct
//     element to anchor a new /Figure's placement near, via
//     pdf-structure-writer.service.ts's existing insertIntoKidsAfter -- the
//     same anchor-relative-insertion primitive Slice 2d already proved safe
//     against a flat, ungrouped /Document container (confirmed the same
//     shape recurs here: 2278 direct children, live-verified this session).

import type { ParsedPDF } from './pdf-parser.service';

export interface ContentRange {
  start: number;
  end: number;
}

/**
 * Finds the byte range of `/xObjectName Do` in a page's content stream.
 * Exact string match on the operand name immediately before a `Do` operator
 * -- no position tolerance, no ambiguity scoring, unlike locateTextRun.
 *
 * Without `occurrence`, bails (returns null) rather than guessing when the
 * same XObject name is invoked zero or more-than-once on the page: zero
 * means nothing to wrap; more-than-once means there's no way to know which
 * invocation corresponds to "the" image without additional information this
 * function doesn't otherwise have (this codebase's established "bail rather
 * than guess" convention for structure-tree/content-stream mutation, same
 * reasoning insertMarkedContentSpans and extendParentTree already apply for
 * their own ambiguous cases).
 *
 * `occurrence` (0-based), when given, supplies exactly that missing
 * information and disambiguates instead of bailing: returns the
 * (occurrence)-th `/xObjectName Do` match in source order, regardless of how
 * many total matches exist, or null if there's no match at that position.
 * Exists for a reused XObject resource (the same embedded image invoked more
 * than once on one page at different positions, a normal, common authoring
 * pattern) -- image-extractor.service.ts's own ImageInfo.index now carries
 * this exact occurrence number (see its doc comment), so a caller resolving
 * a specific invocation (e.g. buildFigureFromImage, pdf-structure-writer
 * .service.ts) can target it directly instead of being stuck at "ambiguous,
 * decline".
 */
export function locateXObjectInvocation(content: string, xObjectName: string, occurrence?: number): ContentRange | null {
  const escaped = xObjectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`/${escaped}\\s+Do\\b`, 'g');
  const matches: ContentRange[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length });
  }
  if (occurrence !== undefined) {
    return matches[occurrence] ?? null;
  }
  if (matches.length !== 1) return null;
  return matches[0];
}

/** One open marked-content sequence: its tag and, when it carries one, its MCID. */
export interface OpenMarkedContent {
  tag: string;
  mcid: number | null;
  /**
   * The property-list name of a `/Tag /Name BDC` sequence (named form), whose
   * MCID, if any, lives in the page's /Resources /Properties entry, not in
   * the content stream. Absent for the inline and BMC forms.
   */
  property?: string;
}

/** Hooks for one scanMarkedContent pass. */
interface ScanHooks {
  /** Called for every `/Name Do`, with the `/Name` operand's offset and the stack there. */
  onDo?: (nameOffset: number, stack: OpenMarkedContent[]) => void;
  /**
   * Called for every BDC/BMC, with the offset of the operator token, the
   * sequence it opens, and the stack already open around it (outermost
   * first). The stack is the scanner's live one: read it, never keep it.
   */
  onOpen?: (operatorOffset: number, opened: OpenMarkedContent, enclosing: readonly OpenMarkedContent[]) => void;
  /** Called for every EMC that closes an open sequence. */
  onClose?: () => void;
  /** Offsets, ascending, at which to snapshot the stack (see markedContentStacksAt). */
  offsets?: readonly number[];
  onOffset?: (offset: number, stack: OpenMarkedContent[]) => void;
}

/** A PDF name's text with its #xx escapes decoded (`M#43F` -> `MCF`). */
export function decodePdfNameEscapes(name: string): string {
  return name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * The integer value of the property dictionary's own top-level /MCID key, or
 * null. The dictionary is read as key/value pairs, so a `/MCID` that is a
 * value (`/Custom /MCID /MCID 5`) is not taken for the key, and text inside
 * strings (literal or hex) and nested dictionaries/arrays never counts.
 */
function topLevelMcid(dict: string): number | null {
  // The top-level tokens; a nested dictionary or array is one token.
  const tokens: string[] = [];
  let depth = 0;
  let i = 0;
  // PDF whitespace (NUL, tab, LF, FF, CR, space) and delimiters end a token.
  const isBoundary = (c: string): boolean => PDF_WHITESPACE.has(c) || PDF_DELIMITERS.has(c);
  while (i < dict.length) {
    const ch = dict[i];
    if (PDF_WHITESPACE.has(ch)) { i++; continue; }
    if (ch === '%') { while (i < dict.length && dict[i] !== '\n' && dict[i] !== '\r') i++; continue; }
    if (ch === '(') {
      let d = 0;
      while (i < dict.length) {
        const c = dict[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '(') d++;
        else if (c === ')' && --d === 0) { i++; break; }
        i++;
      }
      if (depth === 1) tokens.push('(string)');
      continue;
    }
    if (dict.startsWith('<<', i)) { depth++; i += 2; continue; }
    if (dict.startsWith('>>', i)) {
      depth--; i += 2;
      if (depth === 1) tokens.push('<<dict>>');
      if (depth <= 0) break;
      continue;
    }
    if (ch === '<') {
      const close = dict.indexOf('>', i);
      i = close < 0 ? dict.length : close + 1;
      if (depth === 1) tokens.push('<hex>');
      continue;
    }
    if (ch === '[') { depth++; i++; continue; }
    if (ch === ']') { depth--; i++; if (depth === 1) tokens.push('[array]'); continue; }
    const start = i;
    i++;
    while (i < dict.length && !isBoundary(dict[i])) i++;
    if (depth === 1) tokens.push(dict.slice(start, i));
  }
  const INT = /^\d+$/;
  for (let k = 0; k + 1 < tokens.length;) {
    const key = tokens[k];
    let value = tokens[k + 1];
    k += 2;
    // An indirect reference (`5 0 R`) is one value. /MCID must be a direct
    // non-negative integer, so a reference or a negative number is no MCID.
    if (INT.test(value) && INT.test(tokens[k] ?? '') && tokens[k + 1] === 'R') { value = '<ref>'; k += 2; }
    if (key.startsWith('/') && decodePdfNameEscapes(key.slice(1)) === 'MCID') return INT.test(value) ? Number(value) : null;
  }
  return null;
}

const PDF_DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);
const PDF_WHITESPACE = new Set([' ', '\t', '\r', '\n', '\f', '\0']);

/**
 * Single-pass marked-content scanner behind markedContentStackAt and
 * xObjectInvocationStacks (QC Theme E, item 7).
 *
 * A real tokenizer, not an operator regex: it recognizes all three ways a
 * sequence opens -- `/Tag BMC`, `/Tag <<...>> BDC` and `/Tag /Name BDC` (a
 * named property list, which InDesign writes as `/PlacedGraphic /MC0 BDC`
 * around every placed image) -- and skips literal strings, hex strings,
 * inline dictionaries, inline images and comments, so text that happens to
 * read "EMC" or "BDC" can't unbalance the stack. A regex walk that misses
 * the named-property form still pops on its EMC, closing the enclosing
 * Figure's sequence early: the image then looks untagged, and
 * buildFigureFromImage wrapped it in a second, nested Figure MCID (T1's
 * nested Figure MCIDs on pp72 and 74).
 *
 * An MCID is read only from an inline property dictionary; a named property
 * list is reported with `mcid: null` and its name in `property` (a caller
 * with the page's /Properties can resolve it).
 *
 * Scans up to `end` and returns the stack open there. `hooks.onDo` is called
 * for every `/Name Do` reached, with the offset of the `/Name` operand (the
 * same offset locateXObjectInvocation reports as `start`) and a snapshot of
 * the stack at that point; `hooks.onOpen` for every sequence opened; and
 * `hooks.onOffset` once per requested offset, with the stack open there.
 */
function scanMarkedContent(
  content: string,
  end: number,
  hooks: ScanHooks = {},
): OpenMarkedContent[] {
  const { onDo, onOpen, onClose, offsets = [], onOffset } = hooks;
  const stack: OpenMarkedContent[] = [];
  const operands: string[] = [];
  let lastOperandStart = -1;
  const limit = Math.min(end, content.length);
  let i = 0;
  let nextOffset = 0;
  // The stack at a requested offset is the one left by every token that
  // starts before it.
  const flushOffsets = (upTo: number): void => {
    while (nextOffset < offsets.length && offsets[nextOffset] <= upTo) {
      onOffset?.(offsets[nextOffset++], stack.slice());
    }
  };

  const skipLiteralString = (): void => {
    let depth = 0;
    while (i < content.length) {
      const ch = content[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) { i++; return; }
      i++;
    }
  };
  const readDict = (): string => {
    const start = i;
    let depth = 0;
    while (i < content.length) {
      if (content[i] === '(') { skipLiteralString(); continue; }
      // A comment runs to the end of the line; a '<' or '>' in it is not syntax.
      if (content[i] === '%') { while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i++; continue; }
      if (content.startsWith('<<', i)) { depth++; i += 2; continue; }
      // A hex string: skipped whole, so its closing '>' is never read as
      // half of a '>>' (`/ActualText <FEFF>>>` ends the string, then the dict).
      if (content[i] === '<') { const close = content.indexOf('>', i); i = close < 0 ? content.length : close + 1; continue; }
      if (content.startsWith('>>', i)) { depth--; i += 2; if (depth === 0) break; continue; }
      i++;
    }
    return content.slice(start, i);
  };
  const pushOperand = (value: string, start: number): void => {
    operands.push(value);
    lastOperandStart = start;
  };

  while (i < limit) {
    const ch = content[i];
    if (PDF_WHITESPACE.has(ch)) { i++; continue; }
    const start = i;
    flushOffsets(start);
    if (ch === '%') {
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') { skipLiteralString(); pushOperand('()', start); continue; }
    if (ch === '<' && content[i + 1] === '<') { pushOperand(readDict(), start); continue; }
    if (ch === '<') {
      const close = content.indexOf('>', i);
      i = close < 0 ? content.length : close + 1;
      pushOperand('<>', start);
      continue;
    }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === '>' || ch === ')') {
      pushOperand(ch, start);
      i++;
      continue;
    }
    // A name or a bare token (number, boolean or operator).
    i++;
    while (i < content.length && !PDF_WHITESPACE.has(content[i]) && !PDF_DELIMITERS.has(content[i])) i++;
    const token = content.slice(start, i);
    if (token.startsWith('/') || /^[+-]?(\d+\.?\d*|\.\d+)$/.test(token) || token === 'true' || token === 'false' || token === 'null') {
      pushOperand(token, start);
      continue;
    }
    if (token === 'BMC') {
      const opened: OpenMarkedContent = { tag: (operands[operands.length - 1] ?? '').replace(/^\//, ''), mcid: null };
      onOpen?.(start, opened, stack);
      stack.push(opened);
    } else if (token === 'BDC') {
      const props = operands[operands.length - 1] ?? '';
      const opened: OpenMarkedContent = { tag: (operands[operands.length - 2] ?? '').replace(/^\//, ''), mcid: props.startsWith('<<') ? topLevelMcid(props) : null };
      // Decoded (#xx escapes), the same spelling the page's /Properties keys use.
      if (props.startsWith('/')) opened.property = decodePdfNameEscapes(props.slice(1));
      onOpen?.(start, opened, stack);
      stack.push(opened);
    } else if (token === 'EMC') {
      if (stack.length > 0) onClose?.();
      stack.pop();
    } else if (token === 'Do') {
      if (onDo && operands.length > 0 && operands[operands.length - 1].startsWith('/')) {
        onDo(lastOperandStart, stack.slice());
      }
    } else if (token === 'ID') {
      // Inline image data runs to the first EI that stands alone as a token.
      const ei = /\sEI(?=[\s]|$)/g;
      ei.lastIndex = i;
      const m = ei.exec(content);
      i = m ? m.index + m[0].length : content.length;
    }
    operands.length = 0;
  }
  flushOffsets(Number.POSITIVE_INFINITY);
  return stack;
}

/**
 * The marked-content sequences open at byte `offset` of a page's content
 * stream, outermost first. One scan from the start of the stream -- for many
 * lookups on one page use markedContentStacksAt or xObjectInvocationStacks
 * instead.
 */
export function markedContentStackAt(content: string, offset: number): OpenMarkedContent[] {
  return scanMarkedContent(content, offset);
}

/**
 * The marked-content stack open at each of `offsets` (any order), from ONE
 * pass over the content stream: the stack left by every token that starts
 * before that offset, outermost first. The same answer markedContentStackAt
 * gives one offset at a time.
 */
export function markedContentStacksAt(content: string, offsets: readonly number[]): Map<number, OpenMarkedContent[]> {
  const out = new Map<number, OpenMarkedContent[]>();
  const sorted = [...new Set(offsets)].sort((a, b) => a - b);
  scanMarkedContent(content, content.length, { offsets: sorted, onOffset: (offset, stack) => out.set(offset, stack) });
  return out;
}

/**
 * Every marked-content sequence opened on the page, in content order: the
 * offset of its BDC/BMC operator and the sequence. One pass.
 */
export function markedContentOpenings(content: string): Array<{ offset: number; opened: OpenMarkedContent }> {
  const out: Array<{ offset: number; opened: OpenMarkedContent }> = [];
  scanMarkedContent(content, content.length, { onOpen: (offset, opened) => out.push({ offset, opened }) });
  return out;
}

/**
 * One streaming pass over the page's marked content: `onOpen` for every
 * opening (with the live enclosing stack, never to be kept) and `onClose`
 * for every EMC that closes one. Nothing is retained per opening.
 */
export function walkMarkedContent(
  content: string,
  onOpen: (opened: OpenMarkedContent, enclosing: readonly OpenMarkedContent[]) => void,
  onClose: () => void,
): void {
  scanMarkedContent(content, content.length, { onOpen: (_offset, opened, enclosing) => onOpen(opened, enclosing), onClose });
}

/**
 * The marked-content stack at every `/Name Do` on the page, from ONE pass
 * over the content stream, keyed by the offset of the `/Name` operand (equal
 * to locateXObjectInvocation's `start` for the same invocation). Lets a
 * caller check many images on one page in O(content) total instead of
 * rescanning from byte 0 per image.
 */
export function xObjectInvocationStacks(content: string): Map<number, OpenMarkedContent[]> {
  const out = new Map<number, OpenMarkedContent[]>();
  scanMarkedContent(content, content.length, { onDo: (offset, stack) => out.set(offset, stack) });
  return out;
}

/**
 * The innermost sequence in `stack` that carries an MCID, or null. A
 * non-null result means content there is already tagged: wrapping it in a
 * new MCID would nest one MCID inside another, which PDF/UA forbids and
 * which leaves two Figures for one picture.
 *
 * Artifact sequences (no MCID) are deliberately not reported: Seam-C marks
 * every image in an untagged source as an artifact, and buildFigureFromImage
 * is how those images get a Figure today.
 *
 * A named-form sequence (`/Tag /Name BDC`) carries an MCID only through its
 * property list; pass `propertyMcid` (e.g. pagePropertyMcids in
 * table-content-tagger.ts) to resolve it. Without it, named forms read as
 * carrying no MCID.
 */
export function innermostMcid(
  stack: readonly OpenMarkedContent[],
  propertyMcid?: (name: string) => number | null,
): { tag: string; mcid: number } | null {
  for (let k = stack.length - 1; k >= 0; k--) {
    const mcid = effectiveMcid(stack[k], propertyMcid);
    if (mcid !== null) return { tag: stack[k].tag, mcid };
  }
  return null;
}

/** The MCID a sequence carries: inline, or through its named property list when a resolver is given. */
export function effectiveMcid(entry: OpenMarkedContent, propertyMcid?: (name: string) => number | null): number | null {
  if (entry.mcid !== null) return entry.mcid;
  if (entry.property !== undefined && propertyMcid) return propertyMcid(entry.property);
  return null;
}

/** innermostMcid of the stack open at `offset` (one scan; see markedContentStackAt). */
export function enclosingMcidAt(content: string, offset: number): { tag: string; mcid: number } | null {
  return innermostMcid(markedContentStackAt(content, offset));
}

interface McidPositionCandidate {
  mcid: number;
  x: number;
  y: number;
}

/**
 * Walks a page's pdfjs text content (with includeMarkedContent, the same
 * API this codebase's own table-content-tagger.test.ts helper already uses
 * to correlate MCIDs to shown text) and returns every distinct MCID bound to
 * visible text on the page, sorted nearest-first to `target` -- {x, y} in the
 * SAME top-down page-coordinate convention image-extractor.service.ts's
 * ImageInfo.position already uses (viewport.height - transform[5], not the
 * raw bottom-up baseline TableCell.anchor used for a different, unrelated
 * purpose in the just-shipped Tables effort -- do not mix the two
 * conventions). Each MCID appears at most once, at its own closest text
 * occurrence's distance.
 *
 * Returns [] if the page has no MCID-bound text content at all (should be
 * rare per this session's own reconnaissance -- 15/15 sampled genuinely-
 * untagged images had SOME text on their page -- but a real page could still
 * be text-free, e.g. a full-page diagram with no surrounding content).
 *
 * Plural, not just the single nearest: a real investigation (T3/X7
 * jobs, 2026-11-20) found cases where the SINGLE nearest MCID is itself
 * orphaned -- opened in the content stream but never linked into the
 * structure tree by whatever tagged the document, even though the SAME page
 * has other, perfectly real tagged content a little farther away. Returning
 * every candidate (not just #1) lets buildFigureFromImage's own anchor
 * resolution keep trying progressively farther MCIDs on this exact page
 * before giving up on it entirely.
 */
export async function findNearestMcidCandidatesForPosition(
  parsedPdf: ParsedPDF,
  pageNumber: number,
  target: { x: number; y: number }
): Promise<Array<{ mcid: number; distance: number }>> {
  const page = await parsedPdf.pdfjsDoc.getPage(pageNumber);
  try {
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent({ includeMarkedContent: true });

  const candidates: McidPositionCandidate[] = [];
  const stack: number[] = [];

  for (const raw of textContent.items as unknown[]) {
    const item = raw as {
      type?: string;
      id?: string;
      str?: string;
      transform?: number[];
    };
    if (item.type) {
      if (item.type === 'beginMarkedContentProps' || item.type === 'beginMarkedContent') {
        const idMatch = (item.id ?? '').match(/_mc(\d+)$/);
        stack.push(idMatch ? Number(idMatch[1]) : -1);
      } else if (item.type === 'endMarkedContent') {
        stack.pop();
      }
      continue;
    }
    const activeMcid = stack.length > 0 ? stack[stack.length - 1] : -1;
    if (activeMcid < 0) continue;
    if (!item.transform || typeof item.str !== 'string' || item.str.trim() === '') continue;
    const x = item.transform[4];
    const y = viewport.height - item.transform[5];
    candidates.push({ mcid: activeMcid, x, y });
  }

  const bestDistByMcid = new Map<number, number>();
  for (const c of candidates) {
    const dist = Math.hypot(c.x - target.x, c.y - target.y);
    const existing = bestDistByMcid.get(c.mcid);
    if (existing === undefined || dist < existing) {
      bestDistByMcid.set(c.mcid, dist);
    }
  }

  return [...bestDistByMcid.entries()]
    .map(([mcid, distance]) => ({ mcid, distance }))
    .sort((a, b) => a.distance - b.distance);
  } finally {
    // See text-extractor.service.ts's own fix comment -- same uncleaned-
    // pdfjs-page-cache OOM contributor.
    page.cleanup();
  }
}

/**
 * Convenience wrapper over findNearestMcidCandidatesForPosition for callers
 * that only ever want the single nearest candidate. Kept as its own function
 * (rather than inlining `candidates[0]` at every call site) since its name
 * alone documents the "just the best one" contract existing callers/tests
 * already rely on.
 */
export async function findNearestMcidForPosition(
  parsedPdf: ParsedPDF,
  pageNumber: number,
  target: { x: number; y: number }
): Promise<{ mcid: number; distance: number } | null> {
  const candidates = await findNearestMcidCandidatesForPosition(parsedPdf, pageNumber, target);
  return candidates[0] ?? null;
}
