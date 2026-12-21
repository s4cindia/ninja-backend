import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadImage } from '@napi-rs/canvas';
import { PDFDocument, rgb } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

/**
 * fallbackToPageRender for a small region with no extracted image, such as a
 * Figure drawn only with paths. Cropped from the scale-1 (72 dpi) page
 * render, such a figure reached the model at a few dozen pixels a side.
 * A small region is now rendered on its own at scale 2. Synthetic page only.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const PAGE = 400;

/** A page with a red square drawn as a path at (100, 110) top-left, 50 x 40 pt, on white. */
async function parsedPage(): Promise<{ parsed: PdfParseResult; close: () => Promise<void> }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([PAGE, PAGE]);
  page.drawRectangle({ x: 100, y: PAGE - 110 - 40, width: 50, height: 40, color: rgb(1, 0, 0) });
  const pdfjsDoc = await pdfjsLib.getDocument({ data: await doc.save(), useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true }).promise;
  // Only pdfjsDoc is read by the render path under test.
  return { parsed: { parsedPdf: { pdfjsDoc } } as unknown as PdfParseResult, close: () => pdfjsDoc.destroy() };
}

function figureIssue(box: { x: number; y: number; width: number; height: number }): AuditIssue {
  return {
    id: 'pdf-figure-structtree-1',
    source: 'pdf-figure-structtree',
    severity: 'critical',
    code: 'MATTERHORN-13-001',
    message: 'Figure "figure_p1_mc5" on page 1 has no alternative text',
    category: 'alt-text',
    pageNumber: 1,
    element: 'figure_p1_mc5',
    boundingBox: { ...box, pageWidth: PAGE, pageHeight: PAGE },
  } as AuditIssue;
}

async function decode(base64: string) {
  const image = await loadImage(Buffer.from(base64, 'base64'));
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx.drawImage(image as any, 0, 0);
  const pixel = (x: number, y: number): number[] => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
  return { width: image.width, height: image.height, pixel };
}

describe('fallbackToPageRender: small regions rendered at scale 2', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders a small region at twice the resolution of the page crop, and keeps a large one on the cached page render', async () => {
    const { parsed, close } = await parsedPage();
    try {
      const pageRender = vi.spyOn(svc, 'renderPageToBase64');
      const cache = new Map();
      const small = await svc.fallbackToPageRender(undefined, figureIssue({ x: 100, y: 110, width: 50, height: 40 }), parsed, cache);

      expect(small).toBeTruthy();
      const png = await decode(small.base64);
      // (50 + 2 x 4 pt pad) x 2 by (40 + 2 x 4) x 2; a page crop was 58 x 48.
      expect(png.width).toBe(116);
      expect(png.height).toBe(96);
      // The square fills the middle; the pad around it is the white page.
      expect(png.pixel(58, 48)).toEqual([255, 0, 0]);
      expect(png.pixel(2, 2)).toEqual([255, 255, 255]);
      // The whole page was never rendered for it.
      expect(pageRender).not.toHaveBeenCalled();

      // A large region is still cropped from the one cached scale-1 page render.
      const large = await svc.fallbackToPageRender(undefined, figureIssue({ x: 20, y: 20, width: 300, height: 250 }), parsed, cache);
      expect(pageRender).toHaveBeenCalledTimes(1);
      const big = await decode(large.base64);
      expect(big.width).toBe(308);
      expect(big.height).toBe(258);
    } finally {
      await close();
    }
  });
});
