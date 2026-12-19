/**
 * Column-aware text lines for one page, built from pdfjs
 * getTextContent({ includeMarkedContent: true }) output.
 *
 * - Text inside Artifact marked content is dropped, so running heads and
 *   folios are never link candidates.
 * - Items are grouped into rows by baseline, and a row is split where the
 *   horizontal gap exceeds 3 x the font size (columns, table cells).
 * - A page counts as two-column when more than 10 lines sit wholly left of
 *   the midline and more than 10 wholly right of it; lines are then read
 *   column by column, top to bottom.
 *
 * Each line keeps the pdfjs items it was built from (with their offsets in
 * the line text and their enclosing MCID), so a character range of a line
 * can be turned back into page geometry (rangeRect) and into the stream
 * position of the item it starts in (for occurrence ordering).
 */

export interface PdfjsTextItemLike {
  str: string;
  transform: number[];
  width?: number;
}

export interface PdfjsMarkedContentLike {
  type: 'beginMarkedContent' | 'beginMarkedContentProps' | 'endMarkedContent';
  tag?: string;
  id?: string;
}

export type PdfjsContentItem = PdfjsTextItemLike | PdfjsMarkedContentLike;

export interface LineSpan {
  /** Offset of this item's text in the line text. */
  start: number;
  end: number;
  x: number;
  width: number;
  /** MCID of the nearest enclosing marked content with one, else null. */
  mcid: number | null;
  /** Index of the item among the page's text items, in content-stream order. */
  streamIndex: number;
  fontSize: number;
  /** Baseline, PDF user space. */
  y: number;
  /** False when the item is drawn rotated, mirrored or skewed, so its glyphs
   *  are not where this upright line layout places them (see isLaidOutUpright). */
  laidOut: boolean;
}

export interface PageLine {
  index: number;
  text: string;
  spans: LineSpan[];
  x0: number;
  x1: number;
  /** Baseline, PDF user space (origin bottom-left). */
  y: number;
  fontSize: number;
  column: 0 | 1;
  /** On a two-column page, a line whose single pdfjs item runs across the
   *  midline gutter (so it could not be split): its text mixes columns. */
  crossesGutter: boolean;
}

export interface PageText {
  lines: PageLine[];
  /** Text items in content-stream order (Artifact text excluded), for occurrence counting. */
  streamItems: string[];
  /** Positions of text inside Artifact marked content (excluded from lines). */
  artifactItems: Array<{ x: number; y: number; width: number; fontSize: number }>;
}

const ROW_TOLERANCE = 0.4;
const COLUMN_GAP = 3;
const WORD_GAP = 0.2;
const MIN_COLUMN_LINES = 10;

function isTextItem(item: PdfjsContentItem): item is PdfjsTextItemLike {
  return typeof (item as PdfjsTextItemLike).str === 'string';
}

/** Largest distance, in font sizes, between where an item's glyphs are drawn and where the upright layout puts them. */
const LAYOUT_TOLERANCE = 0.25;

/**
 * True when a pdfjs text item's transform [a, b, c, d, x, y] draws it the
 * way this module lays it out: running right along the baseline from
 * (x, y), glyphs standing up. A rotated item (90 degrees: a = d = 0) runs
 * up or down the page, so a rectangle built from (x, y, width) lands on
 * other text. Compares the item's real end point and glyph top with the
 * upright ones; up to LAYOUT_TOLERANCE font sizes of difference is allowed
 * (a slight skew such as a synthetic oblique).
 */
export function isLaidOutUpright(transform: number[], width: number): boolean {
  const [a, b, c, d] = transform;
  const along = Math.hypot(a, b);
  const size = Math.hypot(c, d);
  if (!(along > 0) || !(size > 0)) return false;
  const endError = width * Math.hypot(a / along - 1, b / along);
  const topError = size * Math.hypot(c / size, d / size - 1);
  return Math.max(endError, topError) <= LAYOUT_TOLERANCE * size;
}

/** pdfjs marks tagged content with ids like "p123R_mc45". */
export function mcidFromMarkedContentId(id: string | undefined): number | null {
  const m = id ? /_mc(\d+)$/.exec(id) : null;
  return m ? Number(m[1]) : null;
}

