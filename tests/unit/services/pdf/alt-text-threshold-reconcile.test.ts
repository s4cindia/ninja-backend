/**
 * The alt-text threshold reconcile step: stored AI alt drafts brought in
 * line with the threshold a job now runs under, without drafting again.
 * Synthetic rows only.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { aiAnalysis, transaction, appendPass } = vi.hoisted(() => ({
  aiAnalysis: { findMany: vi.fn(), updateMany: vi.fn() },
  transaction: vi.fn(),
  appendPass: vi.fn(),
}));
vi.mock('../../../../src/lib/prisma', () => ({
  default: { aiAnalysis, $transaction: transaction },
}));
vi.mock('../../../../src/services/pdf/alt-text-auto-apply-log-store', () => ({
  appendAltTextAutoApplyPass: appendPass,
}));

import {
  planAltThresholdReconcile,
  reconciledRow,
  heldOnlyByThreshold,
  reconcileDecisions,
  reconcileAltTextAutoApplyThreshold,
  type AltThresholdReconcileRow,
} from '../../../../src/services/pdf/alt-text-threshold-reconcile';
import { LOW_CONFIDENCE_GUIDANCE, holdBelowAltAutoApplyThreshold } from '../../../../src/services/pdf/ai-analysis.service';

let n = 0;
function row(over: Partial<AltThresholdReconcileRow> = {}): AltThresholdReconcileRow {
  n++;
  return {
    id: `r${n}`,
    issueId: `i${n}`,
    issueFingerprint: `F:${n}`,
    suggestionType: 'alt-text',
    model: 'gemini-flash',
    value: 'A drafted alt',
    confidence: 0.8,
    applyMode: 'apply-to-pdf',
    status: 'pending',
    requiresManualReview: false,
    altReviewCause: null,
    guidance: null,
    approvedBy: null,
    manualReviewCompletedAt: null,
    reviewedAt: null,
    confidenceSignals: null,
    ...over,
  };
}

/** A row as the threshold held it when it was drafted. */
function heldRow(confidence: number, reason?: string, over: Partial<AltThresholdReconcileRow> = {}): AltThresholdReconcileRow {
  return row({
    confidence,
    applyMode: 'guidance-only',
    requiresManualReview: true,
    altReviewCause: 'LOW_CONFIDENCE',
    guidance: reason ? `${LOW_CONFIDENCE_GUIDANCE} Low confidence: ${reason}.` : LOW_CONFIDENCE_GUIDANCE,
    ...over,
  });
}

const actionsOf = (rows: AltThresholdReconcileRow[], threshold: any, count = true, allowRelease = true) =>
  planAltThresholdReconcile(rows, threshold, count, allowRelease).actions.map((a) => a.action);

describe('planAltThresholdReconcile: a tighter threshold', () => {
  it('holds a pending or Auto Mode-approved draft below the new cut-off, and leaves one above it', () => {
    const rows = [
      row({ confidence: 0.8 }),
      row({ confidence: 0.8, status: 'approved', approvedBy: 'auto-mode' }),
      row({ confidence: 0.95 }),
    ];
    expect(actionsOf(rows, 'HIGH')).toEqual(['hold', 'hold', 'unchanged']);
  });

  it('holds every AI draft under NEVER, whatever its score', () => {
    expect(actionsOf([row({ confidence: 0.99 })], 'NEVER')).toEqual(['hold']);
  });

  it('leaves a draft a person approved', () => {
    expect(actionsOf([row({ confidence: 0.5, status: 'approved', approvedBy: 'operator' })], 'HIGH')).toEqual(['unchanged']);
  });

  it('counts an applied draft the new threshold would have held as applied before the change, and changes nothing about it', () => {
    const applied = row({ confidence: 0.6, status: 'applied' });
    const plan = planAltThresholdReconcile([applied], 'HIGH_MEDIUM', true, true);
    expect(plan.actions.map((a) => a.action)).toEqual(['applied-before']);
    expect(plan.appliedBefore).toBe(1);
    expect(reconciledRow(applied, 'applied-before', 'HIGH_MEDIUM')).toEqual(applied);
  });

  it('does not count applied drafts when asked not to (the Auto Mode round)', () => {
    expect(actionsOf([row({ confidence: 0.6, status: 'applied' })], 'HIGH_MEDIUM', false)).toEqual(['unchanged']);
  });

  it('does not count an applied draft the new threshold would still apply', () => {
    expect(actionsOf([row({ confidence: 0.95, status: 'applied' })], 'HIGH')).toEqual(['unchanged']);
  });
});

