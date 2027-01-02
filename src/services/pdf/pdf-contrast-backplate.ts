/**
 * Backplate rectangle geometry + content-stream splice for the color-
 * contrast writer's third escalation tier (pdf-contrast-writer.service.ts).
 *
 * When text sits on a background too visually non-uniform to confidently
 * measure or fix by recoloring alone (a photo, a gradient, or a nearby
 * element bleeding into the sample), the only reliable fix is a solid-color
 * rectangle drawn behind the text — turning an unmeasurable background into
 * a known, flat one. This module builds that rectangle's geometry and the
 * raw content-stream bytes to draw it; pdf-contrast-writer.service.ts owns
 * deciding *when* to use it (see BUSY_VARIANCE_THRESHOLD in
 * pdf-contrast.validator.ts) and re-verifying the result.
 *
 * Critical constraint: `q`/`Q` — and therefore path-painting operators like
 * `re`/`f` — are illegal inside `BT…ET` (PDF32000-1:2008 Annex A). The
 * rectangle must be inserted before the text run's *enclosing* `BT`, not at
 * the run's own byte offset — see locateEnclosingTextObject in
 * contrast-content-stream.ts, which this module's spliceBackplate consumes.
 */

import { PDFDocument } from 'pdf-lib';
import type { EnclosingTextObject } from './contrast-content-stream';
import { findPrecedingColor } from './contrast-content-stream';
import { RENDER_SCALE } from './color-contrast-verification';
import { decodePageContent, writePageContent } from './pdf-content-stream-io';
import { BACKPLATE_BODY_SOURCE, MARKED_BACKPLATE_SOURCE, backplateMarkerOpen } from './contrast-backplate-marker';
import { markedContentStackAt } from './figure-content-tagger';
import { contrastRatioOfHex } from './color-contrast-correction';

export interface BackplateRect {
  /** Bottom-left-origin PDF points — the `re` operator's own convention. */
  x: number;
  y: number;
  width: number;
  height: number;
}

// Mirrors color-contrast-verification.ts's own itemW/itemH floor (10/6
// canvas px at RENDER_SCALE) so the backplate fully covers whatever the
// re-verify step actually samples — undersizing it would leave contaminated
// edge pixels visible to that step, defeating the whole point.
const MIN_CANVAS_WIDTH_PX = 10;
const MIN_CANVAS_HEIGHT_PX = 6;

// CodeRabbit finding on PR #545: sampleBackgroundRobust (pdf-contrast.
// validator.ts) doesn't re-sample the text box itself — its closest
// ("tier 0") background candidates are a 5px strip immediately ABOVE the
// box and a 6px strip starting 4px to its RIGHT. A backplate sized to only
// the text box (this module's original geometry) never touches either
// probe, so re-verification kept sampling the same untouched, still-
// uncertain background and reverting the fix on every real attempt — the
// backplate tier measured 0 real-world wins across this whole feature's
// live validation, which is this exact bug, not rare luck. Extend the
// rect to cover both tier-0 probes so the nearest, first-tried candidates
// read as flat and correctly win the re-sample. (Farther tiers exist for
// cases where tier 0 itself is excluded, e.g. for overlapping another
// text item — not chased here; tier 0 is what a normal case resolves to.)
const TIER0_ABOVE_CANVAS_PX = 5;
const TIER0_RIGHT_GAP_CANVAS_PX = 4;
const TIER0_RIGHT_WIDTH_CANVAS_PX = 6;

