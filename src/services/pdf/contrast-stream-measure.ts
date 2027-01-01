/**
 * Contrast of text on solid vector fills, measured from the page's colours
 * rather than its pixels: the colour pdfjs paints each text run with
 * (textShowFillColors, exact for every colour space) against the solid,
 * opaque fill under it (solidBackgroundFromOperatorList, or the white page).
 * This is how PAC judges contrast, and it is not affected by anti-aliasing,
 * by runs of different colours inside one pdfjs text item, or by which item
 * of a line the pixel sampler happens to read.
 *
 * Only what can be judged exactly is measured: runs drawn in fill mode
 * (Tr 0) in known colours, over a background that is one known solid
 * colour. Anything else under the text (images, shadings, patterns,
 * transparency), anything painted over it, text drawn with transparency,
 * and clipped or stroked text give no measurement here and stay with the
 * pixel sampler. Transparency elsewhere on the page does not matter: each
 * run's background is read from what is painted under it before its own
 * text shows.
 */
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextRunMatch } from './contrast-content-stream';
import { findRunAnchors, findRunsInItemBoxes, textRenderModesInRange, textShowOpStarts, type RunAnchor } from './contrast-content-stream';
import { glyphCoreBox, solidBackgroundFromOperatorList, textShowFillColors, textShowOpIndices, type PageOperatorList } from './contrast-solid-background';
import { findMarkedBackplateBoxes } from './contrast-backplate-marker';

/**
 * A text item's position in PDF user space: left edge, baseline, advance
 * width, font size; and its text (pdfjs's `str`), which lets a run shared by
 * several items be split between them (see measureItemsByStream).
 */
export interface StreamItemBox { x: number; baselineY: number; width: number; height: number; text?: string }

/**
 * The worst-contrast run of one text item, by page colours. Colours as
 * #rrggbb. `complete` when the reading covers the whole item: every run
 * found in it was measured, and the first starts at the item's left edge
 * (an item can begin part-way through a run anchored further left, whose
 * text is then not among the runs found).
 */
export interface StreamContrast { ratio: number; text: string; background: string; complete: boolean }

type Rgb = [number, number, number];

/** How far (PDF units) the first run may start right of the item's left edge and still cover it. */
const LEFT_EDGE_TOLERANCE = 1;

const toHex = (c: Rgb): string =>
  '#' + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number): number => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatioOfRgb(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * For each item, the start offsets of the runs it draws from: the runs
 * anchored inside its box, plus the run its left edge falls in (the nearest
 * run anchored at or left of it on the same line). A line drawn as one run
 * with several shows (dark text, then an invisible word, then a full stop,
 * with no positioning op between them) is several pdfjs items but one run.
 * The page's run anchors (sorted by anchorY, then anchorX) are read once;
 * each item looks up its line's anchors by binary search.
 */
function runStartsPerItem(
  anchors: readonly RunAnchor[],
  items: ReadonlyArray<StreamItemBox>,
  inBox: ReadonlyArray<TextRunMatch[]>,
): Array<Set<number>> {
  return items.map((it, k) => {
    const starts = new Set(inBox[k].map((r) => r.start));
    // Same line test and left limit findRunsInItemBoxes would apply to a box
    // reaching from far left to just past the item's left edge.
    const yLo = it.baselineY - it.height / 2;
    const yHi = it.baselineY + it.height / 2;
    const xLimit = it.x + LEFT_EDGE_TOLERANCE;
    let lo = 0;
    let hi = anchors.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (anchors[mid].anchorY < yLo) lo = mid + 1;
      else hi = mid;
    }
    let containing: RunAnchor | null = null;
    for (let a = lo; a < anchors.length && anchors[a].anchorY <= yHi; a++) {
      const r = anchors[a];
      if (r.anchorX < xLimit && (!containing || r.anchorX > containing.anchorX)) containing = r;
    }
    if (containing) starts.add(containing.start);
    return starts;
  });
}

/**
 * The start offsets of the runs one item draws from (runStartsPerItem): the
 * runs anchored inside its box and the run its left edge falls in.
 */
export function runStartsForItem(content: string, item: StreamItemBox): Set<number> {
  return runStartsPerItem(findRunAnchors(content), [item], findRunsInItemBoxes(content, [item]))[0];
}

const noSpace = (t: string): string => t.replace(/\s+/g, '');

/** The text pdfjs shows at one show op of the operator list (its glyphs' unicode, in order). */
/**
 * How far a show op moves the pen, in glyph units (thousandths of an em):
 * glyph widths, minus TJ adjustments. Null if a glyph has no width.
 */
