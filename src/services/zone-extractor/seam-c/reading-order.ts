import type { BBox, CanonicalZoneType } from '../types';

// Seam C — §3.1 Reading-order synthesis (the highest-risk core).
//
// A layout detector emits UNORDERED rectangles. A /StructTreeRoot needs an
// ordered /K sequence. The YOLO→Zone path leaves `readingOrder` null, so before
// any tree can be built we must synthesize a column-aware, top-to-bottom order
// over `bounds`.
//
// Coordinate convention (matches DetectedZone.bbox): PDF points, TOP-LEFT origin,
// {x, y, w, h}. So smaller `y` is higher on the page and comes first.
//
// Algorithm: recursive XY-cut (the standard for reading order).
//   1. Group zones by page; pages ascend.
//   2. Within a page, recursively cut the region: prefer a full-height VERTICAL
//      whitespace gap (→ columns; read the left region fully before the right);
//      else a full-width HORIZONTAL gap (→ rows; top before bottom); else the
//      region is atomic and is ordered top-to-bottom, then left-to-right.
//   3. A gap counts only if it exceeds max(minGapAbs, minGapFrac × extent), so
//      line/paragraph spacing doesn't trigger a cut. A full-width element (title,
//      wide table) blocks vertical gaps, forcing a horizontal cut around it.
//   4. readingOrder is assigned globally, page-major.
//
// Vertical cuts take priority so multi-column pages read column-major, while
// full-width spanners stay in place. Assumes axis-aligned content (no rotation).
//
// Text gutters (when the caller passes the page's glyph boxes): zone boxes are
// the detector's, padded by an amount it does not report, so a narrow gutter
// (12 pt between columns) can vanish between two padded column zones and the
// page falls to the atomic top-then-left sort, which alternates between the
// columns. When a region has no zone gap wide enough for a vertical cut, it
// is searched for a gutter in the TEXT: a vertical band no glyphs cross over
// most of the region's text height (see findTextGutter). Zones are assigned to a side by their own
// text, not their box edges, and a zone whose text crosses the gutter (a
// title, a wide figure or paragraph) is a spanner: the columns above it are
// read, then it, then the columns below. Without glyph boxes the cut is the
// zone-gap one alone, as before.

export interface OrderableZone {
  pageNumber: number;
  /** PDF points, top-left origin. */
  bbox: BBox;
  zoneType: CanonicalZoneType;
}

export interface OrderedZone<T extends OrderableZone> {
  zone: T;
  /** Global 0-based reading index, page-major. */
  readingOrder: number;
}

export interface OrderConfig {
  /** a whitespace gap is a cut only if wider than this many points. */
  minGapAbs: number;
  /** …and wider than this fraction of the region's extent along that axis. */
  minGapFrac: number;
}

export const DEFAULT_ORDER_CONFIG: OrderConfig = {
  minGapAbs: 12,
  minGapFrac: 0.04,
};

/** One glyph run's box: PDF points, top-left origin, same frame as zone bboxes. */
export interface TextBox { x0: number; x1: number; y0: number; y1: number }

/** Upright glyph boxes per page number (1-based, as OrderableZone.pageNumber). */
export type PageTextBoxes = ReadonlyMap<number, readonly TextBox[]>;

/** Narrowest text gutter, points (also at least GUTTER_MIN_WIDTH_EM x the median glyph height). */
const GUTTER_MIN_WIDTH = 6;
const GUTTER_MIN_WIDTH_EM = 0.6;
/** Glyphs may cross the gutter over at most this fraction of the region's text height (titles, wide figures' captions). */
const GUTTER_MAX_CROSSING = 0.2;
/** Each side must hold text over at least this fraction of the region's text height... */
const GUTTER_MIN_SIDE_HEIGHT = 0.25;
/** ...and span at least this wide (points, or fraction of the region width): a bullet or line-number column is not a column. */
const GUTTER_MIN_SIDE_WIDTH = 36;
const GUTTER_MIN_SIDE_WIDTH_FRAC = 0.15;
/** A zone's text may touch the gutter by this much and still sit on one side. */
const GUTTER_EDGE_TOLERANCE = 1;
/** Fewest glyph boxes in a region for a text gutter to be looked for. */
const GUTTER_MIN_BOXES = 4;

