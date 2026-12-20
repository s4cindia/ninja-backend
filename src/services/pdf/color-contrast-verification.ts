/**
 * Color Contrast Verification
 *
 * Ground truth for "does a contrast fix actually work" — re-renders a page
 * and re-samples a region using the exact same pixel-sampling
 * PdfContrastValidator uses to detect issues in the first place, rather
 * than trusting color-contrast-correction.ts's theoretical WCAG math alone.
 *
 * Why this exists: a real audit→apply→re-audit round trip showed that for
 * small/thin text, the validator's "darkest 30% of pixels" sampling is
 * dominated by anti-aliased edge pixels and reads noticeably lighter than
 * the true fill color — enough that a mathematically-correct correction can
 * still measure as failing. Pure black/white reliably measures correctly
 * regardless of font size. pdf-contrast-writer.service.ts uses this module
 * to verify its own work and escalate to an extreme color when a moderate
 * correction doesn't actually verify, instead of reporting success on
 * something that doesn't.
 */

import { createCanvas } from '@napi-rs/canvas';
import { SOFT_MASK_LOAD_OPTIONS } from './pdfjs-soft-mask-support';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pdfContrastValidator, RgbColor, FLAT_VARIANCE_THRESHOLD } from './validators/pdf-contrast.validator';
import { logger } from '../../lib/logger';
import { colorContrastRenderWorkerPool } from './render-worker-pool.service';

// A throw from pdfjsDoc.destroy() inside a `finally` block supersedes
// whatever the try/catch above it was about to return -- including a
// successful result, or the catch's own `return null` -- turning a
// cleanup-only failure into this whole function silently REJECTING
// instead. Confirmed as a real risk class (not hypothetical) during the
// T3 "Invalid page request" investigation (2026-12-01): every getPage
// call in this file already has its own try/catch, so a reject reaching
// Promise.all in ai-analysis.service.ts's color-contrast-fix page loop
// has to be coming from somewhere a try/catch doesn't cover -- a finally
// block's own throw is exactly that. destroy() failing to tear down an
// already-finished pdfjs document has no bearing on whether THIS call's
// own result is valid, so it's logged and swallowed here, never allowed
// to replace that result.
function destroySafely(doc: pdfjsLib.PDFDocumentProxy, context: string): Promise<void> {
  return Promise.resolve(doc.destroy()).catch((err: unknown) => {
    logger.warn(`[ColorContrastVerification] ${context}: pdfjsDoc.destroy() failed (non-fatal, already-computed result is unaffected)`, err);
  });
}

// Must match PdfContrastValidator's own render scale — the sampled region
// only lines up with the original detection if both render at the same scale.
// Exported so a caller needing to reproduce this module's exact sampled
// footprint in PDF-point space (e.g. sizing a backplate rectangle to fully
// cover it) uses this single source of truth rather than a second, driftable
// copy of the same number.
export const RENDER_SCALE = 1.5;

export interface ContrastVerificationResult {
  ratio: number;
  passes: boolean;
  foreground: string;
  background: string;
  // True when no candidate background patch near the text looked confidently
  // flat (see sampleBackgroundRobust) — the ratio/passes above are still the
  // best available estimate, but callers should treat a failing result as
  // "couldn't reliably measure" rather than "genuinely fails contrast."
  uncertain: boolean;
  // The luminance variance behind `uncertain` (bgSample.variance) — exposed
  // so a caller can distinguish "mildly non-flat" from "wildly non-flat"
  // rather than only the boolean threshold crossing. See BUSY_VARIANCE_THRESHOLD
  // in pdf-contrast.validator.ts for how pdf-contrast-writer.service.ts uses this.
  variance: number;
}

/**
 * Re-renders `pageNumber` of `buffer` and measures the real contrast ratio
 * within `boundingBox` (top-left-origin, unscaled PDF points — the same
 * convention PdfContrastValidator attaches to AuditIssue.boundingBox).
 * Returns null if the page/region can't be rendered or sampled.
 *
 * `expectedBackgroundHex`, when passed (typically the issue's own
 * originally-detected `contrastData.background`), disambiguates which of
 * several equally-flat nearby candidates is the text's actual background —
 * see sampleBackgroundRobust for why flatness alone isn't sufficient.
 *
 * `extraExcludeRects`, when passed, are additional regions (top-left-origin,
 * unscaled PDF points — the same convention as `boundingBox`) to exclude
 * from background-candidate sampling, same purpose as `otherTextBoxes`
 * below but for regions `otherTextBoxes` can't see: a backplate rectangle
 * an EARLIER color-contrast-fix in this same batch already drew on this
 * page. A backplate is a filled `re`/`f` rectangle, never a text-rendering
 * operator, so it never appears in `page.getTextContent()` and is
 * otherwise invisible to this function — without this, a later same-page
 * issue's own verification can sample straight into an earlier fix's own
 * backplate, reading a flat, low-variance (so never flagged `uncertain`)
 * but meaningless ratio. Confirmed live: 6 real color-contrast-fix
 * failures on one document, all "did not verify even after escalating to
 * #000000" with suspiciously low measured ratios despite pure black text.
 */