describe('planAltThresholdReconcile: a looser threshold', () => {
  it('releases a draft held only by the threshold once it clears the new cut-off', () => {
    expect(actionsOf([heldRow(0.8), heldRow(0.8, 'the AI was unsure')], 'HIGH_MEDIUM')).toEqual(['release', 'release']);
  });

  it('releases everything the threshold held under OFF', () => {
    expect(actionsOf([heldRow(0.3)], 'OFF')).toEqual(['release']);
  });

  it('keeps a draft held that is still below the new cut-off', () => {
    expect(actionsOf([heldRow(0.6)], 'HIGH_MEDIUM')).toEqual(['unchanged']);
  });

  it('keeps a draft held for another reason as well', () => {
    const alsoOther = heldRow(0.8, undefined, { guidance: `Another reason to check this figure. ${LOW_CONFIDENCE_GUIDANCE}` });
    expect(heldOnlyByThreshold(alsoOther)).toBe(false);
    expect(actionsOf([alsoOther], 'OFF')).toEqual(['unchanged']);
  });

  it('keeps a draft held under another cause', () => {
    expect(actionsOf([heldRow(0.8, undefined, { altReviewCause: 'LABEL_MISMATCH' })], 'OFF')).toEqual(['unchanged']);
  });

  it('keeps a draft a person already reviewed', () => {
    expect(actionsOf([
      heldRow(0.8, undefined, { manualReviewCompletedAt: new Date() }),
      heldRow(0.8, undefined, { reviewedAt: new Date() }),
      heldRow(0.8, undefined, { status: 'rejected' }),
    ], 'OFF')).toEqual(['unchanged', 'unchanged', 'unchanged']);
  });

  it('releases nothing unless the alt-text mode is apply-to-pdf, but still holds', () => {
    // allowRelease false: guidance-only (the tenant's, or the untagged-PDF downgrade) or unknown.
    expect(actionsOf([heldRow(0.95), row({ confidence: 0.5 })], 'HIGH', true, false)).toEqual(['unchanged', 'hold']);
  });

  it('sets a released draft to apply, with no cause and no threshold guidance', () => {
    const released = reconciledRow(heldRow(0.8), 'release', 'OFF');
    expect(released).toMatchObject({ applyMode: 'apply-to-pdf', requiresManualReview: false, altReviewCause: null, guidance: null });
  });
});

describe('planAltThresholdReconcile: drafts the threshold never decides', () => {
  it('skips rule-based drafts, other suggestion types and drafts with no text', () => {
    const plan = planAltThresholdReconcile([
      row({ model: 'rule-based', confidence: 0.1 }),
      row({ suggestionType: 'table-summary', confidence: 0.1 }),
      row({ value: '  ', confidence: 0.1 }),
    ], 'NEVER', true, true);
    expect(plan.actions).toEqual([]);
  });

  it('leaves failed and not-applicable drafts alone', () => {
    expect(actionsOf([row({ status: 'failed', confidence: 0.1 }), row({ status: 'not-applicable', confidence: 0.1 })], 'NEVER'))
      .toEqual(['unchanged', 'unchanged']);
  });
});

