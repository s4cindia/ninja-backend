/**
 * AI drafting of short alt plus long description for complex figures, the
 * one set of length rules, and the drafts kept per figure for the Figures
 * panel. The AI is mocked throughout; every alt and description is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';

// An in-memory stand-in for the three tables these paths touch, so a draft
// written in one step can be read back in a later one (after a re-audit).
const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { figureImageClassification: [], aiAnalysis: [], figureAltEdit: [] };
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return (cond as Row[]).some((c) => matches(row, c));
      if (key === 'NOT') return !matches(row, cond as Row);
      if (key === 'jobId_imageId') return row.jobId === cond.jobId && row.imageId === cond.imageId;
      if (cond && typeof cond === 'object' && 'notIn' in cond) return !(cond.notIn as unknown[]).includes(row[key]);
      if (cond && typeof cond === 'object' && 'in' in cond) return (cond.in as unknown[]).includes(row[key]);
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not && row[key] !== undefined;
      return row[key] === cond;
    });
  const table = (name: string) => ({
    findMany: async ({ where }: Row = {}) => tables[name].filter((r) => matches(r, where)),
    updateMany: async ({ where, data }: Row) => {
      const hit = tables[name].filter((r) => matches(r, where));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
    upsert: async ({ where, create, update }: Row) => {
      const found = tables[name].find((r) => matches(r, where));
      if (found) Object.assign(found, update);
      else tables[name].push({ ...create });
      return {};
    },
    deleteMany: async ({ where }: Row) => {
      const before = tables[name].length;
      tables[name] = tables[name].filter((r) => !matches(r, where));
      return { count: before - tables[name].length };
    },
  });
  return {
    tables,
    client: {
      figureImageClassification: table('figureImageClassification'),
      aiAnalysis: table('aiAnalysis'),
      figureAltEdit: { ...table('figureAltEdit'), create: async () => ({}) },
      user: { findMany: async () => [] },
    },
  };
});
vi.mock('../../../../src/lib/prisma', () => ({ default: db.client }));

const storage = vi.hoisted(() => ({ pdf: Buffer.alloc(0) }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn().mockRejectedValue(new Error('no remediated file')),
    getFile: vi.fn(async () => storage.pdf),
  },
}));

import * as aiModule from '../../../../src/services/pdf/ai-analysis.service';
import { aiAnalysisService, staleSuggestionPruneWhere } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import * as classifier from '../../../../src/services/pdf/image-type-classifier';
import { loadFigureAltContext } from '../../../../src/services/pdf/figure-image-classification-store';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { pdfFiguresController } from '../../../../src/controllers/pdf-figures.controller';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
// Looked up at call time (not imported by name), so each test reports its
// own failure when run against code that lacks one of them.
const overLimitDraft = (...args: unknown[]) => (aiModule as any).overLimitDraft(...args);
const recordAltTextDrafts = (...args: unknown[]) => (aiModule as any).recordAltTextDrafts(...args);
const wholeFigureRegion = (...args: unknown[]) => (aiModule as any).wholeFigureRegion(...args);
const validator = pdfAltTextValidator as any;

/** An invented text of exactly `n` characters, ending in a full stop (so trimming never shortens it). */
const textOf = (n: number, seed = 'Four labelled steps joined by arrows in a loop. '): string =>
  seed.repeat(Math.ceil(n / seed.length) + 1).slice(0, n - 1) + '.';

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 4,
  element: 'img_p4_0_Im0',
  boundingBox: { x: 60, y: 100, width: 90, height: 120, pageWidth: 440, pageHeight: 660 },
};

const IMAGE: ImageInfo = {
  id: 'img_p4_0_Im0',
  pageNumber: 4,
  index: 0,
  position: { x: 60, y: 100, width: 90, height: 120 },
  dimensions: { width: 90, height: 120 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
};

/** Mocks the vision call's raw JSON answer (parsed and validated by the real schema). */
function answer(json: Record<string, unknown>) {
  return vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
    text: JSON.stringify(json),
    usage: { promptTokens: 1, completionTokens: 1 },
  } as never);
}

