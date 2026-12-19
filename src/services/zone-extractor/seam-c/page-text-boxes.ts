import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PageTextBoxes, TextBox } from './reading-order';

// Seam C -- glyph boxes for reading order's column gutters (reading-order.ts,
// findTextGutter). One pdfjs text pass over the document; each upright text
// item becomes a box in the zones' frame: points from the top-left of the
// page's visible box (pdfjs's page.view, the CropBox), the same frame as
// zoneToDevice reads detector bboxes in.

/** Rotated or skewed items run across lines and columns; they are left out. */
const MAX_SKEW = 0.05;

interface TextItemLike { str?: string; transform?: number[]; width?: number }

/** Boxes for one page's pdfjs text items. `view` is pdfjs's page.view [x0, y0, x1, y1]. */
export function textBoxesFromItems(items: readonly unknown[], view: readonly number[]): TextBox[] {
  const out: TextBox[] = [];
  const left = view[0];
  const top = view[3];
  for (const raw of items) {
    const item = raw as TextItemLike;
    if (!item.str || !item.str.trim() || !item.transform) continue;
    const [a, b, c, d, x, y] = item.transform;
    if (!(a > 0) || !(d > 0) || Math.abs(b) > MAX_SKEW * a || Math.abs(c) > MAX_SKEW * d) continue;
    const width = item.width ?? 0;
    if (!(width > 0)) continue;
    const baseline = top - y;
    out.push({ x0: x - left, x1: x - left + width, y0: baseline - 0.8 * d, y1: baseline + 0.2 * d });
  }
  return out;
}

/**
 * Upright glyph boxes for every page of a PDF, keyed by 1-based page number.
 * A page whose text cannot be read gets no entry (reading order then falls
 * back to zone gaps on that page).
 */
export async function collectPageTextBoxes(pdfBuffer: Uint8Array): Promise<PageTextBoxes> {
  const out = new Map<number, TextBox[]>();
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        out.set(n, textBoxesFromItems(content.items, page.view));
      } catch {
        // leave the page out
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await doc.destroy();
  }
  return out;
}
