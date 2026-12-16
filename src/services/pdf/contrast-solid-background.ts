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
const contains = (outer: Box, inner: Box): boolean =>
  inner[0] >= outer[0] - 0.01 && inner[1] >= outer[1] - 0.01 && inner[2] <= outer[2] + 0.01 && inner[3] <= outer[3] + 0.01;

/** pdfjs 5 path-data op codes (DrawOPS) and the number of coordinates each carries. */
const DRAW_ARGS: Record<number, number> = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 };
const DRAW_MOVE_TO = 0;

interface Subpath { box: Box; isRect: boolean }

/** A solid background: its colour (unit RGB), and whether a fill set it (false: the bare white page). */
export interface SolidBackground { rgb: [number, number, number]; fromFill: boolean }

/**
 * Each subpath of a constructPath in page space, and whether it is an
 * axis-aligned rectangle (every point on a corner of its own box). Null when
 * the path data is not in the expected form.
 */
function subpathsOf(ctm: Mat, args: unknown[] | null): Subpath[] | null {
  const data = (args?.[1] as unknown[] | undefined)?.[0] as ArrayLike<number> | null | undefined;
  if (!data || typeof data.length !== 'number' || data.length === 0) return null;
  const out: Subpath[] = [];
  let pts: Array<[number, number]> = [];
  const flush = (): void => {
    if (pts.length >= 2) {
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const onCorner = (p: [number, number]): boolean =>
        (Math.abs(p[0] - box[0]) < 0.01 || Math.abs(p[0] - box[2]) < 0.01) && (Math.abs(p[1] - box[1]) < 0.01 || Math.abs(p[1] - box[3]) < 0.01);
      out.push({ box, isRect: pts.every(onCorner) });
    }
    pts = [];
  };
  for (let k = 0; k < data.length;) {
    const op = data[k];
    const n = DRAW_ARGS[op];
    if (n === undefined || k + n >= data.length) return null;
    if (op === DRAW_MOVE_TO) flush();
    // Curves (op 2/3) put control points in pts too; they are never on all
    // four corners of a real curve's box, so a curved shape is never "isRect".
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

/** The interior of a glyph run, from an audit bounding box (x at the run start, y = pageHeight - baseline, height = font size). */
export function glyphCoreBox(bb: { x: number; y: number; width: number; height: number; pageHeight: number }): Box {
  const baseline = bb.pageHeight - bb.y;
  return [bb.x + 0.1 * bb.width, baseline + 0.15 * bb.height, bb.x + 0.9 * bb.width, baseline + 0.55 * bb.height];
}

/**
 * The colour (unit RGB) of the solid fill a text run sits on, from one page's
 * pdfjs operator list. `core` is the run's glyph interior in page space
 * (glyphCoreBox). Walks every painting operation in order: a later solid,
 * opaque, axis-aligned rectangle fill that fully covers `core` sets the
 * background; anything else that overlaps `core` (an image, a shading, a
 * pattern or unknown fill, a non-rectangular or partly covering fill, a
 * stroke wider than 1 pt) makes it unknown. Untouched, the background is the
 * white page. Any transparency on the page (ca/CA < 1, a non-Normal blend
 * mode, a soft mask, a transparency group) returns null outright.
 */
export function solidBackgroundFromOperatorList(
  ops: PageOperatorList,
  core: Box
): SolidBackground | null {
  let ctm: Mat = [1, 0, 0, 1, 0, 0];
  let fill: string | null = '#000000';
  let lineWidth = 1;
  const stack: Array<{ ctm: Mat; fill: string | null; lineWidth: number }> = [];
  const pop = (): void => { const g = stack.pop(); if (g) ({ ctm, fill, lineWidth } = g); };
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
    switch (fn) {
      case OPS.save: stack.push({ ctm, fill, lineWidth }); break;
      case OPS.restore: pop(); break;
      case OPS.transform: { const m = asMat(a); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectBegin: { stack.push({ ctm, fill, lineWidth }); const m = asMat(a?.[0]); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectEnd: pop(); break;
      case OPS.setLineWidth: lineWidth = typeof a?.[0] === 'number' ? (a[0] as number) : lineWidth; break;
      case OPS.setFillRGBColor: fill = typeof a?.[0] === 'string' ? (a[0] as string) : null; break;
      case OPS.setFillColorN:
      case OPS.setFillTransparent:
        fill = null; // a pattern, or nothing: no single known colour
        break;
      case OPS.setGState: {
        for (const entry of ((a?.[0] as unknown[]) ?? []) as Array<[string, unknown]>) {
          const [key, value] = entry;
          if ((key === 'ca' || key === 'CA') && typeof value === 'number' && value < 1) return null;
          if (key === 'BM' && value !== 'source-over') return null;
          if (key === 'SMask' && value) return null;
          if (key === 'LW' && typeof value === 'number') lineWidth = value;
        }
        break;
      }
      case OPS.beginGroup:
        return null;
      case OPS.constructPath: {
        const paintOp = a?.[0];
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
            if (overlaps(ext, core)) bg = null;
          }
          break;
        }
        if (isStroke) {
          const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
          const half = (lineWidth * scale) / 2;
          if (lineWidth * scale > 1 && subpaths.some((s) => overlaps([s.box[0] - half, s.box[1] - half, s.box[2] + half, s.box[3] + half], core))) bg = null;
        }
        if (isFill) {
          const touching = subpaths.filter((s) => overlaps(s.box, core));
          if (touching.length === 0) break;
          const rgb = fill ? hexToUnit(fill) : null;
          bg = touching.length === 1 && touching[0].isRect && contains(touching[0].box, core) && rgb ? rgb : null;
          fromFill = true;
        }
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintSolidColorImageMask:
        if (overlaps(unitBox(), core)) bg = null;
        break;
      case OPS.shadingFill:
      case OPS.paintImageXObjectRepeat:
      case OPS.paintImageMaskXObjectRepeat:
      case OPS.paintImageMaskXObjectGroup:
      case OPS.paintInlineImageXObjectGroup:
        bg = null; // extent not tracked here: assume it reaches the text
        break;
      default: break;
    }
  }
  return bg ? { rgb: bg, fromFill } : null;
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
  boundingBox: { x: number; y: number; width: number; height: number; pageHeight: number }
): SolidBackground | null {
  if (!(boundingBox.width > 0) || !(boundingBox.height > 0)) return null;
  return solidBackgroundFromOperatorList(ops, glyphCoreBox(boundingBox));
}

const renderedFillCache = new Map<string, [number, number, number] | null>();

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
  } catch {
    result = null;
  }
  renderedFillCache.set(colorOp, result);
  return result;
}