function showOpAdvance(ops: PageOperatorList, opIndex: number): number | null {
  const args = ops.argsArray[opIndex] as unknown[] | null;
  const glyphs = args?.[0];
  if (!Array.isArray(glyphs)) return null;
  let adv = 0;
  for (const g of glyphs) {
    if (typeof g === 'number') adv -= g;
    else if (g && typeof g === 'object') {
      const w = (g as { width?: unknown }).width;
      if (typeof w !== 'number' || !Number.isFinite(w)) return null;
      adv += w;
    }
  }
  return adv;
}

/**
 * True when the run's shows are drawn left to right: no show starts left of
 * the one before it (a backward TJ offset can draw later text over or left
 * of earlier text). Within a run there is no positioning op, so each show
 * starts where the previous one left the pen. A font change between shows
 * changes the scale, so it counts as not proven.
 */
function showsRunLeftToRight(ops: PageOperatorList, showOps: readonly number[], runShows: readonly number[]): boolean {
  if (runShows.length < 2) return true;
  const first = showOps[runShows[0]];
  const last = showOps[runShows[runShows.length - 1]];
  for (let i = first; i <= last; i++) {
    if (ops.fnArray[i] === pdfjsLib.OPS.setFont) return false;
  }
  for (let i = 0; i < runShows.length - 1; i++) {
    const adv = showOpAdvance(ops, showOps[runShows[i]]);
    if (adv === null || adv < 0) return false;
  }
  return true;
}

export function showOpText(ops: PageOperatorList, opIndex: number): string | null {
  const args = ops.argsArray[opIndex] as unknown[] | null;
  const glyphs = args?.[0];
  if (!Array.isArray(glyphs)) return null;
  let out = '';
  for (const g of glyphs) {
    if (g && typeof g === 'object') {
      const u = (g as { unicode?: unknown }).unicode;
      if (typeof u !== 'string') return null;
      out += u;
    }
  }
  return out;
}

/**
 * The shows of one run that belong to item `self`, when several items draw
 * from the run: the run's shows and the items (left to right) are laid end to
 * end by their text, whitespace left out, and an item owns the shows whose
 * text overlaps its own. Null when that cannot be done exactly: an item
 * without text, a show whose text pdfjs does not give, or texts that do not
 * add up to the same string. 'whole' when the texts add up but which item
 * owns which show is not proven (shows that go backward, or two items with
 * the same text): the item is then judged by the whole run, as before the
 * split, so an invisible word drawn under a later dark one stays flagged.
 */
function showsOfItem(
  ops: PageOperatorList,
  showOps: readonly number[],
  runShows: readonly number[],
  sharing: ReadonlyArray<StreamItemBox>,
  self: StreamItemBox,
): number[] | 'whole' | null {
  const showTexts: string[] = [];
  for (const sIdx of runShows) {
    const t = showOpText(ops, showOps[sIdx]);
    if (t === null) return null;
    showTexts.push(noSpace(t));
  }
  // Left to right. Two items at the same x (overprinted text) keep an
  // arbitrary order; the text check below then fails unless they match.
  const ordered = [...sharing].sort((a, b) => a.x - b.x);
  if (ordered.some((it) => typeof it.text !== 'string')) return null;
  const itemTexts = ordered.map((it) => noSpace(it.text!));
  if (showTexts.join('') !== itemTexts.join('')) return null;
  // Whitespace-only items own no show, so only items with text can clash.
  const withText = itemTexts.filter((t) => t.length > 0);
  if (new Set(withText).size !== withText.length) return 'whole';
  if (!showsRunLeftToRight(ops, showOps, runShows)) return 'whole';
  const k = ordered.indexOf(self);
  // An item of only whitespace owns no show (and is never measured anyway);
  // the other items of the run are still split by the texts above.
  if (k < 0 || itemTexts[k].length === 0) return null;
  const from = itemTexts.slice(0, k).join('').length;
  const to = from + itemTexts[k].length;
  const mine: number[] = [];
  let at = 0;
  runShows.forEach((sIdx, i) => {
    const len = showTexts[i].length;
    if (len > 0 && at < to && at + len > from) mine.push(sIdx);
    at += len;
  });
  return mine.length > 0 ? mine : null;
}

/**
 * Each run's own box: from its anchor to the next run's anchor (left to
 * right) or to the item's right edge. Same split the contrast writer uses
 * for an item drawn as several runs.
 */
function runBoxes(runs: TextRunMatch[], item: StreamItemBox): Array<{ x: number; width: number }> {
  const byX = runs.map((_, i) => i).sort((a, b) => runs[a].anchorX! - runs[b].anchorX!);
  const boxes = new Array<{ x: number; width: number }>(runs.length);
  byX.forEach((runIndex, k) => {
    const x = runs[runIndex].anchorX!;
    const end = k + 1 < byX.length ? runs[byX[k + 1]].anchorX! : item.x + item.width;
    boxes[runIndex] = { x, width: Math.max(end - x, 1) };
  });
  return boxes;
}