// Confirmed live on T2.pdf: sizing topPad/rightPad to EXACTLY
// the tier-0 probe distance (no margin) still leaves a real fix stuck.
// sampleBackgroundRobust checks "above" BEFORE "right" (candidates[0]
// before candidates[1]) and picks the FIRST candidate whose variance reads
// as flat -- it does not compare candidates against each other for which
// is MORE flat. The rendered rect's own top edge anti-aliases into
// whatever sits just outside it (Skia softens a hard rectangle edge over
// roughly a pixel, regardless of how precisely the edge coordinate is
// computed), so the "above" strip -- sized to sit immediately flush
// against that edge with zero clearance -- samples a blended color (e.g.
// measured live: #1a1a1a, variance 0.0073) that is NOT the backplate's own
// flat color, but still reads as "flat enough" (comfortably under
// FLAT_VARIANCE_THRESHOLD's 0.02) and wins outright over the genuinely
// perfectly-flat (variance 0) "right" candidate purely by array order. A
// caller re-auditing the fixed document from scratch then measures this
// wrong, blended color as the "background" and the run's own true ink as
// "foreground" against it -- a real contrast failure reading despite the
// backplate rendering correctly (confirmed by direct pixel sampling: the
// probed region is a clean ~91% two-color split of the backplate's exact
// color and the text's exact ink color, with the antialiased edge being a
// small minority of pixels). This margin pushes the rect's edge far enough
// past each probe's own near edge that the probe strip sits entirely
// inside the rect's solidly-covered interior, leaving any antialiasing
// blend on the OUTSIDE of the probe instead of inside it.
const PROBE_ANTIALIAS_MARGIN_CANVAS_PX = 2;

// CodeRabbit finding on PR #545: a descender (g, p, y, j, q) extends below
// the baseline, but the rect's bottom edge previously sat exactly AT the
// baseline — those pixels stayed outside the backplate, still rendered
// against the original background, while re-verification's own ink box
// (which also stops at the baseline) couldn't see the still-broken pixels
// either, letting a genuinely incomplete fix report as verified success.
// 30% of the font size is a generous, deliberately conservative estimate
// (real font descent metrics aren't available at this layer) -- better to
// slightly over-cover than leave a descender exposed.
const DESCENDER_PADDING_FRACTION = 0.3;

/**
 * Computes the backplate rectangle for a contrast issue's `boundingBox`
 * (top-left origin, y grows downward, unscaled PDF points — the same
 * convention PdfContrastValidator.computeTextBoundingBox produces: `y` is
 * the text's BASELINE, `height` is the font size the glyph ascends by
 * *above* that baseline, not a generic top-edge/height box). Converts to
 * the bottom-left-origin, y-up rectangle `re` expects, padded to at least
 * the verification step's own canvas-space minimums, extended to cover its
 * nearest background-sampling probes (above/right), and extended below the
 * baseline for descenders.
 *
 * With `neighbours` (the page's other text items), that padding is then
 * trimmed so the plate never reaches into another item's box -- see
 * clipToNeighbours. Without them the plate is the full padded size.
 *
 * Known, accepted limitation (CodeRabbit finding on PR #545, deliberately
 * not fixed here): `boundingBox` assumes normal (non-reflected) text —
 * PdfContrastValidator.computeTextBoundingBox always extends `width`
 * rightward from `x` and `height` upward from the baseline, regardless of
 * the source text item's own transform. If a PDF's content stream renders
 * genuinely mirrored text (a negative horizontal/vertical scale on `Tm`,
 * not `cm` — `locateEnclosingTextObject`'s shear/reflection tracking
 * doesn't see this, since `Tm` is a separate transform this file never
 * inspects), this rect would cover the wrong side of the glyphs. Fixing it
 * properly means normalizing `computeTextBoundingBox` itself from the
 * transformed corner points, which affects every contrast issue's
 * boundingBox (recolor tiers too, not just this one), not something
 * scoped to the backplate splice — a separate, larger change. Confirmed
 * absent from the real document this feature was validated against (0
 * reflected text items across all pages); left as a known gap for a
 * document that does have mirrored text, matching this module's own
 * "bail rather than guess" convention EXCEPT that there is no signal left
 * in `boundingBox` by the time it reaches this file to bail on.
 */
