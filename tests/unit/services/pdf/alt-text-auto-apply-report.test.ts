/**
 * The alt-text auto-apply record kept in Job.output across analysis passes,
 * and the report built from it. Synthetic values only.
 */
import { describe, it, expect } from 'vitest';
import {
  buildAltTextAutoApplyReport,
  mergeAltTextAutoApplyLog,
  type AltTextDraftDecisionInput,
} from '../../../../src/services/pdf/alt-text-auto-apply-report';

const PASS = { at: '2026-01-01T00:00:00.000Z', threshold: 'HIGH_MEDIUM', cutoff: 0.7 };
const draft = (fingerprint: string, over: Partial<AltTextDraftDecisionInput> = {}): AltTextDraftDecisionInput => ({
  fingerprint,
  issueId: `id-${fingerprint}`,
  suggestionType: 'alt-text',
  model: 'gemini-flash',
  confidence: 0.95,
  decision: 'applied',
  reviewCause: null,
  ...over,
});

describe('mergeAltTextAutoApplyLog', () => {
  it('keeps every pass\'s own summary, numbered in order, so a later pass does not overwrite a count', () => {
    let log: unknown = undefined;
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 2 }, [draft('A'), draft('B', { confidence: 0.5, decision: 'held', reviewCause: 'LOW_CONFIDENCE' }), draft('C', { confidence: 0.6, decision: 'held', reviewCause: 'LOW_CONFIDENCE' })]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 1 }, [draft('B', { confidence: 0.55, decision: 'held', reviewCause: 'LOW_CONFIDENCE' })]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 0 }, []);
    const merged = log as ReturnType<typeof mergeAltTextAutoApplyLog>;
    expect(merged.passes.map((p) => [p.pass, p.lowConfidenceHeld, p.drafts])).toEqual([[1, 2, 3], [2, 1, 1], [3, 0, 0]]);
    expect(merged.passes.reduce((n, p) => n + p.lowConfidenceHeld, 0)).toBe(3);
  });

  it('makes the latest pass win per fingerprint and keeps the earlier decisions, oldest first', () => {
    let log: unknown = undefined;
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 1 }, [draft('A', { confidence: 0.5, decision: 'held', reviewCause: 'LOW_CONFIDENCE' })]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 0 }, [draft('A', { confidence: 0.8, decision: 'held-other', reviewCause: 'LABEL_MISMATCH' })]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 0 }, [draft('A', { confidence: 0.92 })]);
    const a = (log as ReturnType<typeof mergeAltTextAutoApplyLog>).drafts.A;
    expect(a).toMatchObject({ pass: 3, confidence: 0.92, decision: 'applied', reviewCause: null });
    expect(a.earlier.map((e) => [e.pass, e.confidence, e.decision, e.reviewCause])).toEqual([
      [1, 0.5, 'held', 'LOW_CONFIDENCE'],
      [2, 0.8, 'held-other', 'LABEL_MISMATCH'],
    ]);
  });

  it('passes extra fields on a decision or a pass through unchanged', () => {
    const log = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 0, note: 'x' }, [
      draft('A', { confidenceSignals: { s: 1 }, confidenceReason: 'r' }),
    ]);
    expect(log.passes[0].note).toBe('x');
    expect(log.drafts.A.confidenceSignals).toEqual({ s: 1 });
    expect(log.drafts.A.confidenceReason).toBe('r');
  });

  it('keeps the confidence breakdown on the latest decision only, and the reason on earlier ones', () => {
    let log: unknown = undefined;
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 1 }, [
      draft('A', { confidence: 0.6, decision: 'held', reviewCause: 'LOW_CONFIDENCE', confidenceSignals: { s: 1 }, confidenceReason: 'r1' }),
    ]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 0 }, [draft('A', { confidenceSignals: { s: 2 }, confidenceReason: null })]);
    const a = (log as ReturnType<typeof mergeAltTextAutoApplyLog>).drafts.A;
    expect(a.confidenceSignals).toEqual({ s: 2 });
    expect(a.earlier).toHaveLength(1);
    expect(a.earlier[0]).not.toHaveProperty('confidenceSignals');
    expect(a.earlier[0].confidenceReason).toBe('r1');
  });
});