beforeEach(() => {
  for (const name of Object.keys(db.tables)) db.tables[name] = [];
});
afterEach(() => vi.restoreAllMocks());

describe('drafting: a simple diagram or chart gets a short alt and a long description', () => {
  it('asks for both, within the shared limits, and returns both (a simple photo stays short alt only)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const shortAlt = 'Cycle diagram: four stages that repeat.';
    const longDescription = 'Four stages joined by clockwise arrows: plan, act, check, adjust, then back to plan.';
    const spy = answer({ isDecorative: false, altText: shortAlt, longDescription, confidence: 0.9, rationale: 'r' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).toContain('max 125 characters');
    expect(prompt).toContain('max 1000 characters');
    expect(prompt).toContain('longDescription');
    expect(prompt).toContain('order of the steps');
    expect(res.value).toBe(shortAlt);
    expect(res.extendedAlt).toBe(longDescription);
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBeUndefined();

    // A simple photo stays a short alt only.
    vi.restoreAllMocks();
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const photoSpy = answer({ isDecorative: false, altText: 'A red apple on a table.', confidence: 0.9, rationale: 'r' });
    const photo = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');
    expect(photoSpy.mock.calls[0][2]).not.toContain('longDescription');
    expect(photo.value).toBe('A red apple on a table.');
    expect(photo.extendedAlt).toBeUndefined();
  });
});

describe('drafting: a draft over a limit goes to manual review, kept whole', () => {
  it('a diagram short alt over 125: kept untruncated, not written to the PDF', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const tooLong = textOf(140);
    answer({ isDecorative: false, altText: tooLong, longDescription: 'Detail.', confidence: 0.9, rationale: 'r' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(res.value).toBe(tooLong);
    expect(res.extendedAlt).toBe('Detail.');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain('limit 125');
  });

  // Changed by decision (2026-12-25): a long description over 1000 gets one
  // shortening retry, then is cut at a sentence end and flagged -- no longer
  // kept whole (see alt-text-decorative-redraft-context-longdesc.test.ts).
  it('a long description over 1000: held to the limit and flagged; the short alt within its limit is still applied', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'bar-chart', complexity: 'simple' });
    const long = textOf(1100);
    answer({ isDecorative: false, altText: 'Bar chart of four values rising.', longDescription: long, confidence: 0.9, rationale: 'r' });
    vi.spyOn(geminiService, 'generateWithSchema').mockRejectedValue(new Error('no retry in this test'));

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(res.extendedAlt.length).toBeLessThanOrEqual(1000);
    expect(long.startsWith(res.extendedAlt)).toBe(true);
    expect(res.value).toBe('Bar chart of four values rising.');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBe(true);
  });

  it('a photo alt over 125: kept for manual review instead of being dropped', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const fallback = vi.spyOn(svc, 'tryGenerateFallbackAltText');
    const tooLong = textOf(130, 'A wide photograph of a harbour at dusk with boats. ');
    answer({ isDecorative: false, altText: tooLong, confidence: 0.9, rationale: 'r' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(fallback).not.toHaveBeenCalled();
    expect(res.value).toBe(tooLong);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
  });

  it('a complex figure whose short alt is over 125: kept, not applied', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const tooLong = textOf(150);
    vi.spyOn(svc, 'draftComplexImageBaseline').mockResolvedValue({
      accepted: true, shortAlt: tooLong, longDescription: 'Detail.', confidence: 0.8, rationale: 'r',
    });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(res.value).toBe(tooLong);
    expect(res.extendedAlt).toBe('Detail.');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
  });

  it('the over-limit rule: a short alt past 125 is never applied; within both limits nothing is held back', () => {
    expect(overLimitDraft({ shortAlt: textOf(126) }, 'apply-to-pdf')?.applyMode).toBe('guidance-only');
    expect(overLimitDraft({ shortAlt: textOf(125), longDescription: textOf(1000) }, 'apply-to-pdf')).toBeNull();
  });
});