const byTopThenLeft = (a: OrderableZone, b: OrderableZone): number =>
  a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x;

/**
 * Assign a column-aware, top-to-bottom reading order across all pages.
 * Returns the zones paired with a global page-major readingOrder index.
 */
export function synthesizeReadingOrder<T extends OrderableZone>(
  zones: T[],
  config: OrderConfig = DEFAULT_ORDER_CONFIG,
  pageText?: PageTextBoxes,
): OrderedZone<T>[] {
  const byPage = new Map<number, T[]>();
  for (const z of zones) {
    const list = byPage.get(z.pageNumber);
    if (list) list.push(z);
    else byPage.set(z.pageNumber, [z]);
  }

  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const result: OrderedZone<T>[] = [];
  let order = 0;
  for (const page of pages) {
    for (const zone of orderPage(byPage.get(page) as T[], config, pageText?.get(page) ?? [])) {
      result.push({ zone, readingOrder: order++ });
    }
  }
  return result;
}

function orderPage<T extends OrderableZone>(zones: T[], config: OrderConfig, text: readonly TextBox[]): T[] {
  return xyCut(zones, config, text);
}

/** Total length of the union of [a, b] intervals. */
function unionLength(intervals: Array<[number, number]>): number {
  const s = intervals.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  let total = 0;
  let curA = -Infinity;
  let curB = -Infinity;
  for (const [a, b] of s) {
    if (a > curB) { if (curB > curA) total += curB - curA; curA = a; curB = b; } else curB = Math.max(curB, b);
  }
  if (curB > curA) total += curB - curA;
  return total;
}

const heightOf = (boxes: readonly TextBox[]): number => unionLength(boxes.map((t) => [t.y0, t.y1]));

/** A vertical band free of text, [x0, x1] in the zones' frame. */
export interface Gutter { x0: number; x1: number }

/**
 * The widest vertical band inside the region of `zones` that works as a
 * column gutter in the text itself: at least GUTTER_MIN_WIDTH wide, crossed
 * by glyphs over at most GUTTER_MAX_CROSSING of the region's text height,
 * with text wholly on each side over at least GUTTER_MIN_SIDE_HEIGHT of it
 * and spanning at least GUTTER_MIN_SIDE_WIDTH. A single column with an
 * indented block has no such band (the unindented lines cross the indent,
 * and nothing lies wholly left of it); neither does a list's label column
 * (too narrow).
 */
function findTextGutter(zones: OrderableZone[], text: readonly TextBox[]): Gutter | null {
  if (text.length < GUTTER_MIN_BOXES || zones.length === 0) return null;
  return gutterInRegion(
    Math.min(...zones.map((z) => z.bbox.x)),
    Math.max(...zones.map((z) => z.bbox.x + z.bbox.w)),
    Math.min(...zones.map((z) => z.bbox.y)),
    Math.max(...zones.map((z) => z.bbox.y + z.bbox.h)),
    text,
  );
}

/**
 * A page's column gutters from its glyph boxes alone (no zones): the widest
 * text gutter over the whole page's text, then those within each side, left
 * to right. Same tests as reading order's (findTextGutter). Used where text
 * is grouped before any zone exists: unzoned lines on a page that draws its
 * columns line by line must not be joined across a gutter.
 */
export function findColumnGutters(text: readonly TextBox[]): Gutter[] {
  if (text.length < GUTTER_MIN_BOXES) return [];
  const g = gutterInRegion(
    Math.min(...text.map((t) => t.x0)), Math.max(...text.map((t) => t.x1)),
    Math.min(...text.map((t) => t.y0)), Math.max(...text.map((t) => t.y1)),
    text,
  );
  if (!g) return [];
  return [
    ...findColumnGutters(text.filter((t) => t.x1 <= g.x0 + GUTTER_EDGE_TOLERANCE)),
    g,
    ...findColumnGutters(text.filter((t) => t.x0 >= g.x1 - GUTTER_EDGE_TOLERANCE)),
  ];
}

