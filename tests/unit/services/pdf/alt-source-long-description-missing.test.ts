/**
 * A diagram or chart whose alt text comes from the source and is accepted
 * by the audit's verdict as its short alt, but has no long description:
 * ALT-TEXT-LONG-DESCRIPTION-MISSING drafts one for the Figures panel and
 * never replaces /Alt; when it cannot, the figure is flagged and
 * ALT-TEXT-LONG-DESCRIPTION-NEEDED takes over. The AI is mocked throughout;
 * every alt and description is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { figureImageClassification: [], aiAnalysis: [], figureAltEdit: [] };
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'jobId_imageId') return row.jobId === cond.jobId && row.imageId === cond.imageId;
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not && row[key] !== undefined;
      return row[key] === cond;
    });
  const table = (name: string) => ({
    findMany: async ({ where }: Row = {}) => tables[name].filter((r) => matches(r, where)),
    findUnique: async ({ where }: Row) => tables[name].find((r) => matches(r, where)) ?? null,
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
  });
  return {
    tables,
    client: {
      figureImageClassification: table('figureImageClassification'),
      aiAnalysis: table('aiAnalysis'),
      figureAltEdit: table('figureAltEdit'),
    },
  };
});
vi.mock('../../../../src/lib/prisma', () => ({ default: db.client }));

import * as aiModule from '../../../../src/services/pdf/ai-analysis.service';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import * as classifier from '../../../../src/services/pdf/image-type-classifier';
import { loadFigureAltContext } from '../../../../src/services/pdf/figure-image-classification-store';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const MISSING = 'ALT-TEXT-LONG-DESCRIPTION-MISSING';
const NEEDED = 'ALT-TEXT-LONG-DESCRIPTION-NEEDED';
const svc = aiAnalysisService as any;
const validator = pdfAltTextValidator as any;
// Looked up at call time, so each test reports its own failure on code that lacks it.
const recordAltTextDrafts = (...args: unknown[]) => (aiModule as any).recordAltTextDrafts(...args);

const SOURCE_ALT = 'Cycle of four shapes, each leading to the next.';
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
  altText: SOURCE_ALT,
};
const USAGE = { promptTokens: 1, completionTokens: 1 };

/** The audit's verdict accepts the alt and reports `figureKind`. */
const verdict = (figureKind: string) => ({
  data: { matchesContent: true, suggestedAltText: 'Four shapes in a loop.', figureKind }, usage: USAGE, attempts: 1,
});

/** The long-description issues the image path raises for `image` under the job's stored context. */
async function audit(image: ImageInfo = IMAGE): Promise<AuditIssue[]> {
  const ctx = await loadFigureAltContext('job-1');
  const issues: AuditIssue[] = await validator.validateImage(image, true, { width: 440, height: 660 }, undefined, true, 1, undefined, ctx);
  return issues.filter((i) => i.code === MISSING || i.code === NEEDED);
}

/** Dispatches the issue as analysis does, then records its drafts. */
async function analyse(issue: AuditIssue) {
  const res = await svc.dispatchIssue(
    issue, { pages: [] }, { altTextMode: 'apply-to-pdf' }, new Map([[IMAGE.id, IMAGE]]), new Map(), new Map(), new Map(),
    'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
  );
  if (res) await recordAltTextDrafts('job-1', issue, res);
  return res;
}

beforeEach(() => {
  for (const name of Object.keys(db.tables)) db.tables[name] = [];
});
afterEach(() => vi.restoreAllMocks());

