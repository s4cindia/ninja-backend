/**
 * PDF Figures Controller
 *
 * Certification-reviewer visibility into a job's Figures, independent of
 * AiAnalysis's own suggestion-row lifecycle -- see figure-review.service.ts's
 * header comment for why this exists at all.
 */

import { Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { fileStorageService } from '../services/storage/file-storage.service';
import { pdfModifierService } from '../services/pdf/pdf-modifier.service';
import { listFiguresInDoc, writeFigureAlt } from '../services/pdf/figure-review.service';
import { resolveElementPageNumber, buildPageByRef, resolveElementRef } from '../services/pdf/structure-tag-inventory.service';
import { isGenericAltText, buildIssueFingerprint, SHORT_ALT_MAX_LENGTH, LONG_DESCRIPTION_MAX_LENGTH } from '../services/pdf/ai-analysis.service';
import { MIN_ALT_TEXT_LENGTH } from '../services/pdf/validators/pdf-alttext.validator';
import { remediationCycleLockService } from '../services/pdf/remediation-cycle-lock.service';
import type { AuditIssue } from '../services/audit/base-audit.service';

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

class PdfFiguresController {
  /**
   * GET /pdf/:jobId/figures
   */
  async listFigures(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const job = req.job!;
      const jobId = job.id;

      const output = (job.output ?? {}) as Record<string, unknown>;
      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';

      let pdfBuffer = await fileStorageService.getRemediatedFile(jobId, fileName).catch(() => null);
      if (!pdfBuffer) pdfBuffer = await fileStorageService.getFile(jobId, fileName);
      if (!pdfBuffer) throw AppError.notFound('PDF file not found in storage');

      const doc = await pdfModifierService.loadPDF(pdfBuffer);
      const figures = listFiguresInDoc(doc);

      // Cross-reference AiAnalysis for onManualReviewList + whether a long
      // description is attached -- joined by (page, mcid), the same
      // fingerprint->issue enrichment pattern getApplyFailureReport already
      // uses (pdf-remediation.controller.ts), since AiAnalysis rows don't
      // store page/element directly.
      const currentIssues = ((output.auditReport as { issues?: AuditIssue[] } | undefined)?.issues ?? []) as AuditIssue[];
      const issueByFingerprint = new Map(currentIssues.map((i) => [buildIssueFingerprint(i), i]));

      const analysisRows = await prisma.aiAnalysis.findMany({
        where: { jobId },
        select: { issueFingerprint: true, extendedAlt: true, requiresManualReview: true, manualReviewCompletedAt: true },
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
        select: { elementRef: true, editedById: true, editedAt: true },
      });
      const latestEditByRef = new Map<string, (typeof edits)[number]>();
      for (const edit of edits) {
        if (!latestEditByRef.has(edit.elementRef)) latestEditByRef.set(edit.elementRef, edit);
      }
      const editorIds = [...new Set(edits.map((e) => e.editedById))];
      const editors = editorIds.length > 0
        ? await prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, email: true, firstName: true, lastName: true } })
        : [];
      const editorById = new Map(editors.map((u) => [u.id, u]));

      const data = figures.map((figure) => {
        const altTrimmed = figure.alt?.trim() ?? '';
        const matchedAnalysis = figure.mcids
          .map((mcid) => analysisByPageMcid.get(`${figure.pageNumber}:${mcid}`))
          .find((row) => row !== undefined);
        const onManualReviewList = !!matchedAnalysis?.requiresManualReview && matchedAnalysis.manualReviewCompletedAt === null;
        const lastEdit = latestEditByRef.get(figure.ref);
        const editor = lastEdit ? editorById.get(lastEdit.editedById) : undefined;

        return {
          ref: figure.ref,
          pageNumber: figure.pageNumber,
          bbox: figure.bbox,
          alt: figure.alt,
          longDescription: matchedAnalysis?.extendedAlt ?? null,
          hasLongDescription: !!matchedAnalysis?.extendedAlt,
          caption: figure.caption,
          flags: {
            missing: figure.alt === null,
            generic: figure.alt !== null && altTrimmed.length > 0 && isGenericAltText(altTrimmed),
            short: figure.alt !== null && altTrimmed.length > 0 && altTrimmed.length < MIN_ALT_TEXT_LENGTH,
            onManualReviewList,
          },
          lastEditedBy: editor ? `${editor.firstName} ${editor.lastName}`.trim() || editor.email : null,
          lastEditedAt: lastEdit?.editedAt ?? null,
        };
      });

      res.json({ success: true, data: { figures: data } });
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

      const output = (job.output ?? {}) as Record<string, unknown>;
      const fileName = (output.fileName as string | undefined) ?? 'document.pdf';

      let pdfBuffer = await fileStorageService.getRemediatedFile(jobId, fileName).catch(() => null);
      if (!pdfBuffer) pdfBuffer = await fileStorageService.getFile(jobId, fileName);
      if (!pdfBuffer) throw AppError.notFound('PDF file not found in storage');

      const doc = await pdfModifierService.loadPDF(pdfBuffer);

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
          editedById: req.user.id,
        },
      });

      logger.info(`[PdfFigures] Updated alt text for ${ref} in job ${jobId}`);

      res.json({
        success: true,
        data: {
          ref,
          pageNumber,
          alt: newAltText,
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
}

/** Cheap shape check ("{objNum}-{gen}") before acquiring the remediation
 * lock or loading the PDF -- resolveElementRef (inside writeFigureAlt)
 * still does the real, doc-scoped resolution/existence check. */
function looksLikeElementRef(ref: string | undefined): ref is string {
  return !!ref && /^\d+-\d+$/.test(ref);
}

export const pdfFiguresController = new PdfFiguresController();
