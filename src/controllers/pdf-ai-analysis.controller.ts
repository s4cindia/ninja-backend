/**
 * PDF AI Analysis Controller
 *
 * Endpoints for triggering AI-powered issue analysis, retrieving suggestions,
 * approving/rejecting suggestions, and applying fixes to PDF files.
 */

import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { ALT_TEXT_REVIEW_PENDING_CODE, loadFigureReviewStates, recordFigureReviewDecision, reopenFigureReview, type FigureReviewDecision, type FigureReviewState } from '../services/pdf/figure-image-classification-store';
import { aiAnalysisService, AiRemediationConfig, CONTRAST_CODES, NOT_APPLICABLE_STATUS, contrastHeldForReviewData, isLinkAutoSwitchOffDecline, ALREADY_TAGGED_REASON, isDeclinedExistingOverwrite, isFontToUnicodeExtendNoOp, FONT_TOUNICODE_EXTEND_NO_OP_MARKER, PUBLISHER_OUTLINE_KEPT_REASON, canReviewIssue, buildIssueFingerprint, AI_DISPATCH_UNCOVERED_CODES, otherGroupPanelIds } from '../services/pdf/ai-analysis.service';
import { getHeadingPlan } from '../services/pdf/heading-plan-store';
import { adobeAutoTagService } from '../services/pdf/adobe-autotag.service';
import { fileStorageService } from '../services/storage/file-storage.service';
import { pdfModifierService } from '../services/pdf/pdf-modifier.service';
import { pdfStructureWriterService, isDecorativeFigureHasText, isDecorativeFigurePlacedPdfOrigin, isLinkFixDeclined } from '../services/pdf/pdf-structure-writer.service';
import { isNoDataCellsDecline } from '../services/pdf/table-header-decline';
import { isNestedMcidDecline, formatTableManualReview, isTableReviewHandoffType, type DeclineKind, type TableManualReview } from '../services/pdf/table-nested-mcid-decline';
import { fontToUnicodeService } from '../services/pdf/font-tounicode.service';
import { pdfContrastWriterService, resolveColorContrastTargets, isContrastDetectionFalsePositive, isContrastFixRevertedForReview } from '../services/pdf/pdf-contrast-writer.service';
import { pdfReauditService } from '../services/pdf/pdf-reaudit.service';
import { pdfComprehensiveParserService } from '../services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService } from '../services/pdf/pdf-parser.service';
import type { ParsedPDF } from '../services/pdf/pdf-parser.service';
import type { TableInfo } from '../services/pdf/structure-analyzer.service';
import { TABLE_LIKELY_FORMULA_CODE } from '../services/pdf/validators/pdf-table.validator';
import { applyTableStructHeaders, applyTableStructSummary, applyTrailingSourceNoteMove } from '../services/pdf/table-struct-check';
import { stripPdfXClaims } from '../services/pdf/pdfx-claim';
import { repairNestedListsInItems } from '../services/pdf/list-structure-legality';

/**
 * Guidance-only suggestion types an operator may still apply through
 * applySuggestion after confirming review (manualReviewCompleted: true).
 * table-struct-summary-fix: an AI-drafted table summary (no caption to take
 * it from) is never auto-applied, but must be appliable once reviewed.
 */
const REVIEWED_APPLY_SUGGESTION_TYPES = new Set(['table-struct-summary-fix']);
import type { AuditIssue } from '../services/audit/base-audit.service';
import { aiConfig } from '../config/ai.config';
import { remediationCycleLockService, assertNotLocked } from '../services/pdf/remediation-cycle-lock.service';
import { remediationCycleHistoryService } from '../services/pdf/remediation-cycle-history.service';
import { notificationService } from '../services/notification/notification.service';
import { buildRegressionDetailsJson, capReauditComparisonForStatus } from '../services/pdf/regression-details';
import { confidenceReasonOf } from '../services/pdf/alt-confidence-score';

// ─── Validation Schemas ───────────────────────────────────────────────────────

const triggerSchema = z.object({
  overrides: z
    .object({
      tableFixMode: z.enum(['apply-to-pdf', 'guidance-only', 'summaries-to-pdf-headers-as-guidance']).optional(),
      altTextMode: z.enum(['apply-to-pdf', 'guidance-only']).optional(),
      listMode: z.enum(['auto-resolve-decorative', 'guidance-only']).optional(),
      languageMode: z.enum(['apply-to-pdf', 'guidance-only']).optional(),
      colorContrastMode: z.enum(['guidance-only', 'disabled', 'apply-to-pdf']).optional(),
      linkTextMode: z.enum(['guidance-only', 'disabled', 'apply-to-pdf']).optional(),
      formFieldMode: z.enum(['guidance-only', 'disabled', 'apply-to-pdf']).optional(),
      bookmarkMode: z.enum(['guidance-only', 'disabled', 'apply-to-pdf']).optional(),
      confidenceThreshold: z.number().min(0.5).max(0.95).optional(),
      autoApplyHighConfidence: z.boolean().optional(),
    })
    .optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  // Lets an operator override the AI-drafted value before approving (e.g.
  // edit a suggested link description/form-field tooltip/bookmark title) --
  // applyApprovedSuggestions applies whatever is in `value` at approval
  // time, so this needs no separate "apply" wiring.
  value: z.string().trim().min(1).max(1000).optional(),
});

const acknowledgeGuidanceSchema = z.object({
  note: z.string().trim().min(1),
});

const logManualRemediationTimeSchema = z.object({
  minutes: z.number().positive(),
  note: z.string().trim().optional(),
});

const reviewSchema = z.object({
  decision: z.enum(['resolved', 'acknowledged']),
  reason: z.string().trim().min(1).max(1000),
});

/**
 * "Mark reviewed": resolves reviewedBy user ids to a display name at READ
 * time (never stored -- a later name change must never go stale). Same
 * fallback convention as getHandoffNote's own TeamReview.reviewer lookup
 * (pdf-remediation.controller.ts): full name, or email if no name, absent
 * from the map entirely if the user id can't be resolved (e.g. deleted).
 */
export async function resolveReviewerNames(userIds: Array<string | null | undefined>): Promise<Map<string, string>> {
  const distinctIds = [...new Set(userIds.filter((id): id is string => !!id))];
  if (distinctIds.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: distinctIds } },
    select: { id: true, firstName: true, lastName: true, email: true },
  });
  const map = new Map<string, string>();
  for (const u of users) {
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
    map.set(u.id, name || u.email);
  }
  return map;
}

/**
 * The current audit's finding an AiAnalysis row was made for: the one at its
 * issue id when the fingerprint matches (ids are a per-audit counter), else
 * the one with its fingerprint. Undefined when the report holds neither.
 */
function auditIssueForRow(
  output: unknown,
  row: { issueId: string; issueFingerprint: string | null },
): AuditIssue | undefined {
  const auditReport = ((output ?? {}) as Record<string, unknown>).auditReport as Record<string, unknown> | undefined;
  const issues = (auditReport?.issues ?? []) as AuditIssue[];
  const byId = issues.find((i) => i.id === row.issueId);
  if (byId && (!row.issueFingerprint || buildIssueFingerprint(byId) === row.issueFingerprint)) return byId;
  return row.issueFingerprint ? issues.find((i) => buildIssueFingerprint(i) === row.issueFingerprint) : undefined;
}

/** A figure element id's page, from the image extractor's `img_p<page>_...` or the struct-tree validator's `figure_p<page>_...` shape; null for any other id. */
function imagePageOf(imageId: string): number | null {
  const m = /^(?:img|figure)_p(\d+)_/.exec(imageId);
  return m ? Number(m[1]) : null;
}

/**
 * The other panels of element's multi-panel group whose stored review
 * matches `pick`, plus every other image placement that shares element's
 * Figure. A held group item opens a review on every panel (ai-analysis
 * records each of its groupElementIds), and a shared Figure is validated
 * once while each placement can hold its own review: whatever closes or
 * reopens the item's review does the same for each. groupElementIds is not
 * stored on the AiAnalysis row, so both are re-derived from the job's PDF --
 * only when another figure on the same page has a matching review, so an
 * ungrouped figure costs one database read. Best effort: each part that
 * fails gives none (logged); the other still counts.
 */
