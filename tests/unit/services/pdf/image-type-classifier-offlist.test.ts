/**
 * The image-type classifier's answer is kept to the stored types by an enum in
 * its response schema, and an answer outside them is mapped onto one, never
 * discarded. A discarded classification left drafting to treat a flowchart as
 * a plain image (short alt only, no long description), while the audit's
 * verdict, whose schema has an enum, called it a diagram. Gemini's raw reply
 * is mocked; the real parse runs. All content is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';

const db = vi.hoisted(() => ({ upserts: [] as any[] }));
vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    figureImageClassification: {
      upsert: async (args: any) => { db.upserts.push(args); return {}; },
      updateMany: async () => ({ count: 0 }),
      findUnique: async () => null,
      findMany: async () => [],
    },
  },
}));
vi.mock('../../../../src/services/pdf/structure-tag-inventory.service', () => ({
  extractStructureTagsForPage: vi.fn(() => []),
  resolveElementRef: vi.fn(),
}));

import { logger } from '../../../../src/lib/logger';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { classifyImageType, IMAGE_CLASSIFICATION_SCHEMA } from '../../../../src/services/pdf/image-type-classifier';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
const IMAGE_BASE64 = (() => {
  const c = createCanvas(60, 40);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#00aa00';
  ctx.fillRect(0, 0, 60, 40);
  return c.toBuffer('image/png').toString('base64');
})();

/** Gemini's raw reply to the classifier. */
function replies(body: Record<string, unknown>) {
  return vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({ text: JSON.stringify(body) } as never);
}

afterEach(() => {
  vi.restoreAllMocks();
  db.upserts = [];
});

describe('the classifier keeps to the stored types', () => {
  it('asks for one of the stored types and complexities in its response schema', () => {
    const props = (IMAGE_CLASSIFICATION_SCHEMA as any).properties;
    expect(props.type).toMatchObject({
      format: 'enum',
      enum: ['bar-chart', 'line-chart', 'pie-chart', 'equation', 'circuit', 'diagram', 'photo', 'illustration', 'other'],
    });
    expect(props.complexity).toMatchObject({ format: 'enum', enum: ['simple', 'complex'] });
  });

  it.each([
    ['flowchart', 'diagram'],
    ['Flow chart', 'diagram'],
    ['process', 'diagram'],
    ['cycle', 'diagram'],
    ['schematic', 'diagram'],
    ['concept map', 'diagram'],
    ['mind-map', 'diagram'],
    ['timeline', 'diagram'],
    ['infographic', 'diagram'],
    ['map', 'diagram'],
    ['anatomical illustration', 'diagram'],
    ['labelled illustration', 'diagram'],
    ['org chart', 'diagram'],
    ['graph', 'diagram'],
    ['plot', 'diagram'],
    ['histogram', 'diagram'],
    ['scatter plot', 'diagram'],
    ['chart', 'diagram'],
    ['bar chart', 'bar-chart'],
    ['Line-Chart', 'line-chart'],
    ['pie chart', 'pie-chart'],
    ['portrait', 'other'],
    ['photo', 'photo'],
  ])('stores an answer of "%s" as %s, not as no classification', async (answer, stored) => {
    replies({ type: answer, complexity: 'simple', labelCount: 2 });

    const result = await classifyImageType(IMAGE_BASE64, 'image/png');

    expect(result).toMatchObject({ type: stored, complexity: 'simple', labelCount: 2 });
  });

  it('stores an unknown answer with 5 or more labels as a diagram, and logs each mapping', async () => {
    const warn = vi.spyOn(logger, 'warn');
    replies({ type: 'poster', complexity: 'complex', labelCount: 5 });

    const result = await classifyImageType(IMAGE_BASE64, 'image/png');

    expect(result).toMatchObject({ type: 'diagram', complexity: 'complex' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"poster" -> stored as "diagram"'));
  });

  it('stores an unknown answer with fewer than 5 labels as other', async () => {
    replies({ type: 'poster', complexity: 'simple', labelCount: 4 });

    expect(await classifyImageType(IMAGE_BASE64, 'image/png')).toMatchObject({ type: 'other' });
  });

  it('logs a failed classification as a warning', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(new Error('upstream timeout'));

    expect(await classifyImageType(IMAGE_BASE64, 'image/png')).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('classification failed, so no type is stored: upstream timeout'));
  });
});

describe('drafting a figure the classifier calls a flowchart', () => {
  it('drafts a long description and stores the figure as a diagram', async () => {
    replies({ type: 'flowchart', complexity: 'simple', labelCount: 2 });
    const original = geminiService.analyzeImageWithSchema.bind(geminiService);
    // The drafting call answers as the model would: with a long description
    // only when its response schema asks for one.
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockImplementation((async (base64: string, mime: string, prompt: string, schema: any, options: any, parse: any) => {
      if (prompt.startsWith('Classify this image')) return original(base64, mime, prompt, schema, options, parse);
      const asksForLong = !!options?.responseSchema?.properties?.longDescription;
      return {
        data: {
          altText: 'Four boxes joined by arrows in a loop.',
          ...(asksForLong ? { longDescription: 'Box A leads to box B, B to C, C to D, and D back to A.' } : {}),
          confidence: 0.8, rationale: 'r',
        },
        usage: { promptTokens: 1, completionTokens: 1 }, attempts: 1,
      };
    }) as never);
    const image: ImageInfo = {
      id: 'img_p1_0_Im0', pageNumber: 1, index: 0, position: { x: 100, y: 500, width: 100, height: 60 },
      dimensions: { width: 100, height: 60 }, format: 'png', colorSpace: 'DeviceRGB', bitsPerComponent: 8,
      hasAlpha: false, fileSizeBytes: 100, base64: IMAGE_BASE64, mimeType: 'image/png',
    };
    const issue = {
      id: 'alt-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001', message: 'Image has no alt text',
      category: 'alt-text', pageNumber: 1, element: image.id,
      boundingBox: { x: 100, y: 500, width: 100, height: 60, pageWidth: 612, pageHeight: 792 },
    } as AuditIssue;

    const res = await svc.dispatchIssue(
      issue, { isTagged: true, pages: [{ tables: [] }], parsedPdf: undefined }, { altTextMode: 'apply-to-pdf' },
      new Map([[image.id, image]]), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
    );

    expect(res).toMatchObject({ suggestionType: 'alt-text', extendedAlt: 'Box A leads to box B, B to C, C to D, and D back to A.' });
    expect(db.upserts.map((u) => u.create.type)).toContain('diagram');
  });
});
