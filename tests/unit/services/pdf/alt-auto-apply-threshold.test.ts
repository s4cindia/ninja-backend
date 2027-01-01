/**
 * The tenant's alt-text auto-apply threshold (holdBelowAltAutoApplyThreshold):
 * an AI-drafted alt set to apply but below the cut-off is held with
 * LOW_CONFIDENCE; OFF changes nothing; rule-based drafts and items already
 * held for another reason are left as they are. The analyzeJob cases run
 * the real analyzeJob over a tiny synthetic PDF with the suggestion itself
 * stubbed (dispatchIssue) and in-memory tables, as
 * alt-review-opened-by-analysis.test.ts does. Every text is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

// Everything the prisma mock factory uses is hoisted with it.
const tenant = vi.hoisted(() => ({ aiRemediation: null as Record<string, unknown> | null }));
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
    tenant: { findUnique: vi.fn(async () => (tenant.aiRemediation ? { settings: { aiRemediation: tenant.aiRemediation } } : null)) },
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

vi.mock('../../../../src/services/pdf/alt-text-auto-apply-log-store', () => ({
  appendAltTextAutoApplyPass: vi.fn(async () => null),
}));

import prisma from '../../../../src/lib/prisma';
import { appendAltTextAutoApplyPass } from '../../../../src/services/pdf/alt-text-auto-apply-log-store';
import {
  aiAnalysisService,
  holdBelowAltAutoApplyThreshold,
  resolveAltTextAutoApplyThreshold,
  altTextAutoApplySummary,
  altReviewCauseFor,
  withAltConfidenceScore,
  LOW_CONFIDENCE_GUIDANCE,
  type AltTextAutoApplyThreshold,
} from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

/** An AI-drafted alt set to apply, not held for anything. */
const draft = (overrides: Record<string, unknown> = {}): any => ({
  suggestionType: 'alt-text',
  value: 'A square beside a circle.',
  confidence: 0.95,
  rationale: 'r',
  model: 'gemini-flash',
  applyMode: 'apply-to-pdf',
  requiresManualReview: false,
  ...overrides,
});

const held = (s: any) => s.applyMode === 'guidance-only' && s.requiresManualReview === true && s.reviewCause === 'LOW_CONFIDENCE';