async function otherGroupPanelsWithReview(
  jobId: string,
  output: unknown,
  element: string,
  pick: (state: FigureReviewState) => boolean,
): Promise<string[]> {
  const page = imagePageOf(element);
  if (page === null) return [];
  try {
    const candidates = (await loadFigureReviewStates(jobId))
      .filter((s) => s.imageId !== element && imagePageOf(s.imageId) === page && pick(s))
      .map((s) => s.imageId);
    if (candidates.length === 0) return [];
    const fileName = (((output ?? {}) as Record<string, unknown>).fileName as string | undefined) ?? 'document.pdf';
    const pdfBuffer = (await fileStorageService.getRemediatedFile(jobId, fileName).catch(() => null))
      ?? (await fileStorageService.getFile(jobId, fileName));
    if (!pdfBuffer) return [];
    const related = new Set<string>();
    try {
      for (const id of await otherGroupPanelIds(pdfBuffer, fileName, element)) related.add(id);
    } catch (err) {
      logger.warn(`[AI Analysis] job ${jobId}: could not find the group panels of ${element}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      for (const id of await sameFigurePlacements(pdfBuffer, element, candidates)) related.add(id);
    } catch (err) {
      logger.warn(`[AI Analysis] job ${jobId}: could not find the placements sharing the Figure of ${element}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return candidates.filter((id) => related.has(id));
  } catch (err) {
    logger.warn(`[AI Analysis] job ${jobId}: could not find the group panels of ${element}; only its own review changes: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Those of candidateIds that resolve to the same Figure as element. */
async function sameFigurePlacements(pdfBuffer: Buffer, element: string, candidateIds: string[]): Promise<string[]> {
  const doc = await pdfModifierService.loadPDF(pdfBuffer);
  const figures = pdfModifierService.getAllFigureElements(doc);
  const target = pdfModifierService.resolveFigureForImage(doc, element, figures);
  if (!target) return [];
  return candidateIds.filter((id) => pdfModifierService.resolveFigureForImage(doc, id, figures) === target);
}

const isOpenReview = (s: FigureReviewState): boolean => !s.reviewDecision;
const isKeptReview = (s: FigureReviewState): boolean => s.reviewDecision === 'kept';

/** Records the decision on each figure, logging (not throwing) a failure. */
async function recordFigureReviewDecisionsBestEffort(
  jobId: string,
  imageIds: string[],
  decision: FigureReviewDecision,
  userId: string,
  options?: { onlyIfOpen: true },
): Promise<void> {
  for (const imageId of imageIds) {
    try {
      if (options) await recordFigureReviewDecision(jobId, imageId, decision, userId, options);
      else await recordFigureReviewDecision(jobId, imageId, decision, userId);
    } catch (err) {
      logger.warn(`[AI Analysis] job ${jobId}: could not record the '${decision}' review decision for ${imageId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * A completed review of a held alt-text row also decides the figure's
 * persistent review -- and, for a multi-panel group, every panel's -- so both
 * audits stop raising ALT-TEXT-REVIEW-PENDING and the Figures panel shows it
 * decided. Only for a row held with a review cause (the rows that open one).
 * Best effort: it runs after the row (and, on apply, the PDF) is saved, so a
 * failure is logged and leaves that review open; the request still succeeds.
 */
async function decideFigureReviewForRow(
  jobId: string,
  output: unknown,
  row: { altReviewCause: string | null },
  element: string | undefined,
  decision: FigureReviewDecision,
  userId: string,
): Promise<void> {
  if (!row.altReviewCause || !element) return;
  const others = await otherGroupPanelsWithReview(jobId, output, element, isOpenReview);
  await recordFigureReviewDecisionsBestEffort(jobId, [element, ...others], decision, userId);
}

/**
 * The figure an ALT-TEXT-REVIEW-PENDING "Mark reviewed" row is for: its
 * current issue's element, or -- once a re-audit has dropped the issue (the
 * decision closed it) -- the element in the row's own fingerprint
 * (`<code>:<element>`, buildIssueFingerprint's default shape).
 */
function reviewPendingElementOf(issue: AuditIssue | undefined, fingerprint: string | null): string | undefined {
  if (issue) return issue.code === ALT_TEXT_REVIEW_PENDING_CODE ? issue.element : undefined;
  const prefix = `${ALT_TEXT_REVIEW_PENDING_CODE}:`;
  return fingerprint?.startsWith(prefix) ? fingerprint.slice(prefix.length) || undefined : undefined;
}

// ─── Controller ──────────────────────────────────────────────────────────────

export class PdfAiAnalysisController {
  /**
   * POST /pdf/:jobId/ai-analysis
   * Trigger AI analysis for all issues in a completed audit job.
   * Processing runs asynchronously; returns 202 immediately.
   */
  async triggerAnalysis(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const { tenantId } = req.user;

      const parsed = triggerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid request body: ' + parsed.error.message);
      }

      const overrides = parsed.data.overrides as Partial<AiRemediationConfig> | undefined;

      // Count eligible issues in the job output
      const output = (job.output ?? {}) as Record<string, unknown>;
      const auditReport = output.auditReport as Record<string, unknown> | undefined;
      const issues = (auditReport?.issues as unknown[]) ?? [];

      // AI analysis holds the remediation-cycle lock for its full run
      // (can be minutes for documents with many issues) so it can never
      // interleave with an in-flight apply-fixes/re-audit cycle on the
      // same job — that interleaving is what produced non-monotonic
      // "Applied" counts and stale summaries in practice.
      const lock = await remediationCycleLockService.acquireLock(job.id, req.user.id, 'analyze_job');
      if (!lock.acquired) {
        throw AppError.conflict(
          'Another remediation cycle is already in progress for this job. Wait for it to finish before re-running AI analysis.',
          'REMEDIATION_CYCLE_IN_PROGRESS',
          { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source }
        );
      }
      const cycleNumber = lock.cycleNumber!;
      const cycleStartedAt = new Date();
      const heartbeat = remediationCycleLockService.startHeartbeat(job.id, cycleNumber);

      // Fire-and-forget — client polls GET endpoint for results
      aiAnalysisService
        .analyzeJob(job.id, tenantId, overrides)
        .then(async ({ analyzed, skipped, reviewItemsJson }) => {
          logger.info(`[AI Analysis] Job ${job.id} complete: ${analyzed} analyzed, ${skipped} skipped`);
          await remediationCycleHistoryService.logEvent({
            jobId: job.id,
            cycleNumber,
            action: 'ai_analysis',
            source: 'analyze_job',
            status: 'completed',
            appliedCount: analyzed,
            failedCount: skipped,
            reviewItemsJson,
            triggeredBy: req.user!.id,
            startedAt: cycleStartedAt,
          });
        })
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(`[AI Analysis] Job ${job.id} failed: ${message}`);
          await remediationCycleHistoryService.logEvent({
            jobId: job.id,
            cycleNumber,
            action: 'ai_analysis',
            source: 'analyze_job',
            status: 'failed',
            errorMessage: message,
            triggeredBy: req.user!.id,
            startedAt: cycleStartedAt,
          });
        })
        .finally(() => {
          remediationCycleLockService.stopHeartbeat(heartbeat);
          void remediationCycleLockService.releaseLock(job.id, cycleNumber);
        });

      res.status(202).json({
        success: true,
        data: {
          status: 'processing',
          total: issues.length,
          message: 'AI analysis started. Poll GET /pdf/:jobId/ai-analysis for results.',
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/ai-analysis
   * Retrieve all AI suggestions for a job.
   */
  async getAnalysis(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const jobId = req.job!.id;

      const rawSuggestions = await prisma.aiAnalysis.findMany({
        where: { jobId },
        orderBy: { createdAt: 'asc' },
      });

      // "Mark reviewed": canReview uses the exact same guard as the POST
      // .../review endpoint (every row here already exists, so the no-row/
      // code-level fallback branch never applies); reviewedByName is
      // resolved in one batch rather than per row.
      const reviewerNames = await resolveReviewerNames(rawSuggestions.map((s) => s.reviewedBy));
      const suggestions = rawSuggestions.map((s) => ({
        ...s,
        // Every row here already exists, so canReviewIssue's no-row/
        // code-level fallback branch never runs -- the second argument is
        // unused whenever the first is truthy, so there's no real issue
        // code to pass here.
        canReview: canReviewIssue(s, ''),
        reviewedByName: s.reviewedBy ? (reviewerNames.get(s.reviewedBy) ?? null) : null,
        // Why an AI alt draft scored as it did (confidenceSignals.reason),
        // e.g. "not grounded in nearby text"; null when nothing pulled it down.
        confidenceReason: confidenceReasonOf(s.confidenceSignals),
      }));

      const analyzed = suggestions.length;
      const output = (req.job!.output ?? {}) as Record<string, unknown>;
      const stats = (output.aiAnalysisStats as Record<string, unknown> | undefined) ?? null;
      // 'pending'    → AI hasn't started yet (no stats written, lock not held for this job)
      // 'processing' → currently running (remediation-cycle lock held with source 'analyze_job')
      // 'complete'   → aiAnalysisStats written to job.output (source of truth)
      const lockStatus = await remediationCycleLockService.getLockStatus(jobId);
      const status =
        lockStatus.inProgress && lockStatus.source === 'analyze_job'
          ? 'processing'
          : stats
            ? 'complete'
            : 'pending';

      // Whether a remediated file exists in storage -- NOT derived from
      // `suggestions.some(s => s.status === 'applied')`. AiAnalysis rows
      // for a resolved issue are intentionally pruned once a later round's
      // re-audit confirms it's gone (ai-analysis.service.ts's own
      // analyzeJob), so that signal disappears the moment a fix is
      // confirmed working -- exactly the case a "download the fixed PDF"
      // affordance most needs to still be available. The remediated file's
      // own presence in storage survives every round's pruning.
      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';
      const hasRemediatedFile = await fileStorageService.remediatedFileExists(jobId, fileName);

      // QC brief Theme B3 (internal 2026-11-23 QC brief):
      // a requiresManualReview row whose status is already 'applied' (its
      // short-alt baseline auto-applied) but no human has completed review
      // yet -- status alone can't identify "unresolved" here, see
      // AiAnalysis.manualReviewCompletedAt's own doc comment.
      const unresolvedManualReview = suggestions.filter((s) => s.requiresManualReview && !s.manualReviewCompletedAt);

      res.json({
        success: true,
        data: {
          suggestions,
          analyzed,
          status,
          stats,
          hasRemediatedFile,
          // "Mark reviewed": issue codes that never get an AiAnalysis row at
          // all (outside AI dispatch coverage -- see
          // AI_DISPATCH_UNCOVERED_CODES's own doc comment). The frontend
          // checks membership for an audit issue with no entry in
          // `suggestions` to decide whether Mark Reviewed applies to it,
          // without reimplementing the classification itself. A fixed,
          // job-independent list, not computed per job.
          manualOnlyIssueCodes: [...AI_DISPATCH_UNCOVERED_CODES],
          guidanceAcknowledgment: (output.guidanceAcknowledgment as Record<string, unknown> | undefined) ?? null,
          unresolvedManualReviewFigures: {
            count: unresolvedManualReview.length,
            items: unresolvedManualReview.map((s) => ({
              issueId: s.issueId,
              suggestionType: s.suggestionType,
              issueFingerprint: s.issueFingerprint,
            })),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /pdf/:jobId/ai-analysis/:issueId
   * Update the status of a suggestion (approved | rejected).
   */
  async updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const jobId = req.job!.id;
      const { issueId } = req.params;

      const parsed = updateStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid request body: ' + parsed.error.message);
      }

      const existing = await prisma.aiAnalysis.findUnique({
        where: { jobId_issueId: { jobId, issueId } },
      });

      if (!existing) {
        throw AppError.notFound('AI analysis record not found');
      }

      await assertNotLocked(jobId);

      const updated = await prisma.aiAnalysis.update({
        where: { jobId_issueId: { jobId, issueId } },
        data: {
          status: parsed.data.status,
          approvedBy: parsed.data.status === 'approved' ? 'operator' : existing.approvedBy,
          ...(parsed.data.value !== undefined && { value: parsed.data.value }),
          // An explicit human dismiss/reject is one of only two things that
          // clear appliedButUnresolved (the other being a later audit no
          // longer detecting the finding at all) -- "Dismiss" in the UI maps
          // to this same 'rejected' status, there's no separate action.
          ...(parsed.data.status === 'rejected' && { appliedButUnresolved: false }),
          // QC brief Theme B3: rejecting a requiresManualReview row is one
          // of the three ways a human completes that review (accepts the
          // gap) -- the other two ("Approve & apply long description",
          // "Keep short alt") are their own dedicated actions.
          ...(parsed.data.status === 'rejected' && existing.requiresManualReview && { manualReviewCompletedAt: new Date() }),
          updatedAt: new Date(),
        },
      });

      // Rejecting a held alt-text draft leaves the PDF's alt as it is: the
      // figure's review is decided 'kept'.
      if (parsed.data.status === 'rejected' && existing.requiresManualReview) {
        await decideFigureReviewForRow(jobId, req.job!.output, existing, auditIssueForRow(req.job!.output, existing)?.element, 'kept', req.user.id);
      }

      res.json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/ai-analysis/guidance-acknowledgment
   * Records the operator's acknowledgment that guidance-only suggestions are
   * being left for manual/out-of-tool resolution, with a required note —
   * part of the guided-remediation checklist's step 4 gate.
   */
  async acknowledgeGuidance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;

      const parsed = acknowledgeGuidanceSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid request body: ' + parsed.error.message);
      }

      // Computed server-side rather than trusted from the client, so the
      // recorded count always reflects what's actually still pending.
      const remainingCount = await prisma.aiAnalysis.count({
        where: { jobId, applyMode: 'guidance-only', status: 'pending' },
      });

      const guidanceAcknowledgment = {
        note: parsed.data.note,
        remainingCount,
        acknowledgedAt: new Date().toISOString(),
        acknowledgedBy: req.user.id,
      };

      // Re-fetch immediately before writing rather than trusting req.job (a
      // snapshot from when authorizeJob ran) — a concurrent write elsewhere
      // (e.g. analyzeJob persisting aiAnalysisStats) could otherwise be
      // silently erased by this one replacing the whole output JSON blob
      // with a stale copy. Same pattern as the stats-save in
      // ai-analysis.service.ts's analyzeJob.
      const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
      const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;

      await prisma.job.update({
        where: { id: jobId },
        data: { output: { ...latestOutput, guidanceAcknowledgment } as Prisma.InputJsonObject },
      });

      res.json({ success: true, data: guidanceAcknowledgment });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/manual-remediation-time
   * Logs self-reported time spent on manual out-of-app remediation (e.g.
   * Acrobat Pro) for guidance-only items Ninja can't auto-fix — invisible to
   * the automatic RemediationSession timer, which only tracks time active on
   * Ninja's own pages. Accumulates across multiple calls (multiple sessions
   * are expected), independent of the guidance-acknowledgment flow so it
   * still works when an operator manually resolves every guidance item
   * rather than acknowledging-and-skipping the rest.
   */
  async logManualRemediationTime(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;

      const parsed = logManualRemediationTimeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid request body: ' + parsed.error.message);
      }
      const { minutes, note } = parsed.data;

      const entry = {
        minutes,
        note,
        loggedAt: new Date().toISOString(),
        loggedBy: req.user.id,
      };

      // Unlike the single-value output flags elsewhere in this controller
      // (guidance-acknowledgment, acrGenerated, pacReportGenerated), this
      // field is an appended log of discrete entries — a lost update here
      // doesn't just cause a harmless redundant recompute, it silently
      // deletes a real logged time entry with no way to recover it. That's
      // a materially worse failure mode for exactly the kind of thing this
      // feature exists to capture accurately, so a plain re-fetch-before-write
      // (which only narrows the race) isn't good enough here — this uses a
      // Serializable transaction with retry-on-conflict so a concurrent
      // append (double-submit, two tabs) can never overwrite the other.
      let totalMs = 0;
      let log: unknown[] = [];
      const MAX_ATTEMPTS = 3;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          ({ totalMs, log } = await prisma.$transaction(
            async (tx) => {
              const latestJob = await tx.job.findUnique({ where: { id: jobId } });
              const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
              const existingLog = Array.isArray(latestOutput.manualRemediationLog)
                ? (latestOutput.manualRemediationLog as Array<{ minutes: number }>)
                : [];
              const nextLog = [...existingLog, entry];
              // Derived from the log on every write rather than tracked
              // separately, so the total can never drift out of sync with
              // its entries.
              const nextTotalMs = Math.round(nextLog.reduce((sum, e) => sum + e.minutes, 0) * 60000);

              await tx.job.update({
                where: { id: jobId },
                data: {
                  output: {
                    ...latestOutput,
                    manualRemediationLog: nextLog,
                    manualRemediationMs: nextTotalMs,
                  } as Prisma.InputJsonObject,
                },
              });

              return { totalMs: nextTotalMs, log: nextLog };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
          ));
          break;
        } catch (err) {
          const isSerializationConflict =
            err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
          if (!isSerializationConflict || attempt === MAX_ATTEMPTS) throw err;
        }
      }

      // Atomic increment — race-free at the DB level, no read-modify-write
      // needed for this single numeric column (unlike the JSON output above).
      // Skipped entirely for jobs with no linked comparison trial.
      const trial = await prisma.comparisonTrial.findFirst({ where: { ninjaJobId: jobId }, select: { id: true } });
      if (trial) {
        await prisma.comparisonTrial.update({
          where: { id: trial.id },
          data: { ninjaManualTimeMs: { increment: Math.round(minutes * 60000) } },
        });
      }

      res.json({ success: true, data: { totalMinutes: totalMs / 60000, log } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/ai-analysis/:issueId/apply
   * Apply a single approved AI suggestion to the PDF.
   */
  async applySuggestion(req: Request, res: Response, next: NextFunction): Promise<void> {
    let lockAcquired = false;
    let cycleNumberForFinally: number | undefined;
    const jobIdForFinally = req.job?.id;
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const { issueId } = req.params;
      const jobId = job.id;

      // Single-issue apply acquires the lock too (briefly -- released at the
      // end of this request, no heartbeat needed since it's fast), rather
      // than just checking status: a check-then-write here has the same
      // TOCTOU gap the lock exists to close -- two single applies, or a
      // single apply racing a bulk cycle's acquisition, could both pass a
      // read-only check and then modify/save the same PDF concurrently.
      // Acquiring still lets operators fire many single applies back-to-back
      // (each acquires and releases in turn) without blocking on a
      // multi-minute AI-analysis hold, since only one is ever actually
      // in flight at a time.
      const lock = await remediationCycleLockService.acquireLock(jobId, req.user.id, 'apply_single');
      if (!lock.acquired) {
        throw AppError.conflict(
          'A remediation cycle is currently in progress for this job. Wait for it to finish before applying more fixes.',
          'REMEDIATION_CYCLE_IN_PROGRESS',
          { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source }
        );
      }
      lockAcquired = true;
      cycleNumberForFinally = lock.cycleNumber!;

      const analysis = await prisma.aiAnalysis.findUnique({
        where: { jobId_issueId: { jobId, issueId } },
      });

      if (!analysis) throw AppError.notFound('AI analysis record not found');
      // A reviewed draft: stored guidance-only so Auto Mode and bulk apply
      // never write it unreviewed, but an operator who has reviewed (and
      // possibly edited) it applies it here by confirming the review.
      const reviewedDraftApply =
        REVIEWED_APPLY_SUGGESTION_TYPES.has(analysis.suggestionType) &&
        analysis.requiresManualReview === true &&
        (req.body as { manualReviewCompleted?: boolean }).manualReviewCompleted === true;
      if (analysis.applyMode === 'guidance-only' && !reviewedDraftApply) {
        throw AppError.badRequest('This suggestion is guidance-only and cannot be applied to the PDF');
      }

      // Load PDF (remediated version if available, else original)
      const output = (job.output ?? {}) as Record<string, unknown>;
      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';

      let pdfBuffer = await fileStorageService.getRemediatedFile(jobId, fileName).catch(() => null);
      if (!pdfBuffer) {
        pdfBuffer = await fileStorageService.getFile(jobId, fileName);
      }
      if (!pdfBuffer) throw AppError.notFound('PDF file not found in storage');

      const doc = await pdfModifierService.loadPDF(pdfBuffer);

      // Apply modification based on suggestionType
      let modification;
      // QC D-24: a table rebuild's typed decline kind and, on success, the
      // cell text it left outside the table for manual review.
      let tableDeclineKind: DeclineKind | undefined;
      let tableManualReview: TableManualReview | undefined;
      // QC Theme E, item 7: set when ensureFigureForImages skipped this image
      // because it is already inside tagged content -- a no-op, answered
      // below: the row goes terminal not-applicable, with no PDF save and no failure.
      let alreadyTagged = false;
      const ALREADY_TAGGED_NOOP: { success: boolean; skipped: true; description: string; error?: string } = { success: true, skipped: true, description: ALREADY_TAGGED_REASON };
      const { suggestionType } = analysis;
      // Allow caller to override the stored value (e.g. user-edited alt text)
      const value = (req.body as { value?: string }).value ?? analysis.value;

      // Resolve the element ID / original issue from the audit report
      const auditReport = (output.auditReport ?? {}) as Record<string, unknown>;
      const auditIssues = (auditReport.issues ?? []) as AuditIssue[];
      // issueId is a per-audit counter: after a re-audit the same id can name
      // a different finding than the one this suggestion was made for, and
      // writing it there would fix the wrong element (alt text on the wrong
      // Figure). Same rule as applyApprovedSuggestions' resolveIssue: the
      // finding at this id is used only when its fingerprint matches the
      // row's; otherwise the finding with the row's fingerprint; if the id
      // now names a different finding and none matches, nothing is written.
      const storedFingerprint = analysis.issueFingerprint ?? null;
      const byId = auditIssues.find((i) => i.id === issueId);
      let originalIssue: AuditIssue;
      if (byId && (!storedFingerprint || buildIssueFingerprint(byId) === storedFingerprint)) {
        originalIssue = byId;
      } else {
        const byFingerprint = storedFingerprint ? auditIssues.find((i) => buildIssueFingerprint(i) === storedFingerprint) : undefined;
        if (byFingerprint) {
          originalIssue = byFingerprint;
        } else if (byId) {
          throw AppError.conflict(
            'This suggestion was made for a different finding than the one now at this issue id (the document was ' +
            're-audited since). Run the analysis again before applying it.',
            'SUGGESTION_FINDING_CHANGED'
          );
        } else {
          originalIssue = { id: issueId } as AuditIssue;
        }
      }
      const elementId = originalIssue.element ?? issueId;
      logger.info(`[ApplySuggestion] issueId=${issueId} element=${elementId} type=${suggestionType}`);

      // Structure-writer operations — algorithmic, no value required
      if (suggestionType === 'heading-fix') {
        const results = pdfStructureWriterService.fixHeadingHierarchy(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'list-fix') {
        const results = pdfStructureWriterService.rewrapListItems(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-header-fix') {
        const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-header-fix-column') {
        const results = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-header-scope-fix') {
        const results = pdfStructureWriterService.fixTableHeaderScope(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-struct-header-fix') {
        const r = applyTableStructHeaders(doc, elementId);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-struct-grid-fix') {
        const r = pdfStructureWriterService.applyTableGrid(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-struct-trailing-note-move') {
        const r = applyTrailingSourceNoteMove(doc, elementId);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-artifact-fix') {
        const results = pdfStructureWriterService.markTableAsArtifact(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-from-layout-fix') {
        // Same documented residual limitation as table-artifact-fix above:
        // this endpoint only ever knows about ONE suggestion per request,
        // so there's no same-page batch to collect here the way
        // aiAnalysisService.applyApprovedSuggestions's bulk path does.
        // buildTableFromLayout additionally needs the issue's real
        // TableInfo (cells/sourceItems/anchor), not just the AuditIssue --
        // re-derived fresh here via the same pdfComprehensiveParserService
        // parse the analysis-time dispatch and the bulk apply path both
        // use, matched by table.id === element.
        let parsedForTable: Awaited<ReturnType<typeof pdfComprehensiveParserService.parseBuffer>> | null = null;
        try {
          parsedForTable = await pdfComprehensiveParserService.parseBuffer(pdfBuffer, fileName);
          let table: TableInfo | undefined;
          for (const p of parsedForTable.pages) {
            table = p.tables.find(t => t.id === elementId);
            if (table) break;
          }
          if (!table) {
            modification = { success: false, error: `No TableInfo found for element "${elementId}"` };
          } else {
            const results = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: originalIssue, table }]);
            const r = results[0];
            modification = { success: r.success, description: r.after, error: r.error };
            tableDeclineKind = r.declineKind;
            tableManualReview = r.manualReview;
          }
        } finally {
          if (parsedForTable?.parsedPdf) {
            await pdfParserService.close(parsedForTable.parsedPdf).catch(() => {});
          }
        }
      } else if (suggestionType === 'bookmark-generate') {
        // Needs real pdfjs-decoded heading text (see resolveRealHeadingInfo's
        // own doc comment) -- pdf-lib's own `doc` has no pdfjs access, so a
        // fresh, isolated parse is done here, same on-demand pattern as
        // table-from-layout-fix above.
        let parsedForBookmarks: ParsedPDF | null = null;
        // QC Theme C3: a publisher's own outline is never replaced (same
        // decline as the bulk apply path; ends not-applicable below).
        if (pdfStructureWriterService.isPublisherOutline(doc, (await getHeadingPlan(jobId, fileName))?.sourceHasOutline)) {
          modification = { success: false, error: PUBLISHER_OUTLINE_KEPT_REASON };
        } else {
          try {
            parsedForBookmarks = await pdfParserService.parseBuffer(pdfBuffer, fileName);
            const result = await pdfStructureWriterService.generateBookmarksFromHeadings(doc, parsedForBookmarks);
            modification = {
              success: result.generated > 0,
              description: `Generated ${result.generated} bookmark(s) from heading structure`,
              error: result.generated === 0 ? 'No headings found to generate bookmarks from' : undefined,
            };
          } finally {
            if (parsedForBookmarks) {
              await pdfParserService.close(parsedForBookmarks).catch(() => {});
            }
          }
        }
      } else if (suggestionType === 'bookmark-title-regenerate') {
        // Same on-demand parse need as bookmark-generate above: this runs
        // document-wide regardless of which specific BOOKMARK-GENERIC-TEXT
        // issue triggered it, bailing per-bookmark on its own rather than
        // guessing -- see regenerateGenericBookmarkTitles's own doc comment.
        let parsedForBookmarkTitles: ParsedPDF | null = null;
        try {
          parsedForBookmarkTitles = await pdfParserService.parseBuffer(pdfBuffer, fileName);
          const result = await pdfStructureWriterService.regenerateGenericBookmarkTitles(doc, parsedForBookmarkTitles);
          modification = {
            success: result.updated > 0,
            description: `Regenerated ${result.updated} bookmark title(s) from real heading text`,
            error: result.updated === 0 ? 'No unambiguous tagged-heading match found for any generic bookmark' : undefined,
          };
        } finally {
          if (parsedForBookmarkTitles) {
            await pdfParserService.close(parsedForBookmarkTitles).catch(() => {});
          }
        }
      } else if (suggestionType === 'heading-multiple-h1-fix') {
        const result = pdfStructureWriterService.fixMultipleH1(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'heading-promote-fix') {
        // value carries the AI-inferred level as a string (e.g. "2") -- see
        // analyzeHeadingStyleMismatch's own doc comment for why level
        // inference lives there rather than being re-derived here.
        const level = parseInt(value ?? '', 10);
        const result = pdfStructureWriterService.fixHeadingPromoteFix(doc, originalIssue, level);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'tab-order-fix') {
        const result = pdfStructureWriterService.fixTabOrder(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'mcid-page-mismatch-fix') {
        const result = pdfStructureWriterService.fixMcidPageMismatch(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'reading-order-float-fix') {
        const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'structure-parent-mismatch-fix') {
        const result = pdfStructureWriterService.fixStructureElementWrongParent(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'table-in-paragraph-fix') {
        const result = pdfStructureWriterService.fixTableInParagraph(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'heading-in-paragraph-fix') {
        const result = pdfStructureWriterService.fixHeadingInParagraph(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'span-illegal-nesting-fix') {
        const result = pdfStructureWriterService.fixSpanIllegalNesting(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'path-only-figure-artifact-fix') {
        // The round's sweep, limited to this one Figure (applyApprovedSuggestions runs it for the whole document).
        const result = pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc, { elementId })[0];
        modification = result
          ? { success: result.success, description: result.after, error: result.error }
          : { success: false, error: 'This Figure no longer reads as a decorative path-only Figure (it may have changed since analysis, or already been retagged)' };
      } else if (suggestionType === 'duplicate-figure-tiles-fix') {
        const result = await pdfStructureWriterService.fixDuplicateFigureTiles(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'hyphenated-line-break-fix') {
        const result = pdfStructureWriterService.fixHyphenatedLineBreak(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'rolemap-target-fix') {
        const result = pdfStructureWriterService.fixDegenerateRoleMapEntry(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'index-structure-fix') {
        const result = pdfStructureWriterService.fixIndexStructure(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'toc-structure-fix') {
        const result = pdfStructureWriterService.fixTocStructure(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'header-footer-varying-artifact-fix' || suggestionType === 'header-footer-fixed-artifact-fix') {
        const result = await pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'footnote-structure-fix') {
        const result = pdfStructureWriterService.fixFootnoteStructure(doc, originalIssue);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'untagged-content-fix') {
        const results = pdfStructureWriterService.fixUntaggedContent(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'figure-caption-reattach-fix') {
        const results = pdfStructureWriterService.reattachFigureCaption(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'inline-figure-reattach-fix') {
        const results = pdfStructureWriterService.reattachInlineFigure(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-cell-reattach-fix') {
        const results = pdfStructureWriterService.reattachTableCell(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'table-row-reattach-fix') {
        const results = pdfStructureWriterService.reattachTableRow(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'tagged-content-artifact-split-fix') {
        const results = pdfStructureWriterService.fixTaggedContentInsideArtifact(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'artifact-unwrap-fix') {
        const r = pdfStructureWriterService.fixArtifactSwallowsContent(doc, originalIssue, value);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'artifact-unwrap-complex-fix') {
        const r = pdfStructureWriterService.fixArtifactSwallowsContentComplex(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'artifact-complex-figure-fix') {
        const r = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, originalIssue, value);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'hidden-drawing-figure-fix') {
        const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, originalIssue, value);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'artifact-actualtext-fix') {
        const r = pdfStructureWriterService.fixArtifactActualTextSibling(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'actualtext-missing-mcid-fix') {
        const r = pdfStructureWriterService.fixActualTextMissingMcid(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'link-missing-annotation-fix' || suggestionType === 'link-annot-placement-fix') {
        // Applied only while the tenant's switch for this type is still on.
        const off = await aiAnalysisService.linkAutoSwitchOffReasonNow(job.tenantId, suggestionType);
        const r = off
          ? { success: false, after: 'unknown', error: off }
          : suggestionType === 'link-missing-annotation-fix'
            ? pdfStructureWriterService.fixLinkMissingAnnotation(doc, originalIssue)
            : pdfStructureWriterService.fixLinkAnnotPlacement(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'cross-reference-link-fix') {
        // Needs real pdfjs-decoded heading text to resolve a "chapter"/
        // "section" reference's destination -- same on-demand parse pattern
        // as bookmark-generate/table-from-layout-fix above.
        let parsedForCrossReference: ParsedPDF | null = null;
        try {
          parsedForCrossReference = await pdfParserService.parseBuffer(pdfBuffer, fileName);
          const r = await pdfStructureWriterService.fixCrossReferenceLink(doc, originalIssue, parsedForCrossReference);
          modification = { success: r.success, description: r.after, error: r.error };
        } finally {
          if (parsedForCrossReference) {
            await pdfParserService.close(parsedForCrossReference).catch(() => {});
          }
        }
      } else if (suggestionType === 'toc-link-fix') {
        const r = pdfStructureWriterService.fixTocEntryLink(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'citation-link-fix') {
        const r = pdfStructureWriterService.fixCitationLink(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'placedpdf-retag-fix') {
        const r = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, originalIssue);
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'invisible-text-artifact-fix') {
        const results = await pdfStructureWriterService.fixInvisibleTextArtifact(doc, [originalIssue]);
        const r = results[0];
        modification = { success: r.success, description: r.after, error: r.error };
      } else if (suggestionType === 'pdfua-identifier') {
        modification = await pdfModifierService.writePdfUaIdentifier(doc);
      } else if (suggestionType === 'pdfx-claim-strip-fix') {
        const r = stripPdfXClaims(doc);
        modification = { success: r.success, description: r.removed.length ? `Removed ${r.removed.join(', ')}` : 'No PDF/X claim present', error: r.error };
      } else if (suggestionType === 'list-nested-l-fix') {
        const r = repairNestedListsInItems(doc);
        modification = { success: r.success, description: r.description, error: r.error };
      } else if (suggestionType === 'document-title-fix') {
        modification = value
          ? await pdfModifierService.setDocumentTitle(doc, value)
          : { success: false, description: 'No title to set', error: 'document-title-fix has no value' };
      } else if (suggestionType === 'document-title-label-fix') {
        modification = value
          ? await pdfModifierService.setDocumentTitle(doc, value)
          : { success: false, description: 'No title to set', error: 'document-title-label-fix has no value' };
      } else if (suggestionType === 'display-doc-title-fix') {
        modification = await pdfModifierService.setDisplayDocTitle(doc, true);
      } else if (suggestionType === 'font-tounicode-synthesis-fix') {
        const r = fontToUnicodeService.synthesizeToUnicode(doc);
        modification = {
          success: true,
          description: r.fontsProcessed > 0
            ? `Synthesized /ToUnicode for ${r.fontsProcessed} font(s) (${r.codesMapped} code(s) mapped, ${r.puaFallback} Private-Use-Area fallback)`
            : 'No fonts needed a synthesized /ToUnicode',
        };
      } else if (suggestionType === 'font-tounicode-extend-fix') {
        // See FONT_TOUNICODE_EXTEND_NO_OP_MARKER's own comment
        // (ai-analysis.service.ts) -- a zero-extended result must NOT
        // report success, same as applyApprovedSuggestions' bulk path.
        const r = fontToUnicodeService.extendPartialToUnicode(doc);
        modification = r.fontsExtended > 0
          ? { success: true, description: `Extended ${r.fontsExtended} partial /ToUnicode CMap(s) (${r.codesAdded} code(s) added)` }
          : { success: false, error: `Not applicable: ${FONT_TOUNICODE_EXTEND_NO_OP_MARKER} (composite font, unmappable symbol/math encoding, unparseable CMap, or no safe insertion point)` };
      } else if (suggestionType === 'color-contrast-fix') {
        // Resolved from ALL sibling contrast issues on the audit report, not
        // just this one -- CodeRabbit finding on PR #563, confirmed real:
        // the ordinal-pairing mechanism (locateTextRunsForPage) can only
        // reconstruct a same-page cluster's correct structural count when it
        // sees every issue that maps to it, not a single issue in isolation.
        // Omitting this (as before) silently fell back to the plain
        // single-target locator, which can never resolve a suggestion the
        // ordinal-pairing mechanism was the one that made eligible.
        const contrastIssues = auditIssues.filter(i => CONTRAST_CODES.has(i.code));
        const preResolvedContrastMatches = contrastIssues.length > 0 ? await resolveColorContrastTargets(doc, contrastIssues) : undefined;
        const result = await pdfContrastWriterService.fixColorContrast(doc, originalIssue, preResolvedContrastMatches);
        modification = { success: result.success, description: result.after, error: result.error };
      } else if (suggestionType === 'alt-text-decorative') {
        // Same prerequisite as the value-based alt-text branch below -- see
        // that branch's own comment.
        alreadyTagged = (await aiAnalysisService.ensureFigureForImages(doc, pdfBuffer, fileName, [elementId])).has(elementId);
        // Try the real PDF/UA-correct retag first (Artifact, not a Figure
        // with an empty /Alt -- PAC treats empty the same as missing) --
        // only ever succeeds for buildFigureFromImage's own created shape
        // (a single bare-MCID /K), declining cleanly for anything else.
        // Every one of its own failure returns happens BEFORE any
        // mutation, so falling through to the old empty-/Alt behavior on
        // ANY failure (not just the shape decline) is safe -- see its own
        // doc comment.
        const retag = alreadyTagged ? null : pdfStructureWriterService.retagDecorativeFigureAsArtifact(doc, issueId, elementId);
        if (!retag) {
          modification = ALREADY_TAGGED_NOOP;
        } else if (retag.success) {
          modification = { success: true, description: retag.after };
        } else if (isDecorativeFigureHasText(retag.error) || isDecorativeFigurePlacedPdfOrigin(retag.error)) {
          // The Figure has text of its own, or came from a /PlacedPDF span
          // with no image XObject a decorative verdict could have actually
          // judged: either way an empty /Alt would hide it just as an
          // Artifact would -- leave it for real alt text.
          modification = { success: false, error: retag.error };
        } else {
          // Hardcoded '' rather than the stored value — '' is falsy and
          // would otherwise trip the "no value to apply" guard below for
          // no reason.
          modification = await pdfModifierService.setAltText(doc, elementId, '');
        }
      } else {
        // Value-based operations
        if (!value) throw AppError.badRequest('This suggestion has no value to apply');

        if (suggestionType === 'alt-text' || suggestionType === 'alt-text-improvement') {
          // A genuinely-untagged image has no /Figure for setAltText to
          // target yet -- build one first (batched per page internally,
          // though this single-suggestion endpoint only ever has one image
          // to build for; see ensureFigureForImages's own doc comment for
          // why this is shared with applyApprovedSuggestions's own bulk
          // path rather than duplicated).
          alreadyTagged = (await aiAnalysisService.ensureFigureForImages(doc, pdfBuffer, fileName, [elementId])).has(elementId);
          // alt-text-improvement only: an operator explicitly clicking
          // "Apply" on this one suggestion has already reviewed it (unlike
          // the Auto Mode batch path, which only ever reaches apply-to-pdf
          // for this type when the existing alt was itself generic/empty --
          // see analyzeAltTextImprovement's own doc comment) -- their
          // explicit action is the review setAltText's own guard exists to
          // require, so it's passed here, never for plain 'alt-text' (which
          // should have no existing alt at all; the guard is the real
          // backstop either way).
          modification = alreadyTagged
            ? ALREADY_TAGGED_NOOP
            : await pdfModifierService.setAltText(doc, elementId, value, {
                allowReplaceExisting: suggestionType === 'alt-text-improvement',
              });
        } else if (suggestionType === 'alt-text-glyph' || suggestionType === 'alt-text-formula-transcript' || suggestionType === 'alt-text-grounded-text-only' || suggestionType === 'alt-text-grounded-text-only-literal' || suggestionType === 'alt-text-strip-prefix') {
          // Unlike alt-text/alt-text-improvement, each of these is only ever
          // made for a Figure already in the structure tree (glyph/formula/text-grounded:
          // pdf-figure-structtree.validator.ts's own struct-tree walk
          // already found it; strip-prefix: it's rewriting EXISTING alt
          // text) -- the element is guaranteed to exist already, so skip
          // ensureFigureForImages's own (otherwise pointless) full
          // document re-parse + image-extraction pass entirely.
          // strip-prefix: allowed to overwrite -- it surgically trims the
          // SAME existing text, never a wholesale replacement with
          // different content.
          modification = await pdfModifierService.setAltText(doc, elementId, value, {
            allowReplaceExisting: suggestionType === 'alt-text-strip-prefix',
          });
        } else if (suggestionType === 'table-summary') {
          modification = await pdfModifierService.setTableSummary(doc, elementId, value);
        } else if (suggestionType === 'table-struct-summary-fix') {
          const r = applyTableStructSummary(doc, elementId, value);
          modification = { success: r.success, description: r.after, error: r.error };
        } else if (suggestionType === 'formula-actualtext') {
          // A table region redirected to a formula suggestion is tagged
          // /Table, not /Formula — see TABLE_LIKELY_FORMULA_CODE's doc comment.
          const elementTypes = originalIssue.code === TABLE_LIKELY_FORMULA_CODE
            ? new Set(['Table', 'table'])
            : undefined;
          modification = await pdfModifierService.setActualText(doc, elementId, value, elementTypes);
        } else if (suggestionType === 'language') {
          modification = await pdfModifierService.addLanguage(doc, value);
        } else if (suggestionType === 'link-text') {
          modification = await pdfModifierService.setLinkAltText(doc, originalIssue, value);
        } else if (suggestionType === 'form-field-label') {
          modification = await pdfModifierService.setFormFieldTooltip(doc, originalIssue, value);
        } else if (suggestionType === 'bookmark-title') {
          modification = await pdfModifierService.renameBookmark(doc, originalIssue, value);
        } else {
          throw AppError.badRequest(`suggestionType "${suggestionType}" cannot be applied to PDF`);
        }
      }

      if (alreadyTagged) {
        // Nothing to apply: terminal not-applicable with the reason, same as
        // applyApprovedSuggestions' bulk path. No PDF save, no failure.
        logger.info(`[ApplySuggestion] ${suggestionType} for ${issueId} not applicable: image already inside tagged content`);
        const notApplicable = await prisma.aiAnalysis.update({
          where: { jobId_issueId: { jobId, issueId } },
          data: { status: NOT_APPLICABLE_STATUS, lastErrorReason: ALREADY_TAGGED_REASON, updatedAt: new Date() },
        });
        res.json({ success: true, data: { ...notApplicable, modification } });
        return;
      }

      if (!modification.success && (isDeclinedExistingOverwrite(modification.error) || isFontToUnicodeExtendNoOp(modification.error) || isLinkFixDeclined(modification.error) || isNoDataCellsDecline(modification.error) || isNestedMcidDecline(modification.error, tableDeclineKind) || isContrastDetectionFalsePositive(modification.error) || isContrastFixRevertedForReview(modification.error))) {
        // setAltText/setLinkAltText correctly declined (a real, non-generic
        // existing alt/link-description was found and the guard refused to
        // silently replace it), OR font-tounicode-extend-fix genuinely had no
        // font it could safely extend, OR a table header fix declined
        // because it would leave the table with no data cells (manual), OR a
        // table rebuild declined because it would nest marked content (QC
        // D-24, manual), OR flagged contrast text already meets the ratio
        // against its solid fill by Ninja's colours (held for a visual check
        // on the manual review list, contrastHeldForReviewData). Terminal
        // not-applicable with the reason, same shape as the alreadyTagged
        // branch above (and
        // applyApprovedSuggestions' own bulk path) -- not a failure: no
        // failedAttempts bump, no retry-cap pressure, and the operator sees
        // why nothing changed.
        logger.info(`[ApplySuggestion] ${suggestionType} for ${issueId} not applicable: ${modification.error}`);
        const notApplicable = await prisma.aiAnalysis.update({
          where: { jobId_issueId: { jobId, issueId } },
          data: {
            status: NOT_APPLICABLE_STATUS, lastErrorReason: modification.error, updatedAt: new Date(),
            ...(isLinkAutoSwitchOffDecline(modification.error) && { issueFingerprint: null }),
            // Not closed: held on the manual review list for a visual check.
            ...((isContrastDetectionFalsePositive(modification.error) || isContrastFixRevertedForReview(modification.error)) &&
              contrastHeldForReviewData(modification.error)),
          },
        });
        res.json({ success: true, data: { ...notApplicable, modification } });
        return;
      }

      if (!modification.success) {
        logger.warn(`[ApplySuggestion] modification failed: ${modification.error}`);
        // Keeps failedAttempts/lastErrorReason current for a manual Retry on
        // an already-terminal suggestion too -- without this, retrying a
        // 'failed' row left its lastErrorReason showing the ORIGINAL
        // failure's text even after a fresh attempt failed for a different
        // reason. Same helper applyApprovedSuggestions' own bulk path uses.
        await aiAnalysisService.recordApplyFailure(
          jobId,
          issueId,
          analysis.failedAttempts,
          modification.error ?? 'Failed to apply modification',
          analysis.lastErrorReason
        );
        throw AppError.unprocessable(modification.error ?? 'Failed to apply modification');
      }

      // Save modified PDF and record path so download endpoint can find it
      const modifiedBuffer = await pdfModifierService.savePDF(doc);
      const savedPath = await fileStorageService.saveRemediatedFile(jobId, fileName, modifiedBuffer);
      // Re-fetch immediately before writing rather than reusing the
      // top-of-request job.output snapshot, matching the idiom already used
      // by acknowledgeGuidance in this file — narrows the window for this
      // write to clobber anything else that touched job.output meanwhile.
      const latestJobForWrite = await prisma.job.findUnique({ where: { id: jobId } });
      const currentOutput = (latestJobForWrite?.output ?? {}) as Record<string, unknown>;
      await prisma.job.update({
        where: { id: jobId },
        data: { output: { ...currentOutput, remediatedFileUrl: savedPath } as Prisma.InputJsonObject },
      });

      // QC brief Theme B3 (internal 2026-11-23 QC brief):
      // "Approve & apply long description" is this SAME endpoint, called
      // with { value: <the edited long description>, manualReviewCompleted:
      // true } -- reuses this whole apply flow (load/modify/save PDF,
      // remediatedFileUrl, status/appliedAt) rather than a parallel one.
      // Only takes effect on a row that actually has requiresManualReview
      // set, so an ordinary apply's own request body can't accidentally
      // mark an unrelated row's review "completed".
      const manualReviewCompleted = (req.body as { manualReviewCompleted?: boolean }).manualReviewCompleted === true && analysis.requiresManualReview;

      // Update status to applied. appliedAt is set fresh on every apply
      // (resolveSuggestionStatus's own appliedButUnresolved check compares
      // against it); appliedButUnresolved itself is deliberately NOT reset
      // here -- a bare re-apply must not clear it, only the next audit's own
      // comparison or an explicit human reject does.
      const updatedAnalysis = await prisma.aiAnalysis.update({
        where: { jobId_issueId: { jobId, issueId } },
        data: {
          status: 'applied',
          appliedAt: new Date(),
          ...(manualReviewCompleted && { manualReviewCompletedAt: new Date() }),
          // QC D-24: a rebuilt table whose cell text was partly left outside
          // it is applied but still needs a person to move that text.
          ...(tableManualReview && {
            requiresManualReview: true, manualReviewCompletedAt: null, guidance: formatTableManualReview(tableManualReview),
          }),
          updatedAt: new Date(),
        },
      });

      // "Approve & apply" of a held draft decides the figure's review:
      // 'applied' when the stored draft was written as is, 'edited' when the
      // person changed it.
      if (manualReviewCompleted) {
        const bodyValue = (req.body as { value?: string }).value;
        const edited = bodyValue !== undefined && bodyValue.trim() !== (analysis.value ?? '').trim();
        await decideFigureReviewForRow(jobId, output, analysis, originalIssue.element, edited ? 'edited' : 'applied', req.user.id);
      }

      logger.info(`[AI Analysis] Applied ${suggestionType} for issue ${issueId} in job ${jobId}`);

      res.json({
        success: true,
        data: { ...updatedAnalysis, modification },
      });
    } catch (error) {
      next(error);
    } finally {
      if (lockAcquired && jobIdForFinally && cycleNumberForFinally !== undefined) {
        await remediationCycleLockService.releaseLock(jobIdForFinally, cycleNumberForFinally);
      }
    }
  }

  /**
   * POST /pdf/:jobId/ai-analysis/:issueId/keep-short-alt
   *
   * QC brief Theme B3 (internal 2026-11-23 QC brief):
   * the third of three ways a human completes review of a
   * requiresManualReview row whose short alt already auto-applied
   * (draftComplexImageBaseline) -- a deliberate "this baseline is good
   * enough, no better description needed" decision, distinct from reject
   * (which means "no good description exists, accept the gap") and from
   * "Approve & apply long description" (applySuggestion with
   * manualReviewCompleted: true, which also re-writes the PDF). DB-only:
   * the short alt is already correctly applied, nothing to re-apply.
   */
  async keepShortAlt(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const jobId = req.job!.id;
      const { issueId } = req.params;

      const existing = await prisma.aiAnalysis.findUnique({
        where: { jobId_issueId: { jobId, issueId } },
      });
      if (!existing) throw AppError.notFound('AI analysis record not found');
      if (!existing.requiresManualReview) {
        throw AppError.badRequest('This suggestion does not require manual review');
      }
      if (existing.manualReviewCompletedAt) {
        throw AppError.badRequest('This suggestion\'s manual review has already been completed');
      }
      // Keeping a short alt is an alt-text decision; it must not close a
      // table rebuild's review of text left outside the cells (QC D-24).
      if (isTableReviewHandoffType(existing.suggestionType)) {
        throw AppError.badRequest('This suggestion is a table rebuild review, not a short alt text; keep-short-alt does not apply');
      }

      const updated = await prisma.aiAnalysis.update({
        where: { jobId_issueId: { jobId, issueId } },
        data: { manualReviewCompletedAt: new Date(), updatedAt: new Date() },
      });

      // The short alt in the PDF stays: the figure's review is decided 'kept'.
      await decideFigureReviewForRow(jobId, req.job!.output, existing, auditIssueForRow(req.job!.output, existing)?.element, 'kept', req.user.id);

      res.json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/ai-analysis/:issueId/review
   *
   * "Mark reviewed" (design approved 2026-12-22): records a human review
   * decision for a guidance-only issue -- one Ninja has no automatic fix
   * for at all -- independent of whether it has an AI-generated suggestion
   * to apply, e.g. an operator who resolved it manually in Acrobat Pro, or
   * who reviewed it and is accepting it as-is. Same canReviewIssue guard as
   * the GET list response's own per-row `canReview` field. An issue with no
   * AiAnalysis row at all (outside AI dispatch coverage --
   * AI_DISPATCH_UNCOVERED_CODES) gets one created here purely to carry the
   * review decision.
   *
   * Deliberately excludes apply-to-pdf rows even when requiresManualReview
   * is set (canReviewIssue's own doc comment has the full reasoning): those
   * already have a purpose-built completion path -- keepShortAlt,
   * applySuggestion's manualReviewCompleted flag, or a reject -- this must
   * never become a second, ungated way to close them out.
   */
  async markReviewed(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;
      const { issueId } = req.params;

      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid request body: ' + parsed.error.message);
      }
      const { decision, reason } = parsed.data;

      const output = (job.output ?? {}) as Record<string, unknown>;
      const auditReport = (output.auditReport ?? {}) as Record<string, unknown>;
      const auditIssues = (auditReport.issues ?? []) as AuditIssue[];
      const originalIssue = auditIssues.find((i) => i.id === issueId);
      if (!originalIssue) throw AppError.notFound('Issue not found in this job\'s current audit report');

      // issueId is a per-audit sequential counter (buildIssueFingerprint's
      // own doc comment) -- a row sitting at this exact id can describe a
      // completely different finding than originalIssue after a re-audit
      // reshuffles ids. Only trust a row found at this id if its own
      // fingerprint matches; otherwise fall back to the job-wide
      // fingerprint lookup (the same two-step convention analyzeJob's own
      // upsert uses) to find this finding's real row, wherever its id
      // currently sits.
      const issueFingerprint = buildIssueFingerprint(originalIssue);
      const existingById = await prisma.aiAnalysis.findUnique({
        where: { jobId_issueId: { jobId, issueId } },
      });
      let existing = existingById && existingById.issueFingerprint === issueFingerprint ? existingById : null;
      if (!existing) {
        existing = await prisma.aiAnalysis.findFirst({
          where: { jobId, issueFingerprint },
          orderBy: { updatedAt: 'desc' },
        });
      }

      if (!canReviewIssue(existing, originalIssue.code)) {
        throw AppError.badRequest(
          existing
            ? 'This suggestion is not guidance-only, so it cannot be marked reviewed'
            : 'This issue has not been analyzed yet and is not one Ninja always leaves for manual review'
        );
      }

      await assertNotLocked(jobId);

      // Mark reviewed on a held alt-text item's pending issue is the
      // Figures panel's "keep": the figure's review is decided 'kept' (who,
      // when), so both audits stop raising it. Recorded first, so a failure
      // here leaves nothing half done; the other panels of a multi-panel
      // group are then decided too, best effort. Only an open review is
      // decided: the issue can come from an audit older than an edit that
      // already decided it 'applied' or 'edited', which must stand (and
      // which undoing this Mark reviewed then leaves closed).
      if (originalIssue.code === ALT_TEXT_REVIEW_PENDING_CODE && originalIssue.element) {
        await recordFigureReviewDecision(jobId, originalIssue.element, 'kept', req.user.id, { onlyIfOpen: true });
        const others = await otherGroupPanelsWithReview(jobId, output, originalIssue.element, isOpenReview);
        await recordFigureReviewDecisionsBestEffort(jobId, others, 'kept', req.user.id, { onlyIfOpen: true });
      }

      const reanalyzedConflict = () =>
        AppError.conflict('This issue was just reanalyzed; refresh and try again.');

      const now = new Date();
      let updated;
      if (existing) {
        if (existingById && existingById.id !== existing.id) {
          // existing was found only via the fingerprint fallback (sitting
          // under a stale id) while a DIFFERENT, unrelated row already
          // occupies the current request's id -- re-keying onto it would
          // collide with that row's own unique (jobId, issueId) constraint.
          throw reanalyzedConflict();
        }
        // updateMany + a fingerprint-conditional where (not a plain
        // update-by-id) so a concurrent analyzeJob pass reassigning this
        // exact row to a DIFFERENT finding between the read above and this
        // write is caught as a conflict instead of silently overwriting
        // that other finding's row with this review. issueId is re-keyed
        // onto the CURRENT request id too -- existing may have been found
        // only via the fallback, and leaving it at a stale id would make it
        // unaddressable by a later id-based lookup (unmarkReviewed, the GET
        // list, getHandoffNote) even though this write just confirmed it's
        // the same finding.
        let result;
        try {
          result = await prisma.aiAnalysis.updateMany({
            where: { id: existing.id, issueFingerprint },
            data: { issueId, reviewedAt: now, reviewedBy: req.user.id, reviewReason: reason, reviewDecision: decision, updatedAt: now },
          });
        } catch (err) {
          // The row's own id already changed hands to another finding in
          // the same narrow window (vanishingly rare) -- a clean conflict
          // reads better than a raw unique-constraint 500.
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw reanalyzedConflict();
          }
          throw err;
        }
        if (result.count === 0) throw reanalyzedConflict();
        updated = await prisma.aiAnalysis.findUnique({ where: { id: existing.id } });
      } else if (existingById) {
        // A row already occupies this exact (jobId, issueId) but for an
        // unrelated finding (reassigned to this id this same round) --
        // can't create a second row at the same composite key, and writing
        // onto the unrelated row would corrupt it. Vanishingly narrow (the
        // audit report would have to have been re-run between this
        // request's own read and this write); surfaced rather than risked.
        throw reanalyzedConflict();
      } else {
        try {
          updated = await prisma.aiAnalysis.create({
            data: {
              jobId,
              issueId,
              // No AI suggestion exists for this issue type at all (see
              // AI_DISPATCH_UNCOVERED_CODES) -- this row exists purely to
              // carry the review decision, never to be applied.
              suggestionType: 'manual-review-only',
              confidence: 0,
              rationale: 'No AI suggestion exists for this issue type; created to record a manual review decision.',
              model: 'none',
              applyMode: 'guidance-only',
              requiresManualReview: false,
              issueFingerprint,
              reviewedAt: now,
              reviewedBy: req.user.id,
              reviewReason: reason,
              reviewDecision: decision,
            },
          });
        } catch (err) {
          // Both existingById and the fingerprint lookup came back empty
          // above, but a concurrent analyzeJob pass (or a double-click of
          // this same request) can still create a row at this exact
          // (jobId, issueId) in the gap between that read and this create --
          // same narrow race as the updateMany branch's own P2002 catch
          // above, just on the insert side instead of the re-key side.
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw reanalyzedConflict();
          }
          throw err;
        }
      }

      // The review itself is already committed at this point -- a failure
      // resolving the display name must not report the whole operation as
      // failed when it actually succeeded.
      let reviewedByName: string | null = null;
      try {
        const reviewerNames = await resolveReviewerNames([req.user.id]);
        reviewedByName = reviewerNames.get(req.user.id) ?? null;
      } catch (err) {
        logger.warn(`[AiAnalysis] Failed to resolve reviewer display name (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      }
      res.json({ success: true, data: { ...updated, reviewedByName } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /pdf/:jobId/ai-analysis/:issueId/review
   * Clears a previously recorded "Mark reviewed" decision.
   */
  async unmarkReviewed(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;
      const { issueId } = req.params;

      // Same fingerprint-then-id lookup as markReviewed -- the reviewed row
      // may have been re-keyed onto a different id by a re-audit since it
      // was last written. Falls back to the plain id lookup when the issue
      // itself is no longer in the current audit report at all (nothing to
      // compute a fresh fingerprint from).
      const output = (job.output ?? {}) as Record<string, unknown>;
      const auditReport = (output.auditReport ?? {}) as Record<string, unknown>;
      const auditIssues = (auditReport.issues ?? []) as AuditIssue[];
      const originalIssue = auditIssues.find((i) => i.id === issueId);

      const existingById = await prisma.aiAnalysis.findUnique({
        where: { jobId_issueId: { jobId, issueId } },
      });
      let existing = existingById;
      if (originalIssue) {
        const issueFingerprint = buildIssueFingerprint(originalIssue);
        if (!existingById || existingById.issueFingerprint !== issueFingerprint) {
          existing = await prisma.aiAnalysis.findFirst({
            where: { jobId, issueFingerprint },
            orderBy: { updatedAt: 'desc' },
          });
        }
      }

      if (!existing) throw AppError.notFound('AI analysis record not found');
      if (!existing.reviewedAt) throw AppError.badRequest('This issue has not been marked reviewed');

      await assertNotLocked(jobId);

      // Undoing Mark reviewed on a held alt-text item's pending issue
      // reopens the figure's review (and a multi-panel group's other
      // panels'), so ALT-TEXT-REVIEW-PENDING comes back at the next audit.
      // Reopened first, as markReviewed records it first: a failure leaves
      // the row reviewed and the request can be retried.
      const pendingElement = reviewPendingElementOf(originalIssue, existing.issueFingerprint);
      if (pendingElement) {
        const others = await otherGroupPanelsWithReview(jobId, output, pendingElement, isKeptReview);
        await reopenFigureReview(jobId, pendingElement);
        for (const imageId of others) {
          try {
            await reopenFigureReview(jobId, imageId);
          } catch (err) {
            logger.warn(`[AI Analysis] job ${jobId}: could not reopen the review of group panel ${imageId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // updateMany + a fingerprint-conditional where (not a plain update-by-id)
      // for the same reason as markReviewed's own write: a concurrent
      // analyzeJob pass re-keying or deleting this exact row between the
      // read above and this write must read as a conflict, not a raw
      // Prisma "record not found" 500. Guards on existing.issueFingerprint
      // (the value already read above) rather than recomputing it, since
      // originalIssue may not exist in the current audit report at all.
      const result = await prisma.aiAnalysis.updateMany({
        where: { id: existing.id, issueFingerprint: existing.issueFingerprint },
        data: { reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null, updatedAt: new Date() },
      });
      if (result.count === 0) {
        throw AppError.conflict('This issue was just reanalyzed; refresh and try again.');
      }
      const updated = await prisma.aiAnalysis.findUnique({ where: { id: existing.id } });

      res.json({ success: true, data: { ...updated, reviewedByName: null } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /pdf/:jobId/ai-analysis/apply-all
   * Apply all approved apply-to-pdf suggestions in a single PDF pass.
   */
  async applyAll(req: Request, res: Response, next: NextFunction): Promise<void> {
    // lockAcquired guards the finally below: without it, a request that gets
    // rejected with 409 (never actually acquired the lock) would release the
    // OTHER, legitimate cycle's lock out from under it. cycleNumberForFinally
    // and heartbeatForFinally are set once the lock is acquired so the outer
    // finally can stop/release on every early-return/thrown-error path; the
    // success path below hands both off to the fire-and-forget re-audit chain.
    let lockAcquired = false;
    let lockHandedOff = false;
    let cycleNumberForFinally: number | undefined;
    let heartbeatForFinally: NodeJS.Timeout | undefined;
    const jobIdForFinally = req.job?.id;
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;

      // Acquire the remediation-cycle lock before doing anything else: this
      // is the entry point that produced the original bug (a false-timeout
      // "Network Error" retry starting a second apply+re-audit cycle while
      // the first was still finishing, with whichever write landed last
      // silently winning). Held through the fire-and-forget re-audit below,
      // not just this synchronous portion.
      const lock = await remediationCycleLockService.acquireLock(jobId, req.user.id, 'apply_all');
      if (!lock.acquired) {
        throw AppError.conflict(
          'Another remediation cycle is already in progress for this job. Wait for it to finish before applying fixes again.',
          'REMEDIATION_CYCLE_IN_PROGRESS',
          { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source }
        );
      }
      lockAcquired = true;
      const cycleNumber = lock.cycleNumber!;
      cycleNumberForFinally = cycleNumber;
      const cycleStartedAt = new Date();
      // Started immediately after acquisition, not right before the
      // fire-and-forget re-audit dispatch below -- the synchronous
      // per-issue apply loop that follows can itself take minutes for a
      // large batch, and without a heartbeat running for that whole span a
      // slow loop could cross the staleness threshold and let another
      // request reclaim the lock while this one is still actively modifying
      // the PDF.
      const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);
      heartbeatForFinally = heartbeat;

      const includePending = req.query.includePending === 'true';
      const { applied, failed, errors, modifiedBuffer, fileName } =
        await aiAnalysisService.applyApprovedSuggestions(jobId, cycleNumber, req.user.id, 'apply_all', { includePending });

      if (applied === 0 && failed === 0) {
        res.json({
          success: true,
          data: { applied: 0, failed: 0, message: 'No approved or pending suggestions to apply' },
        });
        return;
      }

      // Save modified PDF once regardless of partial failures
      if (applied > 0 && modifiedBuffer && fileName) {
        // Hand the lock off to the fire-and-forget chain below — it (not
        // this synchronous request) now owns stopping the heartbeat and
        // releasing the lock (both already started/acquired above).
        lockHandedOff = true;

        // Fire-and-forget: re-audit after saves complete
        pdfReauditService.reauditAndCompare(jobId, modifiedBuffer, fileName)
          .then(async (comparison) => {
            if (!comparison.success) {
              // applyApprovedSuggestions already committed every applied
              // suggestion's status durably, well before this re-audit (and
              // the file save inside it) ever ran -- if the re-audit didn't
              // succeed, the file never actually made it to storage, so
              // those rows must not be left claiming otherwise. See
              // pdfReauditService.revertUnpersistedApplies's own doc
              // comment for the real incident this fixes.
              await pdfReauditService.revertUnpersistedApplies(jobId, cycleStartedAt);
            }
            const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
            const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
            const { resolvedCount, remainingCount, regressionCount, resolutionRate } = comparison.metrics;
            await prisma.job.update({
              where: { id: jobId },
              data: {
                output: {
                  ...latestOutput,
                  // The fresh audit (score, matterhornSummary, issues) must replace
                  // the stale pre-fix one — otherwise the results page keeps showing
                  // the original numbers forever, no matter how many fixes land.
                  ...(comparison.success && comparison.reauditReport ? { auditReport: comparison.reauditReport } : {}),
                  postRemediationStatus: 'complete',
                  postRemediationAudit: {
                    runAt: new Date().toISOString(),
                    resolved: resolvedCount,
                    remaining: remainingCount,
                    regressions: regressionCount,
                    resolutionRate,
                  },
                } as unknown as Prisma.InputJsonObject,
              },
            });
            logger.info(`[ApplyAll] Post-remediation re-audit complete for job ${jobId}: ${resolvedCount} resolved, ${regressionCount} regressions`);
            await remediationCycleHistoryService.logEvent({
              jobId,
              cycleNumber,
              action: 'reaudit',
              source: 'apply_all',
              status: comparison.success ? 'completed' : 'failed',
              resolvedCount,
              remainingCount,
              regressionCount,
              regressionDetailsJson: buildRegressionDetailsJson(comparison.comparison),
              resolutionRate,
              errorMessage: comparison.success ? undefined : comparison.error,
              triggeredBy: req.user!.id,
              startedAt: cycleStartedAt,
            });
            // Operator notification: confirms the manually-triggered re-audit
            // actually finished and what it found. Fire-and-forget, same
            // convention as every other notification call in this codebase.
            notificationService.createNotification({
              userId: req.user!.id,
              tenantId: req.user!.tenantId,
              type: comparison.success ? 'JOB_COMPLETED' : 'SYSTEM_ALERT',
              title: comparison.success ? 'Re-audit complete' : 'Re-audit finished with issues',
              message: comparison.success
                ? `"${fileName}": ${resolvedCount} issue${resolvedCount === 1 ? '' : 's'} resolved, ${remainingCount} remaining${regressionCount > 0 ? `, ${regressionCount} regression${regressionCount === 1 ? '' : 's'}` : ''}.`
                : `"${fileName}": the post-remediation re-audit didn't complete cleanly (${comparison.error ?? 'unknown error'}). Fixes were applied, but results may be stale.`,
              link: `/pdf/audit/${jobId}`,
            }).catch((notifyErr) => {
              logger.error(`[ApplyAll] Failed to create re-audit notification for job ${jobId}: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`);
            });
          })
          .catch(async (err) => {
            const message = err instanceof Error ? err.message : String(err);
            logger.warn(`[ApplyAll] Post-remediation re-audit failed (non-fatal): ${message}`);
            // reauditAndCompare is designed to never reject (it catches
            // everything internally and resolves with success: false
            // instead) -- reaching this branch at all means something
            // truly unexpected happened, so the file is certainly not
            // saved. Same revert as the .then() branch's own handled-
            // failure case above.
            await pdfReauditService.revertUnpersistedApplies(jobId, cycleStartedAt);
            try {
              const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
              const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
              await prisma.job.update({
                where: { id: jobId },
                data: { output: { ...latestOutput, postRemediationStatus: 'failed' } as Prisma.InputJsonObject },
              });
            } catch { /* non-fatal — status update failure should not surface */ }
            await remediationCycleHistoryService.logEvent({
              jobId,
              cycleNumber,
              action: 'reaudit',
              source: 'apply_all',
              status: 'failed',
              errorMessage: message,
              triggeredBy: req.user!.id,
              startedAt: cycleStartedAt,
            });
            notificationService.createNotification({
              userId: req.user!.id,
              tenantId: req.user!.tenantId,
              type: 'JOB_FAILED',
              title: 'Re-audit failed',
              message: `"${fileName}": the post-remediation re-audit failed to run (${message}). Fixes were applied, but results could not be verified.`,
              link: `/pdf/audit/${jobId}`,
            }).catch((notifyErr) => {
              logger.error(`[ApplyAll] Failed to create re-audit-failure notification for job ${jobId}: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`);
            });
          })
          .finally(() => {
            remediationCycleLockService.stopHeartbeat(heartbeat);
            void remediationCycleLockService.releaseLock(jobId, cycleNumber);
          });
      }
      // else: applied === 0 but failed > 0 (every suggestion failed to
      // apply) — aiAnalysisService.applyApprovedSuggestions already logged
      // the 'apply_fixes'/'failed' history event itself; no PDF was saved
      // and no re-audit was started, so the outer finally below releases
      // the lock immediately.

      logger.info(`[AI Analysis] apply-all for job ${jobId}: ${applied} applied, ${failed} failed`);

      res.json({
        success: true,
        data: { applied, failed, errors: errors.length > 0 ? errors : undefined },
      });
    } catch (error) {
      next(error);
    } finally {
      if (lockAcquired && !lockHandedOff && jobIdForFinally) {
        if (heartbeatForFinally) remediationCycleLockService.stopHeartbeat(heartbeatForFinally);
        await remediationCycleLockService.releaseLock(jobIdForFinally, cycleNumberForFinally!);
      }
    }
  }

  // ─── Auto-Tag Endpoints ───────────────────────────────────────────────────

  /**
   * POST /pdf/:jobId/auto-tag
   * Retry Adobe AutoTag for a job whose auto-tag previously failed.
   * Fire-and-forget — returns 202 immediately.
   */
  async retryAutoTag(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      if (!aiConfig.adobe.enabled) {
        res.status(503).json({ success: false, error: { code: 'ADOBE_NOT_CONFIGURED', message: 'Adobe PDF Services credentials are not configured.' } });
        return;
      }

      const job = req.job!;
      const jobId = job.id;
      const output = (job.output ?? {}) as Record<string, unknown>;
      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';
      const currentStatus = output.autoTagStatus as string | undefined;

      if (currentStatus === 'complete') {
        res.status(400).json({ success: false, error: { code: 'ALREADY_TAGGED', message: 'Auto-tag already completed successfully.' } });
        return;
      }

      // Mark as processing immediately
      await prisma.job.update({
        where: { id: jobId },
        data: { output: { ...output, autoTagStatus: 'processing' } as Prisma.InputJsonObject },
      });

      // Fire-and-forget
      (async () => {
        try {
          const fileBuffer = await fileStorageService.getFile(jobId, fileName);
          if (!fileBuffer) throw new Error('PDF file not found in storage');

          const autoTagResult = await adobeAutoTagService.tagPdf(fileBuffer, { generateReport: true, exportWord: true });

          await fileStorageService.saveRemediatedFile(jobId, fileName, autoTagResult.taggedPdfBuffer);
          if (autoTagResult.reportBuffer) {
            await fileStorageService.saveFile(jobId, 'autotag-report.xlsx', autoTagResult.reportBuffer);
          }
          if (autoTagResult.wordBuffer) {
            const docxName = fileName.replace(/\.pdf$/i, '.docx');
            await fileStorageService.saveFile(jobId, docxName, autoTagResult.wordBuffer);
          }

          const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
          const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
          await prisma.job.update({
            where: { id: jobId },
            data: {
              output: {
                ...latestOutput,
                autoTagStatus: 'complete',
                taggerSource: 'adobe',
                hasTaggingReport: !!autoTagResult.reportBuffer,
                hasWordExport: !!autoTagResult.wordBuffer,
                autoTagElementCounts: autoTagResult.elementCounts,
              } as Prisma.InputJsonObject,
            },
          });
          logger.info(`[AutoTag Retry] Job ${jobId}: auto-tag complete`);
        } catch (err) {
          logger.error(`[AutoTag Retry] Job ${jobId} failed: ${err instanceof Error ? err.message : String(err)}`);
          const latestJob = await prisma.job.findUnique({ where: { id: jobId } }).catch(() => null);
          const latestOutput = (latestJob?.output ?? {}) as Record<string, unknown>;
          await prisma.job.update({
            where: { id: jobId },
            data: { output: { ...latestOutput, autoTagStatus: 'failed', autoTagError: err instanceof Error ? err.message : String(err) } as Prisma.InputJsonObject },
          }).catch(() => {});
        }
      })();

      res.status(202).json({ success: true, data: { status: 'processing', message: 'Auto-tag retry started.' } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/auto-tag/status
   * Returns the current auto-tag status stored in job.output.
   */
  async getAutoTagStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const job = req.job!;
      const output = (job.output ?? {}) as Record<string, unknown>;
      const input = (job.input ?? {}) as Record<string, unknown>;
      const autoTagProgress = (input.autoTagProgress ?? {}) as Record<string, unknown>;

      // Lets the guided-remediation checklist know whether this job is part of
      // the pdfxt comparison study (and, if so, which trial to validate) —
      // jobs created via the plain upload flow have no linked trial at all.
      const comparisonTrial = await prisma.comparisonTrial.findFirst({
        where: { ninjaJobId: job.id },
        select: { id: true },
      });

      // Lets the checklist gate its action buttons on server state instead
      // of client-side in-flight tracking -- a client-side flag reset by a
      // spurious network error (e.g. a CloudFront timeout on a long-running
      // apply-all) can no longer make a retry look safe when it isn't.
      const lockStatus = await remediationCycleLockService.getLockStatus(job.id);

      res.json({
        success: true,
        data: {
          remediationCycleInProgress: lockStatus.inProgress,
          remediationCycleLockedAt: lockStatus.lockedAt ?? null,
          remediationCycleLockedBy: lockStatus.lockedBy ?? null,
          remediationCycleSource: lockStatus.source ?? null,
          comparisonTrialId: comparisonTrial?.id ?? null,
          manualRemediationMs: (output.manualRemediationMs as number | undefined) ?? 0,
          // Timestamp of the most recent manual-remediation-time entry, if any —
          // lets the checklist tell "manual work happened after the last
          // re-audit" apart from "no manual work has been logged at all".
          // Takes the max loggedAt across all entries rather than the last
          // array position: loggedAt is generated before the serializable
          // transaction that appends it, so under concurrent submissions a
          // retried (earlier-timestamped) request can still land after a
          // faster (later-timestamped) one in array order.
          manualRemediationLastLoggedAt: Array.isArray(output.manualRemediationLog) && output.manualRemediationLog.length > 0
            ? (output.manualRemediationLog as Array<{ loggedAt: string }>)
                .reduce((latest, e) => (e.loggedAt > latest ? e.loggedAt : latest), '')
            : null,
          status: (output.autoTagStatus as string | undefined) ?? 'unknown',
          error: output.autoTagError as string | undefined,
          skipReason: output.autoTagSkipReason as string | undefined,
          taggerSource: output.taggerSource as string | undefined,
          hasTaggingReport: (output.hasTaggingReport as boolean | undefined) ?? false,
          hasWordExport: (output.hasWordExport as boolean | undefined) ?? false,
          elementCounts: output.autoTagElementCounts ?? null,
          structureTreeCompleteness: output.structureTreeCompleteness ?? null,
          retagOutcome: output.retagOutcome ?? null,
          adobeFlags: (autoTagProgress.adobeFlags as unknown[] | undefined) ?? [],
          postRemediationStatus: output.postRemediationStatus as string | undefined,
          postRemediationAudit: output.postRemediationAudit as Record<string, unknown> | undefined,
          postRemediationProgress: output.postRemediationProgress as Record<string, unknown> | undefined,
          // The last manual re-audit's comparison (Re-run Audit or an
          // uploaded fixed PDF), as pdf-remediation.controller.ts stores it,
          // so its regression detail is visible after the request returns.
          // Capped per list, with a truncated flag, so polling stays light.
          reauditComparison: capReauditComparisonForStatus(output.reauditComparison),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/auto-tag/report
   * Stream the Adobe tagging report XML from storage.
   */
  async getTaggingReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const job = req.job!;
      const output = (job.output ?? {}) as Record<string, unknown>;
      if (!output.hasTaggingReport) throw AppError.notFound('Tagging report not available for this job.');

      const reportBuffer = await fileStorageService.getFile(job.id, 'autotag-report.xlsx');
      if (!reportBuffer) throw AppError.notFound('Tagging report file not found in storage.');

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="autotag-report.xlsx"');
      res.send(reportBuffer);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /pdf/:jobId/auto-tag/word
   * Stream the Word (.docx) export from storage.
   */
  async downloadWord(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const job = req.job!;
      const output = (job.output ?? {}) as Record<string, unknown>;
      if (!output.hasWordExport) throw AppError.notFound('Word export not available for this job.');

      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';
      const docxName = fileName.replace(/\.pdf$/i, '.docx');

      const wordBuffer = await fileStorageService.getFile(job.id, docxName);
      if (!wordBuffer) throw AppError.notFound('Word export file not found in storage.');

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${docxName}"`);
      res.send(wordBuffer);
    } catch (error) {
      next(error);
    }
  }
}

export const pdfAiAnalysisController = new PdfAiAnalysisController();