export function computeBackplateRect(
  boundingBox: {
    x: number;
    y: number;
    width: number;
    height: number;
    pageHeight: number;
  },
  neighbours?: ReadonlyArray<BackplateNeighbour>,
): BackplateRect {
  const width = Math.max(boundingBox.width, MIN_CANVAS_WIDTH_PX / RENDER_SCALE);
  const height = Math.max(boundingBox.height, MIN_CANVAS_HEIGHT_PX / RENDER_SCALE);

  const topPad = (TIER0_ABOVE_CANVAS_PX + PROBE_ANTIALIAS_MARGIN_CANVAS_PX) / RENDER_SCALE;
  const rightPad = (TIER0_RIGHT_GAP_CANVAS_PX + TIER0_RIGHT_WIDTH_CANVAS_PX + PROBE_ANTIALIAS_MARGIN_CANVAS_PX) / RENDER_SCALE;
  const descentPad = height * DESCENDER_PADDING_FRACTION;

  const baseline = boundingBox.pageHeight - boundingBox.y;
  const rect: BackplateRect = {
    x: boundingBox.x,
    // The baseline (pageHeight - boundingBox.y in bottom-left terms) minus
    // descentPad -- the bottom edge now extends BELOW the baseline to cover
    // descenders, rather than sitting exactly on it.
    y: baseline - descentPad,
    width: width + rightPad,
    // Both pads extend upward/downward from the original top/bottom edges;
    // height must grow by both to keep each edge at its new position.
    height: height + topPad + descentPad,
  };
  if (!neighbours || neighbours.length === 0) return rect;
  return clipToNeighbours(rect, { left: boundingBox.x, right: boundingBox.x + width, baseline, top: baseline + height }, neighbours);
}

/** The least contrast a plate must have with the text in front of it, whatever the finding's own required ratio. */
export const MIN_PLATE_TEXT_CONTRAST = 4.5;

// b/c beyond this is a real rotation or skew, not decimal-formatting noise.
const TEXT_MATRIX_EPSILON = 1e-6;

