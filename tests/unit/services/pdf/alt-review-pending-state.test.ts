/**
 * D7: a held alt-text item's review lives on the figure's classification
 * record, outlives its AiAnalysis row, and is raised by both alt-text audits
 * as ALT-TEXT-REVIEW-PENDING (guidance only, never dispatched or applied)
 * until a person decides; a decision is carried forward. Every alt and
 * figure here is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';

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
    update: async ({ where, data }: Row) => {
      const found = tables[name].find((r) => matches(r, where));
      if (!found) throw new Error('no row');
      return Object.assign(found, data);
    },
    updateMany: async ({ where, data }: Row) => {
      const found = tables[name].filter((r) => matches(r, where));
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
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
import {
  ALT_TEXT_REVIEW_PENDING_CODE as CODE,
  loadFigureAltContext,
  loadFigureReviewStates,
  recordFigureReviewDecision,
  recordFigureReviewOpened,
  reopenFigureReview,
} from '../../../../src/services/pdf/figure-image-classification-store';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { pdfFigureStructTreeValidator } from '../../../../src/services/pdf/validators/pdf-figure-structtree.validator';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
const validator = pdfAltTextValidator as any;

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
  mimeType: 'image/png',
};

/** The review-pending issues the image path raises for `image` under the job's stored state. */
async function pendingIssues(image: ImageInfo): Promise<AuditIssue[]> {
  const ctx = await loadFigureAltContext('job-1');
  const issues: AuditIssue[] = await validator.validateImage(image, false, { width: 440, height: 660 }, undefined, true, 1, undefined, ctx);
  return issues.filter((i) => i.code === CODE);
}

beforeEach(() => {
  for (const name of Object.keys(db.tables)) db.tables[name] = [];
});
afterEach(() => vi.restoreAllMocks());

describe('opening a review on a figure', () => {
  it('stores the cause and the time it opened on the classification record', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'SIBLING_LABEL');

    const [state] = await loadFigureReviewStates('job-1');
    expect(state).toMatchObject({ imageId: 'img_p4_0_Im0', reviewCause: 'SIBLING_LABEL' });
    expect(state.reviewDecision ?? null).toBeNull(); // the column's default; the fake store leaves it unset
    expect(state.reviewOpenedAt).toBeInstanceOf(Date);
  });

  it('keeps the first opening time when a later round holds it again, taking the newer cause', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'SIBLING_LABEL');
    const opened = db.tables.figureImageClassification[0].reviewOpenedAt;
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'LABEL_MISMATCH');

    expect(db.tables.figureImageClassification).toHaveLength(1);
    expect(db.tables.figureImageClassification[0]).toMatchObject({ reviewCause: 'LABEL_MISMATCH', reviewOpenedAt: opened });
  });

  it('keeps a decided review closed when a later round holds the same figure (carried forward)', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'SIBLING_LABEL');
    expect(await recordFigureReviewDecision('job-1', 'img_p4_0_Im0', 'kept', 'user-1')).toBe(true);
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'LABEL_MISMATCH');

    expect(db.tables.figureImageClassification[0]).toMatchObject({ reviewCause: 'SIBLING_LABEL', reviewDecision: 'kept', reviewDecidedBy: 'user-1' });
    expect(await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' })).toEqual([]);
  });

  it('records no decision for a figure with no review open', async () => {
    expect(await recordFigureReviewDecision('job-1', 'img_p4_0_Im0', 'kept', 'user-1')).toBe(false);
    expect(db.tables.figureImageClassification).toHaveLength(0);
  });

  it("reopens a 'kept' review (undoing Mark reviewed), so the audit raises it again", async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'SIBLING_LABEL');
    await recordFigureReviewDecision('job-1', 'img_p4_0_Im0', 'kept', 'user-1');
    const image = { ...IMAGE, altText: 'A square beside a circle.' };
    expect(await pendingIssues(image)).toEqual([]);

    expect(await reopenFigureReview('job-1', 'img_p4_0_Im0')).toBe(true);

    expect(db.tables.figureImageClassification[0]).toMatchObject({
      reviewCause: 'SIBLING_LABEL', reviewDecision: null, reviewDecidedAt: null, reviewDecidedBy: null,
    });
    expect(await pendingIssues(image)).toHaveLength(1);
  });

  it("leaves an 'applied' or 'edited' decision standing, and a figure with no review alone", async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'SIBLING_LABEL');
    await recordFigureReviewDecision('job-1', 'img_p4_0_Im0', 'edited', 'user-1');

    expect(await reopenFigureReview('job-1', 'img_p4_0_Im0')).toBe(false);
    expect(await reopenFigureReview('job-1', 'img_p9_0_Im1')).toBe(false);
    expect(db.tables.figureImageClassification[0]).toMatchObject({ reviewDecision: 'edited' });
  });
});