describe('a source alt the verdict accepts on a diagram with no long description', () => {
  it('gets a long description drafted for the Figures panel, and keeps its /Alt', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    const [issue] = await audit();
    expect(issue).toMatchObject({ code: MISSING, element: IMAGE.id, pageNumber: 4, severity: 'minor' });

    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const long = 'Square, circle, triangle and star in a loop, each joined to the next by an arrow, the star leading back to the square.';
    ai.mockResolvedValueOnce({ data: { longDescription: long, confidence: 0.8, rationale: 'r' }, usage: USAGE, attempts: 1 } as never);
    const res = await analyse(issue);

    // Never written to the PDF: guidance-only, and its value is the source alt.
    expect(res).toMatchObject({ suggestionType: 'alt-text-long-description', applyMode: 'guidance-only', value: SOURCE_ALT, extendedAlt: long });
    expect(db.tables.figureImageClassification).toEqual([
      expect.objectContaining({ imageId: IMAGE.id, draftShortAlt: SOURCE_ALT, draftLongDescription: long, longDescriptionNeeded: false }),
    ]);

    // Re-audit: the draft waits in the Figures panel, and the issue stays open until it is accepted.
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    const [still] = await audit();
    expect(still.code).toBe(MISSING);
    expect(still.message).toBe('The Figure on page 4 has no long description; a drafted long description is waiting in the Figures panel');
  });

  it('stays open while a stored draft is not accepted into /Alt, without drafting again, and closes once it is', async () => {
    const long = 'Red square above a blue circle, a green arrow from the square to the circle.';
    db.tables.figureImageClassification = [
      { jobId: 'job-1', imageId: IMAGE.id, type: 'diagram', complexity: 'simple', draftShortAlt: SOURCE_ALT, draftLongDescription: long },
    ];
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    const [issue] = await audit();
    expect(issue?.code).toBe(MISSING);
    expect(issue.message).toContain('a drafted long description is waiting in the Figures panel');

    const classify = vi.spyOn(svc, 'classifyImageType');
    const res = await analyse(issue);

    expect(ai).toHaveBeenCalledTimes(1); // the verdict only: no new draft
    expect(classify).not.toHaveBeenCalled();
    expect(res).toMatchObject({ applyMode: 'guidance-only', value: SOURCE_ALT, extendedAlt: long });
    expect(db.tables.figureImageClassification[0]).toMatchObject({ draftLongDescription: long });

    // Accepted from the Figures panel: /Alt now holds the long description.
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    expect(await audit({ ...IMAGE, altText: long })).toEqual([]);
  });

  it('is flagged when no long description can be drafted, so the long-description-needed issue takes over', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    ai.mockResolvedValueOnce(verdict('chart') as never);
    const [issue] = await audit();
    expect(issue?.code).toBe(MISSING);

    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'bar-chart', complexity: 'simple' });
    ai.mockRejectedValueOnce(new Error('unparseable reply'));
    const res = await analyse(issue);

    expect(res).toMatchObject({ applyMode: 'guidance-only', value: SOURCE_ALT, longDescriptionMissing: true });
    expect(res.extendedAlt).toBeUndefined();

    ai.mockResolvedValueOnce(verdict('chart') as never);
    const after = await audit();
    expect(after.map((i) => i.code)).toEqual([NEEDED]);
  });

  it('stays open after drafting for a labelled figure the classifier stores outside diagrams and charts', async () => {
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    const [issue] = await audit();
    expect(issue?.code).toBe(MISSING);

    // The real classification write: an illustration with several labels still wants a long description.
    vi.spyOn(classifier, 'classifyImageType').mockResolvedValue({ type: 'illustration', complexity: 'simple', labelCount: 4 });
    const long = 'A red triangle labelled alpha, a blue square labelled beta, a green circle labelled gamma and a star labelled delta.';
    ai.mockResolvedValueOnce({ data: { longDescription: long, confidence: 0.8, rationale: 'r' }, usage: USAGE, attempts: 1 } as never);
    await analyse(issue);
    expect(db.tables.figureImageClassification[0]).toMatchObject({ type: 'illustration', draftLongDescription: long });

    // Not accepted yet: still open, although the stored type is not a diagram or chart.
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    expect((await audit()).map((i) => i.code)).toEqual([MISSING]);
  });

  it('is not raised again once the classifier finds a figure with a stored diagram type does not need one', async () => {
    // A diagram type stored earlier (the improvement step stores types too), with no draft.
    db.tables.figureImageClassification = [{ jobId: 'job-1', imageId: IMAGE.id, type: 'diagram', complexity: 'simple' }];
    const ai = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    ai.mockResolvedValueOnce(verdict('diagram') as never);
    const [issue] = await audit();
    expect(issue?.code).toBe(MISSING);

    vi.spyOn(classifier, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const res = await analyse(issue);

    // A row, so this issue can be marked reviewed; nothing drafted, /Alt kept.
    expect(res).toMatchObject({ suggestionType: 'alt-text-long-description', applyMode: 'guidance-only', value: SOURCE_ALT });
    expect(res.extendedAlt).toBeUndefined();
    expect(res.guidance).toBe('Reclassified (as photo) as not needing a long description -- check this figure. Its alt text is kept as it is.');
    expect(db.tables.figureImageClassification[0]).toMatchObject({ type: 'photo' });

    ai.mockResolvedValueOnce(verdict('diagram') as never);
    expect(await audit()).toEqual([]);
  });

  it('is not raised for a photo (guard)', async () => {
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValueOnce(verdict('photo') as never);

    expect(await audit()).toEqual([]);
  });

  it('follows a stored classification over the verdict\'s kind, so a figure found not to need one is not raised again', async () => {
    db.tables.figureImageClassification = [{ jobId: 'job-1', imageId: IMAGE.id, type: 'photo', complexity: 'simple' }];
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValueOnce(verdict('diagram') as never);

    expect(await audit()).toEqual([]);
  });
});
