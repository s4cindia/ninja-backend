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
  const state = {
    rows: [] as R[], figures: [] as R[], issues: [] as R[], modes: null as R | null, stats: null as R | null,
    budgetRefused: null as R | null, failRefusedWrite: false,
  };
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
    updateMany: async ({ where, data }: R) => {
      const found = state[name].filter((r) => matches(r, where));
      for (const row of found) applyUpdate(row, data);
      return { count: found.length };
    },
    create: async ({ data }: R) => {
      const row: R = {};
      applyUpdate(row, data);
      state[name].push(row);
      return row;
    },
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
          ...(db.state.budgetRefused ? { analysisBudgetRefused: db.state.budgetRefused } : {}),
        },
      })),
      update: vi.fn(async () => ({})),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: db.table('rows'),
    figureImageClassification: db.table('figures'),
    // writeJobOutputKey's jsonb_set: (key path, JSON value, job id).
    $executeRaw: vi.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      if (values[0] === '{analysisBudgetRefused}') {
        if (db.state.failRefusedWrite) throw new Error('write failed');
        db.state.budgetRefused = JSON.parse(values[1] as string);
      }
      return 1;
    }),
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
import { aiAnalysisService, priorUploadAnalysisFields, buildIssueFingerprint, reusableIssueIds } from '../../../../src/services/pdf/ai-analysis.service';
import { hashIssueFingerprint, budgetRefusedHashes } from '../../../../src/services/pdf/round1-reuse';
import { ALT_CONFIDENCE_SCORING_VERSION } from '../../../../src/services/pdf/alt-confidence-score';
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

/** The modes this pass runs under (no tenant settings: the defaults). */
const CURRENT_MODES = {
  colorContrastMode: 'guidance-only',
  altTextMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  tableFixMode: 'guidance-only',
  linkAutoUri: false,
  linkAutoPlacement: false,
  altTextAutoApplyThreshold: 'OFF',
  altConfidenceScoringVersion: ALT_CONFIDENCE_SCORING_VERSION,
};

