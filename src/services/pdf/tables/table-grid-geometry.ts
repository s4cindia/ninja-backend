/**
 * Extracts what table-grid-plan.ts needs from one page via pdfjs: thin paths
 * (rules), non-white filled rectangles (shading) and positioned text runs with
 * their MCID and boldness.
 *
 * pdfjs 5 operator list: constructPath args are [paint op, path data, minMax],
 * minMax in user space before the CTM, so the CTM (save/restore/transform and
 * Form XObject matrices) is tracked here.
 */
import type * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Box, GridTextItem, PageGridGeometry } from './table-grid-plan';

type Mat = [number, number, number, number, number, number];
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

const BOLD_FONT = /bold|black|heavy|semibold|demi|[-,]b$|bd$/i;

/** pdfjs reports fill colours as '#rrggbb' (or an RGB triple). White fills are page background, not shading. */
function isWhite(fill: unknown): boolean {
  if (typeof fill === 'string') return /^#?(f[a-f0-9]){3}$/i.test(fill);
  if (fill && typeof fill === 'object' && 'length' in fill) {
    const v = Array.from(fill as ArrayLike<number>);
    return v.length >= 3 && v.slice(0, 3).every((n) => n >= 250);
  }
  return false;
}

interface PdfjsTextItem { str?: string; transform?: number[]; width?: number; type?: string; id?: string; fontName?: string }

/** Above this many subpaths in one path, the hole check is skipped (it is quadratic). */
const MAX_HOLE_CHECK_SUBPATHS = 200;

/** True when inner lies within outer (0.01 pt tolerance). */
const containsBox = (outer: Box, inner: Box): boolean =>
  inner[0] >= outer[0] - 0.01 && inner[1] >= outer[1] - 0.01 && inner[2] <= outer[2] + 0.01 && inner[3] <= outer[3] + 0.01;

/** pdfjs 5 path-data op codes (DrawOPS) and the number of coordinates each carries. */
const DRAW_ARGS: Record<number, number> = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 };
const DRAW_MOVE_TO = 0;

/**
 * Page-space box of each subpath of a constructPath (a new subpath starts at
 * every moveTo), so several rules or bars drawn in one path are measured one
 * by one rather than as one tall box. Curve control points are included, as
 * pdfjs's own minMax does. Falls back to the path's minMax when the path data
 * is missing or not in the expected form. Exported for tests.
 */
export function subpathBoxes(ctm: Mat, args: unknown[] | null): Box[] {
  const data = (args?.[1] as unknown[] | undefined)?.[0] as ArrayLike<number> | null | undefined;
  const boxes: Box[] = [];
  let parsed = false;
  if (data && typeof data.length === 'number' && data.length > 0) {
    parsed = true;
    let cur: Box | null = null;
    let points = 0;
    const flush = (): void => { if (cur && points >= 2) boxes.push(cur); cur = null; points = 0; };
    for (let k = 0; k < data.length;) {
      const op = data[k];
      const n = DRAW_ARGS[op];
      // An op's coordinates sit at k+1 .. k+n.
      if (n === undefined || k + n >= data.length) { parsed = false; break; }
      if (op === DRAW_MOVE_TO) flush();
      for (let j = 0; j < n; j += 2) {
        const [x, y] = apply(ctm, data[k + 1 + j], data[k + 2 + j]);
        cur = cur ? [Math.min(cur[0], x), Math.min(cur[1], y), Math.max(cur[2], x), Math.max(cur[3], y)] : [x, y, x, y];
        points++;
      }
      k += 1 + n;
    }
    if (parsed) flush();
  }
  if (parsed) return boxes;
  const mm = args?.[2] as ArrayLike<number> | null | undefined;
  if (!mm || mm.length < 4) return [];
  const p1 = apply(ctm, mm[0], mm[1]);
  const p2 = apply(ctm, mm[2], mm[3]);
  return [[Math.min(p1[0], p2[0]), Math.min(p1[1], p2[1]), Math.max(p1[0], p2[0]), Math.max(p1[1], p2[1])]];
}