export async function verifyContrastInRegion(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number },
  requiredRatio: number,
  expectedBackgroundHex?: string,
  extraExcludeRects?: Array<{ x: number; y: number; width: number; height: number }>
): Promise<ContrastVerificationResult | null> {
  return colorContrastRenderWorkerPool.run<ContrastVerificationResult | null>('verifyContrastInRegion', [
    buffer, pageNumber, boundingBox, requiredRatio, expectedBackgroundHex, extraExcludeRects,
  ]);
}

/** The real implementation -- runs on a worker thread via color-contrast-render.worker.ts, never called directly from the main thread. See verifyContrastInRegion's own doc comment for what this does. */
export async function verifyContrastInRegionImpl(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number },
  requiredRatio: number,
  expectedBackgroundHex?: string,
  extraExcludeRects?: Array<{ x: number; y: number; width: number; height: number }>
): Promise<ContrastVerificationResult | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    // useSystemFonts: real bug (found 2026-11-24, see git log), not just
    // CI-only -- also affects production on Linux. Asks pdfjs-dist to use
    // the OS's own font resolution rather than its internal substitution;
    // on its own this is NOT sufficient (root-caused separately: it's
    // @napi-rs/canvas's own font-name-to-family resolution that needs
    // src/lib/canvas-font-aliases.ts's alias registration, see that file's
    // doc comment), but this still matches the established pattern
    // pdf-parser.service.ts's loadWithPdfjs and tagged-pdf-extractor.ts
    // already use elsewhere in this codebase. All 3 getDocument calls in
    // this file need it, not just this one.
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, ...SOFT_MASK_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: RENDER_SCALE });

    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { data } = imgData;
    const cw = canvas.width;
    const ch = canvas.height;

    // Reverses PdfContrastValidator.computeTextBoundingBox's top-left flip:
    // canvasY = RENDER_SCALE * boundingBox.y exactly reproduces the
    // original detection's canvas-space anchor for an axis-aligned page.
    const canvasX = Math.round(boundingBox.x * RENDER_SCALE);
    const canvasY = Math.round(boundingBox.y * RENDER_SCALE);
    const itemW = Math.max(10, Math.round(boundingBox.width * RENDER_SCALE));
    const itemH = Math.max(6, Math.round(boundingBox.height * RENDER_SCALE));
    const top = canvasY - itemH;

    // Every OTHER text item's own canvas-space box on this page, so
    // sampleBackgroundRobust can exclude a candidate that lands on a
    // neighboring line's own glyphs instead of true background -- the same
    // exclusion PdfContrastValidator's own detection pass uses (see that
    // method's otherTextBoxes doc comment), required here too since this
    // module's whole purpose is sampling "the exact same way" detection
    // does. Without it, two same-colored adjacent lines can contaminate
    // each other's background reading forever, regardless of what color a
    // fix escalates the flagged line's text to.
    const [va, vb, vc, vd, ve, vf] = viewport.transform;
    const otherTextBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
    try {
      const textContent = await page.getTextContent();
      for (const rawItem of textContent.items) {
        if (!('str' in rawItem)) continue;
        const it = rawItem as { transform: number[]; width?: number };
        const ix = Math.round(va * it.transform[4] + vc * it.transform[5] + ve);
        const iy = Math.round(vb * it.transform[4] + vd * it.transform[5] + vf);
        const iw = Math.max(10, Math.round((it.width ?? 40) * RENDER_SCALE));
        const ih = Math.max(6, Math.round(Math.abs(it.transform[3]) * RENDER_SCALE));
        const ibox = { x: ix, y: iy - ih, w: iw, h: ih };
        // Skip the flagged item's own box (approximate match against the
        // region being verified) so a candidate correctly positioned just
        // outside it is never self-disqualified.
        if (Math.abs(ibox.x - canvasX) < 2 && Math.abs((ibox.y + ibox.h) - canvasY) < 2) continue;
        otherTextBoxes.push(ibox);
      }
    } catch {
      // Non-fatal -- falls back to the pre-existing behavior (no exclusion)
      // if text content can't be extracted for this page.
    }

    // Same canvas-space conversion as boundingBox itself above, applied to
    // each caller-supplied region -- see extraExcludeRects's own doc
    // comment on why these exist alongside otherTextBoxes rather than
    // folding into it.
    if (extraExcludeRects) {
      for (const r of extraExcludeRects) {
        const rx = Math.round(r.x * RENDER_SCALE);
        const ry = Math.round(r.y * RENDER_SCALE);
        const rw = Math.round(r.width * RENDER_SCALE);
        const rh = Math.round(r.height * RENDER_SCALE);
        otherTextBoxes.push({ x: rx, y: ry, w: rw, h: rh });
      }
    }

    const expectedBackground = expectedBackgroundHex ? pdfContrastValidator.hexToRgb(expectedBackgroundHex) : undefined;
    const bgSample = pdfContrastValidator.sampleBackgroundRobust(data, canvasX, top, itemW, itemH, cw, ch, expectedBackground, undefined, otherTextBoxes);
    if (!bgSample) return null;
    // Background must be known before sampling ink, not just before
    // returning -- sampleDark's adaptive path (see its doc comment) needs
    // it to tell sparse ink (dot leaders, thin punctuation) apart from the
    // background/anti-aliasing pixels a flat percentile would otherwise
    // dilute the reading with.
    const fgColor: RgbColor | null = pdfContrastValidator.sampleDark(
      data, canvasX, top, itemW, itemH, cw, ch,
      bgSample.color
    );
    if (!fgColor) return null;

    const ratio = pdfContrastValidator.calculateContrastRatio(fgColor, bgSample.color);
    return {
      ratio: Math.round(ratio * 100) / 100,
      passes: ratio >= requiredRatio,
      foreground: pdfContrastValidator.rgbToHex(fgColor),
      background: pdfContrastValidator.rgbToHex(bgSample.color),
      uncertain: bgSample.variance > FLAT_VARIANCE_THRESHOLD,
      variance: bgSample.variance,
    };
  } catch {
    return null;
  } finally {
    if (pdfjsDoc) await destroySafely(pdfjsDoc, 'verifyContrastInRegion');
  }
}

