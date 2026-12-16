/**
 * Cell grid for a one-cell /Table, derived from what the page draws inside the
 * table's own Layout /BBox (TABLE-STRUCT-NO-HEADERS).
 *
 * The struct tree builder tags a detected table zone as Table > TR > TD with
 * all of the zone's text in that one TD, so there is no header row to promote.
 * This plans the real grid from the page itself, and declines on anything
 * ambiguous (strict by design -- a wrong grid is worse than none):
 *
 *   rows    = horizontal rules spanning the full bbox width (>= 90%, from its left edge)
 *   header  = the first row, bold (>= 90% of its characters) or on a shaded fill
 *   columns = the header row's cells (text clustered by horizontal gap)
 *
 * and every body line must sit inside one column (none left of the first header cell), each ruled row must hold
 * one entry (no sub-rows without a rule between them), no partial-width rule
 * (two-level header or row span), no second header row, no group-label row,
 * and the table's text and the bbox's text must be exactly the same text.
 *
 * Pure: the page's geometry comes in already extracted (table-grid-geometry.ts).
 * All coordinates are PDF user space. Rotated tables are handled in a frame
 * where their text runs left to right (`rot`).
 */

export type Box = [number, number, number, number];

/** One text run as pdfjs reports it: origin (e, f), advance width w, along its own direction. */
export interface GridTextItem {
  e: number;
  f: number;
  w: number;
  /** sin of the text direction: 1 = runs up the page, -1 = runs down, 0 = horizontal. */
  b: number;
  size: number;
  rotated: boolean;
  bold: boolean;
  mcid: number | null;
  chars: number;
}

export interface PageGridGeometry {
  /** Thin stroked or filled paths (rules), as user-space boxes. */
  segs: Box[];
  /** Non-white filled rectangles, as user-space boxes. */
  fills: Box[];
  /**
   * Non-white filled rectangles wider than tall and thicker than a seg
   * (> 2.5 pt), at any height: candidates for a thick rule
   * (hasFullWidthRuleInBbox). Optional so hand-built geometry can leave it out.
   */
  bands?: Box[];
  items: GridTextItem[];
}

export type GridRotation = 0 | 90 | -90;

/** A planned grid, in the table's frame (see frameMaps). */
export interface TableGridPlan {
  mode: 'grid';
  rot: GridRotation;
  /** The table's MCIDs on its page, ascending. */
  mcids: number[];
  /** One [hi, lo) baseline range per row, top row first (frame y). */
  rows: Array<[number, number]>;
  /** Left edge of each column, left to right (frame x). Row 0 is the header. */
  columnStarts: number[];
  /** Per-MCID content fingerprint at audit time (mcidSpanFingerprints), so a stale plan is never applied. */
  spanFingerprints?: Array<string | null>;
}

export type TableGridData = TableGridPlan | { mode: 'decline'; reason: string };

/** Frame maps: P takes user space into the frame, Q takes it back. */
export function frameMaps(rot: GridRotation): { P: (x: number, y: number) => [number, number]; Q: (x: number, y: number) => [number, number] } {
  if (rot === 90) return { P: (x, y) => [y, -x], Q: (X, Y) => [-Y, X] };
  if (rot === -90) return { P: (x, y) => [-y, x], Q: (X, Y) => [Y, -X] };
  return { P: (x, y) => [x, y], Q: (x, y) => [x, y] };
}

function boxIn(P: (x: number, y: number) => [number, number], bx: Box): Box {
  const ps = [P(bx[0], bx[1]), P(bx[2], bx[3]), P(bx[0], bx[3]), P(bx[2], bx[1])];
  return [Math.min(...ps.map((q) => q[0])), Math.min(...ps.map((q) => q[1])), Math.max(...ps.map((q) => q[0])), Math.max(...ps.map((q) => q[1]))];
}

interface FrameItem extends GridTextItem { x0: number; x1: number; y: number; top: number }
/** A horizontal rule in the table's frame: its y and its x extent. */
export interface Rule { y: number; x0: number; x1: number }

/**
 * A rule is often drawn in pieces (one per column): merges pieces on the same
 * line (within 1 pt) that touch or nearly touch (within 4 pt) into one rule.
 * Pure: the input is not changed. Output is ordered by y, then x0.
 */
