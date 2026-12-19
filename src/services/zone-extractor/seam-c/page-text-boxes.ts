import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { logger } from '../../../lib/logger';
import type { PageTextBoxes, TextBox } from './reading-order';

// Seam C -- glyph boxes for reading order's column gutters (reading-order.ts,
// findTextGutter). One pdfjs text pass over the document; each upright text
// item becomes a box in the zones' frame: points from the top-left of the
// page's visible box (pdfjs's page.view, the CropBox), the same frame as
// zoneToDevice reads detector bboxes in.

/** Rotated or skewed items run across lines and columns; they are left out. */
const MAX_SKEW = 0.05;

interface TextItemLike { str?: string; transform?: number[]; width?: number }

const isUpright = (t: readonly number[]): boolean => {
  const [a, b, c, d] = t;
  return a > 0 && d > 0 && Math.abs(b) <= MAX_SKEW * a && Math.abs(c) <= MAX_SKEW * d;
};

/**
 * A page drawn sideways or upside down: more than this share of its text
 * items are not upright. Its glyph boxes are left out entirely (reading order
 * falls back to zone gaps): the upright remainder would show false gutters.
 */
const MAX_NON_UPRIGHT_SHARE = 0.5;

/**
 * Whether the page's glyph boxes can be used for column gutters: the page has
 * no /Rotate (pdfjs's text and view are in the unrotated page space, the
 * detector's boxes in the rendered one) and most of its text is upright.
 */
export function pageTextUsable(rotate: number, items: readonly unknown[]): 'ok' | 'rotated' | 'non-upright' {
  if (((rotate % 360) + 360) % 360 !== 0) return 'rotated';
  let text = 0;
  let sideways = 0;
  for (const raw of items) {
    const item = raw as TextItemLike;
    if (!item.str || !item.str.trim() || !item.transform) continue;
    text++;
    if (!isUpright(item.transform)) sideways++;
  }
  return text > 0 && sideways > MAX_NON_UPRIGHT_SHARE * text ? 'non-upright' : 'ok';
}

/** A glyph taller than this many page heights is not text a reader sees (a degenerate text matrix); it is dropped. */
const MAX_GLYPH_PAGE_HEIGHTS = 1;

/**
 * The page's glyph boxes must lie within this many page heights (and widths)
 * of each other; past that the geometry is not a page's text and the page is
 * left out (zone-gap ordering).
 */
const MAX_TEXT_EXTENT_PAGES = 3;

/**
 * Boxes for one page's pdfjs text items. `view` is pdfjs's page.view [x0, y0, x1, y1].
 * Items taller than the page (MAX_GLYPH_PAGE_HEIGHTS) are dropped.
 */
export function textBoxesFromItems(items: readonly unknown[], view: readonly number[]): TextBox[] {
  const out: TextBox[] = [];
  const left = view[0];
  const top = view[3];
  const maxGlyph = MAX_GLYPH_PAGE_HEIGHTS * Math.abs(view[3] - view[1]);
  for (const raw of items) {
    const item = raw as TextItemLike;
    if (!item.str || !item.str.trim() || !item.transform) continue;
    if (!isUpright(item.transform)) continue;
    const [, , , d, x, y] = item.transform;
    if (!(d <= maxGlyph)) continue;
    const width = item.width ?? 0;
    if (!(width > 0) || !Number.isFinite(width) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const baseline = top - y;
    out.push({ x0: x - left, x1: x - left + width, y0: baseline - 0.8 * d, y1: baseline + 0.2 * d });
  }
  return out;
}

/**
 * Whether the page's glyph boxes span a believable area: within
 * MAX_TEXT_EXTENT_PAGES page heights vertically and page widths horizontally.
 */
export function textExtentReasonable(boxes: readonly TextBox[], view: readonly number[]): boolean {
  if (boxes.length === 0) return true;
  let y0 = Infinity; let y1 = -Infinity; let x0 = Infinity; let x1 = -Infinity;
  for (const t of boxes) {
    if (t.y0 < y0) y0 = t.y0;
    if (t.y1 > y1) y1 = t.y1;
    if (t.x0 < x0) x0 = t.x0;
    if (t.x1 > x1) x1 = t.x1;
  }
  return y1 - y0 <= MAX_TEXT_EXTENT_PAGES * Math.abs(view[3] - view[1]) && x1 - x0 <= MAX_TEXT_EXTENT_PAGES * Math.abs(view[2] - view[0]);
}

/** Per-page limits on the text pass. A page over either is left out: reading order falls back to zone gaps there. */
export interface PageTextLimits {
  /** Most text items a page may have (per-glyph text, OCR layers, dense tables). */
  maxItemsPerPage: number;
  /** Longest a page's text extraction may take, ms. */
  pageTimeoutMs: number;
}

export const DEFAULT_PAGE_TEXT_LIMITS: PageTextLimits = { maxItemsPerPage: 20_000, pageTimeoutMs: 5_000 };

const TIMED_OUT = Symbol('timed out');

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  work.catch(() => undefined); // a late rejection after the timeout must not go unhandled
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Upright glyph boxes for every page of a PDF, keyed by 1-based page number.
 * A page with /Rotate or mostly non-upright text (pageTextUsable), whose text
 * cannot be read, or that exceeds `limits`, gets no entry
 * (reading order then falls back to zone gaps on that page); each such page
 * is logged.
 */
export async function collectPageTextBoxes(pdfBuffer: Uint8Array, limits: PageTextLimits = DEFAULT_PAGE_TEXT_LIMITS): Promise<PageTextBoxes> {
  const out = new Map<number, TextBox[]>();
  const skipped: string[] = [];
  // pdfjs may transfer (detach) the buffer it is given; the caller still needs its copy.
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
        if (((page.rotate % 360) + 360) % 360 !== 0) {
          skipped.push(`${n} (rotated)`);
          continue;
        }
        const content = await withTimeout(page.getTextContent(), limits.pageTimeoutMs);
        if (content === TIMED_OUT) {
          skipped.push(`${n} (over ${limits.pageTimeoutMs} ms)`);
        } else if (content.items.length > limits.maxItemsPerPage) {
          skipped.push(`${n} (${content.items.length} text items)`);
        } else if (pageTextUsable(page.rotate, content.items) !== 'ok') {
          skipped.push(`${n} (text not upright)`);
        } else {
          const boxes = textBoxesFromItems(content.items, page.view);
          if (textExtentReasonable(boxes, page.view)) out.set(n, boxes);
          else skipped.push(`${n} (text geometry out of range)`);
        }
      } catch (err) {
        logger.debug(`[SeamC] page ${n}: text unreadable for column gutters, ordering by zone gaps: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await doc.destroy();
  }
  if (skipped.length > 0) {
    logger.warn(`[SeamC] column gutters skipped on ${skipped.length} page(s) (rotated, text not upright or out of range, or over the text limits), ordering by zone gaps: ${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? ', ...' : ''}`);
  }
  return out;
}
