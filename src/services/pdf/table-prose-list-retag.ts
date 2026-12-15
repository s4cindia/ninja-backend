/**
 * Detection for Seam-C "table" zones that are actually a misdetected prose
 * callout or a numbered/bulleted list -- Table > TR > TD, one row one cell,
 * text only, with a Layout /A /BBox. Pure detection, no mutation. The fixer
 * (retagMisdetectedTableAsProse in pdf-structure-writer.service.ts) re-runs
 * this at apply time, never trusting an audit-time snapshot.
 *
 * Every signal below is deliberately conservative: it answers "can I RULE
 * OUT a real table" rather than "does this look like prose", and returns
 * null (decline) the moment any check is unclear. Wrongly retagging a real
 * ruled or multi-column table as prose hides a real accessibility defect;
 * leaving a genuine misdetected callout tagged Table merely forgoes one
 * fix. That asymmetry is why every check here errs toward "leave it a
 * Table" rather than toward finding a reason to retag.
 *
 * The rule/geometry parsing below only recognizes two concrete drawing
 * shapes -- an axis-aligned filled/stroked rectangle (`re`) and a single
 * straight stroked line segment (`m`/`l`/`S`) -- not curves or multi-segment
 * polylines. A rule drawn some other way will not be detected as a rule by
 * this function; that is a known limitation, not a claim of complete
 * geometry analysis.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { decodePageContent, extractMcidText, findMcidContentSpan } from './pdf-content-stream-io';

export interface McidListItem {
  markerMcid: number;
  bodyMcids: number[];
}

export interface TableRetagPlan {
  kind: 'P' | 'L';
  reason: string;
  /** Present only when markers were isolated in their own MCID (see detectMcidIsolatedListItems) -- the fixer builds a full /LI > (/Lbl, /LBody) per item instead of one merged /LBody. */
  items?: McidListItem[];
}

export interface TableRetagTarget {
  tableRef: PDFRef;
  tableDict: PDFDict;
  trRef: PDFRef;
  tdRef: PDFRef;
  tdDict: PDFDict;
  mcids: number[];
  pageNumber: number;
}

interface TextLine {
  x: number;
  text: string;
}

interface BBox {
  xLeft: number;
  yBottom: number;
  xRight: number;
  yTop: number;
}

function tagOf(dict: PDFDict): string | null {
  const s = dict.get(PDFName.of('S'));
  return s ? s.toString().replace(/^\//, '') : null;
}

function singleChildRef(doc: PDFDocument, dict: PDFDict): PDFRef | null {
  const k = dict.get(PDFName.of('K'));
  const resolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  if (resolved instanceof PDFArray) {
    const arr = resolved.asArray();
    return arr.length === 1 && arr[0] instanceof PDFRef ? arr[0] : null;
  }
  return k instanceof PDFRef ? k : null;
}

function collectMcids(doc: PDFDocument, dict: PDFDict): number[] {
  const k = dict.get(PDFName.of('K'));
  const resolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  if (resolved instanceof PDFArray) {
    return resolved.asArray().filter((v): v is PDFNumber => v instanceof PDFNumber).map((v) => v.asNumber());
  }
  return k instanceof PDFNumber ? [k.asNumber()] : [];
}

function readLayoutBBox(doc: PDFDocument, dict: PDFDict): BBox | null {
  const aRaw = dict.get(PDFName.of('A'));
  const a = aRaw instanceof PDFRef ? doc.context.lookup(aRaw) : aRaw;
  if (!(a instanceof PDFDict)) return null;
  const bboxRaw = a.get(PDFName.of('BBox'));
  const bbox = bboxRaw instanceof PDFRef ? doc.context.lookup(bboxRaw) : bboxRaw;
  if (!(bbox instanceof PDFArray) || bbox.asArray().length !== 4) return null;
  const nums = bbox.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN));
  if (nums.some((n) => Number.isNaN(n))) return null;
  const [xLeft, yBottom, xRight, yTop] = nums;
  if (xRight <= xLeft || yTop <= yBottom) return null;
  return { xLeft, yBottom, xRight, yTop };
}

/**
 * Finds the TR/TD of the simple one-row-one-cell shape the bug actually
 * produces, and the page/MCIDs its content lives at. Returns null for
 * anything structurally different (more than one row, more than one cell,
 * no page, no content) -- this is a decline, not a guess.
 */