describe('buildAltTextAutoApplyReport', () => {
  it('still reports a draft that was applied and then pruned (its row deleted once its issue resolved)', () => {
    let log: unknown = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 0 }, [draft('A')]);
    // The next pass no longer sees the issue: no decision, and no live row.
    log = mergeAltTextAutoApplyLog(log, { ...PASS, lowConfidenceHeld: 0 }, []);
    const report = buildAltTextAutoApplyReport({ threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0 }, log, []);
    expect(report?.source).toBe('recorded');
    expect(report?.drafts).toEqual([
      {
        issueId: 'id-A', issueFingerprint: 'A', suggestionType: 'alt-text', model: 'gemini-flash',
        confidence: 0.95, decision: 'applied', reviewCause: null, pass: 1, earlier: [], status: null,
      },
    ]);
    expect(report?.passes).toHaveLength(2);
  });

  it('gives a recorded draft its live status when its row is still there', () => {
    const log = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 1 }, [draft('A', { confidence: 0.5, decision: 'held', reviewCause: 'LOW_CONFIDENCE' })]);
    const report = buildAltTextAutoApplyReport(undefined, log, [
      { issueId: 'id-A', issueFingerprint: 'A', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.5, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LOW_CONFIDENCE' },
    ]);
    expect(report).toMatchObject({ threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 1, source: 'recorded' });
    expect(report?.drafts[0]).toMatchObject({ decision: 'held', status: 'pending' });
  });

  it('falls back to the live rows for a job analysed before the record existed', () => {
    const report = buildAltTextAutoApplyReport({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 0 }, undefined, [
      { issueId: 'id-A', issueFingerprint: 'A', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.93, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null },
      { issueId: 'id-B', issueFingerprint: 'B', suggestionType: 'alt-text', model: 'rule-based', confidence: 0.9, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null },
    ]);
    expect(report?.source).toBe('live-rows');
    expect(report?.passes).toEqual([]);
    expect(report?.drafts.map((d) => [d.issueFingerprint, d.decision, d.pass])).toEqual([['A', 'applied', null]]);
  });

  it('gives a live-row draft its stored confidence breakdown and reason, and an unscored one neither', () => {
    const signals = { version: 1, score: 0.6, band: 'LOW', reason: 'r' };
    const report = buildAltTextAutoApplyReport(undefined, undefined, [
      { issueId: 'id-A', issueFingerprint: 'A', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.6, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LOW_CONFIDENCE', confidenceSignals: signals },
      { issueId: 'id-B', issueFingerprint: 'B', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null, confidenceSignals: null },
    ]);
    const [a, b] = report!.drafts;
    expect(a).toMatchObject({ confidenceSignals: signals, confidenceReason: 'r' });
    expect(b).not.toHaveProperty('confidenceSignals');
    expect(b).not.toHaveProperty('confidenceReason');
  });

  it('keeps a live draft with no recorded decision, with pass: null, beside the recorded ones', () => {
    // B was recorded; A's re-analysis failed, so its row stayed but it has no record.
    const log = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 0 }, [draft('B')]);
    const report = buildAltTextAutoApplyReport(undefined, log, [
      { issueId: 'id-A', issueFingerprint: 'A', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.6, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LOW_CONFIDENCE' },
      { issueId: 'id-B', issueFingerprint: 'B', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null },
    ]);
    expect(report?.drafts.map((d) => [d.issueFingerprint, d.decision, d.pass, d.status])).toEqual([
      ['A', 'held', null, 'pending'],
      ['B', 'applied', 1, 'applied'],
    ]);
  });

  it('takes threshold and cutoff from the same pass, keeping a null cutoff for OFF', () => {
    const log = mergeAltTextAutoApplyLog(undefined, { at: PASS.at, threshold: 'OFF', cutoff: null, lowConfidenceHeld: 0 }, []);
    const report = buildAltTextAutoApplyReport({ threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 3 }, log, []);
    expect(report).toMatchObject({ threshold: 'OFF', cutoff: null, lowConfidenceHeld: 0 });
  });

  it('takes all three from the stored summary when no pass is recorded, keeping a null cutoff for NEVER', () => {
    const report = buildAltTextAutoApplyReport({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 2 }, undefined, []);
    expect(report).toMatchObject({ threshold: 'NEVER', cutoff: null, lowConfidenceHeld: 2, source: 'live-rows' });
  });

  it('is null for a job with no summary, no record and no AI alt drafts', () => {
    expect(buildAltTextAutoApplyReport(undefined, undefined, [])).toBeNull();
  });

  it('lists a draft applied before the threshold change, and keeps it listed after a later pass decides it again', () => {
    let log: unknown = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 0 }, [draft('A'), draft('B')]);
    log = mergeAltTextAutoApplyLog(log, { ...PASS, threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 0, kind: 'threshold-reconcile', appliedBeforeThresholdChange: 1 }, [
      draft('A', { confidence: 0.8, appliedBeforeThresholdChange: true }),
      draft('B'),
    ]);
    let report = buildAltTextAutoApplyReport(undefined, log, []);
    expect(report?.appliedBeforeThresholdChange).toBe(1);
    expect(report?.drafts.map((d) => [d.issueFingerprint, d.appliedBeforeThresholdChange ?? false])).toEqual([['A', true], ['B', false]]);
    expect(report?.passes.at(-1)).toMatchObject({ kind: 'threshold-reconcile', appliedBeforeThresholdChange: 1 });

    log = mergeAltTextAutoApplyLog(log, { ...PASS, threshold: 'HIGH', cutoff: 0.9, lowConfidenceHeld: 0 }, [draft('A', { confidence: 0.8 })]);
    report = buildAltTextAutoApplyReport(undefined, log, []);
    expect(report?.drafts.find((d) => d.issueFingerprint === 'A')?.appliedBeforeThresholdChange).toBe(true);
    expect(report?.appliedBeforeThresholdChange).toBe(1);
  });

  it('counts none applied before a change for a job whose threshold never changed', () => {
    const log = mergeAltTextAutoApplyLog(undefined, { ...PASS, lowConfidenceHeld: 0 }, [draft('A')]);
    expect(buildAltTextAutoApplyReport(undefined, log, [])?.appliedBeforeThresholdChange).toBe(0);
  });
});