describe('holdBelowAltAutoApplyThreshold', () => {
  it('HIGH applies 0.90 and holds 0.89', () => {
    expect(holdBelowAltAutoApplyThreshold(draft({ confidence: 0.9 }), 'HIGH').applyMode).toBe('apply-to-pdf');
    expect(held(holdBelowAltAutoApplyThreshold(draft({ confidence: 0.89 }), 'HIGH'))).toBe(true);
  });

  it('HIGH_MEDIUM applies 0.70 and holds 0.69', () => {
    expect(holdBelowAltAutoApplyThreshold(draft({ confidence: 0.7 }), 'HIGH_MEDIUM').applyMode).toBe('apply-to-pdf');
    expect(held(holdBelowAltAutoApplyThreshold(draft({ confidence: 0.69 }), 'HIGH_MEDIUM'))).toBe(true);
  });

  it('NEVER holds every AI draft, even at full confidence', () => {
    expect(held(holdBelowAltAutoApplyThreshold(draft({ confidence: 1 }), 'NEVER'))).toBe(true);
    expect(held(holdBelowAltAutoApplyThreshold(draft({ suggestionType: 'alt-text-group', confidence: 1 }), 'NEVER'))).toBe(true);
    expect(held(holdBelowAltAutoApplyThreshold(draft({ suggestionType: 'alt-text-improvement' }), 'NEVER'))).toBe(true);
  });

  it('OFF returns the suggestion unchanged at any confidence', () => {
    const low = draft({ confidence: 0.1 });
    expect(holdBelowAltAutoApplyThreshold(low, 'OFF')).toBe(low);
  });

  it('leaves rule-based drafts to apply under NEVER, whatever their confidence', () => {
    const glyph = draft({ suggestionType: 'alt-text-glyph', model: 'rule-based', confidence: 1 });
    const literal = draft({ suggestionType: 'alt-text-grounded-text-only-literal', model: 'rule-based', confidence: 0.7 });
    expect(holdBelowAltAutoApplyThreshold(glyph, 'NEVER')).toBe(glyph);
    expect(holdBelowAltAutoApplyThreshold(literal, 'NEVER')).toBe(literal);
  });

  it('leaves an item already held for another reason as it is, at every threshold', () => {
    const partial = draft({ applyMode: 'guidance-only', requiresManualReview: true, reviewCause: 'PARTIAL_REGION', guidance: 'Partial.', confidence: 0.2 });
    for (const threshold of ['OFF', 'HIGH', 'HIGH_MEDIUM', 'NEVER'] as AltTextAutoApplyThreshold[]) {
      expect(holdBelowAltAutoApplyThreshold(partial, threshold)).toBe(partial);
    }
  });

  it('holds a short alt applied beside a held label-built long description, keeping both texts and the earlier guidance', () => {
    const fromLabels = draft({
      requiresManualReview: true, reviewCause: 'LONG_DESCRIPTION_FROM_LABELS', guidance: 'Labels note.',
      extendedAlt: 'Labels, top to bottom: A, B, C.', longDescriptionSource: 'labels', confidence: 0.95,
    });
    expect(holdBelowAltAutoApplyThreshold(fromLabels, 'OFF')).toBe(fromLabels);
    expect(holdBelowAltAutoApplyThreshold(fromLabels, 'HIGH')).toBe(fromLabels);
    expect(held(holdBelowAltAutoApplyThreshold({ ...fromLabels, confidence: 0.89 }, 'HIGH'))).toBe(true);
    const out = holdBelowAltAutoApplyThreshold(fromLabels, 'NEVER');
    expect(held(out)).toBe(true);
    expect(out).toMatchObject({ value: 'A square beside a circle.', extendedAlt: 'Labels, top to bottom: A, B, C.', longDescriptionSource: 'labels' });
    expect(out.guidance).toBe(`Labels note. ${LOW_CONFIDENCE_GUIDANCE}`);
  });

  it('leaves guidance-only and non-alt suggestions alone', () => {
    const guidanceOnly = draft({ applyMode: 'guidance-only', confidence: 0.1 });
    const table = draft({ suggestionType: 'table-summary', confidence: 0.1 });
    const decorative = draft({ suggestionType: 'alt-text-decorative', confidence: 0.1 });
    expect(holdBelowAltAutoApplyThreshold(guidanceOnly, 'NEVER')).toBe(guidanceOnly);
    expect(holdBelowAltAutoApplyThreshold(table, 'NEVER')).toBe(table);
    expect(holdBelowAltAutoApplyThreshold(decorative, 'NEVER')).toBe(decorative);
  });

  it('keeps the draft as the value and adds its guidance after any already there', () => {
    const out = holdBelowAltAutoApplyThreshold(draft({ confidence: 0.5, guidance: 'Earlier note.' }), 'HIGH');
    expect(out.value).toBe('A square beside a circle.');
    expect(out.guidance).toBe(`Earlier note. ${LOW_CONFIDENCE_GUIDANCE}`);
    expect(altReviewCauseFor(out)).toBe('LOW_CONFIDENCE');
  });

  it('reads an unset or unknown setting as OFF', () => {
    expect(resolveAltTextAutoApplyThreshold(undefined)).toBe('OFF');
    expect(resolveAltTextAutoApplyThreshold('SOMETIMES')).toBe('OFF');
    expect(resolveAltTextAutoApplyThreshold('HIGH_MEDIUM')).toBe('HIGH_MEDIUM');
  });

  it('reports the cut-off per threshold', () => {
    expect(altTextAutoApplySummary('HIGH', 2)).toEqual({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 2 });
    expect(altTextAutoApplySummary('HIGH_MEDIUM', 0)).toEqual({ threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0 });
    expect(altTextAutoApplySummary('NEVER', 1)).toEqual({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 1 });
    expect(altTextAutoApplySummary('OFF', 0)).toEqual({ threshold: 'OFF', cutoff: null, lowConfidenceHeld: 0 });
  });
});

const ISSUE: AuditIssue = {
  id: 'pdf-alttext-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Image has no alt text', pageNumber: 2, element: 'img_p2_0_Im0',
};

/** The altTextAutoApply entry analyzeJob wrote to Job.output. */
const reportEntry = () => {
  const calls = vi.mocked(prisma.job.update).mock.calls as any[];
  const withEntry = calls.map((c) => c[0]?.data?.output).filter((o) => o && 'altTextAutoApply' in o);
  return withEntry.at(-1)?.altTextAutoApply;
};
const row = () => db.state.rows.find((r) => r.issueId === ISSUE.id);
const figure = () => db.state.figures.find((r) => r.imageId === ISSUE.element);

