/**
 * Content-based (not pixel-based) facts a contrast fix needs about text that
 * sits on a solid fill: the fill's colour, and the colour pdfjs renders for a
 * given fill-colour operator.
 *
 * Why: the pixel path (color-contrast-verification.ts) reads small text
 * lighter than its real colour (anti-aliased edges), so a correct fix can
 * measure as failing and fall through to a backplate, which paints over the
 * band. When the text sits on one solid, opaque, axis-aligned filled
 * rectangle (a table header band, a shaded cell) the WCAG ratio is defined
 * exactly by the two fill colours, which is what PAC and other checkers
 * compute. Everything else (images, shadings, patterns, transparency,
 * partly covering shapes, thick strokes) returns null and the caller keeps
 * its pixel path.
 *
 * Colours come from pdfjs's own operator list, so k/g/sc/scn (including
 * Separation and ICC spaces, resolved by pdfjs) arrive as the same RGB the
 * validator's renderer uses.
 */
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument } from 'pdf-lib';
import { writePageContent } from './pdf-content-stream-io';
import { logger } from '../../lib/logger';
import { BACKPLATE_SEQUENCE_TAGS, isMarkedPlate, type PlateBox } from './contrast-backplate-marker';

const { OPS } = pdfjsLib;
const PDFJS_LOAD_OPTIONS = { useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true };

type Mat = [number, number, number, number, number, number];
type Box = [number, number, number, number];
const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const asMat = (a: unknown): Mat | null => {
  const arr = a && typeof a === 'object' && 'length' in a ? Array.from(a as ArrayLike<number>) : null;
  return arr && arr.length >= 6 && arr.every((n) => typeof n === 'number') ? (arr.slice(0, 6) as Mat) : null;
};
const overlaps = (a: Box, b: Box): boolean => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const strictlyInside = (outer: Box, inner: Box): boolean =>
  inner[0] > outer[0] && inner[1] > outer[1] && inner[2] < outer[2] && inner[3] < outer[3];
const contains = (outer: Box, inner: Box): boolean =>
  inner[0] >= outer[0] - 0.01 && inner[1] >= outer[1] - 0.01 && inner[2] <= outer[2] + 0.01 && inner[3] <= outer[3] + 0.01;

/** pdfjs 5 path-data op codes (DrawOPS) and the number of coordinates each carries. */
const DRAW_ARGS: Record<number, number> = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 };
const DRAW_MOVE_TO = 0;

interface Subpath {
  box: Box;
  isRect: boolean;
  /** Whether it has a corner a join is drawn at: three or more points (a curve's control points count). */
  hasJoins: boolean;
}

/** A solid background: its colour (unit RGB), and whether a fill set it (false: the bare white page). */
export interface SolidBackground { rgb: [number, number, number]; fromFill: boolean }

const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;

/**
 * True when `pts` (one subpath, in order) is exactly an axis-aligned
 * rectangle: four distinct points, one on each corner of `box`, each joined
 * to the next (and the last to the first) by a horizontal or vertical edge.
 * A closing point repeating the first is ignored. A triangle, a shape with
 * extra vertices, or a "bow tie" through the four corners is not.
 */
function isAxisAlignedRect(pts: Array<[number, number]>, box: Box): boolean {
  const ring = pts.length > 1 && near(pts[0][0], pts[pts.length - 1][0]) && near(pts[0][1], pts[pts.length - 1][1])
    ? pts.slice(0, -1)
    : pts;
  if (ring.length !== 4) return false;
  const corners = new Set<string>();
  for (const [x, y] of ring) {
    const cx = near(x, box[0]) ? 0 : near(x, box[2]) ? 1 : -1;
    const cy = near(y, box[1]) ? 0 : near(y, box[3]) ? 1 : -1;
    if (cx < 0 || cy < 0) return false;
    corners.add(`${cx}${cy}`);
  }
  if (corners.size !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % 4];
    if (!near(x0, x1) && !near(y0, y1)) return false; // a diagonal edge
  }
  return true;
}