export function resolveTableRetagTarget(doc: PDFDocument, tableRef: PDFRef): TableRetagTarget | null {
  const tableDict = doc.context.lookup(tableRef);
  if (!(tableDict instanceof PDFDict) || tagOf(tableDict) !== 'Table') return null;

  const trRef = singleChildRef(doc, tableDict);
  if (!trRef) return null;
  const trDict = doc.context.lookup(trRef);
  if (!(trDict instanceof PDFDict) || tagOf(trDict) !== 'TR') return null;

  const tdRef = singleChildRef(doc, trDict);
  if (!tdRef) return null;
  const tdDict = doc.context.lookup(tdRef);
  if (!(tdDict instanceof PDFDict) || tagOf(tdDict) !== 'TD') return null;

  const pgRaw = tdDict.get(PDFName.of('Pg'));
  const pgRef = pgRaw instanceof PDFRef ? pgRaw : null;
  if (!pgRef) return null;
  const pages = doc.getPages();
  const pageIndex = pages.findIndex((p) => p.ref.objectNumber === pgRef.objectNumber);
  if (pageIndex === -1) return null;

  const mcids = collectMcids(doc, tdDict);
  if (mcids.length === 0) return null;

  return { tableRef, tableDict, trRef, tdRef, tdDict, mcids, pageNumber: pageIndex + 1 };
}

const NUM = String.raw`[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?`;
const PAINT_LOOKAHEAD = 120;

function isPaintedShortly(content: string, afterIdx: number): boolean {
  const window = content.slice(afterIdx, afterIdx + PAINT_LOOKAHEAD);
  return /(^|\s)(f\*|f|S|s|B\*|B|b\*|b)(\s|$)/.test(window);
}

/**
 * True when the page's content stream draws a horizontal rule (a wide,
 * thin filled/stroked rectangle, or a long near-horizontal stroked line)
 * whose x-range overlaps the bbox and whose y sits inside it. Scans the
 * WHOLE page, not just the table's own MCIDs -- decorative rules are
 * usually unmarked vector content, not wrapped in the cell's marked
 * content. See this module's own doc comment for what shapes are (and are
 * not) recognized.
 */
export function hasFullWidthRuleInBBox(pageContent: string, bbox: BBox): boolean {
  const bboxWidth = bbox.xRight - bbox.xLeft;
  const bboxHeight = bbox.yTop - bbox.yBottom;

  const reRe = new RegExp(String.raw`(${NUM})\s+(${NUM})\s+(${NUM})\s+(${NUM})\s+re\b`, 'g');
  let m: RegExpExecArray | null;
  while ((m = reRe.exec(pageContent)) !== null) {
    const x = parseFloat(m[1]);
    const y = parseFloat(m[2]);
    const w = parseFloat(m[3]);
    const h = parseFloat(m[4]);
    if (!isPaintedShortly(pageContent, m.index + m[0].length)) continue;
    const absW = Math.abs(w);
    const absH = Math.abs(h);
    const rectXLeft = Math.min(x, x + w);
    const rectXRight = Math.max(x, x + w);
    const rectYBottom = Math.min(y, y + h);
    const rectYTop = Math.max(y, y + h);
    const overlapsX = rectXLeft < bbox.xRight && rectXRight > bbox.xLeft;
    const overlapsY = rectYBottom < bbox.yTop && rectYTop > bbox.yBottom;
    if (!overlapsX || !overlapsY) continue;
    const wideEnough = absW >= 0.85 * bboxWidth;
    const thinEnough = absH <= Math.max(6, 0.08 * bboxHeight);
    if (wideEnough && thinEnough) return true;
  }

  const lineRe = new RegExp(String.raw`(${NUM})\s+(${NUM})\s+m\s+(${NUM})\s+(${NUM})\s+l\b`, 'g');
  while ((m = lineRe.exec(pageContent)) !== null) {
    const x1 = parseFloat(m[1]);
    const y1 = parseFloat(m[2]);
    const x2 = parseFloat(m[3]);
    const y2 = parseFloat(m[4]);
    if (!/(^|\s)(S|s)(\s|$)/.test(pageContent.slice(m.index + m[0].length, m.index + m[0].length + PAINT_LOOKAHEAD))) continue;
    const dy = Math.abs(y2 - y1);
    if (dy > Math.max(2, 0.02 * bboxHeight)) continue;
    const dx = Math.abs(x2 - x1);
    const lineXLeft = Math.min(x1, x2);
    const lineXRight = Math.max(x1, x2);
    const lineY = (y1 + y2) / 2;
    const overlapsX = lineXLeft < bbox.xRight && lineXRight > bbox.xLeft;
    const withinY = lineY >= bbox.yBottom - 2 && lineY <= bbox.yTop + 2;
    if (overlapsX && withinY && dx >= 0.85 * bboxWidth) return true;
  }

  return false;
}

function collapseEscapes(s: string): string {
  return s.replace(/\\([nr])|\\(.)/g, (_match, nr, other) => (nr ? ' ' : (other as string)));
}

