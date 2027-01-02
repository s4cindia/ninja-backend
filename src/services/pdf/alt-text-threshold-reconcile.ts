/**
 * Brings a job's stored AI alt-text drafts in line with the alt-text
 * auto-apply threshold it now runs under, without drafting anything again.
 *
 * Drafts are decided against the threshold when they are drafted
 * (holdBelowAltAutoApplyThreshold). When the threshold changes afterwards
 * (the job's own override set from its Settings menu), or a draft is kept
 * from an earlier pass without being decided again, its stored decision can
 * be out of date. This step fixes that, in three ways:
 *
 * - hold: a draft set to apply but not applied yet, that the threshold now
 *   holds, is held for review under LOW_CONFIDENCE, exactly as drafting
 *   would have held it. A draft a person approved is left alone.
 * - release: a draft held ONLY by the threshold (its guidance is nothing
 *   but the threshold's hold) that the threshold no longer holds is set to
 *   apply again -- only when the job's effective alt-text mode is
 *   apply-to-pdf, so a release never undoes a guidance-only mode (the
 *   tenant's, or the downgrade for an untagged PDF). A draft held for any
 *   other reason too, or one a person has already reviewed, stays held.
 * - applied before: a draft already applied that the new threshold would
 *   have held stays in the PDF. It is counted and recorded, so the report
 *   lists it as applied before the threshold change.
 *
 * Each run that changes or counts something is recorded as a pass in
 * Job.output.altTextAutoApplyLog (appendAltTextAutoApplyPass), with every
 * AI alt draft's decision as it now stands.
 */
import type { AltTextReviewCause } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import {
  ALT_TEXT_AUTO_APPLY_CUTOFFS,
  AUTO_APPLY_THRESHOLD_TYPES,
  LOW_CONFIDENCE_GUIDANCE,
  altTextThresholdHolds,
  lowConfidenceHeldGuidance,
  type AltTextAutoApplyThreshold,
} from './ai-analysis.service';
import {
  altConfidenceReportFields,
  altTextThresholdDecision,
  type AltTextDraftDecisionInput,
} from './alt-text-auto-apply-report';
import { appendAltTextAutoApplyPass } from './alt-text-auto-apply-log-store';

/** The AiAnalysis columns the reconcile step reads. */
export interface AltThresholdReconcileRow {
  id: string;
  issueId: string;
  issueFingerprint: string | null;
  suggestionType: string;
  model: string;
  value: string | null;
  confidence: number;
  applyMode: string;
  status: string;
  requiresManualReview: boolean;
  altReviewCause: string | null;
  guidance: string | null;
  approvedBy: string | null;
  manualReviewCompletedAt: Date | null;
  reviewedAt: Date | null;
  confidenceSignals: unknown;
}

export type AltThresholdReconcileAction = 'hold' | 'release' | 'applied-before' | 'unchanged';

/** What the step does with each row, and the counts. */
export interface AltThresholdReconcilePlan {
  actions: Array<{ row: AltThresholdReconcileRow; action: AltThresholdReconcileAction }>;
  held: number;
  released: number;
  appliedBefore: number;
}

/** What the step did: the counts, and whether the row changes waited for a running Auto Mode cycle. */
export interface AltThresholdReconcileResult {
  held: number;
  released: number;
  appliedBefore: number;
  /** True when Auto Mode was running: nothing was changed now; the next round's reconcile step does it. */
  deferred: boolean;
}

/** An AI alt draft the threshold decides: the same drafts holdBelowAltAutoApplyThreshold can hold. */
export function isThresholdDecidedDraft(row: Pick<AltThresholdReconcileRow, 'suggestionType' | 'model' | 'value'>): boolean {
  return AUTO_APPLY_THRESHOLD_TYPES.has(row.suggestionType) && row.model !== 'rule-based' && !!row.value?.trim();
}

/** True when the row's guidance is nothing but the threshold's hold, with or without its reason. */
export function heldOnlyByThreshold(row: Pick<AltThresholdReconcileRow, 'altReviewCause' | 'guidance'>): boolean {
  if (row.altReviewCause !== 'LOW_CONFIDENCE') return false;
  const g = row.guidance?.trim() ?? '';
  return g === LOW_CONFIDENCE_GUIDANCE || g.startsWith(`${LOW_CONFIDENCE_GUIDANCE} Low confidence: `);
}

