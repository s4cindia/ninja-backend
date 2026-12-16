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

export async function extractPageGridGeometry(page: pdfjsLib.PDFPageProxy): Promise<PageGridGeometry> {
  const ops = await page.getOperatorList();
  const segs: Box[] = [];
  const fills: Box[] = [];
  const bands: Box[] = [];
  let ctm: Mat = [1, 0, 0, 1, 0, 0];
  const stack: Mat[] = [];
  let fill: unknown = null;
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i] as unknown[] | null;
    switch (fn) {
      case OPS.save: stack.push(ctm); break;
      case OPS.restore: ctm = stack.pop() ?? ctm; break;
      case OPS.transform: { const m = asMat(a); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectBegin: { stack.push(ctm); const m = asMat(a?.[0]); if (m) ctm = mul(ctm, m); break; }
      case OPS.paintFormXObjectEnd: ctm = stack.pop() ?? ctm; break;
      case OPS.setFillRGBColor: fill = a?.[0] ?? a; break;
      case OPS.constructPath: {
        const paintOp = a?.[0];
        const mm = a?.[2] as ArrayLike<number> | undefined;
        if (!mm || mm.length < 4 || paintOp === OPS.endPath) break;
        const p1 = apply(ctm, mm[0], mm[1]);
        const p2 = apply(ctm, mm[2], mm[3]);
        const box: Box = [Math.min(p1[0], p2[0]), Math.min(p1[1], p2[1]), Math.max(p1[0], p2[0]), Math.max(p1[1], p2[1])];
        const w = box[2] - box[0];
        const h = box[3] - box[1];
        const isFill = paintOp === OPS.fill || paintOp === OPS.eoFill || paintOp === OPS.fillStroke || paintOp === OPS.eoFillStroke
          || paintOp === OPS.closeFillStroke || paintOp === OPS.closeEOFillStroke;
        if ((h <= 2.5 && w > 8) || (w <= 2.5 && h > 8)) segs.push(box);
        else if (isFill && h > 4 && w > 20 && !isWhite(fill)) fills.push(box);
        // Thick filled bars, for the full-width rule check (hasFullWidthRuleInBbox); the grid planner ignores these.
        if (isFill && h > 2.5 && w > h && w > 8 && !isWhite(fill)) bands.push(box);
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
