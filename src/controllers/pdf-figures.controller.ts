/**
 * PDF Figures Controller
 *
 * Certification-reviewer visibility into a job's Figures, independent of
 * AiAnalysis's own suggestion-row lifecycle -- see figure-review.service.ts's
 * header comment for why this exists at all.
 *
 * Short alt and long description (EPUB-from-PDF Phase 2, PR J): when an
 * operator gives a long description, /Alt holds it (unchanged), and the
 * short alt they typed is kept on FigureAltEdit.shortAlt -- the PDF has no
 * place for both. GET reports the two separately; PUT .../short-alt adds or
 * edits the short alt of a figure whose /Alt is still exactly its stored
 * long description, in the database only (no PDF write, so no revocation).
 *
 * AI drafts: the short alt and long description drafting wrote for a figure
 * are also kept per figure (figure-image-classification-store.ts), so they
 * are still shown, pre-filled for review, after the AI suggestion row is
 * pruned by a re-audit.
 */

import { Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { fileStorageService } from '../services/storage/file-storage.service';
import { pdfModifierService } from '../services/pdf/pdf-modifier.service';
import { listFiguresInDoc, writeFigureAlt } from '../services/pdf/figure-review.service';
import {
  loadFigureAltDrafts,
  loadFigureClassifications,
  loadFigureReviewStates,
  recordFigureReviewDecision,
  type FigureAltDraft,
  type FigureClassificationRecord,
  type FigureReviewState,
} from '../services/pdf/figure-image-classification-store';
import { resolveElementPageNumber, buildPageByRef, resolveElementRef } from '../services/pdf/structure-tag-inventory.service';
import { isGenericAltText, buildIssueFingerprint, SHORT_ALT_MAX_LENGTH, LONG_DESCRIPTION_MAX_LENGTH } from '../services/pdf/ai-analysis.service';
import { MIN_ALT_TEXT_LENGTH } from '../services/pdf/validators/pdf-alttext.validator';
import { remediationCycleLockService, assertNotLocked } from '../services/pdf/remediation-cycle-lock.service';
import type { AuditIssue } from '../services/audit/base-audit.service';
import { PDFDict, type PDFDocument } from 'pdf-lib';
import { confidenceReasonOf } from '../services/pdf/alt-confidence-score';

/** "figure_p{page}_mc{mcid}" -- the element-id convention AiAnalysis issues
 * for a Figure already use (pdf-figure-structtree.validator.ts et al.) --
 * parsed back out so a Figure's own leaf MCID set can be matched against
 * it, since FigureReviewItem.ref uses a different (objNum-gen) convention. */
function parseFigurePageMcid(element: string | null | undefined): { page: number; mcid: number } | null {
  if (!element) return null;
  const match = /^figure_p(\d+)_mc(\d+)$/.exec(element);
  if (!match) return null;
  return { page: parseInt(match[1], 10), mcid: parseInt(match[2], 10) };
}

type JobOutput = Record<string, unknown>;
type ListedFigure = ReturnType<typeof listFiguresInDoc>[number];

/** The job's current PDF (remediated if there is one) and its fileName. */
async function loadJobPdf(jobId: string, output: JobOutput) {
  const fileName = (output.fileName as string | undefined) ?? 'document.pdf';
  let pdfBuffer = await fileStorageService.getRemediatedFile(jobId, fileName).catch(() => null);
  if (!pdfBuffer) pdfBuffer = await fileStorageService.getFile(jobId, fileName);
  if (!pdfBuffer) throw AppError.notFound('PDF file not found in storage');
  return { fileName, doc: await pdfModifierService.loadPDF(pdfBuffer) };
}

/**
 * Rows stored per figure element id (the AI drafts, the classifications),
 * matched to Figures. An element id of the "figure_p{page}_mc{mcid}" shape
 * matches by page and MCID, like the AiAnalysis rows below; an image id
 * ("img_p{page}_{index}_{name}") resolves to its Figure the way the alt-text
 * writer does (pdfModifierService.resolveFigureForImage).
 */
function figureLookup<T extends { imageId: string }>(jobId: string, doc: PDFDocument, rows: T[], what: string) {
  const byPageMcid = new Map<string, T>();
  const byFigure = new Map<PDFDict, T>();
  let allFigures: PDFDict[] | undefined;
  for (const row of rows) {
    const parsed = parseFigurePageMcid(row.imageId);
    if (parsed) {
      byPageMcid.set(`${parsed.page}:${parsed.mcid}`, row);
      continue;
    }
    try {
      allFigures ??= pdfModifierService.getAllFigureElements(doc);
      const figure = pdfModifierService.resolveFigureForImage(doc, row.imageId, allFigures);
      if (figure && !byFigure.has(figure)) byFigure.set(figure, row);
    } catch (err) {
      logger.debug(`[PdfFigures] job ${jobId}: could not resolve ${what} ${row.imageId} to a Figure: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return (figure: ListedFigure): T | undefined => {
    const byMcid = figure.mcids.map((mcid) => byPageMcid.get(`${figure.pageNumber}:${mcid}`)).find((d) => d !== undefined);
    if (byMcid) return byMcid;
    if (byFigure.size === 0) return undefined;
    const ref = resolveElementRef(doc, figure.ref);
    const dict = ref ? doc.context.lookup(ref) : undefined;
    return dict instanceof PDFDict ? byFigure.get(dict) : undefined;
  };
}

/**
 * Every row stored for a Figure, under either id shape (see figureLookup),
 * in stored order without repeats. Several image placements can share one
 * Figure, and each can carry its own row: the alt-text reviews need all of
 * them, not just the first. An MCID-form row matches only an MCID the Figure
 * owns directly (ownMcids): a nested Figure's MCIDs are that Figure's, so
 * deciding the outer one never closes the inner one's review.
 */
function figureLookupAll<T extends { imageId: string }>(jobId: string, doc: PDFDocument, rows: T[], what: string) {
  const byPageMcid = new Map<string, T[]>();
  const byFigure = new Map<PDFDict, T[]>();
  let allFigures: PDFDict[] | undefined;
  const add = <K>(map: Map<K, T[]>, key: K, row: T) => {
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  };
  for (const row of rows) {
    const parsed = parseFigurePageMcid(row.imageId);
    if (parsed) {
      add(byPageMcid, `${parsed.page}:${parsed.mcid}`, row);
      continue;
    }
    try {
      allFigures ??= pdfModifierService.getAllFigureElements(doc);
      const figure = pdfModifierService.resolveFigureForImage(doc, row.imageId, allFigures);
      if (figure) add(byFigure, figure, row);
    } catch (err) {
      logger.debug(`[PdfFigures] job ${jobId}: could not resolve ${what} ${row.imageId} to a Figure: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return (figure: ListedFigure): T[] => {
    const found = new Set<T>();
    for (const mcid of figure.ownMcids) {
      for (const row of byPageMcid.get(`${figure.pageNumber}:${mcid}`) ?? []) found.add(row);
    }
    if (byFigure.size > 0) {
      const ref = resolveElementRef(doc, figure.ref);
      const dict = ref ? doc.context.lookup(ref) : undefined;
      if (dict instanceof PDFDict) for (const row of byFigure.get(dict) ?? []) found.add(row);
    }
    return [...found];
  };
}

/**
 * AiAnalysis rows by "{page}:{mcid}" (for onManualReviewList and the AI's
 * long description) and the latest FigureAltEdit per ref -- joined by
 * (page, mcid), the same fingerprint->issue enrichment pattern
 * getApplyFailureReport already uses (pdf-remediation.controller.ts), since
 * AiAnalysis rows don't store page/element directly.
 */
async function loadFigureContext(jobId: string, output: JobOutput, doc: PDFDocument) {
  const currentIssues = ((output.auditReport as { issues?: AuditIssue[] } | undefined)?.issues ?? []) as AuditIssue[];
  const issueByFingerprint = new Map(currentIssues.map((i) => [buildIssueFingerprint(i), i]));

  const analysisRows = await prisma.aiAnalysis.findMany({
    where: { jobId },
    select: { issueFingerprint: true, extendedAlt: true, requiresManualReview: true, manualReviewCompletedAt: true, confidenceSignals: true },
  });
  // Keyed "{page}:{mcid}" -- only rows whose matched issue resolves to a
  // Figure's mc-form element id are reachable here; rows for a
  // positional ("figure_p{page}_{index}") id are skipped, since
  // listFiguresInDoc already omits any Figure with no resolvable MCID
  // (extractStructureTagsForPage's own documented convention) -- there
  // would be nothing on our side to match a positional id against.
  const analysisByPageMcid = new Map<string, (typeof analysisRows)[number]>();
  for (const row of analysisRows) {
    const issue = row.issueFingerprint ? issueByFingerprint.get(row.issueFingerprint) : undefined;
    const parsed = parseFigurePageMcid(issue?.element);
    if (parsed) analysisByPageMcid.set(`${parsed.page}:${parsed.mcid}`, row);
  }

  // Edit history: most recent edit per ref (append-only table, so the
  // latest row per elementRef is "the current edit" for display).
  const edits = await prisma.figureAltEdit.findMany({
    where: { jobId },
    orderBy: { editedAt: 'desc' },
    select: { elementRef: true, editedById: true, editedAt: true, newAlt: true, longDescription: true, shortAlt: true },
  });
  const latestEditByRef = new Map<string, (typeof edits)[number]>();
  for (const edit of edits) {
    if (!latestEditByRef.has(edit.elementRef)) latestEditByRef.set(edit.elementRef, edit);
  }

  const draftOf = figureLookup<FigureAltDraft>(jobId, doc, await loadFigureAltDrafts(jobId), 'draft');
  const classificationOf = figureLookup<FigureClassificationRecord>(jobId, doc, await loadFigureClassifications(jobId), 'classification');
  const reviewStates = await loadFigureReviewStates(jobId);
  // All of a Figure's reviews: one per image placement that opened one. The
  // Figure shows an open one while any is open (the audits keep the pending
  // issue open until every placement's review is decided).
  const reviewsOf = figureLookupAll<FigureReviewState>(jobId, doc, reviewStates, 'review');
  const reviewOf = (figure: ListedFigure): FigureReviewState | undefined => {
    const all = reviewsOf(figure);
    return all.find((r) => !r.reviewDecision) ?? all[0];
  };
  // Each scored AI alt draft's reason, by its issue's element id (either id
  // shape), so a held figure can say why it scored low.
  const reasonRows = analysisRows.flatMap((row) => {
    const element = row.issueFingerprint ? issueByFingerprint.get(row.issueFingerprint)?.element : undefined;
    const reason = confidenceReasonOf(row.confidenceSignals);
    return element && reason ? [{ imageId: element, reason }] : [];
  });
  const confidenceReasonFor = figureLookup<{ imageId: string; reason: string }>(jobId, doc, reasonRows, 'confidence reason');

  /** The figure's alt texts: what /Alt holds, the long description, the short alt, the AI drafts. */
  const altsOf = (figure: ListedFigure) => {
    const matchedAnalysis = figure.mcids
      .map((mcid) => analysisByPageMcid.get(`${figure.pageNumber}:${mcid}`))
      .find((row) => row !== undefined);
    const lastEdit = latestEditByRef.get(figure.ref);
    // An edit counts only while /Alt is still what it wrote: a later change
    // by another path (an AI apply, a re-tag) makes its texts stale.
    const liveEdit = lastEdit && figure.alt !== null && figure.alt === lastEdit.newAlt ? lastEdit : undefined;
    const editLong = liveEdit?.longDescription ?? null;
    const draft = draftOf(figure);
    const aiLong = matchedAnalysis?.extendedAlt ?? draft?.longDescription ?? null;
    const longDescription = editLong ?? aiLong;
    const shortAlt = editLong ? liveEdit?.shortAlt ?? null : null;
    return {
      matchedAnalysis,
      lastEdit,
      longDescription,
      longDescriptionSource: (editLong ? 'edit' : aiLong ? 'ai' : null) as 'edit' | 'ai' | null,
      shortAlt,
      /** The AI's drafted short alt, kept per figure. */
      draftShortAlt: draft?.shortAlt ?? null,
      /** /Alt is exactly the long description: a short alt can be added in the database only. */
      altIsLongDescription: figure.alt !== null && longDescription !== null && figure.alt === longDescription,
      classification: classificationOf(figure),
      /** The figure's alt-text review (open or decided), null when none is recorded. */
      review: reviewOf(figure) ?? null,
      /** Every open review on the figure, one per image placement that opened one. */
      openReviews: reviewsOf(figure).filter((r) => !r.reviewDecision),
      /** Why the figure's AI alt draft scored as it did, null when not scored or nothing pulled it down. */
      confidenceReason: confidenceReasonFor(figure)?.reason ?? null,
    };
  };

  /**
   * Reviews still open whose figure is not in the current PDF (re-tagged,
   * merged, or removed since the review opened): listed for the Figures
   * panel to close with 'dismissed'.
   */
  const orphanedReviews = (figures: readonly ListedFigure[]): FigureReviewState[] => {
    const matched = new Set<FigureReviewState>();
    for (const figure of figures) {
      for (const r of reviewsOf(figure)) matched.add(r);
    }
    return reviewStates.filter((r) => !r.reviewDecision && !matched.has(r));
  };

  return { edits, altsOf, orphanedReviews };
}

/**
 * The figure's texts and review before an alt edit, read before the PDF is
 * changed. Undefined when the figure is not listed or the read fails: a
 * failure here never blocks the edit itself, it only leaves the review open.
 */
async function openReviewBeforeEdit(jobId: string, output: JobOutput, doc: PDFDocument, ref: string) {
  try {
    const listed = listFiguresInDoc(doc).find((f) => f.ref === ref);
    return listed ? (await loadFigureContext(jobId, output, doc)).altsOf(listed) : undefined;
  } catch (err) {
    logger.warn(`[PdfFigures] job ${jobId}: could not read the review state of ${ref} before an edit: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** The page a stored element id names (img_p{N}_..., figure_p{N}_...), or null. */
function pageOfElementId(imageId: string): number | null {
  const m = /^(?:img|figure)_p(\d+)_/.exec(imageId);
  return m ? parseInt(m[1], 10) : null;
}

/** A review state as the Figures panel shows it; decidedBy resolved to a name. */
function reviewView(r: FigureReviewState, nameOf: (id: string) => string | null) {
  return {
    imageId: r.imageId,
    cause: r.reviewCause,
    openedAt: r.reviewOpenedAt,
    decision: r.reviewDecision,
    decidedAt: r.reviewDecidedAt,
    decidedBy: r.reviewDecidedBy ? nameOf(r.reviewDecidedBy) : null,
    pending: !r.reviewDecision,
  };
}

class PdfFiguresController {
  /**
   * GET /pdf/:jobId/figures
   */
  async listFigures(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const job = req.job!;
      const jobId = job.id;

      const output = (job.output ?? {}) as JobOutput;
      const { doc } = await loadJobPdf(jobId, output);
      const figures = listFiguresInDoc(doc);
      const { edits, altsOf, orphanedReviews } = await loadFigureContext(jobId, output, doc);
      const reviewsByFigure = figures.map((f) => altsOf(f).review);
      const editorIds = [...new Set([
        ...edits.map((e) => e.editedById),
        ...reviewsByFigure.flatMap((r) => (r?.reviewDecidedBy ? [r.reviewDecidedBy] : [])),
      ])];
      const editors = editorIds.length > 0
        ? await prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, email: true, firstName: true, lastName: true } })
        : [];
      const editorById = new Map(editors.map((u) => [u.id, u]));
      const nameOf = (id: string): string | null => {
        const u = editorById.get(id);
        return u ? `${u.firstName} ${u.lastName}`.trim() || u.email : null;
      };

      const data = figures.map((figure) => {
        const altTrimmed = figure.alt?.trim() ?? '';
        const { matchedAnalysis, lastEdit, longDescription, longDescriptionSource, shortAlt, draftShortAlt, altIsLongDescription, classification, review, confidenceReason } = altsOf(figure);
        const onManualReviewList = !!matchedAnalysis?.requiresManualReview && matchedAnalysis.manualReviewCompletedAt === null;
        const editor = lastEdit ? editorById.get(lastEdit.editedById) : undefined;

        return {
          ref: figure.ref,
          pageNumber: figure.pageNumber,
          bbox: figure.bbox,
          // The short alt when one is stored (PR J): /Alt holds the long
          // description then, which used to come back here as the alt.
          // With no /Alt at all, the AI's draft, so the panel opens
          // pre-filled with it (an over-limit draft that was not applied).
          alt: shortAlt ?? figure.alt ?? draftShortAlt,
          shortAlt,
          /** The AI's drafted short alt for this figure, null when none is stored. */
          draftShortAlt,
          /** What the PDF's /Alt actually holds. */
          pdfAlt: figure.alt,
          longDescription,
          longDescriptionSource,
          hasLongDescription: !!longDescription,
          altIsLongDescription,
          caption: figure.caption,
          /**
           * The image type drafting stored for this figure ("diagram", "photo",
           * ...; "unclassified" when a draft was stored without one) and its
           * complexity, so a run's classifications can be read back. Null when
           * nothing is stored for it.
           */
          classification: classification ? { type: classification.type, complexity: classification.complexity } : null,
          /** The figure's alt-text review: why an item was held for a person, and the decision once made. */
          review: review ? reviewView(review, nameOf) : null,
          /** Why the AI alt draft scored as it did (e.g. "not grounded in nearby text"); null when not scored. */
          confidenceReason,
          flags: {
            missing: figure.alt === null,
            generic: figure.alt !== null && altTrimmed.length > 0 && isGenericAltText(altTrimmed),
            short: figure.alt !== null && altTrimmed.length > 0 && altTrimmed.length < MIN_ALT_TEXT_LENGTH,
            onManualReviewList,
            /** An alt-text item for this figure waits for a decision (ALT-TEXT-REVIEW-PENDING). */
            reviewPending: !!review && !review.reviewDecision,
          },
          lastEditedBy: editor ? `${editor.firstName} ${editor.lastName}`.trim() || editor.email : null,
          lastEditedAt: lastEdit?.editedAt ?? null,
        };
      });

      const orphans = orphanedReviews(figures).map((r) => ({ ...reviewView(r, nameOf), pageNumber: pageOfElementId(r.imageId) }));
      res.json({ success: true, data: { figures: data, orphanedReviews: orphans } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /pdf/:jobId/figures/:ref/alt
   */
  async updateFigureAlt(req: Request, res: Response, next: NextFunction): Promise<void> {
    let lockAcquired = false;
    let cycleNumber: number | undefined;
    const jobIdForFinally = req.job?.id;
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');

      const job = req.job!;
      const jobId = job.id;
      const { ref } = req.params;
      const { alt, longDescription } = req.body as { alt?: string; longDescription?: string };

      if (!looksLikeElementRef(ref)) throw AppError.badRequest('Invalid figure ref');
      if (!alt || alt.trim().length === 0) throw AppError.badRequest('alt text must not be empty');
      const altTrimmed = alt.trim();
      if (altTrimmed.length > SHORT_ALT_MAX_LENGTH) {
        throw AppError.badRequest(`alt text must be ${SHORT_ALT_MAX_LENGTH} characters or fewer`);
      }
      if (isGenericAltText(altTrimmed)) {
        throw AppError.badRequest('alt text is too generic to save -- describe what the figure actually shows');
      }
      const longDescriptionTrimmed = longDescription?.trim();
      if (longDescriptionTrimmed && longDescriptionTrimmed.length > LONG_DESCRIPTION_MAX_LENGTH) {
        throw AppError.badRequest(`long description must be ${LONG_DESCRIPTION_MAX_LENGTH} characters or fewer`);
      }

      const lock = await remediationCycleLockService.acquireLock(jobId, req.user.id, 'figure_alt_edit');
      if (!lock.acquired) {
        throw AppError.conflict(
          'A remediation cycle is currently in progress for this job. Wait for it to finish before editing figure alt text.',
          'REMEDIATION_CYCLE_IN_PROGRESS',
          { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source }
        );
      }
      lockAcquired = true;
      cycleNumber = lock.cycleNumber!;

      const output = (job.output ?? {}) as JobOutput;
      const { fileName, doc } = await loadJobPdf(jobId, output);
      // An open review on this figure is decided by this edit: 'applied'
      // when the alt written is the held draft, 'edited' when it is the
      // person's own.
      const before = await openReviewBeforeEdit(jobId, output, doc, ref);
      const openReviews = before?.openReviews ?? [];

      // The long description, when present, IS the real accessible
      // description that ends up in /Alt -- same precedent as "Approve &
      // apply long description" (pdf-ai-analysis.controller.ts's
      // applySuggestion, called with the long text as `value`): there is no
      // separate PDF attribute for it, /Alt has no real PDF-spec length
      // limit, and the short `alt` is the baseline when no longer
      // description is given.
      const newAltText = longDescriptionTrimmed || altTrimmed;
      const writeResult = writeFigureAlt(doc, ref, newAltText);
      if (!writeResult.success) {
        throw AppError.badRequest(writeResult.error ?? 'Failed to write alt text');
      }

      const elementRef = resolveElementRef(doc, ref)!;
      const pageByRef = buildPageByRef(doc);
      const pageNumber = resolveElementPageNumber(doc, elementRef, pageByRef) ?? 0;

      const modifiedBuffer = await pdfModifierService.savePDF(doc);
      // fileStorageService.onRemediatedFileSaved's registered hook
      // (remediated-file-save-hook.ts) revokes any active certification of
      // this file automatically the moment this save lands -- no separate
      // revoke call needed here.
      const savedPath = await fileStorageService.saveRemediatedFile(jobId, fileName, modifiedBuffer);
      const latestJobForWrite = await prisma.job.findUnique({ where: { id: jobId } });
      const currentOutput = (latestJobForWrite?.output ?? {}) as Record<string, unknown>;
      await prisma.job.update({
        where: { id: jobId },
        data: { output: { ...currentOutput, remediatedFileUrl: savedPath } },
      });

      const editRow = await prisma.figureAltEdit.create({
        data: {
          jobId,
          elementRef: ref,
          pageNumber,
          oldAlt: writeResult.before,
          newAlt: newAltText,
          longDescription: longDescriptionTrimmed || null,
          // What the operator typed as the short alt (PR J); /Alt above is
          // unchanged (the long text when there is one).
          shortAlt: altTrimmed,
          editedById: req.user.id,
        },
      });

      if (openReviews.length > 0) {
        const wroteDraft = altTrimmed === before?.draftShortAlt?.trim() &&
          (!longDescriptionTrimmed || longDescriptionTrimmed === before?.longDescription?.trim());
        // Best effort: the PDF, the job and the edit history are already
        // saved, so a failure is logged and leaves the review open, rather
        // than reporting a saved edit as failed (and inviting a retry that
        // appends a duplicate edit).
        // The edit decides the Figure, so every placement's open review.
        for (const review of openReviews) {
          try {
            await recordFigureReviewDecision(jobId, review.imageId, wroteDraft ? 'applied' : 'edited', req.user.id);
          } catch (err) {
            logger.warn(`[PdfFigures] job ${jobId}: alt edit of ${ref} saved, but its review decision could not be recorded (${review.imageId}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      logger.info(`[PdfFigures] Updated alt text for ${ref} in job ${jobId}`);

      res.json({
        success: true,
        data: {
          ref,
          pageNumber,
          alt: newAltText,
          shortAlt: altTrimmed,
          longDescription: longDescriptionTrimmed || null,
          before: writeResult.before,
          editedAt: editRow.editedAt,
        },
      });
    } catch (error) {
      next(error);
    } finally {
      if (lockAcquired && jobIdForFinally && cycleNumber !== undefined) {
        await remediationCycleLockService.releaseLock(jobIdForFinally, cycleNumber);
      }
    }
  }

  /**
   * PUT /pdf/:jobId/figures/:ref/short-alt (PR J)
   *
   * Adds or edits the short alt of a figure whose /Alt is exactly its stored
   * long description (from a FigureAltEdit, or the AI's long description
   * applied as /Alt). Database only: the PDF is read, never written, so the
   * certification stands. Refused (409) once /Alt no longer matches -- the
   * short alt would then describe something else; edit the alt instead.
   */
  async updateFigureShortAlt(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) throw AppError.unauthorized('Not authenticated');
      const job = req.job!;
      const jobId = job.id;
      const { ref } = req.params;
      const { shortAlt } = req.body as { shortAlt?: string };

      if (!looksLikeElementRef(ref)) throw AppError.badRequest('Invalid figure ref');
      const shortTrimmed = shortAlt?.trim() ?? '';
      if (!shortTrimmed) throw AppError.badRequest('short alt text must not be empty');
      if (shortTrimmed.length > SHORT_ALT_MAX_LENGTH) {
        throw AppError.badRequest(`short alt text must be ${SHORT_ALT_MAX_LENGTH} characters or fewer`);
      }
      if (isGenericAltText(shortTrimmed)) {
        throw AppError.badRequest('short alt text is too generic to save -- describe what the figure actually shows');
      }

      const output = (job.output ?? {}) as JobOutput;
      const { doc } = await loadJobPdf(jobId, output);
      const figure = listFiguresInDoc(doc).find((f) => f.ref === ref);
      if (!figure) throw AppError.notFound('Figure not found in the current PDF');

      const { altsOf } = await loadFigureContext(jobId, output, doc);
      const { longDescription, altIsLongDescription } = altsOf(figure);
      if (!altIsLongDescription || longDescription === null) {
        throw AppError.conflict(
          "This figure's alt text in the PDF is not its stored long description (any more), so a short alt can't be added without changing the PDF. Edit the figure's alt text instead.",
          'ALT_NOT_LONG_DESCRIPTION',
        );
      }
      if (shortTrimmed === longDescription.trim()) {
        throw AppError.badRequest('The short alt must be shorter than the long description, not the same text');
      }

      await assertNotLocked(jobId);

      // Append-only, like every edit: records the same /Alt and long text
      // (nothing in the PDF changes) with the new short alt.
      const editRow = await prisma.figureAltEdit.create({
        data: {
          jobId,
          elementRef: ref,
          pageNumber: figure.pageNumber,
          oldAlt: figure.alt,
          newAlt: figure.alt!,
          longDescription,
          shortAlt: shortTrimmed,
          editedById: req.user.id,
        },
      });
      logger.info(`[PdfFigures] Stored a short alt (database only) for ${ref} in job ${jobId}`);

      res.json({
        success: true,
        data: { ref, pageNumber: figure.pageNumber, shortAlt: shortTrimmed, longDescription, pdfWritten: false, editedAt: editRow.editedAt },
      });
    } catch (error) {
      next(error);
    }
  }
}

export interface FigureReviewDecisionBody { decision: 'kept' | 'dismissed' }

/**
 * PUT /pdf/:jobId/figure-reviews/:imageId/decision (D7)
 *
 * Records a person's decision on a figure's open alt-text review, database
 * only: 'kept' (the alt text in the PDF stays; the held draft is set aside)
 * for a figure in the current PDF, 'dismissed' for an orphaned review whose
 * figure is gone. Applying the draft, or writing one's own, goes through PUT
 * .../figures/:ref/alt, which records 'applied' or 'edited' itself. Closes
 * ALT-TEXT-REVIEW-PENDING at the next audit; carried forward after that.
 */
async function decideFigureReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw AppError.unauthorized('Not authenticated');
    const job = req.job!;
    const jobId = job.id;
    const { imageId } = req.params;
    const { decision } = req.body as FigureReviewDecisionBody;

    const output = (job.output ?? {}) as JobOutput;
    const { doc } = await loadJobPdf(jobId, output);
    const figures = listFiguresInDoc(doc);
    const { altsOf, orphanedReviews } = await loadFigureContext(jobId, output, doc);
    // The open reviews of the Figure this review belongs to: a Figure shared
    // by several image placements carries one per placement.
    const figureReviews = figures.map((f) => altsOf(f).openReviews).find((rs) => rs.some((r) => r.imageId === imageId)) ?? [];
    const live = figureReviews.find((r) => r.imageId === imageId);
    const orphan = orphanedReviews(figures).find((r) => r.imageId === imageId);
    if (!live && !orphan) throw AppError.notFound('No open alt-text review for this figure');
    if (decision === 'dismissed' && !orphan) {
      throw AppError.conflict("This figure is still in the PDF: keep its alt text, or apply or edit it, instead of dismissing its review.", 'REVIEW_FIGURE_PRESENT');
    }
    if (decision === 'kept' && !live) {
      throw AppError.conflict("This review's figure is no longer in the PDF: dismiss it instead.", 'REVIEW_FIGURE_GONE');
    }

    await assertNotLocked(jobId);
    await recordFigureReviewDecision(jobId, imageId, decision, req.user.id);
    // Keeping the Figure's alt decides it for every placement; each other
    // open review is closed too, best effort, only while still open.
    const decidedImageIds = [imageId];
    for (const other of figureReviews) {
      if (other.imageId === imageId) continue;
      try {
        if (await recordFigureReviewDecision(jobId, other.imageId, decision, req.user.id, { onlyIfOpen: true })) decidedImageIds.push(other.imageId);
      } catch (err) {
        logger.warn(`[PdfFigures] job ${jobId}: could not also record '${decision}' for ${other.imageId}, which shares the Figure of ${imageId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    logger.info(`[PdfFigures] Recorded review decision '${decision}' for ${decidedImageIds.join(', ')} in job ${jobId}`);
    res.json({ success: true, data: { imageId, decision, decidedImageIds } });
  } catch (error) {
    next(error);
  }
}

/** Cheap shape check ("{objNum}-{gen}") before acquiring the remediation
 * lock or loading the PDF -- resolveElementRef (inside writeFigureAlt)
 * still does the real, doc-scoped resolution/existence check. */
function looksLikeElementRef(ref: string | undefined): ref is string {
  return !!ref && /^\d+-\d+$/.test(ref);
}

export const pdfFiguresController = Object.assign(new PdfFiguresController(), { decideFigureReview });