/**
 * Each subpath of a constructPath in page space, and whether it is exactly
 * an axis-aligned rectangle (isAxisAlignedRect; a subpath with a curve never
 * is). Null when the path data is not in the expected form.
 */
function subpathsOf(ctm: Mat, args: unknown[] | null): Subpath[] | null {
  const data = (args?.[1] as unknown[] | undefined)?.[0] as ArrayLike<number> | null | undefined;
  if (!data || typeof data.length !== 'number' || data.length === 0) return null;
  const out: Subpath[] = [];
  let pts: Array<[number, number]> = [];
  let curved = false;
  const flush = (): void => {
    if (pts.length >= 2) {
      // A loop, not Math.min(...xs): a spread over a very long path can
      // exceed the engine's argument limit.
      const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of pts) {
        if (x < box[0]) box[0] = x;
        if (y < box[1]) box[1] = y;
        if (x > box[2]) box[2] = x;
        if (y > box[3]) box[3] = y;
      }
      out.push({ box, isRect: !curved && isAxisAlignedRect(pts, box), hasJoins: pts.length >= 3 });
    }
    pts = [];
    curved = false;
  };
  for (let k = 0; k < data.length;) {
    const op = data[k];
    const n = DRAW_ARGS[op];
    if (n === undefined || k + n >= data.length) return null;
    if (op === DRAW_MOVE_TO) flush();
    if (op === 2 || op === 3) curved = true;
    for (let j = 0; j < n; j += 2) pts.push(apply(ctm, data[k + 1 + j], data[k + 2 + j]));
    k += 1 + n;
  }
  flush();
  return out;
}

function hexToUnit(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255] : null;
}

/**
 * The band of a glyph run that a background must cover, from an audit
 * bounding box (x at the run start, y = pageHeight - baseline, height = font
 * size): the run's full horizontal extent, so a fill that stops short of the
 * first or last glyph does not count as under the text, and the x-height
 * band vertically (descenders and accents are not required to be covered).
 */
export function glyphCoreBox(bb: { x: number; y: number; width: number; height: number; pageHeight: number }): Box {
  const baseline = bb.pageHeight - bb.y;
  return [bb.x, baseline + 0.15 * bb.height, bb.x + bb.width, baseline + 0.55 * bb.height];
}

// pdfjs's default miter limit, and the reach of a projecting cap's corner
// (sqrt 2 half-widths): a stroke can reach at most this many half-widths
// past its path, with any join and cap.
const DEFAULT_MITER_LIMIT = 10;
const SQUARE_CAP_REACH = Math.SQRT2;

/**
 * The colour (unit RGB) of the solid fill a text run sits on, from one page's
 * pdfjs operator list. `core` is the run's glyph interior in page space
 * (glyphCoreBox). Walks every painting operation in order: a later solid,
 * opaque, axis-aligned rectangle fill that fully covers `core` sets the
 * background; anything else that overlaps `core` (an image, a shading, a
 * pattern or unknown fill, a non-rectangular or partly covering fill, a
 * stroke that can reach it) makes it unknown. A stroke's reach is bounded
 * conservatively: the pen transformed by the CTM on each axis, times the
 * longest a miter join (the current miter limit) or a projecting cap can
 * extend past the path. Text drawn in a clipping render mode (Tr 4-7) also
 * makes it unknown: that clip is applied at ET and is not in the operator
 * list as a clip path. Untouched, the background is the
 * white page. Any transparency on the page (ca/CA < 1, a non-Normal blend
 * mode, a soft mask, a transparency group) returns null outright.
 *
 * With `text` (the operator indices of the run's first and last text show),
 * only what can affect this run counts. Transparency anywhere else on the
 * page no longer matters: a paint under transparency, or inside a
 * transparency group, makes the background unknown only if it overlaps
 * `core`, and the run's own shows drawn under transparency return null.
 * Anything painted over `core` from the run's first show on (between its
 * shows or after them, over the text) also returns null: it is not the
 * background, and it may cover the text.
 *
 * Clipping: a fill painted under a clip that does not wholly contain `core`
 * (any clip path that is not one rectangle containing it, or a Form XObject
 * whose /BBox does not) makes the background unknown if the fill touches
 * `core`, since its un-clipped extent no longer says what is under the
 * text. A clip that contains `core` (a page-sized clip, say) cannot change
 * what is painted there, so it is ignored.
 *
 * `plates` are the page's marked backplates (findMarkedBackplateBoxes in
 * contrast-backplate-marker.ts). A fill inside an Artifact or NinjaBackplate
 * sequence that is exactly one of them, and does not cover the whole of `core`, was drawn
 * behind some other run: it is skipped, so it neither makes this run's
 * background unknown nor stops the measurement. A plate that covers `core`
 * is this run's own backplate, and is its background like any other fill.
 */
