/**
 * #1092: the alt-text improvement step and the audit's verdict no longer
 * offer replacements for adequate alt text. (1) The model can answer "keep
 * the existing alt", and a length-only finding gets no replacement;
 * (2) a multi-panel figure's shared alt is judged against every panel;
 * (3) a figure with text drawn over its image is judged from the page crop.
 * The AI is mocked throughout; all content is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from 'vitest';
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

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { EMPTY_FIGURE_ALT_CONTEXT } from '../../../../src/services/pdf/figure-image-classification-store';
import { extractStructureTagsForPage, resolveElementRef } from '../../../../src/services/pdf/structure-tag-inventory.service';
import { decodePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
const validator = pdfAltTextValidator as any;
const USAGE = { promptTokens: 1, completionTokens: 1 };
const BBOX = { x: 100, y: 500, width: 100, height: 60, pageWidth: 612, pageHeight: 792 };
const EXISTING = 'Red square beside a blue circle.';

const png = (w: number, h: number, colour: string): string => {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, w, h);
  return c.toBuffer('image/png').toString('base64');
};
const RAW_IMAGE = png(50, 50, '#ff0000');
const OTHER_PANEL = png(50, 50, '#00ff00');
const WHOLE_PAGE = png(612, 792, '#0000ff');

const image = (over: Partial<ImageInfo> = {}): ImageInfo => ({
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
  altText: EXISTING,
  ...over,
});

const qualityIssue = (problems: string[]): AuditIssue => ({
  id: 'q-1', source: 'pdf-alttext', severity: 'moderate', code: 'ALT-TEXT-QUALITY',
  message: `Image on page 1 has alt text quality issues: ${problems.join('; ')}`,
  category: 'alt-text', pageNumber: 1, element: 'img_p1_0_Im0', boundingBox: BBOX,
  context: `Current alt text: "${EXISTING}"`, altTextProblems: problems,
});

let doc: PDFDocument;
beforeAll(async () => {
  doc = await PDFDocument.create();
  doc.context.lookup = () => doc.context.obj({ S: PDFName.of('Figure') });
});

/** Dispatches `issue` as analysis does, with `images` as the job's images. */
function dispatch(issue: AuditIssue, images: ImageInfo[]) {
  const byGroup = new Map<string, ImageInfo[]>();
  for (const img of images) {
    if (img.figureGroupKey == null) continue;
    const key = `${img.pageNumber}:${img.figureGroupKey}`;
    byGroup.set(key, [...(byGroup.get(key) ?? []), img]);
  }
  return svc.dispatchIssue(
    issue, { isTagged: true, pages: [{ tables: [] }], parsedPdf: { pdfLibDoc: doc } }, { altTextMode: 'apply-to-pdf' },
    new Map(images.map((i) => [i.id, i])), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, byGroup,
  );
}

beforeEach(() => {
  vi.mocked(extractStructureTagsForPage).mockReturnValue([]); // nothing drawn over the image, unless a test says so
  vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
});
afterEach(() => vi.restoreAllMocks());

describe('(1) the improvement step can keep the existing alt', () => {
  it('offers no replacement when the model answers that the existing alt is right', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: true, confidence: 0.9, rationale: 'It matches.' }, usage: USAGE, attempts: 1,
    } as never);

    const res = await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    expect(ai.mock.calls[0][2]).toContain('"keepExisting"');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.guidance).toContain('was judged to describe the image already, so no replacement is offered');
  });

  it('offers no replacement, and asks the AI nothing, when the only problem is length', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');

    const res = await dispatch(qualityIssue(['too long (over 125 characters)']), [image()]);

    expect(ai).not.toHaveBeenCalled();
    expect(res).toMatchObject({ applyMode: 'guidance-only', model: 'rule-based' });
    expect(res.value).toBeUndefined();
    expect(res.guidance).toContain('nothing in it was found wrong, so no replacement is offered');
  });

  it('treats a "replace" answer with no text as a failed suggestion, not a keep', async () => {
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: false, improvedAltText: '', confidence: 0.9, rationale: 'Wrong shapes.' }, usage: USAGE, attempts: 1,
    } as never);

    const res = await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    expect(res.value).toBeUndefined();
    expect(res).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true, confidence: 0 });
    expect(res.guidance).toBe('The AI judged this alt text inadequate but gave no replacement -- review it manually.');
  });

  it('still offers a replacement for an alt found wrong (guard)', async () => {
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: false, improvedAltText: 'Green triangle above a yellow star.', confidence: 0.8, rationale: 'Wrong shapes.' }, usage: USAGE, attempts: 1,
    } as never);

    const res = await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    expect(res.value).toBe('Green triangle above a yellow star.');
  });

  it('records each problem on the audit\'s quality finding, so a length-only one can be told apart', async () => {
    const issues: AuditIssue[] = await validator.validateImage(
      image({ altText: 'Red square beside a blue circle. '.repeat(5).trim() }), false, { width: 612, height: 792 },
      undefined, true, 1, undefined, EMPTY_FIGURE_ALT_CONTEXT,
    );

    const quality = issues.find((i) => i.code === 'ALT-TEXT-QUALITY');
    expect(quality?.altTextProblems).toEqual(['too long (over 125 characters)']);
  });
});