describe('drafting from text (text-only figures, formula transcripts): the same short-alt limit, never truncated', () => {
  /** Mocks the text call's raw JSON answer (parsed and validated by the real schema). */
  const textAnswer = (json: Record<string, unknown>) =>
    vi.spyOn(geminiService, 'generateText').mockResolvedValue({ text: JSON.stringify(json), usage: { promptTokens: 1, completionTokens: 1 } } as never);

  it('a text-only figure draft over 125 is kept for manual review, not dropped', async () => {
    const grounding = textOf(400, 'Stage one feeds stage two which feeds stage three and back again. ');
    const draft = textOf(140, 'Stage one feeds stage two which feeds stage three and back again. ');
    const spy = textAnswer({ altText: draft, confidence: 0.9, rationale: 'r' });

    const res = await svc.analyzeTextOnlyFigureAltText(grounding, 'apply-to-pdf');

    expect(spy.mock.calls[0][0]).toContain('max 125 characters');
    expect(res.value).toBe(draft);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
  });

  it('a formula transcript draft over 125 is kept for manual review, not dropped', async () => {
    const draft = textOf(140, 'x subscript i plus y subscript j over n. ');
    textAnswer({ altText: draft, confidence: 0.9, rationale: 'r' });

    const res = await svc.analyzeFormulaTranscriptAltText('main: x i + y j / n', 'apply-to-pdf');

    expect(res.value).toBe(draft);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
  });
});

describe('drafting: a multi-panel group gets a short alt and a long description, never truncated', () => {
  const panels: ImageInfo[] = [
    { ...IMAGE, id: 'img_p4_0_Im0', figureGroupKey: 1, multiPanelGroup: { panelLabel: 'A', groupCaptionText: 'Two panels' } },
    { ...IMAGE, id: 'img_p4_0_Im1', index: 1, figureGroupKey: 1, multiPanelGroup: { panelLabel: 'B', groupCaptionText: 'Two panels' } },
  ];
  const groupAnswer = (data: Record<string, unknown>) =>
    vi.spyOn(geminiService, 'analyzeImagesWithSchema').mockResolvedValue({ data, usage: { promptTokens: 1, completionTokens: 1 } } as never);

  it('asks for both and returns both, with every panel listed', async () => {
    const spy = groupAnswer({ altText: 'Two panels comparing before and after.', longDescription: 'A shows before; B shows after.', confidence: 0.9 });

    const res = await svc.analyzeMultiPanelGroupAltText(ISSUE, panels, 'apply-to-pdf', undefined);

    const prompt = spy.mock.calls[0][1] as string;
    expect(prompt).toContain('max 125 characters');
    expect(prompt).toContain('max 1000 characters');
    expect(res.value).toBe('Two panels comparing before and after.');
    expect(res.extendedAlt).toBe('A shows before; B shows after.');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.groupElementIds).toEqual(['img_p4_0_Im1']);
  });

  it('an over-long alt is kept whole for manual review (no cut-off at 250)', async () => {
    const tooLong = textOf(300);
    groupAnswer({ altText: tooLong, confidence: 0.9 });

    const res = await svc.analyzeMultiPanelGroupAltText(ISSUE, panels, 'apply-to-pdf', undefined);

    expect(res.value).toBe(tooLong);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
  });

  it('an empty alt is never applied', async () => {
    groupAnswer({ altText: '  ', longDescription: 'A shows before; B shows after.', confidence: 0.9 });

    const res = await svc.analyzeMultiPanelGroupAltText(ISSUE, panels, 'apply-to-pdf', undefined);

    expect(res.value).toBeUndefined();
    expect(res.extendedAlt).toBe('A shows before; B shows after.');
    expect(res.applyMode).toBe('guidance-only');
  });
});