export function solidBackgroundFromOperatorList(
  ops: PageOperatorList,
  core: Box,
  text?: { first: number; last: number },
  plates?: ReadonlyArray<PlateBox>,
): SolidBackground | null {
  let ctm: Mat = [1, 0, 0, 1, 0, 0];
  let fill: string | null = '#000000';
  let lineWidth = 1;
  let miterLimit = DEFAULT_MITER_LIMIT;
  let lineJoin = 0;
  // True while a clip that may cut into `core` is in effect.
  let clipped = false;
  let pendingClip = false;
  // Scoped mode only (`text` given): true while paint is composited with
  // transparency (ca/CA < 1, a blend mode, a soft mask, a group).
  let transparent = false;
  const stack: Array<{ ctm: Mat; fill: string | null; lineWidth: number; miterLimit: number; lineJoin: number; clipped: boolean; transparent: boolean }> = [];
  const push = (): void => { stack.push({ ctm, fill, lineWidth, miterLimit, lineJoin, clipped, transparent }); };
  const pop = (): void => { const g = stack.pop(); if (g) ({ ctm, fill, lineWidth, miterLimit, lineJoin, clipped, transparent } = g); };
  // One entry per open marked-content sequence: whether a marked backplate can be drawn in it.
  const marked: boolean[] = [];
  // Scoped mode: a paint whose extent overlaps `core`. Over the text, or
  // composited with transparency, it leaves no single known background.
  // Returns 'stop' (no measurement), 'unknown' (background unknown from
  // here) or 'paint' (handle as an opaque paint under the text).
  const scopedPaint = (i: number): 'stop' | 'unknown' | 'paint' => {
    if (!text) return 'paint';
    if (i >= text.first) return 'stop';
    return transparent ? 'unknown' : 'paint';
  };
  const clipContainsCore = (subpaths: Subpath[] | null): boolean =>
    subpaths !== null && subpaths.length === 1 && subpaths[0].isRect && contains(subpaths[0].box, core);
  // The page itself (white) until a fill covers the text.
  let bg: [number, number, number] | null = [1, 1, 1];
  let fromFill = false;

  const unitBox = (): Box => {
    const ps = [apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)];
    return [Math.min(...ps.map((p) => p[0])), Math.min(...ps.map((p) => p[1])), Math.max(...ps.map((p) => p[0])), Math.max(...ps.map((p) => p[1]))];
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i] as unknown[] | null;
    // The run's own shows, composited with transparency: its colour on the
    // page is not the fill colour.
    if (text && transparent && i >= text.first && i <= text.last && SHOW_TEXT_OPS.has(fn)) return null;
    switch (fn) {
      case OPS.save: push(); break;
      case OPS.restore: pop(); break;
      case OPS.transform: { const m = asMat(a); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectBegin: {
        push();
        const m = asMat(a?.[0]);
        if (m) ctm = mul(ctm, m);
        // The form's /BBox clips everything it paints.
        const bb = a?.[1] as ArrayLike<number> | null | undefined;
        if (bb && bb.length >= 4) {
          const ps = [apply(ctm, bb[0], bb[1]), apply(ctm, bb[2], bb[1]), apply(ctm, bb[2], bb[3]), apply(ctm, bb[0], bb[3])];
          const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
          for (const [x, y] of ps) { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); }
          if (!clipContainsCore([{ box, isRect: isAxisAlignedRect(ps, box), hasJoins: true }])) clipped = true;
        }
        break;
      }
      case OPS.clip:
      case OPS.eoClip:
        // The clip path is the next constructPath (painted with endPath or not).
        pendingClip = true;
        break;
      case OPS.paintFormXObjectEnd: pop(); break;
      case OPS.beginMarkedContent:
      case OPS.beginMarkedContentProps: {
        // The tag arrives as a string, or as a Name-like { name } object.
        const tag = a?.[0];
        const name = typeof tag === 'string' ? tag : (tag as { name?: unknown } | null | undefined)?.name;
        marked.push(typeof name === 'string' && BACKPLATE_SEQUENCE_TAGS.has(name));
        break;
      }
      case OPS.endMarkedContent: marked.pop(); break;
      case OPS.setLineWidth: lineWidth = typeof a?.[0] === 'number' ? (a[0] as number) : lineWidth; break;
      case OPS.setMiterLimit: miterLimit = typeof a?.[0] === 'number' ? (a[0] as number) : miterLimit; break;
      case OPS.setLineJoin: lineJoin = typeof a?.[0] === 'number' ? (a[0] as number) : lineJoin; break;
      case OPS.setTextRenderingMode:
        // A clipping render mode clips later painting to the glyphs (at ET,
        // not as an OPS.clip), so no fill's extent says what is under the text.
        if (typeof a?.[0] === 'number' && (a[0] as number) >= 4) return null;
        break;
      case OPS.setFillRGBColor: fill = typeof a?.[0] === 'string' ? (a[0] as string) : null; break;
      case OPS.setFillColorN:
      case OPS.setFillTransparent:
        fill = null; // a pattern, or nothing: no single known colour
        break;
      case OPS.setGState: {
        for (const entry of ((a?.[0] as unknown[]) ?? []) as Array<[string, unknown]>) {
          const [key, value] = entry;
          const isTransparent = ((key === 'ca' || key === 'CA') && typeof value === 'number' && value < 1)
            || (key === 'BM' && value !== 'source-over')
            || (key === 'SMask' && !!value);
          if (isTransparent && !text) return null;
          // Stays set until the graphics state is restored (conservative).
          if (isTransparent) transparent = true;
          if (key === 'LW' && typeof value === 'number') lineWidth = value;
          if (key === 'ML' && typeof value === 'number') miterLimit = value;
          if (key === 'LJ' && typeof value === 'number') lineJoin = value;
        }
        break;
      }
      case OPS.beginGroup:
        if (!text) return null;
        push();
        transparent = true;
        break;
      case OPS.endGroup:
        if (text) pop();
        break;
      case OPS.constructPath: {
        const paintOp = a?.[0];
        if (pendingClip) {
          pendingClip = false;
          if (!clipContainsCore(subpathsOf(ctm, a))) clipped = true;
        }
        if (paintOp === OPS.endPath) break;
        const isFill = paintOp === OPS.fill || paintOp === OPS.eoFill || paintOp === OPS.fillStroke || paintOp === OPS.eoFillStroke
          || paintOp === OPS.closeFillStroke || paintOp === OPS.closeEOFillStroke;
        const isStroke = paintOp === OPS.stroke || paintOp === OPS.closeStroke || paintOp === OPS.fillStroke
          || paintOp === OPS.eoFillStroke || paintOp === OPS.closeFillStroke || paintOp === OPS.closeEOFillStroke;
        const subpaths = subpathsOf(ctm, a);
        if (!subpaths) {
          // Unknown shape: unknown background if its overall extent touches the text.
          const mm = a?.[2] as ArrayLike<number> | null | undefined;
          if (mm && mm.length >= 4) {
            const p1 = apply(ctm, mm[0], mm[1]);
            const p2 = apply(ctm, mm[2], mm[3]);
            const ext: Box = [Math.min(p1[0], p2[0]), Math.min(p1[1], p2[1]), Math.max(p1[0], p2[0]), Math.max(p1[1], p2[1])];
            if (overlaps(ext, core)) {
              if (scopedPaint(i) === 'stop') return null;
              bg = null;
            }
          }
          break;
        }
        // Another run's marked backplate (see `plates` above): not paint
        // this run is measured against.
        if (plates && plates.length > 0 && isFill && !isStroke && subpaths.length === 1 && subpaths[0].isRect
          && marked.includes(true) && isMarkedPlate(subpaths[0].box, plates) && !contains(subpaths[0].box, core)) break;
        // Once any part of this path makes the background under the text
        // unknown, it stays unknown: B/b paint the stroke over the fill, so
        // the fill colour is not what is under a stroke that covers the text.
        let strokeCoversCore = false;
        if (isStroke) {
          // The pen (a disc of radius lineWidth/2 in user space) maps to an
          // ellipse whose page-space half extents are r*|(a,c)| across x and
          // r*|(b,d)| across y. A projecting cap, a bevel or round join, or a
          // right-angle miter (all of a rectangle's corners) reaches at most
          // sqrt 2 times that past the path; a miter join at a sharper corner,
          // up to the miter limit times. Joins are drawn in user space, so a
          // page-space rectangle counts as right-angled only under a CTM that
          // keeps angles (a shear can map a sharp corner to a square one). Any reach to the text, however thin
          // the stroke, makes the background unknown. (Width 0 is the
          // thinnest line a renderer draws, about one device pixel: not zero.)
          const r = Math.max(lineWidth, 0) / 2;
          const xScale = Math.hypot(ctm[0], ctm[2]);
          const yScale = Math.hypot(ctm[1], ctm[3]);
          const colA = Math.hypot(ctm[0], ctm[1]);
          const colB = Math.hypot(ctm[2], ctm[3]);
          const keepsAngles = Math.abs(colA - colB) <= 1e-6 * Math.max(colA, colB, 1)
            && Math.abs(ctm[0] * ctm[2] + ctm[1] * ctm[3]) <= 1e-6 * Math.max(colA * colB, 1);
          strokeCoversCore = subpaths.some((s) => {
            const rightAngled = s.isRect && keepsAngles;
            const reach = r * (lineJoin === 0 && s.hasJoins && !rightAngled ? Math.max(miterLimit, SQUARE_CAP_REACH) : SQUARE_CAP_REACH);
            const hx = Math.max(reach * xScale, 0.5);
            const hy = Math.max(reach * yScale, 0.5);
            if (!overlaps([s.box[0] - hx, s.box[1] - hy, s.box[2] + hx, s.box[3] + hy], core)) return false;
            // A right-angled rectangle's stroke paints only a band along its
            // edges: text wholly inside the band's inner edge is not under it.
            const inner: Box = [s.box[0] + hx, s.box[1] + hy, s.box[2] - hx, s.box[3] - hy];
            return !(rightAngled && inner[0] < inner[2] && inner[1] < inner[3] && strictlyInside(inner, core));
          });
          if (strokeCoversCore) {
            if (scopedPaint(i) === 'stop') return null;
            bg = null;
          }
        }
        if (isFill) {
          const touching = subpaths.filter((s) => overlaps(s.box, core));
          if (touching.length === 0) break;
          const scoped = scopedPaint(i);
          if (scoped === 'stop') return null;
          if (scoped === 'unknown') { bg = null; fromFill = true; break; }
          const rgb = fill ? hexToUnit(fill) : null;
          bg = !strokeCoversCore && !clipped && touching.length === 1 && touching[0].isRect && contains(touching[0].box, core) && rgb ? rgb : null;
          fromFill = true;
        }
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintSolidColorImageMask:
        if (overlaps(unitBox(), core)) {
          if (scopedPaint(i) === 'stop') return null;
          bg = null;
        }
        break;
      case OPS.shadingFill:
      case OPS.paintImageXObjectRepeat:
      case OPS.paintImageMaskXObjectRepeat:
      case OPS.paintImageMaskXObjectGroup:
      case OPS.paintInlineImageXObjectGroup:
        // Extent not tracked here: assume it reaches the text.
        if (scopedPaint(i) === 'stop') return null;
        bg = null;
        break;
      default: break;
    }
  }
  return bg ? { rgb: bg, fromFill } : null;
}

