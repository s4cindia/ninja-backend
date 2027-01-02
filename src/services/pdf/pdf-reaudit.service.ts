/**
 * PDF Re-Audit Service
 *
 * Implements re-auditing of remediated PDFs and comparison with original results.
 * Phase 3 BE-T1: Re-audit service and before/after comparison logic.
 */

import path from 'path';
import { Prisma } from '@prisma/client';
import { logger } from '../../lib/logger';
import prisma from '../../lib/prisma';
import { pdfAuditService } from './pdf-audit.service';
import { fileStorageService } from '../storage/file-storage.service';
import { AuditIssue, AuditReport } from '../audit/base-audit.service';
import { ALT_TEXT_REVIEW_PENDING_CODE } from './figure-image-classification-store';
import {
  ReauditComparisonResult,
  IssueComparison,
  SuccessMetrics,
} from '../../types/pdf-reaudit.types';

/**
 * code -> code: when a `target` code's new-audit issue has no match among
 * `key`'s original issues (see compareAuditResults' relabel pass), but the
 * SAME figure (location/bounding box, not code) had a `key`-coded issue
 * that just disappeared, nothing about the PDF changed -- a validator
 * reported the same figure under a different code. Real case: a person
 * held an ALT-TEXT-QUALITY draft for review, so the next audit reports
 * ALT_TEXT_REVIEW_PENDING_CODE for that figure instead -- not a fix, and
 * not a new problem either.
 */
const RELABEL_SOURCE_CODE_BY_TARGET: ReadonlyMap<string, string> = new Map([
  [ALT_TEXT_REVIEW_PENDING_CODE, 'ALT-TEXT-QUALITY'],
]);

/**
 * pdfjs-dist's own raw error text for PDFDocumentProxy.getPage()/getDestination()
 * rejecting an out-of-range or malformed request ("Invalid page request.",
 * "Invalid pageIndex request.", "Invalid destination request." -- see
 * pdf.mjs's own WorkerTransport class). See reauditAndCompare's own retry
 * loop for the real incident this exists to work around.
 */
const PDFJS_TRANSIENT_PAGE_ERROR_RE = /Invalid (page|pageIndex|destination) request\./;

/**
 * PDF Re-Audit Service
 *
 * Orchestrates re-auditing of remediated PDFs and comparison with original results.
 */