export function mergeCollinearRules(rules: readonly Rule[]): Rule[] {
  const pieces = [...rules].sort((p, q) => p.y - q.y || p.x0 - q.x0);
  let merged: Rule[] = [];
  for (const sg of pieces) {
    // A piece can bridge rules merged so far (one each side of it): join every
    // one it touches, and keep joining while the grown rule reaches another.
    // The y test is always against this piece's own y, not the merged rule's,
    // so a chain of pieces each slightly offset cannot drift the rule's y.
    const m: Rule = { ...sg };
    const touches = (r: Rule): boolean => Math.abs(r.y - sg.y) <= 1 && m.x0 <= r.x1 + 4 && m.x1 >= r.x0 - 4;
    for (let grew = true; grew;) {
      grew = false;
      const rest: Rule[] = [];
      for (const r of merged) {
        if (touches(r)) { m.y = Math.min(m.y, r.y); m.x0 = Math.min(m.x0, r.x0); m.x1 = Math.max(m.x1, r.x1); grew = true; } else rest.push(r);
      }
      merged = rest;
    }
    merged.push(m);
  }
  return merged.sort((p, q) => p.y - q.y || p.x0 - q.x0);
}

/**
 * True when a horizontal rule -- possibly drawn as several abutting pieces,
 * merged here via mergeCollinearRules -- covers at least 85% of bbox's
 * width, at a y inside bbox's own range (each piece clipped to the bbox's
 * x-range first, so a rule mostly outside the table does not count). Candidates are:
 *  - geom.segs no taller than 2.5 pt (thin stroked or filled rules; a
 *    vertical seg, a column divider, is always taller than that);
 *  - geom.bands no taller than max(6, 8% of the bbox height): a thick
 *    filled bar still reads as a rule, while a taller shaded band (a header
 *    row's background) does not.
 * Both come from extractPageGridGeometry, which tracks the real CTM (q/Q/cm,
 * including through Form XObjects), so a rule drawn in locally-translated
 * coordinates is seen here.
 */
export function hasFullWidthRuleInBbox(geom: PageGridGeometry, bbox: Box): boolean {
  const [bx0, by0, bx1, by1] = bbox;
  const bboxWidth = bx1 - bx0;
  const maxBandHeight = Math.max(6, 0.08 * (by1 - by0));
  const candidates: Rule[] = [];
  const consider = ([x0, y0, x1, y1]: Box, maxHeight: number): void => {
    if (y1 - y0 > maxHeight) return;
    const midY = (y0 + y1) / 2;
    if (midY < by0 - 2 || midY > by1 + 2) return;
    if (x1 <= bx0 || x0 >= bx1) return;
    // Only the part inside the table's width counts toward the 85% test.
    candidates.push({ y: midY, x0: Math.max(x0, bx0), x1: Math.min(x1, bx1) });
  };
  for (const s of geom.segs) consider(s, 2.5);
  for (const b of geom.bands ?? []) consider(b, maxBandHeight);
  const merged = mergeCollinearRules(candidates);
  return merged.some((r) => r.x1 - r.x0 >= 0.85 * bboxWidth);
}

const centerIn = (it: FrameItem, b: Box, tol = 2): boolean => {
  const cx = (it.x0 + it.x1) / 2;
  return cx >= b[0] - tol && cx <= b[2] + tol && it.y >= b[1] - tol && it.y <= b[3] + tol;
};

/** Column index for a frame x: the last column whose start is at or left of x (3 pt tolerance). */
export function columnOf(columnStarts: number[], x0: number): number {
  let k = 0;
  for (let i = 0; i < columnStarts.length; i++) if (x0 >= columnStarts[i] - 3) k = i;
  return k;
}

/** True when a run starting in its column ends past the next column's start (1 pt tolerance). */
export function crossesColumn(columnStarts: number[], x0: number, x1: number): boolean {
  const k = columnOf(columnStarts, x0);
  return k + 1 < columnStarts.length && x1 > columnStarts[k + 1] + 1;
}

/** Row index for a frame baseline y, or -1 when it falls in no row. */
export function rowOf(rows: Array<[number, number]>, y: number): number {
  return rows.findIndex(([hi, lo]) => y < hi && y >= lo);
}

