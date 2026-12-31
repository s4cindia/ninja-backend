/**
 * D7: analysis opens a figure's alt-text review when it holds an alt-text
 * item for a person -- on the issue's figure and each figure sharing its
 * alt -- and never reopens a decided one. Runs the real analyzeJob over a
 * tiny synthetic PDF with the suggestion itself stubbed (dispatchIssue) and
 * in-memory tables. Every text is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

// Everything the prisma mock factory uses is hoisted with it.
const db = vi.hoisted(() => {
  type R = Record<string, any>;
  const state = { rows: [] as R[], figures: [] as R[], issues: [] as R[] };
  // Prisma's update rule: an undefined field leaves the column as it is; DbNull/JsonNull store null.
  const isNullSentinel = (v: unknown) => !!v && typeof v === 'object' && /DbNull|JsonNull/.test((v as object).constructor?.name ?? '');
  const applyUpdate = (row: R, data: R): void => {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      row[key] = isNullSentinel(value) ? null : value;
    }
  };
  const matches = (row: R, where: R): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'jobId_issueId') return row.jobId === cond.jobId && row.issueId === cond.issueId;
      if (key === 'jobId_imageId') return row.jobId === cond.jobId && row.imageId === cond.imageId;
      if (key === 'NOT') return !matches(row, cond);
      if (cond && typeof cond === 'object' && 'notIn' in cond) return !cond.notIn.includes(row[key]);
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not && row[key] !== undefined;
      return row[key] === cond;
    });
  const table = (name: 'rows' | 'figures') => ({
    findUnique: async ({ where }: R) => state[name].find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: R) => state[name].find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: R = {}) => state[name].filter((r) => matches(r, where ?? {})),
    upsert: async ({ where, create, update }: R) => {
      const found = state[name].find((r) => matches(r, where));
      if (found) applyUpdate(found, update);
      else {
        const row: R = {};
        applyUpdate(row, create);
        state[name].push(row);
      }
      return {};
    },
    update: async ({ where, data }: R) => {
      const found = state[name].find((r) => matches(r, where));
      if (!found) throw new Error('no row');
      applyUpdate(found, data);
      return found;
    },
    updateMany: async () => ({ count: 0 }),
    deleteMany: async ({ where }: R) => {
      const before = state[name].length;
      state[name] = state[name].filter((r) => !matches(r, where));
      return { count: before - state[name].length };
    },
  });
  return { state, table };
});

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({
        id: 'job-1',
        status: 'COMPLETED',
        output: { fileName: 'synthetic.pdf', auditReport: { issues: db.state.issues } },
      })),
      update: vi.fn(async () => ({})),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: db.table('rows'),
    figureImageClassification: db.table('figures'),
  },
}));

const storage = vi.hoisted(() => ({ pdf: Buffer.alloc(0) }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn(async () => null),
    getFile: vi.fn(async () => storage.pdf),
  },
}));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { recordFigureReviewDecision } from '../../../../src/services/pdf/figure-image-classification-store';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

const ISSUE: AuditIssue = {
  id: 'pdf-alttext-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Image has no alt text', pageNumber: 2, element: 'img_p2_0_Im0',
};

/** A drafted alt held for a person: it matches a neighbouring figure's label. */
const HELD = {
  suggestionType: 'alt-text',
  value: 'A square beside a circle.',
  guidance: 'Check the label.',
  confidence: 0.8,
  rationale: 'r',
  model: 'gemini-flash',
  applyMode: 'guidance-only',
  requiresManualReview: true,
  reviewCause: 'SIBLING_LABEL',
};

const review = (imageId: string) => db.state.figures.find((r) => r.imageId === imageId);

beforeEach(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  doc.addPage([400, 600]);
  storage.pdf = Buffer.from(await doc.save());
  db.state.issues = [ISSUE];
  db.state.rows = [];
  db.state.figures = [];
});
afterEach(() => vi.restoreAllMocks());

describe('analysis opening a figure review', () => {
  it('opens a review with its cause on the figure of a held alt-text item', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...HELD });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(review('img_p2_0_Im0')).toMatchObject({ reviewCause: 'SIBLING_LABEL' });
    expect(review('img_p2_0_Im0')!.reviewOpenedAt).toBeInstanceOf(Date);
    expect(review('img_p2_0_Im0')!.reviewDecision ?? null).toBeNull();
  });

  it('opens it on every figure that shares the alt text', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...HELD, groupElementIds: ['img_p2_1_Im1'] });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(review('img_p2_0_Im0')).toMatchObject({ reviewCause: 'SIBLING_LABEL' });
    expect(review('img_p2_1_Im1')).toMatchObject({ reviewCause: 'SIBLING_LABEL' });
  });

  it('opens nothing for an alt applied without a hold', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({
      ...HELD, applyMode: 'apply-to-pdf', requiresManualReview: false, reviewCause: undefined, guidance: undefined,
    });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(review('img_p2_0_Im0')?.reviewCause ?? null).toBeNull();
  });

  it('leaves a decided review decided when a later round holds the figure again', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...HELD });
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');
    expect(await recordFigureReviewDecision('job-1', 'img_p2_0_Im0', 'kept', 'user-1')).toBe(true);

    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...HELD, reviewCause: 'LABEL_MISMATCH' });
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(review('img_p2_0_Im0')).toMatchObject({ reviewCause: 'SIBLING_LABEL', reviewDecision: 'kept', reviewDecidedBy: 'user-1' });
  });
});