const unitToHex = ([r, g, b]: [number, number, number]): string =>
  '#' + [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');

/**
 * Why a backplate must not be drawn, or null when it may. Checked before
 * anything is written. A plate is a solid box painted under the run, so a
 * wrong one hides text instead of revealing it:
 *
 * - The text is rotated, skewed or mirrored (a text matrix with b or c
 *   non-zero, or an axis pointing the other way once the CTM is applied).
 *   The plate is an upright box at the finding's box, measured as if the
 *   text ran left to right from its origin; vertical text (a chart's axis
 *   label, `0 s -s 0 Tm`) runs up from there, so the plate lands beside it,
 *   over whatever the page drew there. Found live: two axis labels inside
 *   figures got plates that covered figure art, not the text.
 * - The plate's colour contrasts with the text's colour by less than
 *   MIN_PLATE_TEXT_CONTRAST (or the finding's required ratio, when higher).
 *   Every colour the text is known to be drawn in is checked (the content
 *   stream's and, when it can be read, the one pdfjs renders); none known
 *   is a refusal too.
 */
export function backplateRefusal(input: {
  ctm: { a: number; d: number };
  textMatrices: Array<{ a: number; b: number; c: number; d: number }>;
  plateRgb: [number, number, number];
  textRgbs: Array<[number, number, number] | null | undefined>;
  requiredRatio: number;
}): string | null {
  const { ctm, textMatrices, plateRgb, requiredRatio } = input;
  const turned = textMatrices.find((m) =>
    Math.abs(m.b) > TEXT_MATRIX_EPSILON || Math.abs(m.c) > TEXT_MATRIX_EPSILON || m.a * ctm.a <= 0 || m.d * ctm.d <= 0);
  if (turned) {
    return `the text is rotated or mirrored (text matrix ${turned.a} ${turned.b} ${turned.c} ${turned.d}), so an upright plate at ` +
      "the finding's box would not sit behind it and could cover other content";
  }
  const textRgbs = input.textRgbs.filter((c): c is [number, number, number] => Array.isArray(c));
  if (textRgbs.length === 0) return "the text's colour is not known, so the plate's contrast with it cannot be checked";
  const floor = Math.max(MIN_PLATE_TEXT_CONTRAST, requiredRatio);
  const plateHex = unitToHex(plateRgb);
  for (const text of textRgbs) {
    const ratio = contrastRatioOfHex(plateHex, unitToHex(text));
    if (ratio < floor) {
      return `the plate (${plateHex}) contrasts with the text (${unitToHex(text)}) by only ${Math.round(ratio * 100) / 100}:1 ` +
        `(needs ${floor}:1), so it could hide the text`;
    }
  }
  return null;
}

/**
 * A text item on the page: left edge and baseline (PDF points, bottom-left
 * origin), advance width, font size. `drawnBefore`: its text is drawn
 * earlier in the content stream than the plate would be, so the plate
 * would paint over it.
 */
export interface BackplateNeighbour { x: number; baselineY: number; width: number; height: number; drawnBefore?: boolean }

/**
 * Whether `rect` covers the whole of the run a backplate is for: its glyph
 * box with the minimum sizes computeBackplateRect applies, from its
 * descender line (the descender padding below the baseline) to the top of
 * its box. A plate clipped short of that (computeBackplateRect, for text
 * drawn earlier that it must not paint over) would leave part of the run on
 * its original background while verification, which samples from the
 * baseline up, reports the fix complete -- so such a plate is not drawn.
 */
export function backplateCoversRun(
  rect: BackplateRect,
  boundingBox: { x: number; y: number; width: number; height: number; pageHeight: number },
): boolean {
  const width = Math.max(boundingBox.width, MIN_CANVAS_WIDTH_PX / RENDER_SCALE);
  const height = Math.max(boundingBox.height, MIN_CANVAS_HEIGHT_PX / RENDER_SCALE);
  const baseline = boundingBox.pageHeight - boundingBox.y;
  const tol = 0.01;
  return rect.x <= boundingBox.x + tol && rect.x + rect.width >= boundingBox.x + width - tol
    && rect.y <= baseline - height * DESCENDER_PADDING_FRACTION + tol && rect.y + rect.height >= baseline + height - tol;
}

// Two boxes this close (PDF points) count as touching, not overlapping.
const EDGE_EPSILON_PT = 0.5;

/**
 * Trims the plate's padding so it stops at every other text item's box
 * (baseline to baseline + font size, left edge to left edge + width): the
 * line above stops its top at that line's baseline, and text beside it on
 * the same line stops its right (or left) edge where that text begins (or
 * ends) -- including the rest of an item the run is only part of. On a page
 * with tight leading the padding otherwise reaches into the next line, which
 * was then measured against the plate and flagged in turn.
 *
 * The bottom is not raised for a line below drawn after the plate: it stays
 * at the run's own descender line (descentPad below the baseline). Raising
 * it would leave the run's descenders (g, p, y) on the original background
 * while verification, which samples from the baseline up, reports the fix
 * as complete. Where the next line is set closer than that, the plate
 * reaches into the top of its box by at most the descender padding; that
 * line is painted over the plate, and still measured correctly, since the
 * contrast check leaves marked plates out (contrast-backplate-marker.ts).
 *
 * Text drawn earlier in the stream than the plate (`drawnBefore`) is never
 * painted over: the plate stops at that text's box whatever it leaves of the
 * run uncovered, and backplateCoversRun then reports the plate short.
 *
 * Otherwise only padding is trimmed: the plate never shrinks inside the
 * run's own glyph box (`own`), so where lines are set closer than their font
 * size the overlap that their glyph boxes already have remains. An item on the same
 * line lying within the run's own extent (the run itself) is left alone.
 * Items count as on the same line when their baselines are
 * within half the smaller font size of each other.
 */
function clipToNeighbours(
  rect: BackplateRect,
  own: { left: number; right: number; baseline: number; top: number },
  neighbours: ReadonlyArray<BackplateNeighbour>,
): BackplateRect {
  let left = rect.x;
  let right = rect.x + rect.width;
  let bottom = rect.y;
  let top = rect.y + rect.height;
  const ownHeight = own.top - own.baseline;
  for (const n of neighbours) {
    if (!(n.width > 0) || !(n.height > 0)) continue;
    const nLeft = n.x;
    const nRight = n.x + n.width;
    const nBottom = n.baselineY;
    const nTop = n.baselineY + n.height;
    const overlapsPlate = nLeft < right - EDGE_EPSILON_PT && nRight > left + EDGE_EPSILON_PT
      && nBottom < top - EDGE_EPSILON_PT && nTop > bottom + EDGE_EPSILON_PT;
    if (!overlapsPlate) continue;
    const sameLine = Math.abs(n.baselineY - own.baseline) < 0.5 * Math.min(n.height, ownHeight);
    if (!sameLine && n.baselineY > own.baseline) {
      top = n.drawnBefore ? Math.min(top, nBottom) : Math.max(own.top, Math.min(top, nBottom));
    } else if (!sameLine) {
      // A line below: drawn first, the plate stops at its top; otherwise the
      // bottom stays at the descender line (see above).
      if (n.drawnBefore) bottom = Math.max(bottom, nTop);
    } else if (nRight > own.right + EDGE_EPSILON_PT) {
      // Text continues to the right: the next run, or the rest of an item
      // this run is only the first part of.
      right = n.drawnBefore && nLeft >= own.right - EDGE_EPSILON_PT
        ? Math.min(right, nLeft)
        : Math.max(own.right, Math.min(right, Math.max(nLeft, own.right)));
    } else if (nRight <= own.left + EDGE_EPSILON_PT) {
      left = n.drawnBefore ? Math.max(left, nRight) : Math.min(own.left, Math.max(left, nRight));
    }
  }
  return { x: left, y: bottom, width: right - left, height: top - bottom };
}

/**
 * Inserts a filled-rectangle sequence before `enclosing.btStart`. `rect`'s
 * coordinates can be plain device-space PDF points regardless of whatever
 * transform is already ambient at that point in the content stream, by
 * bracketing the draw with `cm [inverse-CTM]` then, after painting, `cm
 * [CTM]` again to put the ambient transform back — the same axis-aligned-
 * only assumption (scale + translate, no rotation/skew) already governing
 * every other CTM computation in this subsystem. Fill color is restored the
 * same way: an explicit `rg` back to whatever `findPrecedingColor` finds
 * genuinely ambient at the insertion point, not a graphics-state pop.
 *
 * Deliberately does NOT use `q`/`Q` to scope the color/CTM change, even
 * though `q [inverse-CTM] cm ... Q` is the more obvious way to write this
 * and *is* legal here (the insertion sits before `BT`, never inside it —
 * unlike the PDF32000-1:2008 Annex A violation this module's sibling,
 * spliceColorFix, hit and fixed in PR #569). Confirmed live on
 * T2.pdf: a `q`/`Q`-bracketed rectangle insertion here reliably
 * makes the text run immediately following the inserted `Q` render
 * completely invisible in pdfjs-dist's canvas backend — reproduced across 6
 * real stuck contrast issues, bisected down to the `q`/`Q` pair itself
 * (not the color, not the CTM math, not the path-construction operator
 * choice (`re` vs `m`/`l`/`h`), not an XObject-vs-inline formulation, and
 * not a leftover clip — 5 of the 6 real cases have no clip operator
 * anywhere nearby). The exact upstream pdfjs-dist/canvas mechanism wasn't
 * chased further; the explicit-restore form below was verified empirically
 * (same real cases, same render pipeline) to make the text render
 * correctly, and matches this codebase's own established precedent
 * (findPrecedingColor's doc comment) of preferring a spec-legal, verified-
 * safe explicit restore over a graphics-state stack op whenever the two
 * are otherwise equivalent.
 *
 * Returns null (rather than guessing) when `enclosing.ctm` has a collapsed
 * axis (a or d is 0) — the matrix isn't invertible — or when
 * findPrecedingColor can't determine the genuinely ambient restore color
 * (an untracked `sc`/`scn` colorspace) — this subsystem's whole convention
 * is to bail rather than draw or restore something wrong.
 */
export function spliceBackplate(
  content: string,
  enclosing: EnclosingTextObject,
  rect: BackplateRect,
  colorRgb: [number, number, number],
  resolveColorSpace?: (csName: string, nums: number[]) => [number, number, number] | null
): string | null {
  const { a, d, e, f } = enclosing.ctm;
  if (a === 0 || d === 0) return null;

  const restoreRgb = findPrecedingColor(content, enclosing.btStart, resolveColorSpace);
  if (!restoreRgb) return null;

  const invA = 1 / a;
  const invD = 1 / d;
  const invE = -e / a;
  const invF = -f / d;
  const isIdentity = a === 1 && d === 1 && e === 0 && f === 0;

  const [r, g, b] = colorRgb;
  const [rr, rgVal, rb] = restoreRgb;
  const cancelCm = isIdentity ? '' : `${invA} 0 0 ${invD} ${invE} ${invF} cm\n`;
  const restoreCm = isIdentity ? '' : `${a} 0 0 ${d} ${e} ${f} cm\n`;

  // Marked as a Ninja backplate (contrast-backplate-marker.ts), so the
  // contrast check can tell it apart from the page's own paint when it
  // measures the text around it: an Artifact, unless the plate lands inside
  // a sequence that may be tagged content (one carrying an MCID, inline or
  // through a named property list), where an Artifact is a PDF/UA failure.
  const insideTagged = markedContentStackAt(content, enclosing.btStart).some((s) => s.mcid !== null || s.property !== undefined);
  const snippet =
    `\n${backplateMarkerOpen(rect.x, rect.y, rect.width, rect.height, insideTagged)}` +
    `${cancelCm}` +
    `${r} ${g} ${b} rg\n` +
    `${rect.x} ${rect.y} ${rect.width} ${rect.height} re\n` +
    `f\n` +
    `${rr} ${rgVal} ${rb} rg\n` +
    `${restoreCm}` +
    `EMC\n`;

  return content.slice(0, enclosing.btStart) + snippet + content.slice(enclosing.btStart);
}

// spliceBackplate's own snippet shape, anchored to end exactly at the
// search window's end (i.e. immediately touching whatever position is
// sliced up to -- btStart, before this call's own insertion). Two forms:
// the marked one this writer draws now, and the unmarked one it drew before
// (still on pages fixed by earlier rounds). Both capture the fill color (the
// backplate's own rg, not the restore rg after it) as groups 1-3 and the
// rect's own x/y/width/height as groups 4-7.
const PRECEDING_MARKED_BACKPLATE_RE = new RegExp(MARKED_BACKPLATE_SOURCE + '$');
const PRECEDING_UNMARKED_BACKPLATE_RE = new RegExp(BACKPLATE_BODY_SOURCE + '$');

// Only search the last ~600 chars before btStart -- comfortably more than
// one snippet ever needs (its longest numbers are a handful of digits
// each, and the marker line is under 150 chars), so a false match pulled
// from unrelated, much-earlier content is not a realistic risk.
const PRECEDING_BACKPLATE_SEARCH_WINDOW = 600;

export interface PrecedingBackplate {
  color: [number, number, number];
  rect: BackplateRect;
}

// How close two rects' x/y must be (in PDF points) to count as "the same
// run's backplate, redrawn" rather than "a different, nearby run's own
// backplate that happens to share this BT." Generous enough to absorb the
// point-or-so glyph-measurement drift real rounds show (see
// findPrecedingBackplate's own doc comment), tight enough that two
// genuinely different lines (normally a full line-height, ~13pt, apart on
// this corpus) are never conflated.
const SAME_RUN_POSITION_TOLERANCE_PT = 4;

/** True if `a` and `b` are close enough to be the same run's own backplate, redrawn. */
export function isSameBackplatePosition(a: BackplateRect, b: BackplateRect): boolean {
  return Math.abs(a.x - b.x) <= SAME_RUN_POSITION_TOLERANCE_PT && Math.abs(a.y - b.y) <= SAME_RUN_POSITION_TOLERANCE_PT;
}

// How many stacked blocks to walk backward through looking for THIS run's
// own entry before giving up -- see findPrecedingBackplate's own doc
// comment for why a stack, not just the outermost entry, must be searched.
// Confirmed real on T4.pdf (2026-11-05): a page with 3
// sibling runs sharing one BT accumulated 165 backplates total, one single
// position stacked 77 times, after ~45 unconverged Auto Mode rounds. A
// small, fixed sibling-group size (3 here) only ever needs to look back a
// few entries to find its own most recent one; this cap is generously
// larger than any real sibling-group size observed, while still bounding
// the walk's cost against a page that has already accumulated a pathological
// stack before this fix ships (searching all 165 one at a time would be
// wasteful, not incorrect -- the cap trades a theoretical, very rare "stop
// finding mine, stack another" miss on an enormous pre-existing pile for
// guaranteed-bounded work on every call).
const MAX_BACKPLATE_STACK_DEPTH = 30;

/**
 * Detects a backplate THIS function already spliced immediately before
 * `btStart` on a PRIOR call, whose rect position matches `targetRect` --
 * i.e. the SAME run's own backplate, redrawn -- and returns its fill color
 * and rect, or null if none is found within the stack searched.
 *
 * When several DIFFERENT runs share one enclosing BT (a single BT...ET
 * block can contain multiple Tj/TJ operations with inline color changes
 * between them), each one's own backplate is inserted at the exact SAME
 * btStart -- so a round-robin of N sibling runs builds a STACK of N
 * backplates immediately before that shared BT, each round adding N more.
 * Checking only the single most-recently-inserted entry (this function's
 * original behavior) almost never finds THIS run's own: by the time its
 * next turn comes around, 1 to N-1 siblings have already pushed their own
 * fresh entries in front of it. The position check then correctly says
 * "not mine" every time -- not because the check is wrong, but because it
 * was only ever looking at the top of the stack, never searching into it.
 * This function instead walks backward through up to MAX_BACKPLATE_STACK_
 * DEPTH contiguous entries, returning the first (nearest) one whose
 * position actually matches `targetRect`.
 *
 * Real incident, 2026-11-04/05 (T4.pdf, page 118): a
 * caption with 3 short lines (3 sibling COLOR-CONTRAST issues sharing one
 * enclosing BT) never converged across ~45 Auto Mode rounds -- each run's
 * own idempotency check kept finding a SIBLING's backplate immediately in
 * front of the shared BT, never its own, so all 3 kept re-stacking forever.
 * 165 backplates accumulated on that one page alone before this was caught,
 * one position stacked 77 times. Each round's rect is also a SLIGHTLY
 * different size (computeBackplateRect depends on this round's own
 * freshly-measured glyph box, which drifts by a point or so run to run), so
 * they don't perfectly re-cover each other -- a fractionally smaller new
 * rect leaves a 1pt sliver of an EARLIER, differently-colored rect exposed
 * right at the edge, which is the likely cause of a real COLOR-CONTRAST
 * issue oscillating resolved/regressed every round for a SINGLE-sibling
 * case too (the original, narrower incident this function was first built
 * for), not just the stacking volume itself.
 */
export function findPrecedingBackplate(content: string, btStart: number, targetRect: BackplateRect): PrecedingBackplate | null {
  let cursor = btStart;
  for (let i = 0; i < MAX_BACKPLATE_STACK_DEPTH; i++) {
    const windowStart = Math.max(0, cursor - PRECEDING_BACKPLATE_SEARCH_WINDOW);
    const window = content.slice(windowStart, cursor);
    const m = PRECEDING_MARKED_BACKPLATE_RE.exec(window) ?? PRECEDING_UNMARKED_BACKPLATE_RE.exec(window);
    if (!m) return null;

    const rect: BackplateRect = { x: parseFloat(m[4]), y: parseFloat(m[5]), width: parseFloat(m[6]), height: parseFloat(m[7]) };
    if (isSameBackplatePosition(rect, targetRect)) {
      return { color: [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])], rect };
    }

    // Not this run's own -- step the cursor back to where this (someone
    // else's) block started and keep searching the stack for an older entry.
    cursor = windowStart + m.index;
  }
  return null;
}