describe('withAltConfidenceScore', () => {
  beforeEach(() => { db.state.figures = []; });

  it('returns a rule-based or already-held draft as it is', async () => {
    const ruleBased = draft({ model: 'rule-based', confidence: 1 });
    const held = draft({ applyMode: 'guidance-only', requiresManualReview: true });
    expect(await withAltConfidenceScore(ruleBased, ISSUE, undefined, 'job-1')).toBe(ruleBased);
    expect(await withAltConfidenceScore(held, ISSUE, undefined, 'job-1')).toBe(held);
    expect(await withAltConfidenceScore(null, ISSUE, undefined, 'job-1')).toBeNull();
  });

  it('replaces the model\'s number with the computed score, keeping the model\'s in the breakdown', async () => {
    db.state.figures = [{ jobId: 'job-1', imageId: ISSUE.element, type: 'photo', complexity: 'simple' }];
    const scored = await withAltConfidenceScore(draft({ confidence: 0.9 }), ISSUE, undefined, 'job-1');
    expect(scored.confidence).toBe(0.971);
    expect(scored.confidenceSignals).toMatchObject({ modelScore: 0.9, band: 'HIGH', signals: { classifier: 1, grounding: null } });
  });

  it('scores a multi-panel group draft without a classifier signal, so a clean one can reach High', async () => {
    const scored = await withAltConfidenceScore(draft({ suggestionType: 'alt-text-group', confidence: 1 }), ISSUE, undefined, 'job-1');
    expect(scored.confidenceSignals!.signals.classifier).toBeNull();
    expect(scored.confidenceSignals!.capsApplied).not.toContain('TYPE_UNCERTAIN');
    expect(scored.confidenceSignals!.band).toBe('HIGH');
  });

  it('scores a text-only draft without a classifier signal, and a retry pass or decorative redraft with its cap', async () => {
    const textOnly = await withAltConfidenceScore(draft({ suggestionType: 'alt-text-grounded-text-only', confidence: 1 }), ISSUE, undefined, 'job-1');
    expect(textOnly.confidenceSignals!.signals.classifier).toBeNull();
    db.state.figures = [{ jobId: 'job-1', imageId: ISSUE.element, type: 'photo', complexity: 'simple' }];
    const retried = await withAltConfidenceScore(draft({ altTextPassedOnRetry: true }), ISSUE, undefined, 'job-1');
    expect(retried.confidence).toBe(0.85);
    const rescued = await withAltConfidenceScore(draft({ altTextRegroundingRescued: true }), ISSUE, undefined, 'job-1');
    expect(rescued.confidenceSignals!.capsApplied).toContain('PASSED_ON_RETRY');
  });
});

describe('holdBelowAltAutoApplyThreshold with a scored reason', () => {
  const scored = (score: number) => draft({ confidence: score, confidenceSignals: { score, reason: 'not grounded in nearby text' } });

  it('says why below a cut-off, and keeps the LOW_CONFIDENCE cause', () => {
    const held = holdBelowAltAutoApplyThreshold(scored(0.75), 'HIGH');
    expect(held.guidance).toBe(`${LOW_CONFIDENCE_GUIDANCE} Low confidence: not grounded in nearby text.`);
    expect(altReviewCauseFor(held)).toBe('LOW_CONFIDENCE');
  });

  it('gives no reason under NEVER, which holds whatever the score', () => {
    expect(holdBelowAltAutoApplyThreshold(scored(0.99), 'NEVER').guidance).toBe(LOW_CONFIDENCE_GUIDANCE);
  });
});