const SHOW_TEXT_OPS = new Set<number>([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);

/**
 * The fill colour pdfjs paints each text-show operator of the page's own
 * content stream with (Form XObject content excluded), in stream order: one
 * entry per Tj, TJ, ' and ", as unit RGB, or null where the fill is not a
 * single known colour (a pattern). This is the colour as rendered: pdfjs has
 * already converted CMYK, Separation, DeviceN, ICC and Indexed colours with
 * the page's own resources.
 */
export function textShowFillColors(ops: PageOperatorList): Array<[number, number, number] | null> {
  const out: Array<[number, number, number] | null> = [];
  let fill: string | null = '#000000';
  let formDepth = 0;
  const stack: Array<string | null> = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i] as unknown[] | null;
    if (fn === OPS.save) stack.push(fill);
    else if (fn === OPS.restore) { if (stack.length) fill = stack.pop() ?? null; }
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(fill); formDepth++; }
    else if (fn === OPS.paintFormXObjectEnd) { if (stack.length) fill = stack.pop() ?? null; formDepth = Math.max(0, formDepth - 1); }
    else if (fn === OPS.setFillRGBColor) fill = typeof a?.[0] === 'string' ? (a[0] as string) : null;
    else if (fn === OPS.setFillColorN || fn === OPS.setFillTransparent) fill = null;
    else if (SHOW_TEXT_OPS.has(fn) && formDepth === 0) out.push(fill ? hexToUnit(fill) : null);
  }
  return out;
}