/** The table's frame: the direction most of the text inside its bbox runs in. */
function frameOf(geom: PageGridGeometry, bbox: Box): { rot: GridRotation; items: FrameItem[]; rules: Rule[]; fills: Box[]; b: Box } {
  const inPage = geom.items.filter((it) => it.e >= bbox[0] - 4 && it.e <= bbox[2] + 4 && it.f >= bbox[1] - 4 && it.f <= bbox[3] + 4);
  const up = inPage.filter((i) => i.b > 0.9).length;
  const down = inPage.filter((i) => i.b < -0.9).length;
  const rot: GridRotation = up > inPage.length / 2 ? 90 : down > inPage.length / 2 ? -90 : 0;
  const { P } = frameMaps(rot);
  const items = geom.items.map((it): FrameItem => {
    const [X, Y] = P(it.e, it.f);
    return { ...it, x0: X, x1: X + it.w, y: Y, top: Y + it.size * 0.8 };
  });
  const pieces: Rule[] = [];
  for (const bx of geom.segs) {
    const fb = boxIn(P, bx);
    if (fb[3] - fb[1] <= 2.5 && fb[2] - fb[0] > 8) pieces.push({ y: (fb[1] + fb[3]) / 2, x0: fb[0], x1: fb[2] });
  }
  const rules = mergeCollinearRules(pieces);
  return { rot, items, rules, fills: geom.fills.map((f) => boxIn(P, f)), b: boxIn(P, bbox) };
}

const decline = (reason: string): TableGridData => ({ mode: 'decline', reason });

/**
 * Plans the grid for one table, or says why not. `mcids` are the table's own
 * MCIDs on its page; `bbox` is its Layout /BBox (user space).
 */