/** A row an earlier pass left for `i`, matching its current fingerprint. */
const keptRow = (i: AuditIssue, overrides: Record<string, unknown> = {}) => ({
  jobId: 'job-1', issueId: i.id, issueFingerprint: buildIssueFingerprint(i),
  suggestionType: 'alt-text', applyMode: 'apply-to-pdf', status: 'pending', reviewedAt: null, ...overrides,
});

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
    db.state.budgetRefused = null;
    db.state.failRefusedWrite = false;
    vi.mocked(prisma.job.update).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('analyses a refused issue under the new modes when Auto Mode is started again', async () => {
    // The kept row was made under the old table mode.
    db.state.modes = { ...CURRENT_MODES, tableFixMode: 'apply-to-pdf' };
    db.state.rows = [keptRow(issues[2], { value: 'An old draft.' })];
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const first = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });
    expect(first.budgetStopped?.notAnalysed).toBe(2);
    expect(budgetRefusedHashes({ analysisBudgetRefused: db.state.budgetRefused })).toEqual(
      new Set([issues[1], issues[2]].map((i) => hashIssueFingerprint(buildIssueFingerprint(i)))),
    );

    // The pass stamps the job with its own modes, as the real stats write does.
    const stamped = (vi.mocked(prisma.job.update).mock.calls as any[])
      .map((c) => c[0]?.data?.output?.effectiveAiRemediationModes).filter(Boolean).at(-1);
    expect(stamped).toMatchObject({ tableFixMode: 'guidance-only' });
    db.state.modes = stamped;

    // Restart with a bigger budget: round 1 reuses only the analysed issue.
    const reuse = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');
    expect(reuse).toMatchObject({ kind: 'partial-reuse', total: 3 });
    expect([...(reuse as any).reuseIssueIds]).toEqual([issues[0].id]);

    dispatch.mockClear();
    dispatch.mockResolvedValue(draft({ value: 'A draft under the new modes.' }));
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, {
      reuseIssueIds: (reuse as any).reuseIssueIds, costGuard: { remainingUsd: 100 },
    });

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(rowFor(issues[2])).toMatchObject({ value: 'A draft under the new modes.' });
    // Nothing refused this time: the list is cleared.
    expect(db.state.budgetRefused).toBeNull();
  });

  it("removes a refused issue's unreviewed row when the refused list can't be written", async () => {
    db.state.modes = CURRENT_MODES;
    db.state.failRefusedWrite = true;
    db.state.rows = [keptRow(issues[2]), keptRow(issues[1], { reviewedAt: new Date('2026-01-01T00:00:00Z') })];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(rowFor(issues[2])).toBeUndefined();
    // A reviewed row is kept.
    expect(rowFor(issues[1])).toBeDefined();
  });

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

  it('keeps an unapplied row for a refused issue as guidance-only when the stored modes differ', async () => {
    db.state.modes = { ...CURRENT_MODES, tableFixMode: 'apply-to-pdf' };
    db.state.rows = [keptRow(issues[1], { status: 'applied' }), keptRow(issues[2])];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(result.budgetStopped?.notAnalysed).toBe(2);
    expect(rowFor(issues[2])).toMatchObject({ applyMode: 'guidance-only', status: 'pending' });
    // Already applied: left as it is.
    expect(rowFor(issues[1])).toMatchObject({ applyMode: 'apply-to-pdf', status: 'applied' });
  });

  it('leaves a kept row alone when the stored modes match', async () => {
    db.state.modes = CURRENT_MODES;
    db.state.rows = [keptRow(issues[2])];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(rowFor(issues[2])).toMatchObject({ applyMode: 'apply-to-pdf', status: 'pending' });
  });

  it('moves a review made under an earlier id to a refused issue before the old row is pruned', async () => {
    db.state.modes = CURRENT_MODES;
    const reviewedAt = new Date('2026-01-01T00:00:00Z');
    db.state.rows = [keptRow(issues[2], {
      issueId: 'pdf-alttext-old', status: 'rejected', applyMode: 'guidance-only',
      reviewedAt, reviewedBy: 'user-a', reviewReason: 'reason-a', reviewDecision: 'decision-a',
    })];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { costGuard: { remainingUsd: 1, fallbackPerIssueUsd: 0.6 } });

    expect(db.state.rows.find((r) => r.issueId === 'pdf-alttext-old')).toBeUndefined();
    expect(rowFor(issues[2])).toMatchObject({
      suggestionType: 'manual-review-only', applyMode: 'guidance-only',
      reviewedAt, reviewedBy: 'user-a', reviewReason: 'reason-a', reviewDecision: 'decision-a',
    });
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

describe('reusableIssueIds and the budget-refused list', () => {
  it('skips a row whose finding the last pass refused for budget', () => {
    const rows = issues.map((i) => ({ issueId: i.id, issueFingerprint: buildIssueFingerprint(i), suggestionType: 'alt-text' }));
    const refused = new Set([hashIssueFingerprint(buildIssueFingerprint(issues[1]))]);
    expect([...reusableIssueIds(issues, rows, refused)]).toEqual([issues[0].id, issues[2].id]);
    expect(reusableIssueIds(issues, rows).size).toBe(3);
  });

  it('reads an absent or malformed list as empty', () => {
    expect(budgetRefusedHashes(undefined).size).toBe(0);
    expect(budgetRefusedHashes({ analysisBudgetRefused: null }).size).toBe(0);
    expect(budgetRefusedHashes({ analysisBudgetRefused: { fingerprintHashes: 'x' } }).size).toBe(0);
    expect(budgetRefusedHashes({ analysisBudgetRefused: { fingerprintHashes: ['a', 1] } })).toEqual(new Set(['a']));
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
    db.state.budgetRefused = null;
    db.state.failRefusedWrite = false;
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
