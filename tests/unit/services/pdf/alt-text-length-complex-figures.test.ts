/**
 * ALT-TEXT-QUALITY length (alt-text-length-rules.ts): every figure's short
 * alt is held to 125 characters; a figure Ninja classified as a diagram or
 * chart, a multi-panel group, or an alt that is a Ninja long description may
 * hold a long description, up to 1000. The audit reads the classification
 * drafting stored; it never calls AI to classify. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  figureImageClassification: { upsert: vi.fn(), findMany: vi.fn() },
  figureAltEdit: { findMany: vi.fn() },
  aiAnalysis: { findMany: vi.fn() },
}));
vi.mock('../../../../src/lib/prisma', () => ({ default: db }));

import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import * as classifier from '../../../../src/services/pdf/image-type-classifier';
import {
  EMPTY_FIGURE_ALT_CONTEXT,
  loadFigureAltContext,
  recordFigureClassification,
  type FigureAltContext,
} from '../../../../src/services/pdf/figure-image-classification-store';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

// Private methods, exercised via cast.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const validator = pdfAltTextValidator as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ai = aiAnalysisService as any;

const IMAGE: ImageInfo = {
  id: 'img_p7_0_Im3',
  pageNumber: 7,
  index: 0,
  position: { x: 0, y: 0, width: 200, height: 120 },
  dimensions: { width: 200, height: 120 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  mimeType: 'image/png',
};

/** An invented alt of exactly `n` characters. */
const altOf = (n: number): string => 'Flow chart of four labelled steps joined by arrows. '.repeat(40).slice(0, n);

const withType = (type: string): FigureAltContext => ({ typeByImageId: new Map([[IMAGE.id, type]]), longDescriptions: new Set() });

async function lengthIssues(alt: string, context: FigureAltContext = EMPTY_FIGURE_ALT_CONTEXT, image: Partial<ImageInfo> = {}) {
  const quality = await validator.assessAltTextQuality({ ...IMAGE, ...image, altText: alt }, false, context);
  return (quality.issues as string[]).filter((i) => /long/.test(i));
}

beforeEach(() => {
  for (const group of Object.values(db)) for (const fn of Object.values(group)) (fn as ReturnType<typeof vi.fn>).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('ALT-TEXT-QUALITY length by figure kind', () => {
  it('applies the 125-character short-alt limit to an image with no stored classification', async () => {
    expect(await lengthIssues(altOf(125))).toEqual([]);
    expect(await lengthIssues(altOf(126))).toEqual(['too long (over 125 characters)']);
    expect(await lengthIssues(altOf(260))).toEqual(['too long (over 125 characters)']);
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: altOf(260) }, false, EMPTY_FIGURE_ALT_CONTEXT);
    expect(validator.getQualityImprovementSuggestion(quality)).toContain('long description');
  });

  it('applies the short-alt limit to a figure classified as a photo or illustration', async () => {
    expect(await lengthIssues(altOf(260), withType('photo'))).toEqual(['too long (over 125 characters)']);
    expect(await lengthIssues(altOf(260), withType('illustration'))).toEqual(['too long (over 125 characters)']);
  });

  it('allows a diagram or chart a long description, up to 1000 characters', async () => {
    for (const type of ['diagram', 'bar-chart', 'line-chart', 'pie-chart']) {
      expect(await lengthIssues(altOf(260), withType(type))).toEqual([]);
      expect(await lengthIssues(altOf(140), withType(type))).toEqual([]);
      expect(await lengthIssues(altOf(1000), withType(type))).toEqual([]);
    }
  });

  it('flags a diagram past 1000 characters, pointing to the document text', async () => {
    const issues = await lengthIssues(altOf(1001), withType('diagram'));
    expect(issues).toEqual(['too long even for a long description (over 1000 characters)']);
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: altOf(1001) }, false, withType('diagram'));
    expect(validator.getQualityImprovementSuggestion(quality)).toContain('document text');
  });

  it('allows a multi-panel group a long description without a stored classification', async () => {
    const group = { multiPanelGroup: { panelLabel: 'A', groupCaptionText: 'Panels' } };
    expect(await lengthIssues(altOf(280), EMPTY_FIGURE_ALT_CONTEXT, group)).toEqual([]);
    expect(await lengthIssues(altOf(900), EMPTY_FIGURE_ALT_CONTEXT, group)).toEqual([]);
    expect(await lengthIssues(altOf(1001), EMPTY_FIGURE_ALT_CONTEXT, group)).toHaveLength(1);
  });

  it('allows an alt that is a Ninja long description up to 1000 characters', async () => {
    const long = altOf(800);
    const context: FigureAltContext = { typeByImageId: new Map(), longDescriptions: new Set([long.trim()]) };
    expect(await lengthIssues(long, context)).toEqual([]);
    const tooLong = altOf(1001);
    expect(await lengthIssues(tooLong, { typeByImageId: new Map(), longDescriptions: new Set([tooLong.trim()]) }))
      .toEqual(['too long even for a long description (over 1000 characters)']);
    // A different alt of the same length on the same job is not a long description.
    expect(await lengthIssues(altOf(799), context)).toEqual(['too long (over 125 characters)']);
  });

  it('does not truncate the alt', async () => {
    const alt = altOf(260);
    const image = { ...IMAGE, altText: alt };
    await validator.assessAltTextQuality(image, false, withType('diagram'));
    expect(image.altText).toBe(alt);
  });

  it('makes no AI call to classify: only the existing content check runs', async () => {
    const classify = vi.spyOn(classifier, 'classifyImageType');
    const gemini = vi.spyOn(geminiService, 'analyzeImageWithSchema')
      .mockResolvedValue({ data: { matchesContent: true, suggestedAltText: 'x' } } as never);
    await validator.assessAltTextQuality({ ...IMAGE, altText: altOf(260), base64: 'ZmFrZQ==' }, true, EMPTY_FIGURE_ALT_CONTEXT);
    expect(classify).not.toHaveBeenCalled();
    expect(gemini).toHaveBeenCalledTimes(1);
  });
});