export function planTableGrid(geom: PageGridGeometry, bbox: Box | null, mcids: Set<number>): TableGridData {
  if (!bbox) return decline('no-bbox');
  const { rot, items: all, rules, fills, b } = frameOf(geom, bbox);
  const items = all.filter((it) => centerIn(it, b));
  if (items.length === 0) return decline('no-text-in-bbox');
  const offAxis = items.filter((i) => (rot === 0 ? i.rotated : Math.abs(Math.abs(i.b) - 1) > 0.01)).length;
  if (offAxis > items.length / 10) return decline('mixed-text-direction');
  // Ownership: the text inside the bbox is this table's, and this table's text is inside the bbox.
  if (items.some((i) => i.mcid === null || !mcids.has(i.mcid))) return decline('foreign-text-in-bbox');
  if (all.some((i) => i.mcid !== null && mcids.has(i.mcid) && !centerIn(i, b, 4))) return decline('table-text-outside-bbox');

  const bw = b[2] - b[0];
  const overlap = (s: Rule): number => Math.min(s.x1, b[2]) - Math.max(s.x0, b[0]);
  const inY = (s: Rule): boolean => s.y > b[1] - 3 && s.y < b[3] + 3;
  const fullWidth = (s: Rule): boolean => overlap(s) >= 0.9 * bw && s.x0 <= b[0] + 0.08 * bw;
  const ys = [...new Set(rules.filter((s) => inY(s) && fullWidth(s)).map((s) => Math.round(s.y)))].sort((p, q) => q - p);
  const partials = rules.filter((s) => inY(s) && !fullWidth(s) && overlap(s) >= 0.12 * bw);
  const cuts: number[] = [];
  for (const y of ys) if (!cuts.length || cuts[cuts.length - 1] - y > 3) cuts.push(y);
  const edges = [b[3] + 3, ...cuts, b[1] - 3];
  const bands: Array<{ hi: number; lo: number; its: FrameItem[] }> = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const hi = edges[i];
    const lo = edges[i + 1];
    const its = items.filter((it) => it.y < hi && it.y >= lo);
    if (its.length) bands.push({ hi, lo, its });
  }
  // A glyph box straddling a rule means the rule does not separate rows.
  if (items.some((it) => cuts.some((y) => it.y < y - 0.5 && it.top > y + 0.5))) return decline('text-straddles-rule');
  if (bands.length < 2) return decline(cuts.length === 0 ? 'unruled' : 'fewer-than-2-ruled-rows');

  const head = bands[0];
  const headTextLo = Math.min(...head.its.map((i) => i.y));
  if (partials.some((s) => s.y > headTextLo + 1 && s.y < head.hi)) return decline('multi-level-header');
  if (partials.some((s) => s.y < (cuts[0] ?? head.lo) - 2 && s.y > b[1] + 2)) return decline('row-span-rule');

  // The header band must be one block of lines: a gap of more than two lines inside it means a title
  // or caption sits above the header row with no rule between them.
  const headLines = [...new Set(head.its.map((i) => Math.round(i.y)))].sort((p, q) => q - p);
  const headSize = Math.max(...head.its.map((i) => i.size));
  if (headLines.some((y, i) => i > 0 && headLines[i - 1] - y > 2 * headSize)) return decline('header-band-gap');

  const chars = head.its.reduce((s, i) => s + i.chars, 0);
  const boldShare = chars > 0 ? head.its.reduce((s, i) => s + (i.bold ? i.chars : 0), 0) / chars : 0;
  const headTop = Math.max(...head.its.map((i) => i.top));
  const shaded = fills.some((f) => f[0] <= b[0] + 0.1 * bw && f[2] >= b[2] - 0.1 * bw && f[1] <= head.lo + 2 && f[3] >= headTop - 2);

  // Header cells: header text clustered by horizontal gap.
  const cells: Array<{ x0: number; x1: number }> = [];
  for (const it of [...head.its].sort((p, q) => p.x0 - q.x0)) {
    const c = cells[cells.length - 1];
    if (c && it.x0 <= c.x1 + Math.max(4, it.size * 0.6)) c.x1 = Math.max(c.x1, it.x1);
    else cells.push({ x0: it.x0, x1: it.x1 });
  }
  if (cells.length < 2) return decline('header-single-cell');
  const starts = cells.map((c) => c.x0);
  const col = (it: FrameItem): number => columnOf(starts, it.x0);
  const body = bands.slice(1);

  // Body text left of the first header cell: a row-label column with an empty header cell, which the
  // header row cannot place.
  if (body.some((band) => band.its.some((it) => it.x0 < starts[0] - 3))) return decline('column-without-header');
  if (body.some((band) => band.its.some((it) => crossesColumn(starts, it.x0, it.x1)))) return decline('text-crosses-column');
  if (body.some((band) => band.its.every((i) => col(i) === 0 && i.bold))) return decline('group-label-row');
  // Each ruled body row holds ONE entry: column 0 starts once (continuation lines hang-indent).
  for (const band of body) {
    const c0 = band.its.filter((i) => col(i) === 0);
    if (!c0.length) continue;
    const left = Math.min(...c0.map((i) => i.x0));
    const lines = new Map<number, number>();
    for (const i of c0) {
      const k = Math.round(i.y / 2);
      const cur = lines.get(k);
      if (cur === undefined || i.x0 < cur) lines.set(k, i.x0);
    }
    if ([...lines.values()].filter((x) => x <= left + 2).length > 1) return decline('several-entries-per-ruled-row');
  }
  // Sub-rows with no rule between them: two or more columns start a new entry on the same
  // baseline below the row's first line.
  for (const band of body) {
    const firstY = Math.max(...band.its.map((i) => i.y));
    const startsAt = new Map<number, number>();
    for (let c = 0; c < starts.length; c++) {
      const its = band.its.filter((i) => col(i) === c);
      if (!its.length) continue;
      const left = Math.min(...its.map((i) => i.x0));
      const lines = new Map<number, FrameItem>();
      for (const i of its) {
        const k = Math.round(i.y / 2);
        const cur = lines.get(k);
        if (!cur || i.x0 < cur.x0) lines.set(k, i);
      }
      for (const [k, i] of lines) if (i.x0 <= left + 2 && i.y < firstY - 1) startsAt.set(k, (startsAt.get(k) ?? 0) + 1);
    }
    if ([...startsAt.values()].filter((n) => n >= 2).length >= 2) return decline('unruled-sub-rows');
  }
  // A later all-bold multi-column row is a second header (the column set changes mid-table).
  if (body.some((band) => band.its.length >= 2 && band.its.every((i) => i.bold) && new Set(band.its.map(col)).size >= 2)) {
    return decline('second-header-row');
  }
  const multi = body.filter((band) => new Set(band.its.map(col)).size >= 2).length;
  if (multi < Math.ceil(body.length / 2)) return decline('body-mostly-one-column');
  if (boldShare < 0.9 && !shaded) return decline('header-not-bold-or-shaded');

  return {
    mode: 'grid',
    rot,
    mcids: [...mcids].sort((p, q) => p - q),
    rows: bands.map((band) => [band.hi, band.lo] as [number, number]),
    columnStarts: starts,
  };
}