describe('reconciledRow: a hold reads as drafting would have written it', () => {
  it('matches holdBelowAltAutoApplyThreshold for the same draft', () => {
    const signals = { reason: 'the AI was unsure' };
    const stored = row({ confidence: 0.75, status: 'approved', approvedBy: 'auto-mode', confidenceSignals: signals });
    const held = reconciledRow(stored, 'hold', 'HIGH');
    const drafted = holdBelowAltAutoApplyThreshold({
      suggestionType: 'alt-text', value: 'A drafted alt', confidence: 0.75, rationale: 'r', model: 'gemini-flash',
      applyMode: 'apply-to-pdf', confidenceSignals: signals as any,
    } as any, 'HIGH') as any;
    expect(held).toMatchObject({
      applyMode: drafted.applyMode,
      requiresManualReview: drafted.requiresManualReview,
      altReviewCause: drafted.reviewCause,
      guidance: drafted.guidance,
      status: 'pending',
      approvedBy: null,
    });
  });

  it('gives no reason under NEVER and keeps earlier guidance', () => {
    const held = reconciledRow(row({ guidance: 'Earlier note.', confidenceSignals: { reason: 'x' } }), 'hold', 'NEVER');
    expect(held.guidance).toBe(`Earlier note. ${LOW_CONFIDENCE_GUIDANCE}`);
  });
});

describe('reconcileDecisions', () => {
  it('records each draft as it now stands, flags applied-before drafts, and leaves out rows with no fingerprint', () => {
    const rows = [row({ confidence: 0.6 }), row({ confidence: 0.6, status: 'applied' }), row({ confidence: 0.6, issueFingerprint: null })];
    const plan = planAltThresholdReconcile(rows, 'HIGH', true, true);
    const decisions = reconcileDecisions(plan, 'HIGH', new Set(rows.map((r) => r.id)));
    expect(decisions).toHaveLength(2);
    expect(decisions[0]).toMatchObject({ decision: 'held', reviewCause: 'LOW_CONFIDENCE', heldByThresholdChange: true });
    expect(decisions[1]).toMatchObject({ decision: 'applied', reviewCause: null, appliedBeforeThresholdChange: true });
  });

  it('records a row whose change was not written (deferred, or skipped) as it was', () => {
    const plan = planAltThresholdReconcile([row({ confidence: 0.6 })], 'HIGH', true, true);
    const [d] = reconcileDecisions(plan, 'HIGH', new Set());
    expect(d).toMatchObject({ decision: 'applied', reviewCause: null });
    expect(d.heldByThresholdChange).toBeUndefined();
  });
});