/**
 * What to do with each row under `threshold`. `countAppliedBefore` is false
 * when the threshold has not changed (the Auto Mode round's run), so an
 * applied draft is not counted again on every round. `allowRelease` is
 * false unless the job's effective alt-text mode is apply-to-pdf: then no
 * draft is released.
 */
export function planAltThresholdReconcile(
  rows: readonly AltThresholdReconcileRow[],
  threshold: AltTextAutoApplyThreshold,
  countAppliedBefore: boolean,
  allowRelease: boolean,
): AltThresholdReconcilePlan {
  const actions: AltThresholdReconcilePlan['actions'] = [];
  let held = 0;
  let released = 0;
  let appliedBefore = 0;
  for (const row of rows) {
    if (!isThresholdDecidedDraft(row)) continue;
    const holds = altTextThresholdHolds(threshold, row.confidence);
    let action: AltThresholdReconcileAction = 'unchanged';
    if (row.applyMode === 'apply-to-pdf' && holds) {
      if (row.status === 'applied') {
        if (countAppliedBefore) action = 'applied-before';
      } else if (row.status === 'pending' || (row.status === 'approved' && row.approvedBy !== 'operator')) {
        action = 'hold';
      }
    } else if (
      allowRelease &&
      row.applyMode === 'guidance-only' &&
      !holds &&
      row.status === 'pending' &&
      heldOnlyByThreshold(row) &&
      !row.manualReviewCompletedAt &&
      !row.reviewedAt
    ) {
      action = 'release';
    }
    if (action === 'hold') held++;
    else if (action === 'release') released++;
    else if (action === 'applied-before') appliedBefore++;
    actions.push({ row, action });
  }
  return { actions, held, released, appliedBefore };
}

/** The row's columns after `action`. */
export function reconciledRow(
  row: AltThresholdReconcileRow,
  action: AltThresholdReconcileAction,
  threshold: AltTextAutoApplyThreshold,
): AltThresholdReconcileRow {
  if (action === 'hold') {
    const reason = (row.confidenceSignals as { reason?: unknown } | null)?.reason;
    return {
      ...row,
      applyMode: 'guidance-only',
      requiresManualReview: true,
      altReviewCause: 'LOW_CONFIDENCE',
      status: 'pending',
      approvedBy: null,
      guidance: lowConfidenceHeldGuidance(row.guidance, threshold, typeof reason === 'string' ? reason : null),
    };
  }
  if (action === 'release') {
    return { ...row, applyMode: 'apply-to-pdf', requiresManualReview: false, altReviewCause: null, guidance: null };
  }
  return row;
}

/**
 * Each draft's decision as it now stands, for the log; a row with no
 * fingerprint is left out. `changed` holds the ids of the rows whose hold or
 * release was written: any other row (deferred, or changed by another
 * writer meanwhile so its guarded write was skipped) is recorded as it was.
 */
export function reconcileDecisions(
  plan: AltThresholdReconcilePlan,
  threshold: AltTextAutoApplyThreshold,
  changed: ReadonlySet<string>,
): AltTextDraftDecisionInput[] {
  const out: AltTextDraftDecisionInput[] = [];
  for (const { row, action } of plan.actions) {
    if (!row.issueFingerprint) continue;
    const applyChanges = changed.has(row.id);
    const now = applyChanges ? reconciledRow(row, action, threshold) : row;
    out.push({
      fingerprint: row.issueFingerprint,
      issueId: row.issueId,
      suggestionType: row.suggestionType,
      model: row.model,
      confidence: row.confidence,
      decision: altTextThresholdDecision(now),
      reviewCause: now.altReviewCause,
      ...altConfidenceReportFields(row.confidenceSignals),
      ...(action === 'applied-before' ? { appliedBeforeThresholdChange: true } : {}),
      ...(applyChanges && action === 'hold' ? { heldByThresholdChange: true } : {}),
      ...(applyChanges && action === 'release' ? { releasedByThresholdChange: true } : {}),
    });
  }
  return out;
}

const RECONCILE_SELECT = {
  id: true,
  issueId: true,
  issueFingerprint: true,
  suggestionType: true,
  model: true,
  value: true,
  confidence: true,
  applyMode: true,
  status: true,
  requiresManualReview: true,
  altReviewCause: true,
  guidance: true,
  approvedBy: true,
  manualReviewCompletedAt: true,
  reviewedAt: true,
  confidenceSignals: true,
} as const;