export async function extractPageGridGeometry(page: pdfjsLib.PDFPageProxy): Promise<PageGridGeometry> {
  const ops = await page.getOperatorList();
  const segs: Box[] = [];
  const fills: Box[] = [];
  const bands: Box[] = [];
  let ctm: Mat = [1, 0, 0, 1, 0, 0];
  let fill: unknown = null;
  // q/Q and Form XObjects save and restore the fill colour along with the CTM.
  const stack: Array<{ ctm: Mat; fill: unknown }> = [];
  const pop = (): void => { const g = stack.pop(); if (g) ({ ctm, fill } = g); };
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i] as unknown[] | null;
    switch (fn) {
      case OPS.save: stack.push({ ctm, fill }); break;
      case OPS.restore: pop(); break;
      case OPS.transform: { const m = asMat(a); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectBegin: { stack.push({ ctm, fill }); const m = asMat(a?.[0]); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectEnd: pop(); break;
      // pdfjs's evaluator turns g, k, rg and sc/scn in a non-pattern colour
      // space into setFillRGBColor ('#rrggbb'), so this one case covers them.
      // Pattern fills (setFillColorN with a pattern) and setFillTransparent are
      // not tracked: the last plain colour stays in effect, so a white pattern
      // fill is not recognised as white.
      case OPS.setFillRGBColor: fill = a?.[0] ?? a; break;
      case OPS.constructPath: {
        const paintOp = a?.[0];
        if (paintOp === OPS.endPath) break;
        const isFill = paintOp === OPS.fill || paintOp === OPS.eoFill || paintOp === OPS.fillStroke || paintOp === OPS.eoFillStroke
          || paintOp === OPS.closeFillStroke || paintOp === OPS.closeEOFillStroke;
        const isStroke = paintOp === OPS.stroke || paintOp === OPS.closeStroke || paintOp === OPS.fillStroke
          || paintOp === OPS.eoFillStroke || paintOp === OPS.closeFillStroke || paintOp === OPS.closeEOFillStroke;
        const boxes = subpathBoxes(ctm, a);
        const checkHoles = boxes.length <= MAX_HOLE_CHECK_SUBPATHS;
        for (let bi = 0; bi < boxes.length; bi++) {
          const box = boxes[bi];
          const w = box[2] - box[0];
          const h = box[3] - box[1];
          // In a filled path, a subpath inside another subpath of the same path
          // is a hole (even-odd, or nonzero with opposite winding) or lies in
          // area already painted: never a bar of its own. Only its stroke, if
          // the path is stroked, is drawn as a separate line.
          // (Of two identical subpaths, only the later one is treated as inner.)
          // The check is quadratic in the subpath count, so it is skipped for a
          // path with more than MAX_HOLE_CHECK_SUBPATHS subpaths (a map or chart
          // drawn as one path, not a table rule).
          const inner = isFill && checkHoles && boxes.some((o, oi) => oi !== bi && containsBox(o, box) && (oi < bi || !containsBox(box, o)));
          if (inner && !isStroke) continue;
          const thin = (h <= 2.5 && w > 8) || (w <= 2.5 && h > 8);
          if (thin) segs.push(box);
          if (inner) continue;
          if (!thin && isFill && h > 4 && w > 20 && !isWhite(fill)) fills.push(box);
          // Thick filled bars, for the full-width rule check (hasFullWidthRuleInBbox); the grid planner ignores these.
          if (isFill && h > 2.5 && w > h && w > 8 && !isWhite(fill)) bands.push(box);
        }
        break;
      }
      default: break;
    }
  }

  const fontNameOf = (id: string | undefined): string => {
    if (!id) return '';
    try {
      return page.commonObjs.has(id) ? String((page.commonObjs.get(id) as { name?: string })?.name ?? '') : '';
    } catch {
      return '';
    }
  };
  const content = await page.getTextContent({ includeMarkedContent: true });
  const items: GridTextItem[] = [];
  const mcStack: Array<number | null> = [];
  for (const it of content.items as PdfjsTextItem[]) {
    if (it.type === 'beginMarkedContentProps' || it.type === 'beginMarkedContent') {
      const m = it.id ? /_mc(\d+)$/.exec(it.id) : null;
      mcStack.push(m ? Number(m[1]) : null);
      continue;
    }
    if (it.type === 'endMarkedContent') { mcStack.pop(); continue; }
    const str = it.str?.trim();
    if (!str || !it.transform) continue;
    const [a, b, c, d, e, f] = it.transform;
    let mcid: number | null = null;
    for (let k = mcStack.length - 1; k >= 0; k--) if (mcStack[k] !== null) { mcid = mcStack[k]; break; }
    items.push({
      e, f, w: it.width ?? 0,
      b: b / (Math.hypot(a, b) || 1),
      size: Math.hypot(c, d) || Math.hypot(a, b),
      rotated: Math.abs(b) > 0.01 || Math.abs(c) > 0.01,
      bold: BOLD_FONT.test(fontNameOf(it.fontName)),
      mcid,
      chars: str.length,
    });
  }
  return { segs, fills, bands, items };
}