/**
 * Verifies a RELOCATED invisible-text-artifact fix specifically (pdf-
 * structure-writer.service.ts's fixInvisibleTextArtifact, relocate path) --
 * never use verifyContrastInRegion for this. That function measures a
 * contrast RATIO between two derived summary colors, which stays low even
 * when a real second color is present (see PdfContrastValidator.
 * isRegionUniform's own doc comment for why the two checks are genuinely
 * different questions) -- exactly the ambiguity this fix's whole safety
 * case depends on resolving correctly: relocating a run to a new position
 * with a wrong restored color could turn genuinely invisible ink into
 * something visible with a still-low measured ratio (e.g. two similar
 * mid-tones), which verifyContrastInRegion's pass/fail alone would not
 * catch. isRegionUniform instead asks the exact same "is there a second
 * color anywhere in this box at all" question PdfContrastValidator's own
 * detection asks -- a true answer here is guaranteed consistent with what
 * a real re-audit at this position would find.
 */
export async function verifyStillNoDetectableInk(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number }
): Promise<boolean | null> {
  return colorContrastRenderWorkerPool.run<boolean | null>('verifyStillNoDetectableInk', [buffer, pageNumber, boundingBox]);
}

/** The real implementation -- runs on a worker thread via color-contrast-render.worker.ts, never called directly from the main thread. See verifyStillNoDetectableInk's own doc comment for what this does. */
export async function verifyStillNoDetectableInkImpl(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number }
): Promise<boolean | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, ...SOFT_MASK_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: RENDER_SCALE });

    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { data } = imgData;
    const cw = canvas.width;
    const ch = canvas.height;

    // Same top-left-flip reversal as verifyContrastInRegion -- see its own
    // doc comment for why this exactly reproduces the original detection's
    // canvas-space anchor for an axis-aligned page.
    const canvasX = Math.round(boundingBox.x * RENDER_SCALE);
    const canvasY = Math.round(boundingBox.y * RENDER_SCALE);
    const itemW = Math.max(10, Math.round(boundingBox.width * RENDER_SCALE));
    const itemH = Math.max(6, Math.round(boundingBox.height * RENDER_SCALE));
    const top = canvasY - itemH;

    return pdfContrastValidator.isRegionUniform(data, canvasX, top, itemW, itemH, cw, ch);
  } catch {
    return null;
  } finally {
    if (pdfjsDoc) await destroySafely(pdfjsDoc, 'verifyStillNoDetectableInk');
  }
}