describe('the improvement step never overwrites the type drafting stored', () => {
  it('keeps a stored diagram classification when a later round classifies it differently (and fills a gap)', async () => {
    vi.spyOn(classifier, 'classifyImageType')
      .mockResolvedValueOnce({ type: 'diagram', complexity: 'simple' })
      .mockResolvedValueOnce({ type: 'illustration', complexity: 'simple' });
    answer({ isDecorative: false, altText: 'Cycle diagram of four stages.', longDescription: 'Detail.', confidence: 0.9, rationale: 'r' });
    await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'Something else.', confidence: 0.95, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 },
    } as never);
    await svc.analyzeAltTextImprovement({ ...ISSUE, code: 'ALT-TEXT-QUALITY' }, IMAGE, 'apply-to-pdf', undefined, false, 'job-1');

    const ctx = await loadFigureAltContext('job-1');
    expect(ctx.typeByImageId.get(IMAGE.id)).toBe('diagram');

    // It still fills a gap: a figure with a stored draft but no type yet.
    vi.restoreAllMocks();
    db.tables.figureImageClassification = [{ jobId: 'job-1', imageId: IMAGE.id, type: 'unclassified', complexity: 'unknown', draftShortAlt: 'Draft.' }];
    vi.spyOn(classifier, 'classifyImageType').mockResolvedValue({ type: 'pie-chart', complexity: 'simple' });
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'Pie chart.', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 },
    } as never);
    await svc.analyzeAltTextImprovement({ ...ISSUE, code: 'ALT-TEXT-QUALITY' }, IMAGE, 'apply-to-pdf', undefined, false, 'job-1');
    expect((await loadFigureAltContext('job-1')).typeByImageId.get(IMAGE.id)).toBe('pie-chart');
  });
});

describe('one Figure over several image placements is classified and drafted as a whole', () => {
  const placements: ImageInfo[] = [
    { ...IMAGE, id: 'img_p4_0_Im0', figureGroupKey: 2, position: { x: 60, y: 100, width: 90, height: 120 } },
    { ...IMAGE, id: 'img_p4_0_Im1', index: 1, figureGroupKey: 2, position: { x: 160, y: 100, width: 90, height: 120 } },
    { ...IMAGE, id: 'img_p4_0_Im2', index: 2, figureGroupKey: 2, position: { x: 260, y: 100, width: 90, height: 124 } },
  ];
  const byGroup = new Map([['4:2', placements]]);

  it('the region is the union of every placement', () => {
    expect(wholeFigureRegion(placements[0], byGroup, ISSUE.boundingBox)).toEqual({ ...ISSUE.boundingBox, x: 60, y: 100, width: 290, height: 124 });
    expect(wholeFigureRegion({ ...placements[0], figureGroupKey: null }, byGroup, ISSUE.boundingBox)).toBeNull();
    expect(wholeFigureRegion({ ...placements[0], multiPanelGroup: { panelLabel: 'A', groupCaptionText: 'x' } }, byGroup, ISSUE.boundingBox)).toBeNull();
  });

  it('drafting crops to the whole Figure instead of using the first placement alone', async () => {
    const crop = { ...IMAGE, base64: 'Y3JvcA==' };
    const render = vi.spyOn(svc, 'fallbackToPageRender').mockResolvedValue(crop);
    const draft = vi.spyOn(svc, 'analyzeAltText').mockResolvedValue({
      suggestionType: 'alt-text', value: 'Three cards side by side.', confidence: 0.9, rationale: 'r', model: 'm', applyMode: 'apply-to-pdf',
    });

    await svc.dispatchIssue(
      ISSUE, { pages: [] }, { altTextMode: 'apply-to-pdf' },
      new Map(placements.map((p) => [p.id, p])), new Map(), new Map(), new Map(),
      'job-1', 'tenant-1', 'doc.pdf', async () => undefined, byGroup,
    );

    const whole = { ...ISSUE.boundingBox, x: 60, y: 100, width: 290, height: 124 };
    expect(render.mock.calls[0][1].boundingBox).toEqual(whole);
    expect(draft.mock.calls[0][0].boundingBox).toEqual(whole);
    expect(draft.mock.calls[0][1]).toBe(crop);
  });
});

describe('the checker: one rule set, reading stored drafts', () => {
  it('accepts a stored draft long description in /Alt up to 1000 characters', async () => {
    const long = textOf(600);
    // What drafting stored for this figure (its AI suggestion row already pruned).
    db.tables.figureImageClassification = [{ jobId: 'job-1', imageId: 'img_p9_0_Im5', type: 'photo', complexity: 'simple', draftShortAlt: 'Short.', draftLongDescription: long }];
    const ctx = await loadFigureAltContext('job-1');
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: long.trim() }, false, ctx);
    expect(quality.issues).toEqual([]);
  });

  it('holds any other alt to the 125-character short-alt limit', async () => {
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: textOf(140) }, false, await loadFigureAltContext('job-1'));
    expect(quality.issues).toEqual(['too long (over 125 characters)']);
  });
});