describe('figure classification store', () => {
  it('drafting stores the classification it made, keyed by job and image', async () => {
    vi.spyOn(classifier, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    db.figureImageClassification.upsert.mockResolvedValue({});
    await ai.classifyImageType('ZmFrZQ==', 'image/png', { jobId: 'job-1', imageId: IMAGE.id, overwrite: true });
    expect(db.figureImageClassification.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobId_imageId: { jobId: 'job-1', imageId: IMAGE.id } },
      create: expect.objectContaining({ type: 'diagram', complexity: 'simple' }),
    }));
  });

  it('a failed store does not fail drafting', async () => {
    db.figureImageClassification.upsert.mockRejectedValue(new Error('relation does not exist'));
    await expect(recordFigureClassification('job-1', IMAGE.id, { type: 'diagram', complexity: 'simple' })).resolves.toBeUndefined();
  });

  it('loads classifications and trimmed long descriptions for the job', async () => {
    db.figureImageClassification.findMany.mockResolvedValue([{ imageId: IMAGE.id, type: 'bar-chart' }]);
    db.figureAltEdit.findMany.mockResolvedValue([{ longDescription: '  An operator long description.  ' }]);
    db.aiAnalysis.findMany.mockResolvedValue([{ extendedAlt: 'A drafted extended description.' }]);
    const ctx = await loadFigureAltContext('job-1');
    expect(ctx.typeByImageId.get(IMAGE.id)).toBe('bar-chart');
    expect([...ctx.longDescriptions]).toEqual(['An operator long description.', 'A drafted extended description.']);
  });

  it('reads as empty when the tables cannot be read, so the normal rule applies', async () => {
    db.figureImageClassification.findMany.mockRejectedValue(new Error('relation does not exist'));
    db.figureAltEdit.findMany.mockRejectedValue(new Error('down'));
    db.aiAnalysis.findMany.mockRejectedValue(new Error('down'));
    const ctx = await loadFigureAltContext('job-1');
    expect(ctx.typeByImageId.size).toBe(0);
    expect(ctx.longDescriptions.size).toBe(0);
  });
});