export function buildPageText(items: PdfjsContentItem[], pageWidth: number): PageText {
  interface Raw { str: string; x: number; y: number; width: number; fs: number; mcid: number | null; streamIndex: number; laidOut: boolean }
  const raws: Raw[] = [];
  const streamItems: string[] = [];
  const artifactItems: PageText['artifactItems'] = [];
  const stack: Array<{ tag: string; mcid: number | null }> = [];
  for (const item of items) {
    if (!isTextItem(item)) {
      if (item.type === 'endMarkedContent') stack.pop();
      else stack.push({ tag: item.tag ?? '', mcid: mcidFromMarkedContentId(item.id) });
      continue;
    }
    if (!item.str) continue;
    if (stack.some((s) => s.tag === 'Artifact')) {
      artifactItems.push({ x: item.transform[4], y: item.transform[5], width: item.width ?? 0, fontSize: Math.abs(item.transform[0]) || 10 });
      continue;
    }
    let mcid: number | null = null;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].mcid !== null) { mcid = stack[i].mcid; break; }
    const t = item.transform;
    raws.push({
      str: item.str,
      x: t[4],
      y: t[5],
      width: item.width ?? 0,
      fs: Math.abs(t[0]) || Math.abs(t[3]) || 10,
      mcid,
      streamIndex: streamItems.length,
      laidOut: isLaidOutUpright(t, item.width ?? 0),
    });
    streamItems.push(item.str);
  }

  const rows: Array<{ y: number; fs: number; parts: Raw[] }> = [];
  for (const r of raws) {
    let row = rows.find((w) => Math.abs(w.y - r.y) < w.fs * ROW_TOLERANCE);
    if (!row) { row = { y: r.y, fs: r.fs, parts: [] }; rows.push(row); }
    row.parts.push(r);
  }

  const lines: PageLine[] = [];
  for (const row of rows) {
    row.parts.sort((a, b) => a.x - b.x);
    let cur: PageLine | null = null;
    for (const p of row.parts) {
      if (!cur || p.x - cur.x1 > row.fs * COLUMN_GAP) {
        cur = { index: 0, text: '', spans: [], x0: p.x, x1: p.x, y: row.y, fontSize: row.fs, column: 0, crossesGutter: false };
        lines.push(cur);
      } else if (p.x - cur.x1 > row.fs * WORD_GAP && !cur.text.endsWith(' ') && !p.str.startsWith(' ')) {
        cur.text += ' ';
      }
      const start = cur.text.length;
      cur.text += p.str;
      cur.spans.push({ start, end: cur.text.length, x: p.x, width: p.width, mcid: p.mcid, streamIndex: p.streamIndex, fontSize: p.fs, y: p.y, laidOut: p.laidOut });
      cur.x1 = Math.max(cur.x1, p.x + p.width);
    }
  }

  const mid = pageWidth / 2;
  // Two columns: enough lines on each side of the midline, or -- when the
  // gutter is narrower than COLUMN_GAP, so each row's two halves were
  // merged above -- enough rows with a gap of at least a font size over
  // the midline, and most of the rows crossing it.
  const crossing = lines.filter((l) => l.x0 < mid - 5 && l.x1 > mid + 5);
  const gapped = crossing.filter((l) => hasMidlineGap(l, mid, NARROW_GUTTER_GAP));
  const twoColumn =
    (lines.filter((l) => l.x1 < mid - 5).length > MIN_COLUMN_LINES &&
      lines.filter((l) => l.x0 > mid + 5).length > MIN_COLUMN_LINES) ||
    (gapped.length > MIN_COLUMN_LINES && gapped.length * 2 > crossing.length);
  if (twoColumn) {
    const split = lines.flatMap((l) => splitAtGutter(l, mid));
    lines.length = 0;
    lines.push(...split);
  }
  for (const l of lines) l.column = twoColumn && l.x0 > mid ? 1 : 0;
  lines.sort((a, b) => a.column - b.column || b.y - a.y);
  lines.forEach((l, i) => { l.index = i; });
  return { lines, streamItems, artifactItems };
}

/** Gap, in font sizes, that counts as a column gutter when it straddles the midline. */
const GUTTER_GAP = 0.5;
/** Gap, in font sizes, over the midline that marks a row as two narrow-gutter columns. */
const NARROW_GUTTER_GAP = 1;

function hasMidlineGap(line: PageLine, mid: number, gapFs: number): boolean {
  for (let k = 1; k < line.spans.length; k++) {
    const prevEnd = line.spans[k - 1].x + line.spans[k - 1].width;
    const next = line.spans[k].x;
    if (prevEnd <= mid + 2 && next >= mid - 2 && next - prevEnd >= gapFs * line.fontSize) return true;
  }
  return false;
}

