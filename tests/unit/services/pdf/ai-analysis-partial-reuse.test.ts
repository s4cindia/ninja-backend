/**
 * Round 1 partial reuse in analyzeJob (options.reuseIssueIds): the listed
 * issues keep their stored rows and only the others are analysed, unless
 * this pass's own modes differ from the stored ones. Runs the real
 * analyzeJob over a tiny synthetic PDF with the suggestion itself stubbed
 * (dispatchIssue) and in-memory tables, as alt-auto-apply-threshold.test.ts
 * does. Every text is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

const db = vi.hoisted(() => {
  type R = Record<string, any>;
  const state = { rows: [] as R[], figures: [] as R[], issues: [] as R[], modes: null as R | null };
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
        output: {
          fileName: 'synthetic.pdf',
          auditReport: { issues: db.state.issues },
          ...(db.state.modes ? { effectiveAiRemediationModes: db.state.modes } : {}),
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
import { aiAnalysisService, buildIssueFingerprint, storedModesMismatch, reusableIssueIds } from '../../../../src/services/pdf/ai-analysis.service';
import { ALT_CONFIDENCE_SCORING_VERSION } from '../../../../src/services/pdf/alt-confidence-score';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

const issueA: AuditIssue = {
  id: 'pdf-alttext-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Image has no alt text', pageNumber: 2, element: 'img_p2_0_Im0',
};
const issueB: AuditIssue = {
  id: 'pdf-alttext-2', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Image has no alt text', pageNumber: 2, element: 'img_p2_1_Im1',
};

// What an upload-time pass over this untagged synthetic PDF, with no tenant
// settings, stores: DEFAULT_CONFIG with alt text and tables downgraded.
const STORED_MODES = {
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

/** A stored row for `issue`, as the upload-time pass left it. */
const storedRow = (issue: AuditIssue, overrides: Record<string, unknown> = {}) => ({
  jobId: 'job-1',
  issueId: issue.id,
  issueFingerprint: buildIssueFingerprint(issue),
  suggestionType: 'alt-text',
  value: 'A stored draft.',
  confidence: 0.9,
  model: 'gemini-flash',
  applyMode: 'guidance-only',
  status: 'pending',
  altReviewCause: null,
  ...overrides,
});

const draft = (overrides: Record<string, unknown> = {}): any => ({
  suggestionType: 'alt-text',
  value: 'A new draft.',
  confidence: 0.95,
  rationale: 'r',
  model: 'gemini-flash',
  applyMode: 'guidance-only',
  requiresManualReview: false,
  ...overrides,
});

const rowFor = (issue: AuditIssue) => db.state.rows.find((r) => r.issueId === issue.id);

/** The Job.output.analysisReuse record written, or undefined. */
const recordedReuse = (): Record<string, unknown> | undefined => {
  const call = vi.mocked(prisma.$executeRaw).mock.calls.find((c) => (c as unknown[]).includes('{analysisReuse}'));
  if (!call) return undefined;
  return JSON.parse((call as unknown[]).find((v) => typeof v === 'string' && v.startsWith('{"round"')) as string);
};

/** The altTextAutoApply entry analyzeJob wrote to Job.output. */
const reportEntry = () => {
  const calls = vi.mocked(prisma.job.update).mock.calls as any[];
  return calls.map((c) => c[0]?.data?.output).filter((o) => o && 'altTextAutoApply' in o).at(-1)?.altTextAutoApply;
};