export interface BackplateDedupeResult {
  content: string;
  removedCount: number;
  keptCount: number;
}

/**
 * Collapses runs of stacked, same-position backplates (see
 * findPrecedingBackplate's own doc comment for how they accumulate on a
 * document that predates that fix) down to one entry per position -- the
 * one closest to its enclosing BT. That entry is both the most recently
 * spliced AND the one actually visible: content-stream operators paint in
 * order, so a later `re f` renders on top of an earlier one at the same
 * spot.
 *
 * Safe to discard the rest outright, not just visually redundant: every
 * stacked entry's own trailing restore `rg` already resolves to the same
 * true pre-backplate ambient color, because each splice's findPrecedingColor
 * call (see spliceBackplate) finds the immediately-preceding block's own
 * restore op, not its fill -- so the chain of restores is uniform all the
 * way back to the original ambient, regardless of which entry in the stack
 * is kept. Dropping every entry but the last reproduces exactly what the
 * content stream would look like if only that one splice had ever happened.
 *
 * One-time cleanup, not part of the normal fix-application path -- PR #765
 * stops *new* stacking going forward but doesn't retroactively touch a
 * document that already accumulated a pile before that fix shipped (real,
 * live case: T4.pdf page 118, 165 backplates, one
 * position stacked 77 times). Pure function over a raw content string, so
 * it's directly testable; cleanupStackedBackplates below is the page-
 * iterating wrapper that actually applies it to a PDFDocument.
 */