function textFromTJArray(inner: string): string {
  let out = '';
  const re = /\(((?:[^()\\]|\\.)*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner)) !== null) out += collapseEscapes(m[1]);
  return out;
}

type LineEvent =
  | { pos: number; kind: 'tm'; x: number }
  | { pos: number; kind: 'td'; dx: number }
  | { pos: number; kind: 'newline' }
  | { pos: number; kind: 'text'; text: string };

/**
 * Approximates each visual line's starting x (not a full text-matrix
 * simulation -- `e` of the most recent Tm, plus the cumulative tx of every
 * Td/TD since, resetting at the next Tm) and its own shown text, in
 * document order. Good enough to tell "one recurring left margin" from
 * "two recurring x-clusters" and to read each line's own leading
 * characters for a list-marker check -- not a general content-stream
 * layout engine.
 */
function tokenizeLineEvents(body: string): LineEvent[] {
  const events: LineEvent[] = [];
  let m: RegExpExecArray | null;

  const tmRe = new RegExp(String.raw`(${NUM})\s+(${NUM})\s+(${NUM})\s+(${NUM})\s+(${NUM})\s+(${NUM})\s+Tm\b`, 'g');
  while ((m = tmRe.exec(body)) !== null) events.push({ pos: m.index, kind: 'tm', x: parseFloat(m[5]) });

  const tdRe = new RegExp(String.raw`(${NUM})\s+(${NUM})\s+T[dD]\b`, 'g');
  while ((m = tdRe.exec(body)) !== null) events.push({ pos: m.index, kind: 'td', dx: parseFloat(m[1]) });

  const tstarRe = /T\*/g;
  while ((m = tstarRe.exec(body)) !== null) events.push({ pos: m.index, kind: 'newline' });

  const showRe = /\(((?:[^()\\]|\\.)*)\)\s*Tj|\(((?:[^()\\]|\\.)*)\)\s*'|\[((?:[^[\]\\]|\\.)*)\]\s*TJ/g;
  while ((m = showRe.exec(body)) !== null) {
    if (m[2] !== undefined) events.push({ pos: m.index, kind: 'newline' }); // ' moves to next line, then shows text
    const text = m[1] !== undefined ? collapseEscapes(m[1]) : m[2] !== undefined ? collapseEscapes(m[2]) : textFromTJArray(m[3] ?? '');
    events.push({ pos: m.index, kind: 'text', text });
  }

  events.sort((a, b) => a.pos - b.pos);
  return events;
}

function linesFromEvents(events: LineEvent[]): TextLine[] {
  const lines: TextLine[] = [];
  let curX = 0;
  let curText = '';
  let sawTextOnLine = false;

  const flush = () => {
    if (sawTextOnLine) lines.push({ x: curX, text: curText.trim() });
    curText = '';
    sawTextOnLine = false;
  };

  for (const e of events) {
    if (e.kind === 'tm') {
      flush();
      curX = e.x;
    } else if (e.kind === 'td') {
      flush();
      curX += e.dx;
    } else if (e.kind === 'newline') {
      flush();
    } else {
      curText += `${e.text} `;
      sawTextOnLine = true;
    }
  }
  flush();
  return lines;
}

function extractLines(pageContent: string, mcids: number[]): TextLine[] {
  const lines: TextLine[] = [];
  for (const mcid of mcids) {
    const span = findMcidContentSpan(pageContent, mcid);
    if (!span) continue;
    lines.push(...linesFromEvents(tokenizeLineEvents(pageContent.slice(span.start, span.end))));
  }
  return lines;
}

/** Number of distinct, repeating (>=2 lines) x-position clusters among the lines. */
function countRepeatingColumns(lines: TextLine[], bboxWidth: number): number {
  if (lines.length === 0) return 0;
  const tol = Math.max(8, 0.03 * bboxWidth);
  const clusters: Array<{ center: number; count: number }> = [];
  for (const { x } of [...lines].sort((a, b) => a.x - b.x)) {
    const existing = clusters.find((c) => Math.abs(c.center - x) <= tol);
    if (existing) {
      existing.center = (existing.center * existing.count + x) / (existing.count + 1);
      existing.count++;
    } else {
      clusters.push({ center: x, count: 1 });
    }
  }
  return clusters.filter((c) => c.count >= 2).length;
}

const LIST_MARKER_RE = /^\s*(?:[•\-*‣◦]|\d+[.)]|[a-zA-Z][.)])\s+/;

function fractionWithListMarkers(lines: TextLine[]): number {
  if (lines.length === 0) return 0;
  return lines.filter((l) => LIST_MARKER_RE.test(l.text)).length / lines.length;
}