describe('drafting keeps its drafts per figure', () => {
  it('stores the short alt and long description, for every panel of a group; the improvement step stores its short alt only', async () => {
    await recordAltTextDrafts('job-1', ISSUE, {
      suggestionType: 'alt-text-group', value: 'Two panels compared.', extendedAlt: 'A shows one; B shows two.', groupElementIds: ['img_p4_0_Im1'],
    });
    await recordAltTextDrafts('job-1', { element: 'img_p4_0_Im9' }, { suggestionType: 'alt-text-improvement', value: 'Replacement.' });

    const rows = db.tables.figureImageClassification;
    expect(rows.map((r) => [r.imageId, r.draftShortAlt, r.draftLongDescription ?? null])).toEqual([
      ['img_p4_0_Im0', 'Two panels compared.', 'A shows one; B shows two.'],
      ['img_p4_0_Im1', 'Two panels compared.', 'A shows one; B shows two.'],
      ['img_p4_0_Im9', 'Replacement.', null],
    ]);
  });

  it('an improvement replaces the draft short alt but keeps the long description drafting stored', async () => {
    await recordAltTextDrafts('job-1', ISSUE, { suggestionType: 'alt-text', value: 'First draft.', extendedAlt: 'The long description.', longDescriptionSource: 'labels' });
    await recordAltTextDrafts('job-1', ISSUE, { suggestionType: 'alt-text-improvement', value: 'Replacement.' });

    expect(db.tables.figureImageClassification).toEqual([
      expect.objectContaining({ imageId: ISSUE.element, draftShortAlt: 'Replacement.', draftLongDescription: 'The long description.', draftLongDescriptionSource: 'labels' }),
    ]);
  });
});

describe('a text-grounded draft sent to manual review is kept for the Figures panel', () => {
  it.each(['alt-text-grounded-text-only', 'alt-text-grounded-text-only-literal', 'alt-text-formula-transcript'])(
    'stores a %s draft per figure',
    async (suggestionType) => {
      const draft = textOf(140, 'Stage one feeds stage two which feeds stage three and back again. ');
      await recordAltTextDrafts('job-1', { element: 'figure_p4_mc2' }, { suggestionType, value: draft });
      expect(db.tables.figureImageClassification.map((r) => [r.imageId, r.draftShortAlt])).toEqual([['figure_p4_mc2', draft]]);
    }
  );
});