describe('reconcileAltTextAutoApplyThreshold', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    aiAnalysis.updateMany.mockImplementation((args: any) => ({ op: 'updateMany', args }));
    transaction.mockImplementation(async (ops: any[]) => ops.map(() => ({ count: 1 })));
    appendPass.mockResolvedValue(null);
  });

  it('holds, releases and counts in one transaction, each row guarded on its planned status and apply mode, and records the pass', async () => {
    const toHold = row({ confidence: 0.75, status: 'approved', approvedBy: 'auto-mode' });
    const toRelease = heldRow(0.95);
    const applied = row({ confidence: 0.6, status: 'applied' });
    aiAnalysis.findMany.mockResolvedValue([toHold, toRelease, applied]);

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'settings', thresholdChanged: true, altTextMode: 'apply-to-pdf' });

    expect(result).toEqual({ held: 1, released: 1, appliedBefore: 1, deferred: false });
    expect(transaction).toHaveBeenCalledTimes(1);
    const ops = transaction.mock.calls[0][0];
    expect(ops).toHaveLength(2);
    expect(ops[0].args.where).toEqual({ id: toHold.id, status: 'approved', applyMode: 'apply-to-pdf' });
    expect(ops[0].args.data).toMatchObject({ applyMode: 'guidance-only', status: 'pending', approvedBy: null, altReviewCause: 'LOW_CONFIDENCE' });
    expect(ops[1].args.where).toEqual({ id: toRelease.id, status: 'pending', applyMode: 'guidance-only' });
    expect(ops[1].args.data).toMatchObject({ applyMode: 'apply-to-pdf', requiresManualReview: false, altReviewCause: null, guidance: null });

    expect(appendPass).toHaveBeenCalledTimes(1);
    const [jobId, pass, decisions] = appendPass.mock.calls[0];
    expect(jobId).toBe('job-1');
    expect(pass).toMatchObject({
      threshold: 'HIGH', cutoff: 0.9, kind: 'threshold-reconcile', trigger: 'settings',
      heldByThresholdChange: 1, releasedByThresholdChange: 1, appliedBeforeThresholdChange: 1, deferred: false,
      lowConfidenceHeld: 1,
    });
    expect(decisions).toHaveLength(3);
  });

  it('does not count a row another writer changed meanwhile', async () => {
    aiAnalysis.findMany.mockResolvedValue([row({ confidence: 0.5 })]);
    transaction.mockImplementation(async (ops: any[]) => ops.map(() => ({ count: 0 })));

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'auto-mode-round', thresholdChanged: false, altTextMode: 'apply-to-pdf' });

    expect(result).toEqual({ held: 0, released: 0, appliedBefore: 0, deferred: false });
    expect(appendPass).not.toHaveBeenCalled();
  });

  it('changes no row while deferred, but still counts and records what it found', async () => {
    aiAnalysis.findMany.mockResolvedValue([row({ confidence: 0.5 }), row({ confidence: 0.5, status: 'applied' })]);

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'settings', thresholdChanged: true, altTextMode: 'apply-to-pdf', deferRowChanges: true });

    expect(result).toEqual({ held: 1, released: 0, appliedBefore: 1, deferred: true });
    expect(transaction).not.toHaveBeenCalled();
    expect(appendPass.mock.calls[0][1]).toMatchObject({ deferred: true, heldByThresholdChange: 1, appliedBeforeThresholdChange: 1 });
  });

  it('records nothing when nothing changed', async () => {
    aiAnalysis.findMany.mockResolvedValue([row({ confidence: 0.95 })]);

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'auto-mode-round', thresholdChanged: false, altTextMode: 'apply-to-pdf' });

    expect(result).toEqual({ held: 0, released: 0, appliedBefore: 0, deferred: false });
    expect(transaction).not.toHaveBeenCalled();
    expect(appendPass).not.toHaveBeenCalled();
  });

  it('keeps the counts when recording the pass fails', async () => {
    aiAnalysis.findMany.mockResolvedValue([row({ confidence: 0.5 })]);
    appendPass.mockRejectedValue(new Error('db down'));

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'settings', thresholdChanged: true, altTextMode: 'apply-to-pdf' });

    expect(result.held).toBe(1);
  });

  it('releases nothing when the alt-text mode is guidance-only or unknown, on either trigger', async () => {
    for (const [trigger, altTextMode] of [['auto-mode-round', 'guidance-only'], ['settings', 'guidance-only'], ['settings', null]] as const) {
      vi.clearAllMocks();
      aiAnalysis.updateMany.mockImplementation((args: any) => ({ op: 'updateMany', args }));
      transaction.mockImplementation(async (ops: any[]) => ops.map(() => ({ count: 1 })));
      aiAnalysis.findMany.mockResolvedValue([heldRow(0.95)]);

      const result = await reconcileAltTextAutoApplyThreshold('job-1', 'OFF', { trigger, thresholdChanged: true, altTextMode });

      expect(result).toEqual({ held: 0, released: 0, appliedBefore: 0, deferred: false });
      expect(transaction).not.toHaveBeenCalled();
    }
  });

  it('logs a row whose guarded write was skipped as it was, and the others as changed', async () => {
    const skipped = row({ confidence: 0.5, status: 'approved', approvedBy: 'auto-mode' });
    const written = row({ confidence: 0.5 });
    aiAnalysis.findMany.mockResolvedValue([skipped, written]);
    transaction.mockImplementation(async () => [{ count: 0 }, { count: 1 }]);

    const result = await reconcileAltTextAutoApplyThreshold('job-1', 'HIGH', { trigger: 'settings', thresholdChanged: true, altTextMode: 'apply-to-pdf' });

    expect(result.held).toBe(1);
    const decisions = appendPass.mock.calls[0][2];
    const byFp = new Map(decisions.map((d: any) => [d.fingerprint, d]));
    expect(byFp.get(skipped.issueFingerprint)).toMatchObject({ decision: 'applied', reviewCause: null });
    expect((byFp.get(skipped.issueFingerprint) as any).heldByThresholdChange).toBeUndefined();
    expect(byFp.get(written.issueFingerprint)).toMatchObject({ decision: 'held', reviewCause: 'LOW_CONFIDENCE', heldByThresholdChange: true });
    expect(appendPass.mock.calls[0][1]).toMatchObject({ heldByThresholdChange: 1, lowConfidenceHeld: 1 });
  });
});