const MARKER_ONLY_RE = /^(?:[•\-*‣◦]|\d+[.)]|[a-zA-Z][.)])$/;

/**
 * A list whose markers are isolated in their own MCID -- the marker IS the
 * entire MCID's text, so no trailing whitespace is needed to recognize it
 * (unlike LIST_MARKER_RE, which matches within a merged line of text).
 * Returns the item partition when the pattern is unambiguous: the first
 * non-empty MCID is itself a marker, every marker has at least one body
 * MCID before the next marker (or before the end), and there are at least
 * two markers. Returns 'ambiguous' the moment a marker is found but the
 * pattern doesn't hold cleanly -- e.g. content before the first marker, or
 * a marker immediately followed by another marker with no body in between
 * -- so the caller can decline rather than fall through to a prose/list-
 * fraction guess; list-like content must never silently become prose.
 * Returns null when there aren't at least two isolated markers at all (not
 * this path -- let the line-based checks below decide).
 */
function detectMcidIsolatedListItems(pageContent: string, mcids: number[]): McidListItem[] | 'ambiguous' | null {
  const entries = mcids
    .map((mcid) => ({ mcid, text: extractMcidText(pageContent, mcid).trim() }))
    .filter((e) => e.text.length > 0);

  const markerPositions = entries.map((e, i) => (MARKER_ONLY_RE.test(e.text) ? i : -1)).filter((i) => i !== -1);
  if (markerPositions.length < 2) return null;

  if (markerPositions[0] !== 0) return 'ambiguous'; // body content before the first marker

  for (let i = 0; i < markerPositions.length; i++) {
    const start = markerPositions[i];
    const end = i + 1 < markerPositions.length ? markerPositions[i + 1] : entries.length;
    if (end - start < 2) return 'ambiguous'; // a marker with no body before the next marker (or the end)
  }

  return markerPositions.map((start, i) => {
    const end = i + 1 < markerPositions.length ? markerPositions[i + 1] : entries.length;
    return {
      markerMcid: entries[start].mcid,
      bodyMcids: entries.slice(start + 1, end).map((e) => e.mcid),
    };
  });
}

function looksLikeSentenceProse(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 40) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 8) return false;
  if (!/[a-z]/.test(trimmed)) return false; // all-caps reads as a label/heading, not prose
  const sentenceEnders = (trimmed.match(/[.!?](?=\s|$)/g) ?? []).length;
  return sentenceEnders >= 1;
}

/**
 * The detection half of the fix: given a target already resolved by
 * resolveTableRetagTarget, decides P, L, or decline (null). See this
 * module's own doc comment for the conservative philosophy.
 */
export function detectTableRetagPlan(doc: PDFDocument, target: TableRetagTarget): TableRetagPlan | null {
  const pageContent = decodePageContent(doc, target.pageNumber);
  if (!pageContent) return null;

  const bbox = readLayoutBBox(doc, target.tableDict);
  if (!bbox) return null;

  const hasRule = hasFullWidthRuleInBBox(pageContent, bbox);
  if (hasRule) return null;

  // Checked before the line-based column heuristic below: splitting a
  // marker into its own MCID away from its body necessarily gives them
  // different per-MCID starting x (each MCID's content span is tokenized
  // independently by extractLines), which that heuristic would otherwise
  // misread as a second recurring column. The marker/body MCID boundary
  // is itself a stronger, more direct signal, so it doesn't need to pass
  // the same gate.
  const mcidItems = detectMcidIsolatedListItems(pageContent, target.mcids);
  if (mcidItems === 'ambiguous') return null; // markers present but structure unclear -- decline, never fall through to prose
  if (mcidItems) {
    return {
      kind: 'L',
      reason: `${mcidItems.length} list item(s), each marker isolated in its own MCID, no full-width rule`,
      items: mcidItems,
    };
  }

  const lines = extractLines(pageContent, target.mcids);
  if (lines.length === 0) return null;

  const columns = countRepeatingColumns(lines, bbox.xRight - bbox.xLeft);
  if (columns > 1) return null; // e.g. the two-column glossary case -- decline

  const listFraction = fractionWithListMarkers(lines);
  if (lines.length >= 2 && listFraction >= 0.7) {
    return { kind: 'L', reason: `${lines.length} lines, ${Math.round(listFraction * 100)}% with a clear list marker, one text column, no full-width rule` };
  }

  const fullText = target.mcids.map((mcid) => extractMcidText(pageContent, mcid)).join(' ');
  if (looksLikeSentenceProse(fullText)) {
    return { kind: 'P', reason: 'one text column, no full-width rule, text reads as running prose' };
  }

  return null;
}
