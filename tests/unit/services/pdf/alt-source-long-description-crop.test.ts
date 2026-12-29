/**
 * ALT-TEXT-LONG-DESCRIPTION-MISSING's draft-only step sees the same image
 * drafting does: the page-render crop when text or drawing sits over the
 * embedded image (the raster alone would hide the labels a long description
 * needs), and the raw image otherwise. The AI is mocked; all content is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';

vi.mock('../../../../src/lib/prisma', () => ({
  default: { figureImageClassification: { findUnique: async () => null, updateMany: async () => ({ count: 0 }), upsert: async () => ({}) } },
}));
vi.mock('../../../../src/services/pdf/structure-tag-inventory.service', () => ({
  extractStructureTagsForPage: vi.fn(),
  resolveElementRef: vi.fn(),
}));
vi.mock('../../../../src/services/pdf/pdf-content-stream-io', () => ({
  decodePageContent: vi.fn(),
}));

import { aiAnalysisService, PARTIAL_FIGURE_GUIDANCE } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { extractStructureTagsForPage, resolveElementRef } from '../../../../src/services/pdf/structure-tag-inventory.service';
import { decodePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
const BBOX = { x: 100, y: 500, width: 100, height: 60, pageWidth: 612, pageHeight: 792 };

const png = (w: number, h: number, colour: string): string => {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, w, h);
  return c.toBuffer('image/png').toString('base64');
};
const RAW_IMAGE = png(50, 50, '#ff0000');
const WHOLE_PAGE = png(612, 792, '#0000ff');

const IMAGE: ImageInfo = {
  id: 'img_p1_0_Im0',
  pageNumber: 1,
  index: 0,
  position: { x: BBOX.x, y: BBOX.y, width: BBOX.width, height: BBOX.height },
  dimensions: { width: 100, height: 60 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: RAW_IMAGE,
  mimeType: 'image/png',
  altText: 'Cycle of four shapes, each leading to the next.',
};
const ISSUE = {
  id: 'ld-1', source: 'pdf-alttext', severity: 'minor', code: 'ALT-TEXT-LONG-DESCRIPTION-MISSING',
  message: 'The Figure on page 1 has no long description', category: 'alt-text', pageNumber: 1, element: IMAGE.id, boundingBox: BBOX,
} as AuditIssue;

let doc: PDFDocument;
beforeAll(async () => {
  doc = await PDFDocument.create();
  doc.context.lookup = () => doc.context.obj({ S: PDFName.of('Figure') });
});

/** Dispatches the issue; returns the image the classifier and the drafting call each saw. */
async function seen(): Promise<{ classified: string; drafted: string }> {
  vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue(WHOLE_PAGE);
  const classify = vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
  const draft = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
    data: { longDescription: 'Square, circle, triangle and star in a loop.', confidence: 0.8, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 },
  } as never);
  await svc.dispatchIssue(
    ISSUE, { isTagged: true, pages: [{ tables: [] }], parsedPdf: { pdfLibDoc: doc } }, { altTextMode: 'apply-to-pdf' },
    new Map([[IMAGE.id, IMAGE]]), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
  );
  expect(classify).toHaveBeenCalledTimes(1);
  expect(draft).toHaveBeenCalledTimes(1);
  return { classified: classify.mock.calls[0][0] as string, drafted: draft.mock.calls[0][0] as string };
}

describe('the draft-only long description: which image it sees', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses the page-render crop when text is drawn over the image', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([{ elementId: '5-0', tag: 'Figure', pageNumber: 1, bbox: BBOX } as never]);
    vi.mocked(resolveElementRef).mockReturnValue({ toString: () => '5-0' } as never);
    vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockReturnValue([3]);
    vi.spyOn(pdfStructureWriterService, 'leafMcidsOnPage').mockReturnValue([3]);
    vi.mocked(decodePageContent).mockReturnValue('/Figure <</MCID 3 >>BDC\nBT\n(Alpha Beta Gamma)Tj\nET\nq\n/Im0 Do\nQ\nEMC\n');

    const { classified, drafted } = await seen();

    for (const sent of [classified, drafted]) {
      expect(sent).not.toBe(RAW_IMAGE);
      expect(sent).not.toBe(WHOLE_PAGE); // a crop of the page render
    }
  });

  it('falls back to the raw image, never the whole page, when no crop can be made', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([{ elementId: '5-0', tag: 'Figure', pageNumber: 1, bbox: BBOX } as never]);
    vi.mocked(resolveElementRef).mockReturnValue({ toString: () => '5-0' } as never);
    vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockReturnValue([3]);
    vi.spyOn(pdfStructureWriterService, 'leafMcidsOnPage').mockReturnValue([3]);
    vi.mocked(decodePageContent).mockReturnValue('/Figure <</MCID 3 >>BDC\nBT\n(Alpha Beta Gamma)Tj\nET\nq\n/Im0 Do\nQ\nEMC\n');
    vi.spyOn(svc, 'renderClippedRegionToBase64').mockResolvedValue(null); // neither crop route
    vi.spyOn(svc, 'cropBase64Region').mockResolvedValue(null); // can produce a crop

    const { classified, drafted } = await seen();

    expect(classified).toBe(RAW_IMAGE);
    expect(drafted).toBe(RAW_IMAGE);
  });

  it('uses the raw image when nothing is drawn over it (guard)', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([]);

    const { classified, drafted } = await seen();

    expect(classified).toBe(RAW_IMAGE);
    expect(drafted).toBe(RAW_IMAGE);
  });
});

describe('the draft-only long description for one Figure over several placements', () => {
  afterEach(() => vi.restoreAllMocks());

  it('flags a draft made from one placement for manual review when the combined crop fails', async () => {
    const left = { ...IMAGE, figureGroupKey: 7 } as ImageInfo;
    const right = { ...IMAGE, id: 'img_p1_1_Im1', index: 1, position: { x: 210, y: 500, width: 80, height: 60 }, figureGroupKey: 7 } as ImageInfo;
    vi.mocked(extractStructureTagsForPage).mockReturnValue([]);
    vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue(WHOLE_PAGE);
    vi.spyOn(svc, 'renderClippedRegionToBase64').mockResolvedValue(null);
    vi.spyOn(svc, 'cropBase64Region').mockResolvedValue(null);
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { longDescription: 'Square, circle, triangle and star in a loop.', confidence: 0.8, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 },
    } as never);

    const res = await svc.dispatchIssue(
      ISSUE, { isTagged: true, pages: [{ tables: [] }], parsedPdf: { pdfLibDoc: doc } }, { altTextMode: 'apply-to-pdf' },
      new Map([[left.id, left]]), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined,
      new Map([['1:7', [left, right]]]),
    );

    expect(ai.mock.calls[0][0]).toBe(RAW_IMAGE);
    expect(res).toMatchObject({ suggestionType: 'alt-text-long-description', requiresManualReview: true });
    expect(res.guidance).toContain(PARTIAL_FIGURE_GUIDANCE);
  });
});