class PdfReauditService {
  /**
   * Re-audit a remediated PDF and compare with original results
   *
   * @param jobId - Original audit job ID
   * @param remediatedPdfBuffer - Buffer of the remediated PDF
   * @param fileName - Original file name
   * @returns Comparison of before/after results
   */
  async reauditAndCompare(
    jobId: string,
    remediatedPdfBuffer: Buffer,
    fileName: string,
    /** Forwarded to compareAuditResults -- see its own param doc comment. */
    resolvedHistory: AuditIssue[] = []
  ): Promise<ReauditComparisonResult> {
    try {
      logger.info(`[PdfReaudit] Starting re-audit for job ${jobId}`);

      // Step 1: Get original audit results from job
      const originalJob = await prisma.job.findUnique({
        where: { id: jobId },
      });

      if (!originalJob) {
        const error = `Audit job ${jobId} not found for re-audit`;
        logger.error(`[PdfReaudit] ${error}`);
        return {
          success: false,
          jobId,
          originalAuditId: '',
          reauditId: '',
          fileName,
          comparison: {
            resolved: [],
            remaining: [],
            regressions: [],
          },
          metrics: this.getEmptyMetrics(),
          error,
        };
      }

      // Extract original audit report from job output
      const originalOutput = originalJob.output as { auditReport?: AuditReport } | null;
      if (!originalOutput?.auditReport) {
        const error = `No audit report found in job ${jobId}`;
        logger.error(`[PdfReaudit] ${error}`);
        return {
          success: false,
          jobId,
          originalAuditId: jobId,
          reauditId: '',
          fileName,
          comparison: {
            resolved: [],
            remaining: [],
            regressions: [],
          },
          metrics: this.getEmptyMetrics(),
          error,
        };
      }

      const originalIssues = originalOutput.auditReport.issues;
      logger.info(`[PdfReaudit] Original audit had ${originalIssues.length} issues`);

      // Step 2: Run fresh audit on remediated PDF
      // Always 'comprehensive' — this fire-and-forget background pass is what
      // produces the resolved/remaining/regressions counts a user sees after
      // applying fixes, so it must run every validator a fix could touch.
      // runAuditFromBuffer's own default ('basic') excludes 'contrast' (and
      // headings/reading-order/lists/language/links/forms/bookmarks); a fix
      // whose validator isn't in 'basic' would always misreport as "resolved"
      // regardless of whether it actually worked, since the validator that
      // would catch a lingering problem never re-runs.
      logger.info(`[PdfReaudit] Running fresh audit on remediated PDF...`);
      let reauditReport;
      // Declared here (not inside the try block below) so they're still in
      // scope at Step 6's result construction -- see onValidatorComplete/
      // onParseComplete's own comments for the real incident these capture.
      let parseMs: number | undefined;
      const timingByValidatorLaneMs: Record<string, number> = {};
      try {
        // Same progress-callback mechanism the initial audit already uses
        // (accessibility.processor.ts) — surfaces "X of Y pages" / "X of Y
        // validators" via job.output.postRemediationProgress, polled through
        // the existing GET /jobs/:id endpoint, instead of this fire-and-forget
        // pass running with no visible progress at all.
        const onProgress = (currentPage: number, totalPages: number) => {
          void this.updateReauditProgress(jobId, { currentPage, totalPages });
        };
        // Real incident, 2026-11-28: T2's own re-audit stage saw max
        // event-loop lag up to 81.5s with no visibility into which part
        // was responsible. startedAt was already being passed here by
        // runAuditFromBuffer's own validator-lane dispatch, just never
        // read -- this now accumulates each lane's own duration (logging
        // immediately past SLOW_VALIDATOR_LOG_THRESHOLD_MS, same
        // immediate-visibility discipline as ai-analysis.service.ts's own
        // slow-apply logging) and attaches the full breakdown to this
        // round's remediationCycleHistoryService 'reaudit' event below, so
        // it survives past this one log line.
        const SLOW_VALIDATOR_LOG_THRESHOLD_MS = 5000;
        const onValidatorComplete = (label: string, _issuesFound: number, completed: number, total: number, startedAt: Date) => {
          const durationMs = Date.now() - startedAt.getTime();
          timingByValidatorLaneMs[label] = (timingByValidatorLaneMs[label] ?? 0) + durationMs;
          if (durationMs > SLOW_VALIDATOR_LOG_THRESHOLD_MS) {
            logger.warn(`[PdfReaudit] slow validator lane -- jobId=${jobId} label="${label}" took ${durationMs}ms`);
          }
          void this.updateReauditProgress(jobId, { completedValidators: completed, totalValidators: total, currentValidator: label });
        };
        const onParseComplete = (durationMs: number) => {
          parseMs = durationMs;
          if (durationMs > SLOW_VALIDATOR_LOG_THRESHOLD_MS) {
            logger.warn(`[PdfReaudit] slow parse -- jobId=${jobId} took ${durationMs}ms`);
          }
        };
        // Real incident (2026-09-27): this call never passed a per-image
        // callback at all (the 8th runAuditFromBuffer argument was omitted
        // entirely), so once Alt Text started, postRemediationProgress
        // stayed frozen on whatever the last-completed NAMED validator was
        // for the full duration of Alt Text -- on a 3843-image document,
        // that's the same 3.5+ hour blind spot PR #621 already fixed for
        // the initial audit, just never extended to this second, separate
        // call site. Awaited (not fire-and-forget) to match
        // PdfAltTextValidator.validate()'s own await on this callback.
        const onAltTextImageProgress = async (completed: number, total: number) => {
          await this.updateReauditProgress(jobId, { altTextImageProgress: { completed, total } });
        };
        // Real incident (2026-11-13, T6, 321 pages,
        // 618 high-contrast issues): this call never passed a contrast
        // progress callback at all (the 9th runAuditFromBuffer argument was
        // omitted entirely) -- the EXACT same class of gap onAltTextImageProgress
        // above was built to fix, just for a callback added to
        // runAuditFromBuffer's signature later and never mirrored to this
        // second call site. Color-contrast re-verification on a document
        // with this many issues can legitimately run well past
        // pdfConfig.auditTimeoutMs's 15-minute no-progress window (likely
        // render-based per-region checks, same cost shape as Alt Text's own
        // per-image Gemini calls) -- without this, withAuditTimeout's
        // resetTimeout() is never called during that phase, so a
        // legitimately-slow-but-working contrast pass gets killed and
        // misreported as "the parser or a validator likely hung."
        const onContrastPageProgress = async (completed: number, total: number) => {
          await this.updateReauditProgress(jobId, { contrastPageProgress: { completed, total } });
        };

        // altTextImageProgress/contrastPageProgress explicitly reset to null
        // (not just omitted) -- updateReauditProgress merges into the
        // existing postRemediationProgress object, so a second Auto Mode
        // round would otherwise keep showing the PREVIOUS round's final
        // Alt Text/contrast count (often completed === total) until this
        // round's own validator fires its own upfront (0, total) call,
        // misleadingly reading as "already done" during a potentially long
        // phase (CodeRabbit catch, PR #625 -- same reasoning now applied to
        // contrastPageProgress too).
        //
        // One retry, only for PDF_JS_TRANSIENT_PAGE_ERROR_RE: real incident
        // (T3, 2026-11-20) -- the fresh audit pass failed twice,
        // weeks apart, with pdfjs-dist's own raw "Invalid page request."
        // (thrown by PDFDocumentProxy.getPage when pageNumber exceeds its
        // internal #pagesMapper.pagesNumber), both times during a re-audit
        // immediately after a round applied a large batch of fixes (71
        // alt-text-improvement that specific time). Confirmed NOT a
        // persistent corruption: the job's own currently-stored file parses
        // and walks its /Pages tree with zero inconsistency (408/408 by
        // every measure -- pdf-lib, pdfjs numPages, declared /Count, and
        // actual reachable leaf count all agree, every getPage(1..408)
        // succeeds on a fresh parse). The failing buffer was the in-memory,
        // not-yet-persisted result of applying this round's fixes --
        // revertUnpersistedApplies (below) means it's already gone by the
        // time anyone could inspect it, so the exact trigger (most likely a
        // pdf-lib serialization edge case under a large single-pass batch of
        // writes, intermittently confusing pdfjs-dist's lazy page-tree
        // resolution on re-parse) couldn't be pinned down further. Retrying
        // the same buffer once, rather than failing the whole round outright,
        // is the cheapest safe mitigation for what's observed to be a
        // transient, non-deterministic parse hiccup rather than a real
        // defect in the buffer itself.
        let reauditAttempt = 1;
        while (true) {
          await this.updateReauditProgress(jobId, {
            currentPage: 0,
            totalPages: 0,
            completedValidators: 0,
            totalValidators: 0,
            altTextImageProgress: null,
            contrastPageProgress: null,
          });

          try {
            reauditReport = await pdfAuditService.runAuditFromBuffer(
              remediatedPdfBuffer,
              `${jobId}-reaudit`,
              fileName,
              'comprehensive',
              undefined,
              onProgress,
              onValidatorComplete,
              onAltTextImageProgress,
              onContrastPageProgress,
              onParseComplete,
              // Detect-only: re-audit's own comparison (resolved/remaining/
              // regressions) only needs to know an alt-text issue still
              // exists, never a freshly-drafted AI suggestion -- see
              // pdf-audit.service.ts's altTextDetectOnly doc comment for
              // the real incident (T6, 2026-12-06, 53 redundant Gemini
              // calls in one re-audit pass).
              true,
              // The report is the re-audit's own (`${jobId}-reaudit`), but the
              // stored state it reads -- heading plan, figure classifications
              // and long descriptions -- belongs to the job itself.
              jobId
            );
            break;
          } catch (auditError) {
            const message = auditError instanceof Error ? auditError.message : 'Unknown error';
            const isTransientPageError = PDFJS_TRANSIENT_PAGE_ERROR_RE.test(message);
            if (reauditAttempt === 1 && isTransientPageError) {
              logger.warn(`[PdfReaudit] Transient pdfjs page error on job ${jobId}, retrying once: ${message}`);
              reauditAttempt++;
              continue;
            }
            if (isTransientPageError) {
              // Recurred on the retry too -- confirmed live, X5.pdf
              // and T3, 2026-11-20: identical failure both
              // attempts, which argues against pure non-determinism and for
              // something reproducible about THIS specific buffer. The
              // buffer that actually triggers this is otherwise unrecoverable
              // -- revertUnpersistedApplies (below) discards it on every
              // failure, so every past occurrence destroyed its own evidence.
              // Best-effort and non-fatal: a storage failure here must never
              // mask or replace the real audit error being thrown right
              // after it.
              await this.saveDiagnosticBuffer(jobId, fileName, remediatedPdfBuffer, message);
            }
            throw auditError;
          }
        }
      } catch (auditError) {
        logger.error(`[PdfReaudit] Audit execution failed:`, auditError);
        return {
          success: false,
          jobId,
          originalAuditId: jobId,
          reauditId: '',
          fileName,
          comparison: {
            resolved: [],
            remaining: [],
            regressions: [],
          },
          metrics: this.getEmptyMetrics(),
          error: `Re-audit failed: ${auditError instanceof Error ? auditError.message : 'Unknown error'}`,
        };
      }

      const newIssues = reauditReport.issues;
      logger.info(`[PdfReaudit] Re-audit found ${newIssues.length} issues`);

      // Step 3: Compare results
      const comparison = this.compareAuditResults(originalIssues, newIssues, resolvedHistory);
      logger.info(
        `[PdfReaudit] Comparison: ${comparison.resolved.length} resolved, ` +
        `${comparison.remaining.length} remaining, ${comparison.regressions.length} regressions`
      );

      // Step 4: Calculate success metrics
      const metrics = this.calculateSuccessMetrics(comparison);
      logger.info(`[PdfReaudit] Resolution rate: ${metrics.resolutionRate.toFixed(1)}%`);

      // Step 5: Save remediated PDF if not already saved
      let remediatedFileUrl: string | undefined;
      try {
        remediatedFileUrl = await fileStorageService.saveRemediatedFile(
          jobId,
          fileName,
          remediatedPdfBuffer
        );
        logger.info(`[PdfReaudit] Saved remediated PDF: ${remediatedFileUrl}`);
      } catch (error) {
        logger.warn(`[PdfReaudit] Failed to save remediated PDF:`, error);
      }

      // Step 6: Return comparison result
      const result: ReauditComparisonResult = {
        success: true,
        jobId,
        originalAuditId: jobId,
        reauditId: reauditReport.jobId,
        fileName,
        comparison,
        metrics,
        remediatedFileUrl,
        reauditReport,
        parseMs,
        timingByValidatorLaneMs,
      };

      logger.info(`[PdfReaudit] Re-audit complete for job ${jobId}`);
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error(`[PdfReaudit] Re-audit failed for job ${jobId}:`, error);

      return {
        success: false,
        jobId,
        originalAuditId: jobId,
        reauditId: '',
        fileName,
        comparison: {
          resolved: [],
          remaining: [],
          regressions: [],
        },
        metrics: this.getEmptyMetrics(),
        error: errorMessage,
      };
    }
  }