/**
 * Two-column pages whose gutter is narrower than COLUMN_GAP produce rows
 * that run from the left column into the right one. Split such a line
 * between the last item ending left of the midline and the next item
 * starting right of it, when the gap there is at least GUTTER_GAP font
 * sizes. A single item spanning the midline cannot be split; the line is
 * flagged crossesGutter instead.
 */
function splitAtGutter(line: PageLine, mid: number): PageLine[] {
  if (line.x0 >= mid || line.x1 <= mid) return [line];
  for (let k = 1; k < line.spans.length; k++) {
    const prev = line.spans[k - 1];
    const next = line.spans[k];
    const prevEnd = prev.x + prev.width;
    if (prevEnd <= mid + 2 && next.x >= mid - 2 && next.x - prevEnd >= GUTTER_GAP * line.fontSize) {
      const cut = next.start;
      const left: PageLine = {
        ...line,
        text: line.text.slice(0, prev.end),
        spans: line.spans.slice(0, k),
        x1: Math.max(...line.spans.slice(0, k).map((s) => s.x + s.width)),
      };
      const right: PageLine = {
        ...line,
        text: line.text.slice(cut),
        spans: line.spans.slice(k).map((s) => ({ ...s, start: s.start - cut, end: s.end - cut })),
        x0: next.x,
      };
      return [left, ...splitAtGutter(right, mid)];
    }
  }
  const spansMid = line.spans.some((s) => s.x < mid - 2 && s.x + s.width > mid + 2);
  return [{ ...line, crossesGutter: spansMid }];
}

/**
 * Approximate rectangle, PDF user space [x0, y0, x1, y1], of the characters
 * [start, end) of a line. Character positions inside an item are
 * interpolated by character count, which is exact for monospace text and
 * within a character for proportional text.
 *
 * The height comes from the items the range covers (their own baseline and
 * font size), not from the row: a row can take in a larger heading from
 * the other column, whose size would stretch the rectangle over the line
 * above.
 */
export function rangeRect(line: PageLine, start: number, end: number): [number, number, number, number] {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const s of line.spans) {
    const a = Math.max(start, s.start);
    const b = Math.min(end, s.end);
    if (a >= b) continue;
    const len = s.end - s.start || 1;
    x0 = Math.min(x0, s.x + (s.width * (a - s.start)) / len);
    x1 = Math.max(x1, s.x + (s.width * (b - s.start)) / len);
    y0 = Math.min(y0, s.y - 0.25 * s.fontSize);
    y1 = Math.max(y1, s.y + 0.85 * s.fontSize);
  }
  if (!Number.isFinite(x0)) {
    const fs = line.fontSize;
    return [line.x0, line.y - 0.25 * fs, line.x1, line.y + 0.85 * fs];
  }
  return [x0, y0, x1, y1];
}

/** True when every item the characters [start, end) of a line touch is drawn upright (see isLaidOutUpright). */
export function rangeLaidOut(line: PageLine, start: number, end: number): boolean {
  return line.spans.every((s) => Math.max(start, s.start) >= Math.min(end, s.end) || s.laidOut);
}

/** The span a character offset of a line falls in, or null for an inserted space. */
export function spanAt(line: PageLine, offset: number): LineSpan | null {
  return line.spans.find((s) => offset >= s.start && offset < s.end) ?? null;
}

/**
 * Occurrence index of `text` at (line, start) among all its occurrences on
 * the page, in content-stream order, and the number of occurrences. A
 * fixer finds the same text in the content stream by this ordinal and
 * declines when the counts differ (the page changed, or the stream splits
 * the text differently from pdfjs).
 */
export function textOccurrence(page: PageText, line: PageLine, start: number, text: string): { ordinal: number; occurrences: number } {
  const all: Array<{ stream: number; within: number; mine: boolean }> = [];
  for (const l of page.lines) {
    let from = 0;
    for (;;) {
      const at = l.text.indexOf(text, from);
      if (at === -1) break;
      const span = spanAt(l, at);
      all.push({ stream: span ? span.streamIndex : -1, within: span ? at - span.start : 0, mine: l === line && at === start });
      from = at + 1;
    }
  }
  all.sort((a, b) => a.stream - b.stream || a.within - b.within);
  return { ordinal: Math.max(0, all.findIndex((o) => o.mine)), occurrences: all.length };
}