describe('analyzeJob with a round 1 reuse list', () => {
  beforeEach(async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    storage.pdf = Buffer.from(await doc.save());
    db.state.issues = [issueA, issueB];
    db.state.rows = [storedRow(issueA)];
    db.state.figures = [];
    db.state.modes = STORED_MODES;
    vi.mocked(prisma.job.update).mockClear();
    vi.mocked(prisma.$executeRaw).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('analyses only the issues not reused, keeps the reused row as stored, and records the counts', async () => {
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { reuseIssueIds: new Set([issueA.id]) });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ id: issueB.id });
    // The reused row is untouched, and survives the stale-row cleanup.
    expect(rowFor(issueA)).toMatchObject({ value: 'A stored draft.', confidence: 0.9 });
    expect(rowFor(issueB)).toMatchObject({ value: 'A new draft.' });
    expect(result).toMatchObject({ analyzed: 1, skipped: 0, reused: 1 });
    expect(recordedReuse()).toEqual(expect.objectContaining({ round: 1, total: 2, reused: 1, analysed: 1, refusedReason: null }));
  });

  it("counts a reused held draft in the pass's summary and review list", async () => {
    db.state.rows = [storedRow(issueA, { altReviewCause: 'LOW_CONFIDENCE', requiresManualReview: true })];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { reuseIssueIds: new Set([issueA.id]) });

    expect(reportEntry()).toMatchObject({ lowConfidenceHeld: 1 });
    expect(result.reviewItemsJson?.items).toEqual([
      expect.objectContaining({ issueId: issueA.id, code: issueA.code, page: 2, reviewCause: 'LOW_CONFIDENCE', applied: false }),
    ]);
  });

  it("analyses everything when this pass's own modes differ from the stored ones", async () => {
    // Stored as apply-to-pdf, but this pass finds the PDF untagged and downgrades alt text.
    db.state.modes = { ...STORED_MODES, altTextMode: 'apply-to-pdf' };
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1', undefined, { reuseIssueIds: new Set([issueA.id]) });

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(rowFor(issueA)).toMatchObject({ value: 'A new draft.' });
    expect(result.reused).toBeUndefined();
    expect(recordedReuse()).toEqual(expect.objectContaining({ reused: 0, analysed: 2, refusedReason: 'analysis-mode-mismatch:altTextMode' }));
  });

  it('analyses everything and records nothing about reuse without a reuse list', async () => {
    const dispatch = vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft());

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(recordedReuse()).toBeUndefined();
  });
});

describe('storedModesMismatch', () => {
  const config = {
    colorContrastMode: 'guidance-only', altTextMode: 'guidance-only', linkTextMode: 'guidance-only', bookmarkMode: 'guidance-only',
    tableFixMode: 'guidance-only', linkAutoUri: false, linkAutoPlacement: false, altTextAutoApplyThreshold: 'OFF',
  } as any;

  it('matches when every setting is the same, reading missing link switches as off', () => {
    expect(storedModesMismatch(STORED_MODES as any, config)).toBeNull();
    const withoutSwitches: Record<string, unknown> = { ...STORED_MODES };
    delete withoutSwitches.linkAutoUri;
    delete withoutSwitches.linkAutoPlacement;
    expect(storedModesMismatch(withoutSwitches as any, config)).toBeNull();
  });

  it('names the first setting that differs, or that none was stored', () => {
    expect(storedModesMismatch(undefined, config)).toBe('none-stored');
    expect(storedModesMismatch({ ...STORED_MODES, bookmarkMode: 'apply-to-pdf' } as any, config)).toBe('bookmarkMode');
    expect(storedModesMismatch({ ...STORED_MODES, linkAutoUri: true } as any, config)).toBe('linkAutoUri');
    expect(storedModesMismatch({ ...STORED_MODES, altTextAutoApplyThreshold: 'HIGH' } as any, config)).toBe('altTextAutoApplyThreshold');
    expect(storedModesMismatch({ ...STORED_MODES, altConfidenceScoringVersion: undefined } as any, config)).toBe('altConfidenceScoringVersion');
  });
});

describe('reusableIssueIds', () => {
  it('reuses a real suggestion under the same id and fingerprint only', () => {
    const rows = [
      { issueId: issueA.id, issueFingerprint: buildIssueFingerprint(issueA), suggestionType: 'alt-text' },
      { issueId: issueB.id, issueFingerprint: null, suggestionType: 'alt-text' },
    ];
    expect(reusableIssueIds([issueA, issueB], rows)).toEqual(new Set([issueA.id]));
  });

  it('leaves a covered placeholder row to be analysed again', () => {
    const rows = [{ issueId: issueA.id, issueFingerprint: buildIssueFingerprint(issueA), suggestionType: 'manual-review-only' }];
    expect(reusableIssueIds([issueA], rows)).toEqual(new Set());
  });
});