  /**
   * Reverts AiAnalysis rows that got marked 'applied' during an apply pass
   * whose remediated PDF never actually made it to persistent storage.
   *
   * Real incident (2026-11-13): applyApprovedSuggestions commits each
   * suggestion's 'applied' status to the database immediately and
   * durably, synchronously as it processes each one -- well BEFORE this
   * function's own Step 5 (saveRemediatedFile) ever runs, since that save
   * only happens after a fresh audit of the modified buffer has already
   * succeeded. Both of reauditAndCompare's callers (auto-remediation-
   * loop.service.ts's runRound, and pdf-ai-analysis.controller.ts's manual
   * Apply All handler) call applyApprovedSuggestions first, then pass its
   * in-memory modifiedBuffer into reauditAndCompare -- so whenever THAT
   * call returns success: false (for any reason: the fresh audit itself
   * failing to execute, as happened here, or any other internal failure),
   * the database is left claiming those suggestions are durably done while
   * the actual file on disk/S3 still doesn't reflect them at all -- on
   * T6.pdf, this left
   * 569 rows stuck at 'applied' against the ORIGINAL, unfixed file, which
   * a resumed round would have silently skipped re-trying. Deliberately
   * scoped to `!comparison.success` only, not also a success-but-no-
   * remediatedFileUrl case -- Step 5's own save failure is caught and
   * merely logged, never observed to actually happen, and checking for it
   * here too turned out to break a wide swath of existing tests whose
   * mocks don't bother setting remediatedFileUrl on an otherwise-successful
   * comparison; not worth hardening against a theoretical gap with no
   * confirmed incident behind it.
   *
   * Scoped by `updatedAt >= applyStartedAt` rather than by a list of
   * specific suggestion ids -- applyApprovedSuggestions's own return type
   * only exposes counts, not which rows it touched, and every 'applied'
   * transition already stamps a fresh updatedAt (see
   * aiAnalysisService.applyApprovedSuggestions), so this cleanly captures
   * exactly the rows this specific apply pass touched without ever
   * touching an older, already-and-correctly-applied row from a prior,
   * successfully-persisted round.
   *
   * Best-effort -- a failure here must never mask or replace the caller's
   * own real re-audit-failure handling (the error/notification the
   * operator actually needs to see); it only ever makes a bad situation
   * less bad, never worse.
   */
  async revertUnpersistedApplies(jobId: string, applyStartedAt: Date): Promise<number> {
    try {
      const result = await prisma.aiAnalysis.updateMany({
        where: { jobId, status: 'applied', updatedAt: { gte: applyStartedAt } },
        // appliedAt is cleared alongside the status revert -- this apply
        // never actually persisted, so there's nothing real for a later
        // resolveSuggestionStatus appliedButUnresolved check to compare
        // against; a genuinely successful future apply sets it fresh again.
        data: { status: 'approved', appliedAt: null },
      });
      if (result.count > 0) {
        logger.warn(
          `[PdfReaudit] Reverted ${result.count} AiAnalysis row(s) from 'applied' back to 'approved' for job ${jobId} ` +
          `-- the re-audit that would have persisted their fixes to storage did not succeed, so the stored file does not actually reflect them yet`
        );
      }
      return result.count;
    } catch (err) {
      logger.warn(`[PdfReaudit] Failed to revert unpersisted applies for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }

  /**
   * Compare two audit results and categorize differences
   *
   * Issue Matching Algorithm:
   * 1. Match by code + location (strict match)
   * 2. If not matched, match by code + severity + bounding-box position
   *    (handles page reflow: an earlier fix adding/removing a whole page
   *    shifts every subsequent page's *number* by a constant offset, but
   *    each page's own internal layout is unaffected -- an element's own
   *    (x, y, width, height) on its page stays identical even though its
   *    page number changed. This is a much stronger signal than code+
   *    severity alone: it can't cross-match two genuinely different
   *    same-code-same-severity issues, since their geometry would differ.)
   * 3. If neither issue in a candidate pair carries bounding-box data at
   *    all (some issue types don't populate it), fall back to code +
   *    severity only -- the original, weaker fuzzy match. Deliberately
   *    NOT used when both issues have bounding boxes that failed to align
   *    in step 2: at that point their positions are known to differ, so
   *    treating them as "the same issue" would reintroduce the exact
   *    false-cross-match risk this tiering exists to avoid.
   *
   * Categorization:
   * - Resolved: In original, not in new
   * - Remaining: In both original and new
   * - Regressions: Not in original, but in new
   *
   * @param originalIssues - Issues from original audit
   * @param newIssues - Issues from re-audit
   * @returns Categorized comparison
   */
  /**
   * The same 3-tier matching rules compareAuditResults uses for original-
   * vs-new, extracted so the regressions/newlyRevealed split below (new
   * issue vs this run's own resolved history) can reuse them rather than
   * re-implementing a second, looser notion of "same issue". `excludeIds`
   * is only ever used to stop two DIFFERENT target issues both claiming
   * the same candidate within one pass (as compareAuditResults' own loop
   * does over `matchedNewIssueIds`) -- pass a fresh, unshared Set when a
   * candidate may legitimately match more than one target (e.g. matching
   * against resolved history below, where nothing is "consumed").
   */
  private findMatchingIssue(
    target: AuditIssue,
    candidates: AuditIssue[],
    excludeIds: Set<string>
  ): AuditIssue | undefined {
    // Tier 1: strict match -- code + location.
    let matched = candidates.find(
      (candidate) =>
        !excludeIds.has(candidate.id) &&
        candidate.code === target.code &&
        this.isSameLocation(target, candidate)
    );

    // Tier 2: code + severity + matching bounding-box position (handles
    // page reflow -- see compareAuditResults' own doc comment above).
    if (!matched) {
      matched = candidates.find(
        (candidate) =>
          !excludeIds.has(candidate.id) &&
          candidate.code === target.code &&
          candidate.severity === target.severity &&
          this.isSameBoundingBox(target, candidate)
      );
    }

    // Tier 3 (original fallback): code + severity only -- only when
    // bounding-box comparison genuinely wasn't possible for this pair (at
    // least one side lacks the data), not when it was possible and failed.
    if (!matched) {
      matched = candidates.find(
        (candidate) =>
          !excludeIds.has(candidate.id) &&
          candidate.code === target.code &&
          candidate.severity === target.severity &&
          (!target.boundingBox || !candidate.boundingBox)
      );
    }

    return matched;
  }

  private compareAuditResults(
    originalIssues: AuditIssue[],
    newIssues: AuditIssue[],
    /** Issues this auto-mode run has already resolved in an earlier round
     *  (any round, not just the immediately preceding one) -- used only to
     *  split `regressions` into `trueRegressions`/`newlyRevealed` below.
     *  Omitted (or empty) by every caller except the auto-remediation
     *  loop's own per-round accumulator, in which case every unmatched-new
     *  issue is reported as `newlyRevealed` (see its own doc comment for
     *  why that, not `trueRegressions`, is the safer default absent
     *  evidence). */
    resolvedHistory: AuditIssue[] = []
  ): IssueComparison {
    logger.info(`[PdfReaudit] Comparing ${originalIssues.length} original vs ${newIssues.length} new issues`);

    let resolved: AuditIssue[] = [];
    const remaining: AuditIssue[] = [];
    let regressions: AuditIssue[] = [];

    // Track which new issues have been matched
    const matchedNewIssueIds = new Set<string>();

    // For each original issue, try to find a match in new issues
    for (const originalIssue of originalIssues) {
      const matched = this.findMatchingIssue(originalIssue, newIssues, matchedNewIssueIds);
      if (matched) {
        // Issue still exists (not fixed)
        remaining.push(matched);
        matchedNewIssueIds.add(matched.id);
      } else {
        // Issue was fixed
        resolved.push(originalIssue);
      }
    }

    // Any new issues that weren't matched are regressions
    for (const newIssue of newIssues) {
      if (!matchedNewIssueIds.has(newIssue.id)) {
        regressions.push(newIssue);
      }
    }

    // A relabel (see RELABEL_PAIRS' own doc comment) is neither a fix nor
    // a new problem -- the PDF never changed, a validator just reported
    // the same figure under a different code. Real bug: an ALT-TEXT-
    // QUALITY issue that became ALT-TEXT-REVIEW-PENDING (same figure, a
    // person just held the draft for review) counted as "resolved" this
    // round and, since its new code has no match among originalIssues
    // either, as a regression/newly-revealed problem too -- double
    // counted, and wrong both ways. Pulled out of resolved/regressions
    // here, before the trueRegressions/newlyRevealed split below, so
    // neither side ever sees it.
    const movedToReview: AuditIssue[] = [];
    const movedToReviewFrom: Array<{ message: string; pageNumber: number | null }> = [];
    if (regressions.length > 0 && resolved.length > 0) {
      const relabeledResolvedIds = new Set<string>();
      const relabeledRegressionIds = new Set<string>();
      for (const regressionIssue of regressions) {
        const fromCode = RELABEL_SOURCE_CODE_BY_TARGET.get(regressionIssue.code);
        if (!fromCode) continue;
        const matchedResolved = resolved.find(
          (r) => !relabeledResolvedIds.has(r.id) && r.code === fromCode && this.isSameFigure(r, regressionIssue)
        );
        if (matchedResolved) {
          relabeledResolvedIds.add(matchedResolved.id);
          relabeledRegressionIds.add(regressionIssue.id);
          movedToReview.push(regressionIssue);
          movedToReviewFrom.push({ message: matchedResolved.message, pageNumber: matchedResolved.pageNumber ?? null });
        }
      }
      if (relabeledResolvedIds.size > 0) {
        resolved = resolved.filter((r) => !relabeledResolvedIds.has(r.id));
        regressions = regressions.filter((r) => !relabeledRegressionIds.has(r.id));
        logger.info(
          `[PdfReaudit] Relabeled (moved to review, not resolved or a regression): ` +
          movedToReview.map((i) => `${i.code}@p${i.pageNumber ?? '?'}${i.location ? `:${i.location}` : ''}`).join(', ')
        );
      }
    }

    // Split regressions into "something we fixed earlier this run is back"
    // (trueRegressions) vs "a different problem this round's own fixes
    // exposed" (newlyRevealed) -- real incident (2026-12): resolving an
    // outer table-structure issue made a deeper, previously-
    // masked validator finding visible on the SAME elements, which the old
    // undifferentiated `regressions` count (and the stall check keyed off
    // it) charged against net progress exactly like a fix that broke
    // something, even though nothing was actually broken. `excludeIds` is
    // a fresh Set per call -- one historical resolved issue can legitimately
    // explain more than one of this round's regressions (match, don't
    // consume).
    const trueRegressions: AuditIssue[] = [];
    const trueRegressionPriors: Array<{ message: string; pageNumber: number | null }> = [];
    const newlyRevealed: AuditIssue[] = [];
    for (const issue of regressions) {
      const matchedPriorResolve = this.findMatchingIssue(issue, resolvedHistory, new Set());
      if (matchedPriorResolve) {
        trueRegressions.push(issue);
        trueRegressionPriors.push({ message: matchedPriorResolve.message, pageNumber: matchedPriorResolve.pageNumber ?? null });
      } else {
        newlyRevealed.push(issue);
      }
    }

    logger.info(
      `[PdfReaudit] Comparison results: ` +
      `${resolved.length} resolved, ${remaining.length} remaining, ${regressions.length} regressions ` +
      `(${trueRegressions.length} true, ${newlyRevealed.length} newly revealed)`
    );

    // Diagnostic only (no behavior change): identifies WHICH issues flip
    // between resolved/regression round over round -- added to investigate
    // a real incident where resolved/regression counts strictly alternated
    // (3/1, 1/3, 3/1, ...) for 10 straight rounds with zero net change in
    // open issue count, confirmed 2026-11-04 on a live T4 Auto Mode run.
    if (regressions.length > 0) {
      logger.info(
        `[PdfReaudit] Regressions this round: ` +
        regressions.map((i) => `${i.code}@p${i.pageNumber ?? '?'}${i.location ? `:${i.location}` : ''}`).join(', ')
      );
    }
    if (resolved.length > 0) {
      logger.info(
        `[PdfReaudit] Resolved this round: ` +
        resolved.map((i) => `${i.code}@p${i.pageNumber ?? '?'}${i.location ? `:${i.location}` : ''}`).join(', ')
      );
    }

    return {
      resolved,
      remaining,
      regressions,
      trueRegressions,
      newlyRevealed,
      trueRegressionPriors,
      movedToReview,
      movedToReviewFrom,
    };
  }

  /**
   * Check if two issues have the same location
   *
   * Compares location string and page number if available.
   *
   * @param issue1 - First issue
   * @param issue2 - Second issue
   * @returns True if locations match
   */
  private isSameLocation(issue1: AuditIssue, issue2: AuditIssue): boolean {
    // If both have page numbers, compare them
    if (issue1.pageNumber !== undefined && issue2.pageNumber !== undefined) {
      if (issue1.pageNumber !== issue2.pageNumber) {
        return false;
      }
    }

    // If both have location strings, compare them
    if (issue1.location && issue2.location) {
      return issue1.location === issue2.location;
    }

    // If page numbers match but no locations, consider it a match
    if (issue1.pageNumber !== undefined && issue2.pageNumber !== undefined) {
      return issue1.pageNumber === issue2.pageNumber;
    }

    // Default: no location info means we can't determine sameness
    return false;
  }

  /**
   * Checks whether two issues' bounding boxes describe the same element,
   * deliberately WITHOUT comparing page number -- a page-reflow-causing fix
   * (one that adds or removes a whole page earlier in the document) shifts
   * every subsequent page's *number* by a constant offset, but each page's
   * own internal layout is unaffected: an element's (x, y, width, height)
   * on its own page stays identical even though the page it's on is now
   * numbered differently. Requires both issues to actually carry
   * boundingBox data -- returns false (not a match) when either is
   * missing, so callers can distinguish "compared and didn't match" from
   * "couldn't compare at all" (see compareAuditResults' tier 3 fallback).
   */
  private isSameBoundingBox(issue1: AuditIssue, issue2: AuditIssue): boolean {
    const b1 = issue1.boundingBox;
    const b2 = issue2.boundingBox;
    if (!b1 || !b2) return false;

    const TOLERANCE_PT = 2; // small rounding tolerance, in PDF points
    return (
      Math.abs(b1.x - b2.x) <= TOLERANCE_PT &&
      Math.abs(b1.y - b2.y) <= TOLERANCE_PT &&
      Math.abs(b1.width - b2.width) <= TOLERANCE_PT &&
      Math.abs(b1.height - b2.height) <= TOLERANCE_PT
    );
  }

  /**
   * Figure-identity check for a relabel (see compareAuditResults' own
   * doc comment): stricter than isSameLocation/isSameBoundingBox's normal
   * tiers, which deliberately tolerate a page-reflow shift -- a real
   * relabel means the PDF, including its pagination, never changed at
   * all, so two issues only count as the same figure when either (a)
   * `element` (the struct reference or MCID owner a validator set, see
   * AuditIssue's own field) matches exactly -- image ids already bake the
   * page number in (`img_p<page>_<occurrence>_<xObject>`, see
   * image-extractor.service.ts), so this alone already rules out a
   * cross-page collision -- or (b) they're on the EXACT same page number
   * (both present and equal; two issues that both simply omit a page
   * number are not treated as "the same page") AND match by location
   * string or bounding box. Real bug this replaces (Codex/CodeRabbit,
   * PR #1192): isSameBoundingBox alone ignores page entirely by design,
   * so two unrelated figures on different pages that happen to land at
   * the same on-page (x, y) coordinates -- e.g. a figure at the top of
   * p.4 and an unrelated one at the top of p.9 -- would wrongly count as
   * one figure relabeled, rather than the true resolved-on-p.4 +
   * regression-on-p.9.
   */
  private isSameFigure(issue1: AuditIssue, issue2: AuditIssue): boolean {
    if (issue1.element && issue2.element && issue1.element === issue2.element) return true;
    const samePage = issue1.pageNumber !== undefined && issue2.pageNumber !== undefined
      && issue1.pageNumber === issue2.pageNumber;
    if (!samePage) return false;
    return this.isSameLocation(issue1, issue2) || this.isSameBoundingBox(issue1, issue2);
  }

  /**
   * Calculate remediation success metrics
   *
   * @param comparison - Issue comparison data
   * @returns Success metrics (% resolved, severity breakdown, etc.)
   */
  private calculateSuccessMetrics(comparison: IssueComparison): SuccessMetrics {
    const { resolved, remaining, regressions, trueRegressions, newlyRevealed, movedToReview } = comparison;

    // Real bug: remainingCount used to be `remaining.length` alone --
    // `remaining` is only issues matched between original and new (still
    // open, already known about), so a newly-revealed issue (a different
    // problem this round's fixes exposed, matched against no earlier
    // issue at all) wasn't counted as open until the FOLLOWING round, once
    // it became part of that round's own "original" set. That made
    // "remaining" silently jump upward a round later with nothing having
    // come back -- it was always open, just not counted yet. Folded in
    // here, at the round it's actually found; still reported separately
    // via newlyRevealedCount below, unchanged.
    //
    // A relabel (movedToReview) is neither resolved nor a regression, but
    // it's just as un-fixed as either of the above -- the PDF never
    // changed, so it belongs in the same "still needs attention" total
    // (existing consumers, e.g. remediation-cycle-history.service.ts's
    // issuesGuidanceOnly, already read remainingCount as exactly that:
    // the guidance-only backlog size, not "matched-to-original" in
    // particular). Reported separately via movedToReviewCount below too.
    const movedToReviewCount = movedToReview?.length ?? 0;
    const stillOpen = [...remaining, ...(newlyRevealed ?? []), ...(movedToReview ?? [])];

    // `resolved`/`regressions` already exclude a relabel (compareAuditResults
    // pulls it out of both before returning), so totalOriginal/totalNew --
    // meant to be the TRUE total issue count at each point in time -- add
    // movedToReviewCount back in: one issue existed under the old code
    // (counts toward the original total) and, separately, one exists under
    // the new code (counts toward the new total), even though neither is a
    // fix or a regression.
    const totalOriginal = resolved.length + remaining.length + movedToReviewCount;
    const totalNew = remaining.length + regressions.length + movedToReviewCount;
    const resolvedCount = resolved.length;
    const remainingCount = stillOpen.length;
    const regressionCount = regressions.length;
    const trueRegressionCount = trueRegressions?.length;
    const newlyRevealedCount = newlyRevealed?.length;

    // Calculate resolution rate (avoid division by zero)
    const resolutionRate = totalOriginal > 0
      ? (resolvedCount / totalOriginal) * 100
      : 0;

    // Calculate severity breakdown in a single pass for better performance
    const severityBreakdown = {
      critical: { resolved: 0, remaining: 0 },
      serious: { resolved: 0, remaining: 0 },
      moderate: { resolved: 0, remaining: 0 },
      minor: { resolved: 0, remaining: 0 },
    };

    // Single pass through resolved issues
    for (const issue of resolved) {
      const severity = issue.severity as keyof typeof severityBreakdown;
      if (severityBreakdown[severity]) {
        severityBreakdown[severity].resolved++;
      }
    }

    // Single pass through still-open issues (remaining + newly revealed --
    // see stillOpen's own comment above), so criticalRemaining/
    // severityBreakdown stay consistent with the same fix.
    for (const issue of stillOpen) {
      const severity = issue.severity as keyof typeof severityBreakdown;
      if (severityBreakdown[severity]) {
        severityBreakdown[severity].remaining++;
      }
    }

    const criticalResolved = severityBreakdown.critical.resolved;
    const criticalRemaining = severityBreakdown.critical.remaining;

    logger.info(
      `[PdfReaudit] Metrics calculated: ` +
      `${totalOriginal} → ${totalNew} issues (${resolutionRate.toFixed(1)}% resolved)`
    );

    return {
      totalOriginal,
      totalNew,
      resolvedCount,
      remainingCount,
      regressionCount,
      trueRegressionCount,
      newlyRevealedCount,
      movedToReviewCount,
      resolutionRate,
      criticalResolved,
      criticalRemaining,
      severityBreakdown,
    };
  }

  /**
   * Get empty metrics for error cases
   *
   * @returns Empty success metrics
   */
  private getEmptyMetrics(): SuccessMetrics {
    return {
      totalOriginal: 0,
      totalNew: 0,
      resolvedCount: 0,
      remainingCount: 0,
      regressionCount: 0,
      trueRegressionCount: 0,
      newlyRevealedCount: 0,
      resolutionRate: 0,
      criticalResolved: 0,
      criticalRemaining: 0,
      severityBreakdown: {
        critical: { resolved: 0, remaining: 0 },
        serious: { resolved: 0, remaining: 0 },
        moderate: { resolved: 0, remaining: 0 },
        minor: { resolved: 0, remaining: 0 },
      },
    };
  }

  /**
   * Merge a partial progress update into job.output.postRemediationProgress
   * so the frontend can poll GET /jobs/:id for "X of Y pages" / "X of Y
   * validators" during this fire-and-forget re-audit pass, the same way it
   * already polls job.input.validatorProgress during the initial audit.
   * Best-effort — a failed progress write must never fail the re-audit itself.
   */
  private async updateReauditProgress(
    jobId: string,
    partial: {
      currentPage?: number;
      totalPages?: number;
      completedValidators?: number;
      totalValidators?: number;
      currentValidator?: string;
      altTextImageProgress?: { completed: number; total: number } | null;
      contrastPageProgress?: { completed: number; total: number } | null;
    }
  ): Promise<void> {
    try {
      const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
      const output = (job?.output ?? {}) as Record<string, unknown>;
      const prevProgress = (output.postRemediationProgress ?? {}) as Record<string, unknown>;
      await prisma.job.update({
        where: { id: jobId },
        data: {
          output: {
            ...output,
            postRemediationProgress: { ...prevProgress, ...partial, updatedAt: new Date().toISOString() },
          } as Prisma.InputJsonObject,
        },
      });
    } catch (err) {
      logger.warn(`[PdfReaudit] Failed to update progress for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Saves the exact buffer that just failed pdfjs-dist's "Invalid {page,
   * pageIndex,destination} request." a second time (retry exhausted) to a
   * clearly-marked diagnostic key -- NOT the original or remediated-file
   * slot, so it can never be mistaken for either and never gets served back
   * to a user. Real incident (X5.pdf and T3, both
   * 2026-11-20): this exact failure recurred identically on the retry both
   * times, which argues against pure pdfjs-dist non-determinism and for
   * something reproducible about the specific buffer -- but
   * revertUnpersistedApplies discards that buffer on every failure, so every
   * past occurrence destroyed its own evidence before anyone could inspect
   * it. One saved sample is enough to finally run the same page-tree
   * consistency check (pdf-lib count vs pdfjs numPages vs declared /Count vs
   * actual reachable leaves) against the ACTUAL failing bytes instead of the
   * job's current (already-reverted-back-to-good) stored file.
   *
   * Best-effort and intentionally swallows its own errors -- called from
   * inside an existing catch block that's about to re-throw the real audit
   * error; a storage failure here must never mask or replace that.
   */
  private async saveDiagnosticBuffer(jobId: string, fileName: string, buffer: Buffer, errorMessage: string): Promise<void> {
    try {
      const diagnosticFileName = `diagnostic-reaudit-failure-${Date.now()}-${path.basename(fileName)}`;
      const key = await fileStorageService.saveFile(jobId, diagnosticFileName, buffer);
      logger.error(
        `[PdfReaudit] Saved diagnostic copy of the failing buffer for job ${jobId} at ${key} (${buffer.length} bytes) -- ` +
        `"${errorMessage}" recurred after one retry; inspect this exact buffer's /Pages tree to root-cause it.`
      );
    } catch (err) {
      logger.warn(`[PdfReaudit] Failed to save diagnostic buffer for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const pdfReauditService = new PdfReauditService();
