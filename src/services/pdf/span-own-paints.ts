/**
 * A picture of one content-stream span's own paints, with nothing else on the page drawn: for Tier 2 of the
 * ARTIFACT-SWALLOWS-CONTENT-COMPLEX check (ai-analysis.service.ts), which asks a vision model whether a span's
 * drawing is meaningful. A crop of the normal page render showed whatever else lies in the span's box -- body text,
 * photos -- and the model judged that, not the span (two small marks far apart give a tall box that is mostly text).
 *
 * ownPaintsContent keeps the whole stream's graphics state (q/Q, cm, colours, line styles, clipping, text state,
 * marked content) so the span paints exactly as it does on the page, but outside the span it paints nothing: a path
 * painting operator becomes `n` (the path still sets any clip it was built for), and text shows, XObjects, shadings
 * and inline images are dropped. The page is copied into a one-page document with that stream and rendered on white,
 * with its annotations removed and annotation rendering off, so no annotation appearance is drawn over the span.
 * A picture that comes out blank or near-uniform (nearUniform: light art whose dark backdrop lay outside the span,
 * say) is flagged, so the caller judges the normal render instead.
 */

import { createHash } from 'crypto';
import { PDFDocument, PDFName } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { decodePageContent, writePageContent } from './pdf-content-stream-io';
import { tokenizeSkippingInlineImageData } from './mcid-bounding-box';
import { SOFT_MASK_LOAD_OPTIONS } from './pdfjs-soft-mask-support';

/** Path painting operators: outside the span each becomes `n` (end the path, paint nothing). */
const PATH_PAINT_OPS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
/** Text shows: dropped outside the span. `'` and `"` also move to the next line, so they leave a `T*`. */
const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);
/** XObjects and shadings: dropped outside the span. */
const OTHER_PAINT_OPS = new Set(['Do', 'sh']);

/**
 * `content` with every paint outside `range` (offsets into `content`; an operator belongs to the span when it starts
 * in [start, end)) removed, and every operator inside kept as is. Graphics and text state, clipping and marked content
 * are kept everywhere.
 */
export function ownPaintsContent(content: string, range: { start: number; end: number }): string {
  const tokens = tokenizeSkippingInlineImageData(content);
  const out: string[] = [];
  const inside = (at: number): boolean => at >= range.start && at < range.end;
  // An operator's operands, as the source text of their runs between comments: a comment is dropped, never copied,
  // since copied without the newline that ends it, it would swallow the operator rebuilt after it.
  const operandRuns: string[] = [];
  let runStart: number | null = null;
  let runEnd = 0;
  const closeRun = (): void => {
    if (runStart !== null) operandRuns.push(content.slice(runStart, runEnd));
    runStart = null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t === 'c') {
      closeRun(); // a comment paints nothing
      continue;
    }
    if (tk.t !== 'op') {
      if (runStart === null) runStart = tk.start;
      runEnd = tk.end;
      continue;
    }
    closeRun();
    const operands = operandRuns.join(' ').trim();
    operandRuns.length = 0;
    const op = tk.v;
    if (op === 'BI') {
      // An inline image runs to its EI (its data is blanked in `tokens`, so no data byte reads as an operator).
      let j = i + 1;
      while (j < tokens.length && !(tokens[j].t === 'op' && tokens[j].v === 'EI')) j++;
      const end = j < tokens.length ? tokens[j].end : content.length;
      if (inside(tk.start)) out.push(content.slice(tk.start, end));
      i = j;
      continue;
    }
    if (inside(tk.start)) {
      out.push(operands ? `${operands} ${op}` : op);
    } else if (PATH_PAINT_OPS.has(op)) {
      out.push('n');
    } else if (TEXT_SHOW_OPS.has(op)) {
      if (op !== 'Tj' && op !== 'TJ') out.push('T*');
    } else if (!OTHER_PAINT_OPS.has(op)) {
      out.push(operands ? `${operands} ${op}` : op);
    }
  }
  return out.join('\n');
}

/**
 * Whether the page may use optional content: the document has /OCProperties, or the page's stream names /OC. The
 * one-page copy keeps no /OCProperties, so a hidden layer would render as shown: the isolated render is not used.
 */
export function pageUsesOptionalContent(doc: PDFDocument, content: string): boolean {
  if (doc.catalog.has(PDFName.of('OCProperties'))) return true;
  return /\/OC(?![^\s()<>[\]{}/%])/.test(content);
}

/** Per channel, how far from the white background a pixel may be and still count as background. */
export const NEAR_UNIFORM_TOLERANCE = 16;
/** Over this share of background pixels, the picture is near-uniform: nothing of the span shows. */
export const NEAR_UNIFORM_SHARE = 0.99;