/**
 * Verifies a BACKPLATE fix specifically -- never use verifyContrastInRegion
 * for this. Codex P1 finding on PR #575, confirmed live on T2.pdf:
 * verifyContrastInRegion's expectedBackgroundHex is only a soft hint for
 * sampleBackgroundRobust's candidate SEARCH, not an authoritative value --
 * after a backplate write, the ORIGINAL background (the hint pdf-contrast-
 * writer.service.ts was passing) no longer exists anywhere in the sampled
 * region at all (the backplate rect is deliberately padded to fully cover
 * it), so the search would either latch onto some other, uncovered nearby
 * patch, or land on the backplate itself but get treated as the wrong role.
 * Concretely reproduced: verifying a real black backplate behind original
 * light text (#f0f0f0) returned foreground:#000000 (the backplate's OWN
 * fill, misread as "ink") against some unrelated nearby patch as
 * "background" -- a coincidental, meaningless ratio that never actually
 * measured whether the original text is visible against the new backplate.
 *
 * The fix: we already know the backplate's exact color with certainty (we
 * just wrote it) -- there is nothing to search for. Skip
 * sampleBackgroundRobust entirely and feed sampleDark the known backplate
 * RGB directly as `background`. sampleDark's own light/dark-candidate-swap
 * logic (see its doc comment's "inverted box" handling) then correctly
 * identifies the real text ink regardless of whether it's lighter or
 * darker than the backplate, since it now has the TRUE background instead
 * of a stale or wrong one to compare candidates against.
 */
export async function verifyBackplateContrast(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number },
  requiredRatio: number,
  backplateColorHex: string
): Promise<ContrastVerificationResult | null> {
  return colorContrastRenderWorkerPool.run<ContrastVerificationResult | null>('verifyBackplateContrast', [
    buffer, pageNumber, boundingBox, requiredRatio, backplateColorHex,
  ]);
}

/** The real implementation -- runs on a worker thread via color-contrast-render.worker.ts, never called directly from the main thread. See verifyBackplateContrast's own doc comment for what this does. */
export async function verifyBackplateContrastImpl(
  buffer: Buffer,
  pageNumber: number,
  boundingBox: { x: number; y: number; width: number; height: number },
  requiredRatio: number,
  backplateColorHex: string
): Promise<ContrastVerificationResult | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, ...SOFT_MASK_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: RENDER_SCALE });

    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { data } = imgData;
    const cw = canvas.width;
    const ch = canvas.height;

    const canvasX = Math.round(boundingBox.x * RENDER_SCALE);
    const canvasY = Math.round(boundingBox.y * RENDER_SCALE);
    const itemW = Math.max(10, Math.round(boundingBox.width * RENDER_SCALE));
    const itemH = Math.max(6, Math.round(boundingBox.height * RENDER_SCALE));
    const top = canvasY - itemH;

    const backplateRgb = pdfContrastValidator.hexToRgb(backplateColorHex);
    const fgColor: RgbColor | null = pdfContrastValidator.sampleDark(
      data, canvasX, top, itemW, itemH, cw, ch,
      backplateRgb
    );
    if (!fgColor) return null;

    const ratio = pdfContrastValidator.calculateContrastRatio(fgColor, backplateRgb);
    return {
      ratio: Math.round(ratio * 100) / 100,
      passes: ratio >= requiredRatio,
      foreground: pdfContrastValidator.rgbToHex(fgColor),
      background: backplateColorHex,
      // The background here is a known, exact, just-written value, not a
      // sampled guess -- there is no "uncertain background" concept to
      // report for it (unlike verifyContrastInRegion's bgSample.variance).
      uncertain: false,
      variance: 0,
    };
  } catch {
    return null;
  } finally {
    if (pdfjsDoc) await destroySafely(pdfjsDoc, 'verifyBackplateContrast');
  }
}

/** The text's colour against the pixels around it (see measureAgainstSurroundings). */
export interface SurroundingsMeasurement {
  ratio: number;
  text: string;
  surroundings: string;
}