describe('analyzeJob with an alt-text auto-apply threshold', () => {
  beforeEach(async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    storage.pdf = Buffer.from(await doc.save());
    db.state.issues = [ISSUE];
    db.state.rows = [];
    db.state.figures = [];
    tenant.aiRemediation = null;
    vi.mocked(prisma.job.update).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  /** A stored classification for the issue's figure: a simple photo. */
  const storePhoto = () => {
    db.state.figures = [{ jobId: 'job-1', imageId: ISSUE.element, type: 'photo', complexity: 'simple' }];
  };

  it('holds a draft whose computed score is below the cut-off with LOW_CONFIDENCE and its reason, opens its review, and reports it', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    storePhoto();
    // A clean photo with no page text: classifier 1, quality 1, model 0.2 -> 0.771 (Medium).
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true, altReviewCause: 'LOW_CONFIDENCE', value: 'A square beside a circle.', confidence: 0.771 });
    expect(row()!.guidance).toContain('Low confidence: the AI was unsure.');
    expect(row()!.confidenceSignals).toMatchObject({ version: 1, score: 0.771, band: 'MEDIUM', modelScore: 0.2, reason: 'the AI was unsure' });
    expect(figure()).toMatchObject({ reviewCause: 'LOW_CONFIDENCE' });
    expect(reportEntry()).toEqual({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 1 });
    // The pass records the breakdown and reason with its decision, so the report keeps them once the row is pruned.
    const decisions = vi.mocked(appendAltTextAutoApplyPass).mock.calls.at(-1)![2];
    expect(decisions).toEqual([expect.objectContaining({
      decision: 'held',
      reviewCause: 'LOW_CONFIDENCE',
      confidenceSignals: expect.objectContaining({ score: 0.771, band: 'MEDIUM' }),
      confidenceReason: 'the AI was unsure',
    })]);
  });

  it('applies the same Medium draft under HIGH_MEDIUM', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH_MEDIUM' };
    storePhoto();
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', altReviewCause: null, confidence: 0.771 });
    expect(reportEntry()).toEqual({ threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0 });
  });

  it('applies a draft whose computed score reaches the cut-off', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    storePhoto();
    // Model 0.9 -> 0.971 (High).
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.9 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', altReviewCause: null, confidence: 0.971 });
    expect(reportEntry()).toEqual({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 0 });
  });

  /** The job row analyzeJob reads first, with its own threshold override. */
  const jobWithOverride = (altTextAutoApplyThreshold: string | null) =>
    vi.mocked(prisma.job.findUnique).mockResolvedValueOnce({
      id: 'job-1',
      status: 'COMPLETED',
      altTextAutoApplyThreshold,
      output: { fileName: 'synthetic.pdf', auditReport: { issues: db.state.issues } },
    } as any);

  it("holds under the job's own override when the tenant's threshold would apply", async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH_MEDIUM' };
    jobWithOverride('HIGH');
    storePhoto();
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'guidance-only', altReviewCause: 'LOW_CONFIDENCE', confidence: 0.771 });
    expect(reportEntry()).toEqual({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 1 });
    expect(result.altTextAutoApplyThreshold).toBe('HIGH');
  });

  it("applies under a job override of OFF, whatever the tenant's threshold", async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'NEVER' };
    jobWithOverride('OFF');
    storePhoto();
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', altReviewCause: null });
    expect(result.altTextAutoApplyThreshold).toBe('OFF');
  });

  it("uses the tenant's threshold when the job's override is null", async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    jobWithOverride(null);
    storePhoto();
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'guidance-only', altReviewCause: 'LOW_CONFIDENCE' });
    expect(result.altTextAutoApplyThreshold).toBe('HIGH');
  });

  it('holds an unclassified figure\'s draft under HIGH, whatever the model says: image type uncertain', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 1 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'guidance-only', altReviewCause: 'LOW_CONFIDENCE', confidence: 0.8 });
    expect(row()!.guidance).toContain('Low confidence: image type uncertain.');
  });

  it('stores no breakdown for a rule-based or already-held draft', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ suggestionType: 'alt-text-glyph', model: 'rule-based', value: 'X', confidence: 1 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', confidence: 1, confidenceSignals: null });
  });

  it('is OFF with no tenant setting: a low-confidence draft still applies, as before', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ confidence: 0.2 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', requiresManualReview: false, altReviewCause: null });
    expect(reportEntry()).toEqual({ threshold: 'OFF', cutoff: null, lowConfidenceHeld: 0 });
  });

  it('leaves an item held for another reason with its own cause under NEVER', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'NEVER' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({
      applyMode: 'guidance-only', requiresManualReview: true, reviewCause: 'SIBLING_LABEL', guidance: 'Check the label.',
    }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ altReviewCause: 'SIBLING_LABEL' });
    expect(reportEntry()).toEqual({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 0 });
  });

  it('holds the short alt of a figure whose label-built long description is held, under NEVER', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'NEVER' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({
      requiresManualReview: true, reviewCause: 'LONG_DESCRIPTION_FROM_LABELS', guidance: 'Labels note.',
      extendedAlt: 'Labels, top to bottom: A, B, C.', longDescriptionSource: 'labels', confidence: 1,
    }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({
      applyMode: 'guidance-only', requiresManualReview: true, altReviewCause: 'LOW_CONFIDENCE',
      value: 'A square beside a circle.', extendedAlt: 'Labels, top to bottom: A, B, C.',
    });
    expect(figure()).toMatchObject({ reviewCause: 'LOW_CONFIDENCE' });
    expect(reportEntry()).toEqual({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 1 });
  });

  it('keeps a held improvement draft for the Figures review: its replacement is the figure\'s draft short alt', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'HIGH' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ suggestionType: 'alt-text-improvement', value: 'A triangle above a line.', confidence: 0.6 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'guidance-only', altReviewCause: 'LOW_CONFIDENCE', value: 'A triangle above a line.' });
    // The store the figure context reads draftShortAlt from (loadFigureAltDrafts).
    expect(figure()).toMatchObject({ reviewCause: 'LOW_CONFIDENCE', draftShortAlt: 'A triangle above a line.' });
    expect(reportEntry()).toEqual({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 1 });
  });

  it('applies a rule-based draft under NEVER', async () => {
    tenant.aiRemediation = { altTextAutoApplyThreshold: 'NEVER' };
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(draft({ suggestionType: 'alt-text-glyph', model: 'rule-based', value: 'X', confidence: 1 }));

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(row()).toMatchObject({ applyMode: 'apply-to-pdf', altReviewCause: null });
    expect(reportEntry()).toEqual({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 0 });
  });
});