/** Whether over NEAR_UNIFORM_SHARE of the RGBA pixels in `data` are within NEAR_UNIFORM_TOLERANCE of white. */
export function isNearUniform(data: Uint8Array | Uint8ClampedArray): boolean {
  const pixels = Math.floor(data.length / 4);
  if (pixels === 0) return true;
  let background = 0;
  const min = 255 - NEAR_UNIFORM_TOLERANCE;
  for (let i = 0; i < pixels * 4; i += 4) {
    if (data[i] >= min && data[i + 1] >= min && data[i + 2] >= min) background++;
  }
  return background / pixels > NEAR_UNIFORM_SHARE;
}

const PDFJS_LOAD_OPTIONS = { useSystemFonts: true, isEvalSupported: false, ...SOFT_MASK_LOAD_OPTIONS };

/**
 * Bumped whenever the own-paints render changes how a span is drawn (its stream rewrite, pad, scale or renderer
 * options), so a picture hash recorded before the change never matches one made after it.
 */
export const OWN_PAINTS_RENDER_VERSION = 'own-paints-1';

/** renderSpanOwnPaints's picture: the PNG, whether it is near-uniform, and a hash of its exact pixels and size. */
export interface OwnPaintsPicture {
  base64: string;
  nearUniform: boolean;
  /** sha256 of OWN_PAINTS_RENDER_VERSION, the scale, the crop size and the crop's RGBA pixels; null unless asked for (withPixelHash). */
  pixelHash: string | null;
}

/**
 * A PNG (base64) of `range`'s own paints on page `pageNumber`, cropped to `region` (top-left PDF points, as
 * AuditIssue.boundingBox) with a small pad, on white, and whether it is near-uniform (isNearUniform). Null when the
 * page can't be decoded or rendered. Never throws. With `withPixelHash`, the picture's pixelHash identifies it exactly, for complex-vision-carryover.ts (only carry-over needs it).
 * `registerCancel` receives a function that cancels the render, for a caller's timeout.
 */
export async function renderSpanOwnPaints(
  doc: PDFDocument,
  pageNumber: number,
  range: { start: number; end: number },
  region: { x: number; y: number; width: number; height: number },
  options: { scale?: number; registerCancel?: (cancel: () => void) => void; withPixelHash?: boolean } = {},
): Promise<OwnPaintsPicture | null> {
  const scale = options.scale ?? 2;
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    const content = decodePageContent(doc, pageNumber);
    if (content === null) return null;
    const single = await PDFDocument.create();
    const [copied] = await single.copyPages(doc, [pageNumber - 1]);
    // An annotation's appearance is not the span's: without this, a stamp over the span's box filled the picture.
    copied.node.delete(PDFName.of('Annots'));
    single.addPage(copied);
    writePageContent(single, 1, ownPaintsContent(content, range));
    const bytes = await single.save({ useObjectStreams: false });

    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), ...PDFJS_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(1);
    try {
      const viewport = page.getViewport({ scale });
      const full = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
      const fctx = full.getContext('2d');
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, full.width, full.height);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const task = page.render({ canvas: full as any, canvasContext: fctx as any, viewport, annotationMode: pdfjsLib.AnnotationMode.DISABLE });
      options.registerCancel?.(() => task.cancel());
      await task.promise;

      const pad = 4 * scale;
      const sx = Math.max(0, Math.round(region.x * scale - pad));
      const sy = Math.max(0, Math.round(region.y * scale - pad));
      const sw = Math.min(full.width - sx, Math.round(region.width * scale + pad * 2));
      const sh = Math.min(full.height - sy, Math.round(region.height * scale + pad * 2));
      if (sw <= 0 || sh <= 0) return null;
      const crop = createCanvas(sw, sh);
      const cctx = crop.getContext('2d');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cctx.drawImage(full as any, sx, sy, sw, sh, 0, 0, sw, sh);
      const pixels = cctx.getImageData(0, 0, sw, sh).data;
      const pixelHash = options.withPixelHash
        ? createHash('sha256').update(`${OWN_PAINTS_RENDER_VERSION}|${scale}|${sw}x${sh}|`).update(pixels).digest('hex')
        : null;
      return { base64: crop.toBuffer('image/png').toString('base64'), nearUniform: isNearUniform(pixels), pixelHash };
    } finally {
      page.cleanup();
    }
  } catch {
    return null;
  } finally {
    if (pdfjsDoc) await pdfjsDoc.destroy().catch(() => undefined);
  }
}
