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

/** Boxes for one page's pdfjs text items. `view` is pdfjs's page.view [x0, y0, x1, y1]. */
export function textBoxesFromItems(items: readonly unknown[], view: readonly number[]): TextBox[] {
  const out: TextBox[] = [];
  const left = view[0];
  const top = view[3];
  for (const raw of items) {
    const item = raw as TextItemLike;
    if (!item.str || !item.str.trim() || !item.transform) continue;
    if (!isUpright(item.transform)) continue;
    const [, , , d, x, y] = item.transform;
    const width = item.width ?? 0;
    if (!(width > 0)) continue;
    const baseline = top - y;
    out.push({ x0: x - left, x1: x - left + width, y0: baseline - 0.8 * d, y1: baseline + 0.2 * d });
  }
  return out;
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
          out.set(n, textBoxesFromItems(content.items, page.view));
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
    logger.warn(`[SeamC] column gutters skipped on ${skipped.length} page(s) (rotated, text not upright, or over the text limits), ordering by zone gaps: ${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? ', ...' : ''}`);
  }
  return out;
}