describe('stored drafts survive a re-audit and appear in the Figures panel, for both id shapes', () => {
  /** One page: an image Figure (id img_p1_0_Im0, no /Alt) and a vector Figure (id figure_p1_mc7, short alt applied). */
  async function buildPdf(): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([440, 660]);
    const image = doc.context.register(doc.context.stream(new Uint8Array([128]), {
      Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
    }));
    page.node.setXObject(PDFName.of('Im0'), image);
    const imageFigure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));
    const vectorFigure = doc.context.register(doc.context.obj({
      S: PDFName.of('Figure'), Pg: page.ref, K: 7, Alt: PDFString.of('Flow chart of three steps.'),
    }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [imageFigure, vectorFigure] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(
      doc, 1,
      '/Figure <</MCID 3>>BDC q 120 0 0 90 50 450 cm /Im0 Do Q EMC ' +
      '/Figure <</MCID 7>>BDC q 1 0 0 1 220 300 cm 0 0 160 100 re f Q EMC',
    );
    return Buffer.from(await doc.save());
  }

  it('shows each draft after the suggestion rows are pruned and the issues resolve', async () => {
    storage.pdf = await buildPdf();
    const imageDraft = { short: 'Diagram of a five-stage cycle.', long: 'Five stages joined by arrows, each leading to the next.' };
    const vectorDraft = { long: 'Three boxes left to right, each joined to the next by an arrow.' };

    // Round 1: drafting for both figures (the issue ids are per-run counters).
    const issues = [
      { id: 'a1', code: 'MATTERHORN-13-001', element: 'img_p1_0_Im0', pageNumber: 1 },
      { id: 'a2', code: 'MATTERHORN-13-001', element: 'figure_p1_mc7', pageNumber: 1 },
    ];
    db.tables.aiAnalysis.push(
      { jobId: 'job-1', issueId: 'a1', issueFingerprint: 'MATTERHORN-13-001:img_p1_0_Im0', extendedAlt: imageDraft.long },
      { jobId: 'job-1', issueId: 'a2', issueFingerprint: 'MATTERHORN-13-001:figure_p1_mc7', extendedAlt: vectorDraft.long },
    );
    // What drafting kept per figure (recordAltTextDrafts, tested above).
    db.tables.figureImageClassification.push(
      { jobId: 'job-1', imageId: issues[0].element, type: 'diagram', complexity: 'simple', draftShortAlt: imageDraft.short, draftLongDescription: imageDraft.long },
      { jobId: 'job-1', imageId: issues[1].element, type: 'unclassified', complexity: 'unknown', draftShortAlt: 'Flow chart of three steps.', draftLongDescription: vectorDraft.long },
    );

    // Re-audit: both issues resolved, so the next analysis prunes every row.
    await db.client.aiAnalysis.deleteMany({ where: staleSuggestionPruneWhere('job-1', []) });
    expect(db.tables.aiAnalysis).toHaveLength(0);

    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const next = vi.fn();
    await pdfFiguresController.listFigures(
      { params: { jobId: 'job-1' }, job: { id: 'job-1', output: { auditReport: { issues: [] } } }, user: { id: 'u1' } } as any,
      res, next,
    );

    expect(next).not.toHaveBeenCalled();
    const { figures } = res.json.mock.calls[0][0].data;
    expect(figures).toHaveLength(2);
    const [image, vector] = [...figures].sort((a: any, b: any) => a.bbox.x - b.bbox.x);

    // Image figure (img_p… id): no /Alt yet, so the panel opens on the draft short alt.
    expect(image.pdfAlt).toBeNull();
    expect(image.flags.missing).toBe(true);
    expect(image.alt).toBe(imageDraft.short);
    expect(image.longDescription).toBe(imageDraft.long);
    expect(image.longDescriptionSource).toBe('ai');

    // Vector figure (figure_p…_mc… id): the applied short alt, and the draft long description.
    expect(vector.alt).toBe('Flow chart of three steps.');
    expect(vector.longDescription).toBe(vectorDraft.long);
    expect(vector.longDescriptionSource).toBe('ai');
  });

  it('returns each figure\'s stored type and complexity, for both id shapes, and null where none is stored', async () => {
    storage.pdf = await buildPdf();
    db.tables.aiAnalysis = [];
    db.tables.figureImageClassification = [
      { jobId: 'job-1', imageId: 'img_p1_0_Im0', type: 'illustration', complexity: 'simple' },
      { jobId: 'job-1', imageId: 'figure_p1_mc7', type: 'diagram', complexity: 'complex' },
      { jobId: 'job-2', imageId: 'figure_p1_mc3', type: 'photo', complexity: 'simple' },
    ];

    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await pdfFiguresController.listFigures(
      { params: { jobId: 'job-1' }, job: { id: 'job-1', output: { auditReport: { issues: [] } } }, user: { id: 'u1' } } as any,
      res, vi.fn(),
    );
    const [image, vector] = [...res.json.mock.calls[0][0].data.figures].sort((a: any, b: any) => a.bbox.x - b.bbox.x);
    expect(image.classification).toEqual({ type: 'illustration', complexity: 'simple' });
    expect(vector.classification).toEqual({ type: 'diagram', complexity: 'complex' });

    db.tables.figureImageClassification = [];
    const empty: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await pdfFiguresController.listFigures(
      { params: { jobId: 'job-1' }, job: { id: 'job-1', output: { auditReport: { issues: [] } } }, user: { id: 'u1' } } as any,
      empty, vi.fn(),
    );
    expect(empty.json.mock.calls[0][0].data.figures.map((f: any) => f.classification)).toEqual([null, null]);
  });
});