function gutterInRegion(rx0: number, rx1: number, ry0: number, ry1: number, text: readonly TextBox[]): Gutter | null {
  const boxes = text.filter((t) => {
    const cx = (t.x0 + t.x1) / 2;
    const cy = (t.y0 + t.y1) / 2;
    return cx >= rx0 && cx <= rx1 && cy >= ry0 && cy <= ry1;
  });
  if (boxes.length < GUTTER_MIN_BOXES) return null;
  const totalH = heightOf(boxes);
  if (!(totalH > 0)) return null;
  const heights = boxes.map((t) => t.y1 - t.y0).sort((a, b) => a - b);
  const minWidth = Math.max(GUTTER_MIN_WIDTH, GUTTER_MIN_WIDTH_EM * heights[heights.length >> 1]);
  const textX0 = Math.min(...boxes.map((t) => t.x0));
  const textX1 = Math.max(...boxes.map((t) => t.x1));
  const minSideWidth = Math.max(GUTTER_MIN_SIDE_WIDTH, GUTTER_MIN_SIDE_WIDTH_FRAC * (textX1 - textX0));
  const crossing = (a: number, b: number): number => heightOf(boxes.filter((t) => t.x0 < b && t.x1 > a));
  const maxCross = GUTTER_MAX_CROSSING * totalH;

  // Runs of elementary x-intervals (between consecutive box edges) that few glyphs cross.
  const edges = [...new Set(boxes.flatMap((t) => [t.x0, t.x1]))].sort((a, b) => a - b);
  const runs: Gutter[] = [];
  let run: Gutter | null = null;
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i];
    const b = edges[i + 1];
    if (crossing(a, b) <= maxCross) {
      if (run && run.x1 === a) run.x1 = b; else { run = { x0: a, x1: b }; runs.push(run); }
    }
  }

  let best: Gutter | null = null;
  for (const g of runs) {
    if (g.x1 - g.x0 < minWidth || g.x0 <= textX0 || g.x1 >= textX1) continue;
    if (crossing(g.x0, g.x1) > maxCross) continue;
    const left = boxes.filter((t) => t.x1 <= g.x0 + GUTTER_EDGE_TOLERANCE);
    const right = boxes.filter((t) => t.x0 >= g.x1 - GUTTER_EDGE_TOLERANCE);
    if (heightOf(left) < GUTTER_MIN_SIDE_HEIGHT * totalH || heightOf(right) < GUTTER_MIN_SIDE_HEIGHT * totalH) continue;
    if (g.x0 - Math.min(...left.map((t) => t.x0)) < minSideWidth) continue;
    if (Math.max(...right.map((t) => t.x1)) - g.x1 < minSideWidth) continue;
    if (!best || g.x1 - g.x0 > best.x1 - best.x0) best = g;
  }
  return best;
}

/**
 * Which side of a text gutter a zone reads on: by its own text when it has
 * some (a padded zone box may reach into the gutter or past it), else by
 * its box. 'span' only when its text runs right across the gutter (starts
 * left of it and ends right of it) -- a column line that merely reaches into
 * the band stays in its column -- or, with no text, its box covers a quarter
 * of its width on each side.
 */
function sideOfGutter(zone: OrderableZone, g: Gutter, text: readonly TextBox[]): 'left' | 'right' | 'span' {
  const b = zone.bbox;
  const own = text.filter((t) => {
    const cx = (t.x0 + t.x1) / 2;
    const cy = (t.y0 + t.y1) / 2;
    return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
  });
  if (own.length > 0) {
    const start = Math.min(...own.map((t) => t.x0));
    const end = Math.max(...own.map((t) => t.x1));
    if (end <= g.x1 + GUTTER_EDGE_TOLERANCE) return 'left';
    if (start >= g.x0 - GUTTER_EDGE_TOLERANCE) return 'right';
    return 'span';
  }
  const leftPart = Math.max(0, Math.min(b.x + b.w, g.x0) - b.x);
  const rightPart = Math.max(0, b.x + b.w - Math.max(b.x, g.x1));
  if (leftPart >= 0.25 * b.w && rightPart >= 0.25 * b.w) return 'span';
  return b.x + b.w / 2 < (g.x0 + g.x1) / 2 ? 'left' : 'right';
}