/**
 * Measures text against what is actually around it on a rendered page, for
 * one box in canvas pixels (`x`, `top`, `w`, `h`): the surroundings are the
 * per-channel median of a ring of pixels just outside the box, the text is
 * the mean of the tenth of the box's pixels that differ most from them.
 * Deliberately independent of the audit's background estimate, which can
 * be wrong (a photo next to the text read as its background). Anti-aliasing
 * makes thin text read lighter, but equally before and after a fix, so
 * the two readings of one box compare fairly. Null when the box is off
 * the canvas.
 */
export function measureInkAgainstSurroundings(
  data: Uint8ClampedArray | Uint8Array,
  cw: number,
  ch: number,
  box: { x: number; top: number; w: number; h: number }
): SurroundingsMeasurement | null {
  const x0 = Math.max(0, box.x);
  const y0 = Math.max(0, box.top);
  const x1 = Math.min(cw, box.x + box.w);
  const y1 = Math.min(ch, box.top + box.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const margin = Math.max(2, Math.round(box.h * 0.35));
  const rx0 = Math.max(0, x0 - margin);
  const ry0 = Math.max(0, y0 - margin);
  const rx1 = Math.min(cw, x1 + margin);
  const ry1 = Math.min(ch, y1 + margin);
  const ring: [number[], number[], number[]] = [[], [], []];
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      const i = (y * cw + x) * 4;
      ring[0].push(data[i]); ring[1].push(data[i + 1]); ring[2].push(data[i + 2]);
    }
  }
  if (ring[0].length === 0) return null;
  const median = (v: number[]): number => {
    v.sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const around: RgbColor = { r: median(ring[0]), g: median(ring[1]), b: median(ring[2]) };
  const inside: Array<{ d: number; r: number; g: number; b: number }> = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * cw + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      inside.push({ d: Math.abs(r - around.r) + Math.abs(g - around.g) + Math.abs(b - around.b), r, g, b });
    }
  }
  inside.sort((a, b) => b.d - a.d);
  const top = inside.slice(0, Math.max(1, Math.round(inside.length * 0.1)));
  const ink: RgbColor = {
    r: Math.round(top.reduce((sum, p) => sum + p.r, 0) / top.length),
    g: Math.round(top.reduce((sum, p) => sum + p.g, 0) / top.length),
    b: Math.round(top.reduce((sum, p) => sum + p.b, 0) / top.length),
  };
  const ratio = pdfContrastValidator.calculateContrastRatio(ink, around);
  return {
    ratio: Math.round(ratio * 100) / 100,
    text: pdfContrastValidator.rgbToHex(ink),
    surroundings: pdfContrastValidator.rgbToHex(around),
  };
}

/**
 * Renders `pageNumber` of `buffer` once and measures the text in each box
 * (top-left-origin, unscaled PDF points, the AuditIssue.boundingBox
 * convention) against its real surroundings: measureInkAgainstSurroundings.
 * One entry per box, null where a box cannot be measured; null overall when
 * the page cannot be rendered.
 */
export async function measureAgainstSurroundings(
  buffer: Buffer,
  pageNumber: number,
  boxes: Array<{ x: number; y: number; width: number; height: number }>
): Promise<Array<SurroundingsMeasurement | null> | null> {
  return colorContrastRenderWorkerPool.run<Array<SurroundingsMeasurement | null> | null>('measureAgainstSurroundings', [
    buffer, pageNumber, boxes,
  ]);
}

/** The real implementation -- runs on a worker thread via color-contrast-render.worker.ts. See measureAgainstSurroundings. */
export async function measureAgainstSurroundingsImpl(
  buffer: Buffer,
  pageNumber: number,
  boxes: Array<{ x: number; y: number; width: number; height: number }>
): Promise<Array<SurroundingsMeasurement | null> | null> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, ...SOFT_MASK_LOAD_OPTIONS }).promise;
    const page = await pdfjsDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: RENDER_SCALE });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return boxes.map((b) => {
      // Same canvas mapping as verifyContrastInRegion: y is the baseline.
      const itemH = Math.max(6, Math.round(b.height * RENDER_SCALE));
      return measureInkAgainstSurroundings(data, canvas.width, canvas.height, {
        x: Math.round(b.x * RENDER_SCALE),
        top: Math.round(b.y * RENDER_SCALE) - itemH,
        w: Math.max(10, Math.round(b.width * RENDER_SCALE)),
        h: itemH,
      });
    });
  } catch {
    return null;
  } finally {
    if (pdfjsDoc) await destroySafely(pdfjsDoc, 'measureAgainstSurroundings');
  }
}