/**
 * The operator-list index of each text show textShowFillColors reports, in
 * the same order (the page's own shows, not those inside Form XObjects).
 */
export function textShowOpIndices(ops: PageOperatorList): number[] {
  const out: number[] = [];
  let formDepth = 0;
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    if (fn === OPS.paintFormXObjectBegin) formDepth++;
    else if (fn === OPS.paintFormXObjectEnd) formDepth = Math.max(0, formDepth - 1);
    else if (SHOW_TEXT_OPS.has(fn) && formDepth === 0) out.push(i);
  }
  return out;
}

/** One page's pdfjs operator list (the parts this module reads). */
export interface PageOperatorList { fnArray: number[]; argsArray: unknown[] }

/** Loads a one-page PDF buffer in pdfjs and returns its operator list, or null on any failure. */
export async function operatorListOf(buffer: Buffer): Promise<PageOperatorList | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), ...PDFJS_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(1);
    try {
      const ops = await page.getOperatorList();
      return { fnArray: Array.from(ops.fnArray), argsArray: ops.argsArray as unknown[] };
    } finally {
      page.cleanup();
    }
  } catch (err) {
    logger.debug(`[ContrastSolidBackground] operator list failed (treated as unknown): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (pdfjsDoc) await pdfjsDoc.destroy().catch(() => undefined);
  }
}

/** One pdfjs text item: left edge and baseline (PDF points, bottom-left origin), width, and font size. */
export interface PageTextItem { x: number; baselineY: number; width: number; height: number }

/**
 * Every non-blank pdfjs text item on page 1 of a one-page PDF buffer, or null
 * on any failure. Positions are read from each item's transform as is, so
 * they are right for an unrotated page only.
 */
export async function textItemsOf(buffer: Buffer): Promise<PageTextItem[] | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), ...PDFJS_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(1);
    try {
      const text = await page.getTextContent();
      const out: PageTextItem[] = [];
      for (const raw of text.items) {
        if (!('str' in raw) || !raw.str.trim()) continue;
        const t = raw.transform as number[];
        out.push({ x: t[4], baselineY: t[5], width: raw.width, height: Math.hypot(t[2], t[3]) });
      }
      return out;
    } finally {
      page.cleanup();
    }
  } catch (err) {
    logger.debug(`[ContrastSolidBackground] text content failed (treated as unknown): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (pdfjsDoc) await pdfjsDoc.destroy().catch(() => undefined);
  }
}

