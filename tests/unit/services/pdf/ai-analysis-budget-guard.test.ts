/**
 * The Auto Mode budget checked during analyzeJob (options.costGuard), and
 * the upload-time pass's cost kept in the job's stats (options.trigger).
 * Runs the real analyzeJob over a tiny synthetic PDF with the suggestion
 * itself stubbed (dispatchIssue) and in-memory tables, as
 * ai-analysis-partial-reuse.test.ts does. Every text is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

const db = vi.hoisted(() => {
  type R = Record<string, any>;
  const state = { rows: [] as R[], figures: [] as R[], issues: [] as R[], modes: null as R | null, stats: null as R | null };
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
      if (key === 'OR') return (cond as R[]).some((c) => matches(row, c));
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
        output: {
          fileName: 'synthetic.pdf',
          auditReport: { issues: db.state.issues },
          ...(db.state.modes ? { effectiveAiRemediationModes: db.state.modes } : {}),
          ...(db.state.stats ? { aiAnalysisStats: db.state.stats } : {}),
        },
      })),
      update: vi.fn(async () => ({})),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: db.table('rows'),
    figureImageClassification: db.table('figures'),
    $executeRaw: vi.fn(async () => 1),
  },
}));

const storage = vi.hoisted(() => ({ pdf: Buffer.alloc(0) }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn(async () => null),
    getFile: vi.fn(async () => storage.pdf),
  },
}));

vi.mock('../../../../src/services/pdf/alt-text-auto-apply-log-store', () => ({
  appendAltTextAutoApplyPass: vi.fn(async () => null),
}));

import prisma from '../../../../src/lib/prisma';
import { aiAnalysisService, priorUploadAnalysisFields } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

const issue = (n: number): AuditIssue => ({
  id: `pdf-alttext-${n}`, source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Image has no alt text', pageNumber: 2, element: `img_p2_${n}_Im${n}`,
});
const issues = [issue(1), issue(2), issue(3)];

const draft = (overrides: Record<string, unknown> = {}): any => ({
  suggestionType: 'alt-text',
  value: 'A new draft.',
  confidence: 0.95,
  rationale: 'r',
  model: 'gemini-flash',
  applyMode: 'guidance-only',
  requiresManualReview: false,
  usage: { promptTokens: 1000, completionTokens: 500 },
  ...overrides,
});

const rowFor = (i: AuditIssue) => db.state.rows.find((r) => r.issueId === i.id);

/** The aiAnalysisStats analyzeJob wrote to Job.output. */
const writtenStats = () => {
  const calls = vi.mocked(prisma.job.update).mock.calls as any[];
  return calls.map((c) => c[0]?.data?.output).filter((o) => o && 'aiAnalysisStats' in o).at(-1)?.aiAnalysisStats;
};

describe('analyzeJob with a cost guard', () => {
  beforeEach(async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    storage.pdf = Buffer.from(await doc.save());
    db.state.issues = issues;
    db.state.rows = [];
    db.state.figures = [];
    db.state.modes = null;
    db.state.stats = null;
    vi.mocked(prisma.job.update).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('stops sending issues once the next would go past what is left, keeping what was analysed', async () => {
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, {
      costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 },
    });

    // 1 x 0.6 fits in $1; 2 x 0.6 does not, so only the first is sent.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(rowFor(issues[0])).toMatchObject({ value: 'A new draft.' });
    expect(rowFor(issues[1])).toBeUndefined();
    expect(result.budgetStopped).toEqual({ notAnalysed: 2, spentUsd: expect.any(Number) });
    expect(result.budgetStopped!.spentUsd).toBeGreaterThan(0);
    expect(result.analyzed).toBe(1);
  });

  it("clears a row left at an unanalysed issue's id by another finding, so it is never applied as this issue's", async () => {
    db.state.rows = [{ jobId: 'job-1', issueId: issues[2].id, issueFingerprint: 'OTHER:finding', suggestionType: 'alt-text', applyMode: 'apply-to-pdf', status: 'pending' }];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(rowFor(issues[2])).toBeUndefined();
  });

  it('sends everything when the budget covers it, and reports no stop', async () => {
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 100 } });

    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(result.budgetStopped).toBeUndefined();
  });

  it('counts an issue sharing an already-sent suggestion as free', async () => {
    // Two issues on the same figure element share one cache key.
    db.state.issues = [issue(1), { ...issue(1), id: 'pdf-alttext-9' }];
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.budgetStopped).toBeUndefined();
  });
});

describe("the upload-time pass's cost in the job's stats", () => {
  beforeEach(async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    storage.pdf = Buffer.from(await doc.save());
    db.state.issues = [issue(1)];
    db.state.rows = [];
    db.state.figures = [];
    db.state.modes = null;
    db.state.stats = null;
    vi.mocked(prisma.job.update).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('records the upload pass as uploadAnalysisCostUsd, with its issue count', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { trigger: 'upload' });

    const stats = writtenStats();
    expect(stats.uploadAnalysisCostUsd).toBeGreaterThan(0);
    expect(stats.uploadAnalysisCostUsd).toBe(stats.totalCostUsd);
    expect(stats.uploadAnalysisIssueCount).toBe(1);
  });

  it('carries it forward unchanged through a later pass', async () => {
    db.state.stats = { uploadAnalysisCostUsd: 4.5, uploadAnalysisIssueCount: 900, totalCostUsd: 4.5 };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(writtenStats()).toMatchObject({ uploadAnalysisCostUsd: 4.5, uploadAnalysisIssueCount: 900 });
  });

  it('reads nothing from stats without the fields', () => {
    expect(priorUploadAnalysisFields(undefined)).toEqual({});
    expect(priorUploadAnalysisFields({ uploadAnalysisCostUsd: 'x' })).toEqual({});
    expect(priorUploadAnalysisFields({ uploadAnalysisCostUsd: 1, uploadAnalysisIssueCount: 2 })).toEqual({ uploadAnalysisCostUsd: 1, uploadAnalysisIssueCount: 2 });
  });
});
