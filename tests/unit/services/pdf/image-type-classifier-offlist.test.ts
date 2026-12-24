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

// A one-table store: what drafting writes, the audit's context reads back.
const db = vi.hoisted(() => ({ upserts: [] as any[], rows: new Map<string, any>() }));
vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    figureImageClassification: {
      upsert: async (args: any) => {
        db.upserts.push(args);
        const key = `${args.where.jobId_imageId.jobId}/${args.where.jobId_imageId.imageId}`;
        db.rows.set(key, db.rows.has(key) ? { ...db.rows.get(key), ...args.update } : { ...args.create });
        return {};
      },
      updateMany: async () => ({ count: 0 }),
      findUnique: async () => null,
      findMany: async ({ where }: any) => [...db.rows.values()].filter((r) => r.jobId === where.jobId)
        .map((r) => ({ draftLongDescription: null, longDescriptionNeeded: false, ...r })),
    },
    figureAltEdit: { findMany: async () => [] },
    aiAnalysis: { findMany: async () => [] },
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
import { loadFigureAltContext, longDescriptionMissing } from '../../../../src/services/pdf/figure-image-classification-store';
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
  db.rows.clear();
});

const IMAGE: ImageInfo = {
  id: 'img_p1_0_Im0', pageNumber: 1, index: 0, position: { x: 100, y: 500, width: 100, height: 60 },
  dimensions: { width: 100, height: 60 }, format: 'png', colorSpace: 'DeviceRGB', bitsPerComponent: 8,
  hasAlpha: false, fileSizeBytes: 100, base64: IMAGE_BASE64, mimeType: 'image/png',
};

/**
 * The classifier answers `classifierReply`; every other call answers as the
 * model would, with a long description only when its schema asks for one.
 */
function model(classifierReply: Record<string, unknown>) {
  replies(classifierReply);
  const original = geminiService.analyzeImageWithSchema.bind(geminiService);
  return vi.spyOn(geminiService, 'analyzeImageWithSchema').mockImplementation((async (base64: string, mime: string, prompt: string, schema: any, options: any, parse: any) => {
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
}

/** Drafts IMAGE's alt, as the analysis does for a Figure with none. */
function draft() {
  const issue = {
    id: 'alt-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001', message: 'Image has no alt text',
    category: 'alt-text', pageNumber: 1, element: IMAGE.id,
    boundingBox: { x: 100, y: 500, width: 100, height: 60, pageWidth: 612, pageHeight: 792 },
  } as AuditIssue;
  return svc.dispatchIssue(
    issue, { isTagged: true, pages: [{ tables: [] }], parsedPdf: undefined }, { altTextMode: 'apply-to-pdf' },
    new Map([[IMAGE.id, IMAGE]]), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
  );
}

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
    ['bar graph', 'bar-chart'],
    ['line graph', 'line-chart'],
    ['stacked bar chart', 'diagram'],
    ['pie graph', 'diagram'],
    ['flow diagram', 'diagram'],
    ['tree', 'diagram'],
    ['family tree', 'diagram'],
    ['timelines', 'diagram'],
    ['scatter plots', 'diagram'],
    ['weather map', 'diagram'],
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

  it('drafts an unknown answer with fewer than 5 labels as other, marked unrecognised', async () => {
    replies({ type: 'poster', complexity: 'simple', labelCount: 4 });

    expect(await classifyImageType(IMAGE_BASE64, 'image/png')).toMatchObject({ type: 'other', unrecognisedType: true });
  });

  it('does not mark a recognised answer unrecognised', async () => {
    replies({ type: 'flowchart', complexity: 'simple', labelCount: 0 });

    expect((await classifyImageType(IMAGE_BASE64, 'image/png'))?.unrecognisedType).toBeUndefined();
  });

  it('logs at most 80 characters of the answer, on one line', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const answer = `${'alpha beta gamma '.repeat(10)}\nsecond line`;
    replies({ type: answer, complexity: 'simple', labelCount: 1 });

    await classifyImageType(IMAGE_BASE64, 'image/png');

    const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('off-list type'))!;
    const logged = line.match(/off-list type "([^"]*)"/)![1];
    expect(logged).toBe(`${answer.replace(/\s+/g, ' ').slice(0, 80)}...`);
    expect(line).not.toContain('\n');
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
    model({ type: 'flowchart', complexity: 'simple', labelCount: 2 });

    const res = await draft();

    expect(res).toMatchObject({ suggestionType: 'alt-text', extendedAlt: 'Box A leads to box B, B to C, C to D, and D back to A.' });
    expect(db.upserts.map((u) => u.create.type)).toContain('diagram');
  });
});

describe('an answer the classifier mapping does not recognise', () => {
  it('stores no type, so the audit still raises a missing long description when its verdict says diagram', async () => {
    model({ type: 'poster', complexity: 'simple', labelCount: 2 });

    const res = await draft();
    expect(res).toMatchObject({ suggestionType: 'alt-text', value: 'Four boxes joined by arrows in a loop.' });

    const context = await loadFigureAltContext('job-1');
    expect(context.typeByImageId.get(IMAGE.id)).not.toBe('other');
    expect(longDescriptionMissing(context, [IMAGE.id], 'Four boxes joined by arrows in a loop.', 'diagram')).toBe(true);
  });

  it('drafts the long description an open missing-description issue asks for, rather than a reclassification', async () => {
    model({ type: 'poster', complexity: 'simple', labelCount: 2 });
    const issue = {
      id: 'ld-1', source: 'pdf-alttext', severity: 'minor', code: 'ALT-TEXT-LONG-DESCRIPTION-MISSING',
      message: 'The Figure on page 1 has no long description', category: 'alt-text', pageNumber: 1, element: IMAGE.id,
    } as AuditIssue;

    const res = await svc.draftLongDescriptionOnly(issue, IMAGE, 'Four boxes joined by arrows in a loop.', 'job-1');

    expect(res).toMatchObject({ extendedAlt: 'Box A leads to box B, B to C, C to D, and D back to A.' });
    expect(res.guidance).not.toContain('Reclassified');
    expect(db.upserts).toHaveLength(0);
  });
});