describe('the alt-text audit (image path)', () => {
  it('raises a guidance-only pending issue on the figure, with alt text or without', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'LONG_DESCRIPTION_FROM_LABELS');

    const withAlt = await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' });
    const withoutAlt = await pendingIssues({ ...IMAGE, altText: undefined });

    for (const issues of [withAlt, withoutAlt]) {
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ element: 'img_p4_0_Im0', pageNumber: 4, severity: 'minor', category: 'alt-text' });
    }
  });

  it('closes once a person decides', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_0_Im0', 'LABEL_MISMATCH');
    expect(await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' })).toHaveLength(1);

    await recordFigureReviewDecision('job-1', 'img_p4_0_Im0', 'applied', 'user-1');

    expect(await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' })).toEqual([]);
  });

  it('is not raised for another figure on the page', async () => {
    await recordFigureReviewOpened('job-1', 'img_p4_1_Im1', 'LABEL_MISMATCH');
    expect(await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' })).toEqual([]);
  });
});

describe('the alt-text audit (a multi-panel group)', () => {
  it('raises the pending issue while any panel is undecided, even with the main panel decided', async () => {
    const main = { ...IMAGE, altText: 'A square beside a circle.', figureGroupKey: 1 };
    const other = { ...IMAGE, id: 'img_p4_1_Im1', index: 1, altText: 'A square beside a circle.', figureGroupKey: 1 };
    await recordFigureReviewOpened('job-1', main.id, 'SIBLING_LABEL');
    await recordFigureReviewOpened('job-1', other.id, 'SIBLING_LABEL');
    await recordFigureReviewDecision('job-1', main.id, 'kept', 'user-1');

    const groupPending = async (): Promise<AuditIssue[]> => {
      const ctx = await loadFigureAltContext('job-1');
      const issues: AuditIssue[] = await validator.validateImage(main, false, { width: 440, height: 660 }, [main.id, other.id], true, 1, [main, other], ctx);
      return issues.filter((i) => i.code === CODE);
    };
    expect(await groupPending()).toHaveLength(1);

    await recordFigureReviewDecision('job-1', other.id, 'kept', 'user-1');
    expect(await groupPending()).toEqual([]);
  });
});

describe('the struct-tree audit (drawn Figures)', () => {
  async function drawnFigure(alt?: string) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([440, 660]);
    const figure = doc.context.register(doc.context.obj({
      S: PDFName.of('Figure'), Pg: page.ref, K: 7, ...(alt ? { Alt: PDFString.of(alt) } : {}),
    }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
    writePageContent(doc, 1, '/Figure <</MCID 7>>BDC q 1 0 0 1 220 300 cm 0 0 160 100 re f Q EMC');
    return pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'drawn.pdf');
  }

  it('raises the pending issue for a drawn Figure, with alt text or without, until decided', async () => {
    await recordFigureReviewOpened('job-1', 'figure_p1_mc7', 'PARTIAL_REGION');

    for (const alt of ['Three boxes joined by arrows.', undefined]) {
      const result = await (pdfFigureStructTreeValidator as any).validate(await drawnFigure(alt), await loadFigureAltContext('job-1'));
      const issues = result.issues.filter((i: AuditIssue) => i.code === CODE);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ element: 'figure_p1_mc7', pageNumber: 1 });
    }

    await recordFigureReviewDecision('job-1', 'figure_p1_mc7', 'edited', 'user-1');
    const after = await (pdfFigureStructTreeValidator as any).validate(await drawnFigure('Three boxes joined by arrows.'), await loadFigureAltContext('job-1'));
    expect(after.issues.filter((i: AuditIssue) => i.code === CODE)).toEqual([]);
  });
});

describe('analysis and Auto Mode', () => {
  it('keeps an opened review once its AiAnalysis row is pruned', async () => {
    const issue: AuditIssue = {
      id: 'alt-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
      message: 'Image has no alt text', pageNumber: 4, element: 'img_p4_0_Im0',
    };
    // What analysis does once a held row is written: the store call, by figure.
    await recordFigureReviewOpened('job-1', issue.element!, 'SIBLING_LABEL');
    db.tables.aiAnalysis = []; // the row pruned once its issue cleared

    expect(await pendingIssues({ ...IMAGE, altText: 'A square beside a circle.' })).toHaveLength(1);
  });

  it('gets no AI call and no suggestion row, so Auto Mode never applies it', async () => {
    const analyze = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const generate = vi.spyOn(geminiService, 'generateWithSchema');
    const issue: AuditIssue = {
      id: 'rp-1', source: 'pdf-alttext', severity: 'minor', code: CODE,
      message: 'An alt-text item for the Figure on page 4 is waiting for a review decision', pageNumber: 4, element: 'img_p4_0_Im0',
    };

    const suggestion = await svc.dispatchIssue(
      issue, { pages: [] }, {}, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
    );

    expect(suggestion).toBeNull();
    expect((aiModule as any).isIssueCodeOutsideAiCoverage(CODE)).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});