describe('(2) a multi-panel figure is judged as a group', () => {
  const panels = (): ImageInfo[] => [
    image({ figureGroupKey: 7, multiPanelGroup: { panelLabel: '(a)', groupCaptionText: 'Figure 1. Shapes.' } }),
    image({ id: 'img_p1_1_Im1', index: 1, base64: OTHER_PANEL, position: { x: 220, y: 500, width: 100, height: 60 }, figureGroupKey: 7, multiPanelGroup: { panelLabel: '(b)', groupCaptionText: 'Figure 1. Shapes.' } }),
  ];

  it('the audit judges the shared alt against every panel in one call', async () => {
    const group = vi.spyOn(geminiService, 'analyzeImagesWithSchema').mockResolvedValue({
      data: { matchesContent: true, suggestedAltText: 'Two panels of shapes.' }, usage: USAGE, attempts: 1,
    } as never);
    const [first, second] = panels();

    await validator.validateImage(first, true, { width: 612, height: 792 }, [first.id, second.id], true, 1, [first, second], EMPTY_FIGURE_ALT_CONTEXT);

    expect(group).toHaveBeenCalledTimes(1);
    expect((group.mock.calls[0][0] as any[]).map((p) => p.imageBase64)).toEqual([RAW_IMAGE, OTHER_PANEL]);
    expect(group.mock.calls[0][1]).toContain('describes the figure as a whole, not any single panel');
  });

  it('treats a group "replace" answer with no text as a failed suggestion, not a keep', async () => {
    vi.spyOn(geminiService, 'analyzeImagesWithSchema').mockResolvedValue({
      data: { keepExisting: false, confidence: 0.8, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);

    const res = await dispatch(qualityIssue(['does not accurately describe image content']), panels());

    expect(res.value).toBeUndefined();
    expect(res).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true });
    expect(res.guidance).toBe('The AI judged this alt text inadequate but gave no replacement -- review it manually.');
  });

  it('the improvement step sees every panel, and offers no value that would change one panel alone', async () => {
    const single = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const group = vi.spyOn(geminiService, 'analyzeImagesWithSchema').mockResolvedValue({
      data: { keepExisting: false, improvedAltText: '(a) A red square; (b) a green square.', confidence: 0.8, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);

    const res = await dispatch(qualityIssue(['does not accurately describe image content']), panels());

    expect(single).not.toHaveBeenCalled();
    expect((group.mock.calls[0][0] as any[]).map((p) => p.imageBase64)).toEqual([RAW_IMAGE, OTHER_PANEL]);
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.guidance).toContain('(a) A red square; (b) a green square.');
  });
});

describe('(3) a figure with text drawn over its image', () => {
  it('the improvement step judges it from the page crop, not the raster alone', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([{ elementId: '5-0', tag: 'Figure', pageNumber: 1, bbox: BBOX } as never]);
    vi.mocked(resolveElementRef).mockReturnValue({ toString: () => '5-0' } as never);
    vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockReturnValue([3]);
    vi.spyOn(pdfStructureWriterService, 'leafMcidsOnPage').mockReturnValue([3]);
    vi.mocked(decodePageContent).mockReturnValue('/Figure <</MCID 3 >>BDC\nBT\n(Alpha Beta Gamma)Tj\nET\nq\n/Im0 Do\nQ\nEMC\n');
    vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue(WHOLE_PAGE);
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: true, confidence: 0.9, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);

    await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    const sent = ai.mock.calls[0][0];
    expect(sent).not.toBe(RAW_IMAGE);
    expect(sent).not.toBe(WHOLE_PAGE); // a crop of the page render
  });

  it('judges the whole existing alt from the crop, quote marks and all', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([{ elementId: '5-0', tag: 'Figure', pageNumber: 1, bbox: BBOX } as never]);
    vi.mocked(resolveElementRef).mockReturnValue({ toString: () => '5-0' } as never);
    vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockReturnValue([3]);
    vi.spyOn(pdfStructureWriterService, 'leafMcidsOnPage').mockReturnValue([3]);
    vi.mocked(decodePageContent).mockReturnValue('/Figure <</MCID 3 >>BDC\nBT\n(Alpha)Tj\nET\nq\n/Im0 Do\nQ\nEMC\n');
    vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue(WHOLE_PAGE);
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: true, confidence: 0.9, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);
    const quoted = 'The label "Alpha" above a red square.';
    const issue = { ...qualityIssue(['does not accurately describe image content']), context: `Current alt text: "${quoted}"` };

    await dispatch(issue, [image({ altText: quoted })]);

    expect(ai.mock.calls[0][2]).toContain(`The current alt text for this image is: "${quoted}"`);
  });

  it('falls back to the figure\'s own image, never the whole page, when no crop can be made', async () => {
    vi.mocked(extractStructureTagsForPage).mockReturnValue([{ elementId: '5-0', tag: 'Figure', pageNumber: 1, bbox: BBOX } as never]);
    vi.mocked(resolveElementRef).mockReturnValue({ toString: () => '5-0' } as never);
    vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockReturnValue([3]);
    vi.spyOn(pdfStructureWriterService, 'leafMcidsOnPage').mockReturnValue([3]);
    vi.mocked(decodePageContent).mockReturnValue('/Figure <</MCID 3 >>BDC\nBT\n(Alpha Beta Gamma)Tj\nET\nq\n/Im0 Do\nQ\nEMC\n');
    vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue(WHOLE_PAGE);
    vi.spyOn(svc as any, 'renderClippedRegionToBase64').mockResolvedValue(null);
    vi.spyOn(svc as any, 'cropBase64Region').mockResolvedValue(null);
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: true, confidence: 0.9, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);

    await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    expect(ai).toHaveBeenCalled();
    for (const call of ai.mock.calls) expect(call[0]).toBe(RAW_IMAGE);
  });

  it('uses the raw image when nothing is drawn over it (guard)', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { keepExisting: true, confidence: 0.9, rationale: 'r' }, usage: USAGE, attempts: 1,
    } as never);

    await dispatch(qualityIssue(['does not accurately describe image content']), [image()]);

    expect(ai.mock.calls[0][0]).toBe(RAW_IMAGE);
  });
});
