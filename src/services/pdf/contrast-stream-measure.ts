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
import type { TextRunMatch } from './contrast-content-stream';
import { findRunsInItemBoxes, textRenderModesInRange, textShowOpStarts } from './contrast-content-stream';
import { glyphCoreBox, solidBackgroundFromOperatorList, textShowFillColors, textShowOpIndices, type PageOperatorList } from './contrast-solid-background';
import { findMarkedBackplateBoxes } from './contrast-backplate-marker';

/** A text item's position in PDF user space: left edge, baseline, advance width, font size. */
export interface StreamItemBox { x: number; baselineY: number; width: number; height: number }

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
      const idx: number[] = [];
      for (let s = 0; s < shows.length; s++) if (shows[s] >= run.start && shows[s] < run.lastShowEnd!) idx.push(s);
      if (idx.length === 0 || idx.some((s) => modes[s] !== 0)) return;
      // Every show's colour must be known; a run whose shows change colour
      // part-way is judged by its worst show, all against the run's
      // background (the solid fill under the whole run).
      const runColours = idx.map((s) => colors[s]);
      if (runColours.some((c) => c === null)) return;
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
