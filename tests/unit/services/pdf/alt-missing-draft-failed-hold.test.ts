/**
 * A Figure with no alt never ends analysis with nothing: no suggestion, a
 * drafting error, or an unheld empty draft becomes a DRAFT_FAILED hold for a
 * person (guaranteeMissingAltOutcome). Runs the real analyzeJob over a tiny
 * synthetic PDF with the suggestion stubbed (dispatchIssue) and in-memory
 * tables, as alt-review-opened-by-analysis.test.ts does. Every text is invented.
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

import { aiAnalysisService, guaranteeMissingAltOutcome, draftFailedHold, altReviewCauseFor, NO_USABLE_DRAFT_GUIDANCE } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiSuggestionResult } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

const MISSING_ALT: AuditIssue = {
  id: 'pdf-alttext-1', source: 'pdf-alttext', severity: 'critical', code: 'MATTERHORN-13-001',
  message: 'Figure has no alt text', pageNumber: 2, element: 'figure_p2_mc4',
};
const OTHER: AuditIssue = {
  id: 'link-1', source: 'link-tagging-validator', severity: 'serious', code: 'LINK-ANNOT-READING-ORDER',
  message: 'Link element holds only the annotation', pageNumber: 2,
};

const DRAFT: AiSuggestionResult = {
  suggestionType: 'alt-text', value: 'A square beside a circle.', guidance: 'g', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf',
};

const rowFor = (issueId: string) => db.state.rows.find((r) => r.issueId === issueId);

beforeEach(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  doc.addPage([400, 600]);
  storage.pdf = Buffer.from(await doc.save());
  db.state.issues = [MISSING_ALT];
  db.state.rows = [];
  db.state.figures = [];
});
afterEach(() => vi.restoreAllMocks());

describe('guaranteeMissingAltOutcome', () => {
  it('holds a missing-alt Figure with no suggestion as DRAFT_FAILED', () => {
    const held = guaranteeMissingAltOutcome(MISSING_ALT, null)!;
    expect(held).toMatchObject({ suggestionType: 'alt-text', applyMode: 'guidance-only', requiresManualReview: true, reviewCause: 'DRAFT_FAILED', guidance: NO_USABLE_DRAFT_GUIDANCE });
    expect(held.value).toBeUndefined();
    expect(altReviewCauseFor(held)).toBe('DRAFT_FAILED');
  });

  it('holds an unheld alt draft with no text, keeping its model and usage', () => {
    const usage = { promptTokens: 10, completionTokens: 2 };
    const held = guaranteeMissingAltOutcome(MISSING_ALT, { ...DRAFT, value: '  ', usage })!;
    expect(held).toMatchObject({ reviewCause: 'DRAFT_FAILED', requiresManualReview: true, model: 'gemini-flash', usage });
    expect(held.rationale).toContain('empty alt text');
  });

  it('passes every usable outcome through unchanged', () => {
    const decorative: AiSuggestionResult = { ...DRAFT, suggestionType: 'alt-text-decorative', value: undefined };
    const structural: AiSuggestionResult = { ...DRAFT, suggestionType: 'path-only-figure-artifact-fix', value: undefined, model: 'rule-based' };
    const heldOther: AiSuggestionResult = { ...DRAFT, value: undefined, applyMode: 'guidance-only', requiresManualReview: true, guidance: 'credit only' };
    for (const s of [DRAFT, decorative, structural, heldOther]) expect(guaranteeMissingAltOutcome(MISSING_ALT, s)).toBe(s);
  });

  it('leaves every other code as it was', () => {
    expect(guaranteeMissingAltOutcome(OTHER, null)).toBeNull();
    expect(guaranteeMissingAltOutcome(OTHER, undefined)).toBeNull();
    const empty = { ...DRAFT, value: '' };
    expect(guaranteeMissingAltOutcome(OTHER, empty)).toBe(empty);
  });

  it('builds a hold whose reason is its rationale', () => {
    expect(draftFailedHold('because').rationale).toBe('because');
  });
});

describe('analysis of a missing-alt Figure with no usable draft', () => {
  it('stores a DRAFT_FAILED hold when drafting returns nothing, and opens its figure review', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(null);

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(rowFor(MISSING_ALT.id)).toMatchObject({ suggestionType: 'alt-text', applyMode: 'guidance-only', requiresManualReview: true, altReviewCause: 'DRAFT_FAILED' });
    expect(db.state.figures.find((r) => r.imageId === MISSING_ALT.element)).toMatchObject({ reviewCause: 'DRAFT_FAILED' });
  });

  it('stores a DRAFT_FAILED hold when drafting throws', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockRejectedValue(new Error('model unavailable'));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(rowFor(MISSING_ALT.id)).toMatchObject({ requiresManualReview: true, altReviewCause: 'DRAFT_FAILED' });
    expect(rowFor(MISSING_ALT.id)!.rationale).toContain('model unavailable');
  });

  it('stores a DRAFT_FAILED hold for an unheld empty draft', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...DRAFT, value: '' });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(rowFor(MISSING_ALT.id)).toMatchObject({ applyMode: 'guidance-only', altReviewCause: 'DRAFT_FAILED' });
  });

  it('stores a real draft as it was', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({ ...DRAFT });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(rowFor(MISSING_ALT.id)).toMatchObject({ value: DRAFT.value });
    expect(rowFor(MISSING_ALT.id)!.altReviewCause ?? null).not.toBe('DRAFT_FAILED');
  });

  it('still stores nothing for another code with no suggestion, or whose dispatch throws', async () => {
    db.state.issues = [OTHER];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(null);
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');
    expect(rowFor(OTHER.id)).toBeUndefined();

    vi.spyOn(svc, 'dispatchIssue').mockRejectedValue(new Error('boom'));
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');
    expect(rowFor(OTHER.id)).toBeUndefined();
  });
});