/**
 * The solid fill under a text run on page 1 of `singlePageBuffer`, or null
 * when it is not one known solid, opaque fill (see
 * solidBackgroundFromOperatorList).
 */
export async function findSolidBackgroundUnder(
  singlePageBuffer: Buffer,
  boundingBox: { x: number; y: number; width: number; height: number; pageHeight: number }
): Promise<SolidBackground | null> {
  if (!(boundingBox.width > 0) || !(boundingBox.height > 0)) return null;
  const ops = await operatorListOf(singlePageBuffer);
  return ops ? solidBackgroundFromOperatorList(ops, glyphCoreBox(boundingBox)) : null;
}

/** findSolidBackgroundUnder on an operator list already in hand (e.g. cached per page). */
export function findSolidBackgroundInOperatorList(
  ops: PageOperatorList,
  boundingBox: { x: number; y: number; width: number; height: number; pageHeight: number },
  plates?: ReadonlyArray<PlateBox>,
): SolidBackground | null {
  if (!(boundingBox.width > 0) || !(boundingBox.height > 0)) return null;
  return solidBackgroundFromOperatorList(ops, glyphCoreBox(boundingBox), undefined, plates);
}

/** Bound on pdfjsRenderedFillRgb's cache; the oldest entry goes first. */
export const RENDERED_FILL_CACHE_MAX = 256;
const renderedFillCache = new Map<string, [number, number, number] | null>();