/**
 * Column-major order around a text gutter. Spanners (zones crossing it)
 * split the page into bands: each band's left column, then its right
 * column, then the spanner below it. Null when one side has no zone.
 */
function cutAtTextGutter<T extends OrderableZone>(zones: T[], config: OrderConfig, text: readonly TextBox[], g: Gutter): T[] | null {
  const left: T[] = [];
  const right: T[] = [];
  const spanners: T[] = [];
  for (const z of zones) {
    const side = sideOfGutter(z, g, text);
    (side === 'left' ? left : side === 'right' ? right : spanners).push(z);
  }
  if (left.length === 0 || right.length === 0) return null;
  spanners.sort(byTopThenLeft);
  const midY = (z: OrderableZone): number => z.bbox.y + z.bbox.h / 2;
  const band = (z: OrderableZone): number => spanners.filter((s) => midY(s) < midY(z)).length;
  const out: T[] = [];
  for (let k = 0; k <= spanners.length; k++) {
    out.push(...xyCut(left.filter((z) => band(z) === k), config, text));
    out.push(...xyCut(right.filter((z) => band(z) === k), config, text));
    if (k < spanners.length) out.push(spanners[k]);
  }
  return out;
}

interface Gap { pos: number; size: number; }

/** Widest gap between the (projected) intervals; null if they fully overlap. */
function widestGap(intervals: Array<[number, number]>): Gap | null {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let maxEnd = sorted[0][1];
  let best = 0;
  let pos: number | null = null;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] > maxEnd) {
      const size = sorted[i][0] - maxEnd;
      if (size > best) { best = size; pos = maxEnd + size / 2; }
    }
    maxEnd = Math.max(maxEnd, sorted[i][1]);
  }
  return pos === null ? null : { pos, size: best };
}

/**
 * Recursive XY-cut. A vertical whitespace gap (columns) is cut first so reading is
 * column-major; a full-width element blocks vertical gaps and forces a horizontal
 * cut (rows) around it. With no significant gap the region is atomic.
 */
function xyCut<T extends OrderableZone>(zones: T[], config: OrderConfig, text: readonly TextBox[] = []): T[] {
  if (zones.length <= 1) return zones;

  const xs = zones.map((z) => [z.bbox.x, z.bbox.x + z.bbox.w] as [number, number]);
  const ys = zones.map((z) => [z.bbox.y, z.bbox.y + z.bbox.h] as [number, number]);
  const extentX = Math.max(...xs.map((i) => i[1])) - Math.min(...xs.map((i) => i[0]));
  const extentY = Math.max(...ys.map((i) => i[1])) - Math.min(...ys.map((i) => i[0]));

  const vGap = widestGap(xs);
  if (vGap && vGap.size >= Math.max(config.minGapAbs, config.minGapFrac * extentX)) {
    const left: T[] = [];
    const right: T[] = [];
    for (const z of zones) (z.bbox.x + z.bbox.w / 2 < vGap.pos ? left : right).push(z);
    if (left.length && right.length) return [...xyCut(left, config, text), ...xyCut(right, config, text)];
  }

  // No zone gap wide enough: look for the gutter in the text (padded zones,
  // a narrow gutter, or a full-width zone crossing it).
  const gutter = findTextGutter(zones, text);
  if (gutter) {
    const cut = cutAtTextGutter(zones, config, text, gutter);
    if (cut) return cut;
  }

  const hGap = widestGap(ys);
  if (hGap && hGap.size >= Math.max(config.minGapAbs, config.minGapFrac * extentY)) {
    const top: T[] = [];
    const bottom: T[] = [];
    for (const z of zones) (z.bbox.y + z.bbox.h / 2 < hGap.pos ? top : bottom).push(z);
    if (top.length && bottom.length) return [...xyCut(top, config, text), ...xyCut(bottom, config, text)];
  }

  // No usable cut → atomic region, ordered top-to-bottom then left-to-right.
  return [...zones].sort(byTopThenLeft);
}