export function dedupeStackedBackplates(content: string): BackplateDedupeResult {
  const matches = findBackplateBlocks(content);
  if (matches.length === 0) return { content, removedCount: 0, keptCount: 0 };

  // Group matches by position, comparing each new match against the
  // group's most-recently-added member (not its first) so gradual
  // round-to-round glyph-measurement drift doesn't silently split one run's
  // long stack into several groups -- same reasoning as findPrecedingBackplate
  // walking the stack instead of only checking one fixed reference point.
  const groups: Array<{ x: number; y: number; members: typeof matches }> = [];
  for (const match of matches) {
    const group = groups.find(
      (g) => Math.abs(g.x - match.rect.x) <= SAME_RUN_POSITION_TOLERANCE_PT && Math.abs(g.y - match.rect.y) <= SAME_RUN_POSITION_TOLERANCE_PT
    );
    if (group) {
      group.members.push(match);
      group.x = match.rect.x;
      group.y = match.rect.y;
    } else {
      groups.push({ x: match.rect.x, y: match.rect.y, members: [match] });
    }
  }

  const toRemove = new Set<number>(); // keyed by each stale match's own `start` offset
  for (const group of groups) {
    for (const stale of group.members.slice(0, -1)) {
      toRemove.add(stale.start);
    }
  }
  if (toRemove.size === 0) return { content, removedCount: 0, keptCount: matches.length };

  let out = '';
  let cursor = 0;
  for (const match of matches) {
    out += content.slice(cursor, match.start);
    if (!toRemove.has(match.start)) out += content.slice(match.start, match.end);
    cursor = match.end;
  }
  out += content.slice(cursor);

  return { content: out, removedCount: toRemove.size, keptCount: matches.length - toRemove.size };
}