/**
 * For each item (null entries are skipped), the lowest contrast among its
 * runs that can be measured by page colours, or null when none can. `content`
 * is the page's own content stream and `ops` its pdfjs operator list; the two
 * must be of the same page version. Returns all nulls when the stream's text
 * shows and pdfjs's do not line up one for one. A backplate the contrast
 * writer drew for one run is not the background of the runs around it
 * (contrast-backplate-marker.ts).
 */
export function measureItemsByStream(
  content: string,
  ops: PageOperatorList,
  items: ReadonlyArray<StreamItemBox | null>,
): Array<StreamContrast | null> {
  const none = items.map(() => null);
  const shows = textShowOpStarts(content);
  const colors = textShowFillColors(ops);
  if (shows.length === 0 || colors.length !== shows.length) return none;
  const showOps = textShowOpIndices(ops);
  const plates = findMarkedBackplateBoxes(content);
  const modes = textRenderModesInRange(content, 0, content.length);
  if (modes.length !== shows.length) return none;

  const present = items.map((it, i) => ({ it, i })).filter((e): e is { it: StreamItemBox; i: number } => e.it !== null);
  const runsPerItem = findRunsInItemBoxes(content, present.map((e) => e.it));
  // The items that draw from each run. A run whose colour changes part-way
  // and that other items also draw from is split between them by text
  // (showsOfItem): its worst show may belong to a neighbour (an invisible
  // word after this item's dark text, say). When it cannot be split exactly
  // the run gives no reading, and the item stays with the pixel sampler.
  // Built only on the first run whose colour changes: a page whose text is
  // all one colour never needs it.
  let itemsPerRun: Map<number, StreamItemBox[]> | null = null;
  const buildItemsPerRun = (): Map<number, StreamItemBox[]> => {
    const map = new Map<number, StreamItemBox[]>();
    runStartsPerItem(findRunAnchors(content), present.map((e) => e.it), runsPerItem).forEach((starts, k) => {
      for (const st of starts) {
        const list = map.get(st) ?? [];
        list.push(present[k].it);
        map.set(st, list);
      }
    });
    return map;
  };
  const sharingOf = (start: number): StreamItemBox[] => {
    const map = itemsPerRun ?? buildItemsPerRun();
    itemsPerRun = map;
    return map.get(start) ?? [];
  };
  const out: Array<StreamContrast | null> = [...none];

  present.forEach(({ it, i }, k) => {
    const found = runsPerItem[k];
    const runs = found.filter((r) => r.anchorX !== undefined && r.lastShowEnd !== undefined);
    if (runs.length === 0) return;
    const boxes = runBoxes(runs, it);
    let worst: { ratio: number; text: string; background: string } | null = null;
    let measuredRuns = 0;
    let leftmostMeasured = Infinity;
    runs.forEach((run, r) => {
      let idx: number[] = [];
      for (let s = 0; s < shows.length; s++) if (shows[s] >= run.start && shows[s] < run.lastShowEnd!) idx.push(s);
      if (idx.length === 0 || idx.some((s) => modes[s] !== 0)) return;
      // Every show's colour must be known; a run whose shows change colour
      // part-way is judged by its worst show, all against the run's
      // background (the solid fill under the whole run). When other items
      // also draw from it, only this item's own shows count (itemsPerRun).
      let runColours = idx.map((s) => colors[s]);
      if (runColours.some((c) => c === null)) return;
      const mixed = runColours.length > 1 && new Set((runColours as Rgb[]).map(toHex)).size > 1;
      const sharing = mixed ? sharingOf(run.start) : [];
      if (sharing.length > 1) {
        const mine = showsOfItem(ops, showOps, idx, sharing, it);
        if (!mine) return;
        if (mine !== 'whole') {
          idx = mine;
          runColours = idx.map((s) => colors[s]);
        }
      }
      // glyphCoreBox takes y = pageHeight - baseline; any consistent page height works.
      const core = glyphCoreBox({ x: boxes[r].x, y: -it.baselineY, width: boxes[r].width, height: it.height, pageHeight: 0 });
      // Scoped to this run's own shows: transparency elsewhere on the page
      // does not matter, and paint over the text gives no measurement.
      const bg = solidBackgroundFromOperatorList(ops, core, { first: showOps[idx[0]], last: showOps[idx[idx.length - 1]] }, plates);
      if (!bg) return;
      measuredRuns++;
      leftmostMeasured = Math.min(leftmostMeasured, boxes[r].x);
      for (const c of runColours as Rgb[]) {
        const ratio = contrastRatioOfRgb(c, bg.rgb);
        if (!worst || ratio < worst.ratio) worst = { ratio, text: toHex(c), background: toHex(bg.rgb) };
      }
    });
    const fromLeftEdge = leftmostMeasured <= it.x + LEFT_EDGE_TOLERANCE;
    if (worst) out[i] = { ...(worst as { ratio: number; text: string; background: string }), complete: measuredRuns === found.length && fromLeftEdge };
  });
  return out;
}