/** For tests: the number of colour operators currently cached by pdfjsRenderedFillRgb. */
export const renderedFillCacheSize = (): number => renderedFillCache.size;

/**
 * The RGB pdfjs renders for a device fill-colour operator (`g`, `rg` or `k`
 * text, e.g. `0 0 0 1 k`). pdfjs (like Acrobat) converts DeviceCMYK through a
 * press-like model rather than the naive 1 - c - k formula -- 100% K renders
 * as a slightly warm near-black, not #000000 -- so a contrast check of a CMYK
 * fix colour must use what is actually rendered. Asked of pdfjs itself, on a
 * one-rectangle page; cached per operator text.
 */
export async function pdfjsRenderedFillRgb(colorOp: string): Promise<[number, number, number] | null> {
  if (!/^[\d.\s]+(g|rg|k)$/.test(colorOp.trim())) return null;
  const cached = renderedFillCache.get(colorOp);
  if (cached !== undefined) return cached;
  let result: [number, number, number] | null = null;
  try {
    const doc = await PDFDocument.create();
    doc.addPage([10, 10]);
    writePageContent(doc, 1, `${colorOp}\n0 0 10 10 re f\n`);
    const ops = await operatorListOf(Buffer.from(await doc.save()));
    if (ops) {
      for (let i = 0; i < ops.fnArray.length; i++) {
        if (ops.fnArray[i] === OPS.setFillRGBColor) {
          const hex = (ops.argsArray[i] as unknown[] | null)?.[0];
          result = typeof hex === 'string' ? hexToUnit(hex) : null;
        }
      }
    }
  } catch (err) {
    logger.debug(`[ContrastSolidBackground] rendered colour of "${colorOp}" failed (treated as unknown): ${err instanceof Error ? err.message : String(err)}`);
    result = null;
  }
  if (renderedFillCache.size >= RENDERED_FILL_CACHE_MAX) {
    const oldest = renderedFillCache.keys().next().value;
    if (oldest !== undefined) renderedFillCache.delete(oldest);
  }
  renderedFillCache.set(colorOp, result);
  return result;
}