/**
 * Every backplate block in a page's content, in stream order: each marked
 * block whole (its BDC line through its EMC, so removing one never leaves an
 * unbalanced marked-content operator), and each older unmarked block that
 * is not the body of a marked one.
 */
function findBackplateBlocks(content: string): Array<{ start: number; end: number; rect: BackplateRect }> {
  const collect = (source: string): Array<{ start: number; end: number; rect: BackplateRect }> => {
    const re = new RegExp(source, 'g');
    const out: Array<{ start: number; end: number; rect: BackplateRect }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) {
      out.push({
        start: m.index,
        end: m.index + m[0].length,
        rect: { x: parseFloat(m[4]), y: parseFloat(m[5]), width: parseFloat(m[6]), height: parseFloat(m[7]) },
      });
    }
    return out;
  };
  const marked = collect(MARKED_BACKPLATE_SOURCE);
  const unmarked = collect(BACKPLATE_BODY_SOURCE).filter((u) => !marked.some((k) => u.start >= k.start && u.end <= k.end));
  return [...marked, ...unmarked].sort((a, b) => a.start - b.start);
}

/**
 * Runs dedupeStackedBackplates across every page of `doc`, rewriting only
 * the pages that actually had stacked duplicates. One-time maintenance
 * operation for a document that hit the pre-#765 sibling-stacking bug
 * before it shipped -- see that function's own doc comment. Returns only
 * the pages that changed, with how many duplicate backplates each lost.
 */
export function cleanupStackedBackplates(doc: PDFDocument): Array<{ page: number; removedCount: number }> {
  const changed: Array<{ page: number; removedCount: number }> = [];
  for (let page = 1; page <= doc.getPageCount(); page++) {
    const content = decodePageContent(doc, page);
    if (!content) continue;
    const result = dedupeStackedBackplates(content);
    if (result.removedCount > 0) {
      writePageContent(doc, page, result.content);
      changed.push({ page, removedCount: result.removedCount });
    }
  }
  return changed;
}