/**
 * Reconciles `jobId`'s AI alt drafts with `threshold` and records the pass.
 *
 * `altTextMode`: the job's effective alt-text mode -- the round's analysis
 * reports it; on PATCH it is the mode stored with the job's last analysis.
 * Drafts are released only when it is 'apply-to-pdf'; unknown (null) or
 * guidance-only releases nothing.
 *
 * `trigger`: 'settings' when the job's override changed (applied drafts
 * are counted when the threshold the job runs under changed), or
 * 'auto-mode-round' at the start of each Auto Mode approve step (no
 * counting; it catches drafts kept from an earlier pass).
 *
 * `deferRowChanges`: when Auto Mode is running, rows are not changed now,
 * so a draft being applied is never changed under it; the counts are still
 * recorded and the next round's approve step makes the changes.
 *
 * Each row is changed only if it still has the status and apply mode it
 * was planned from, so a row changed meanwhile is left as it is.
 */
export async function reconcileAltTextAutoApplyThreshold(
  jobId: string,
  threshold: AltTextAutoApplyThreshold,
  opts: {
    trigger: 'settings' | 'auto-mode-round';
    thresholdChanged: boolean;
    altTextMode: string | null | undefined;
    deferRowChanges?: boolean;
  },
): Promise<AltThresholdReconcileResult> {
  const rows = await prisma.aiAnalysis.findMany({
    where: { jobId, suggestionType: { in: [...AUTO_APPLY_THRESHOLD_TYPES] } },
    select: RECONCILE_SELECT,
  });
  const plan = planAltThresholdReconcile(
    rows as AltThresholdReconcileRow[],
    threshold,
    opts.trigger === 'settings' && opts.thresholdChanged,
    opts.altTextMode === 'apply-to-pdf',
  );
  const deferred = !!opts.deferRowChanges;
  let held = 0;
  let released = 0;
  const changed = new Set<string>();
  if (!deferred) {
    const changes = plan.actions.filter((a) => a.action === 'hold' || a.action === 'release');
    if (changes.length > 0) {
      const counts = await prisma.$transaction(changes.map(({ row, action }) => {
        const next = reconciledRow(row, action, threshold);
        return prisma.aiAnalysis.updateMany({
          where: { id: row.id, status: row.status, applyMode: row.applyMode },
          data: {
            applyMode: next.applyMode,
            requiresManualReview: next.requiresManualReview,
            altReviewCause: next.altReviewCause as AltTextReviewCause | null,
            status: next.status,
            approvedBy: next.approvedBy,
            guidance: next.guidance,
          },
        });
      }));
      changes.forEach(({ row, action }, i) => {
        if (counts[i].count === 0) return;
        changed.add(row.id);
        if (action === 'hold') held++;
        else released++;
      });
    }
  }
  const result: AltThresholdReconcileResult = {
    held: deferred ? plan.held : held,
    released: deferred ? plan.released : released,
    appliedBefore: plan.appliedBefore,
    deferred,
  };
  if (result.held + result.released + result.appliedBefore > 0) {
    const decisions = reconcileDecisions(plan, threshold, changed);
    const lowConfidenceHeld = decisions.filter((d) => d.reviewCause === 'LOW_CONFIDENCE').length;
    try {
      await appendAltTextAutoApplyPass(jobId, {
        at: new Date().toISOString(),
        threshold,
        cutoff: ALT_TEXT_AUTO_APPLY_CUTOFFS[threshold],
        lowConfidenceHeld,
        kind: 'threshold-reconcile',
        trigger: opts.trigger,
        heldByThresholdChange: result.held,
        releasedByThresholdChange: result.released,
        appliedBeforeThresholdChange: result.appliedBefore,
        deferred,
      }, decisions);
    } catch (err) {
      logger.warn(`[AltThresholdReconcile] job ${jobId}: could not record the reconcile pass: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (result.held + result.released + result.appliedBefore > 0) {
    logger.info(
      `[AltThresholdReconcile] job ${jobId} (${opts.trigger}, threshold ${threshold}${deferred ? ', deferred' : ''}): ` +
      `held ${result.held}, released ${result.released}, applied before the change ${result.appliedBefore}`,
    );
  }
  return result;
}
