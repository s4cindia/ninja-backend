/**
 * PDF Link Destination Validator
 *
 * Detects Link annotations that already exist in the document but go
 * nowhere -- no `/A` (action dictionary) and no `/Dest` (direct
 * destination) on the annotation itself. Distinct from both
 * PdfLinkValidator (judges the TEXT QUALITY of a link that already works)
 * and PdfLinkCompletenessValidator (URL-shaped plain TEXT with no
 * underlying annotation at all) -- this is the third, remaining shape: a
 * real Link annotation, presumably once clickable or broken by a later
 * edit, that activates nothing at all today.
 *
 * Reads the raw annotation dictionary directly via pdf-lib, the same
 * convention as pdf-tab-order.validator.ts and
 * pdf-link-completeness.validator.ts's own struct-tree reads -- not
 * pdfjs's interpreted `annot.url`/`annot.dest` (PdfLink.url/destination),
 * which only gets populated for the action types pdfjs itself knows how to
 * resolve into a one-click target. A Link annotation with, say, a
 * `/Launch` or `/SubmitForm` action has a real `/A` and is NOT dead, but
 * pdfjs would leave both `.url` and `.dest` undefined for it too --
 * relying on those derived fields would false-positive on exactly the
 * annotations this check must not flag.
 *
 * Also detects a second, distinct dead shape: a Link annotation with a
 * real `/A` action, but one that's `/GoToR` ("go to remote" -- a
 * destination in a DIFFERENT file, PDF32000 §12.6.4.3) rather than an
 * internal `/GoTo`. Confirmed real and common in print-production PDFs
 * that were later merged into one combined file for digital distribution:
 * each GoToR is a leftover cross-reference authored against the ORIGINAL,
 * still-separate source file, which activates nothing (or opens an
 * unrelated/missing file) once merged -- functionally as dead as having no
 * action at all, just via a different mechanism. This document's own
 * on-disk path (ParsedPDF.filePath) is always a pipeline-generated
 * temp/upload path, never the GoToR's own authored target filename, so
 * there is no reliable way to confirm a GoToR ever points at "this
 * document itself" -- every GoToR found here is treated as external.
 *
 * Detect-only at the validator level for both shapes: no dispatch branch
 * in ai-analysis.service.ts drives an automatic fix purely from this
 * validator's own output. pdf-structure-writer.service.ts's
 * fixDeadLinkRetarget attempts a real internal retarget for both codes
 * (via AuditIssue.deadLinkRetargetData, populated below) when the
 * destination can be resolved unambiguously, and otherwise leaves the
 * issue exactly as reported here for manual review -- same "decline
 * rather than guess" convention as fixCrossReferenceLink.
 *
 * WCAG 2.4.4 (Link Purpose - In Context) -- an activatable control whose
 * own purpose/destination is entirely undefined or unreachable. No
 * Matterhorn checkpoint maps to this shape specifically: Checkpoint 28's
 * own Link-annotation conditions (28-011/28-012) are about structural
 * nesting and the Contents/alt description, not about whether the
 * annotation's action exists or resolves at all.
 */

import { PDFName, PDFArray, PDFDict, PDFRef, PDFString, PDFHexString, PDFNumber } from 'pdf-lib';
import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { pdfModifierService } from '../pdf-modifier.service';
import { logger } from '../../../lib/logger';

export interface LinkDestinationValidationResult {
  issues: AuditIssue[];
  metadata: {
    linkAnnotationCount: number;
    linksWithNoDestination: number;
    linksWithExternalFileTarget: number;
  };
}

class PdfLinkDestinationValidator {
  name = 'PdfLinkDestinationValidator';
  private issueCounter = 0;

  async validate(parsedPdf: ParsedPDF): Promise<LinkDestinationValidationResult> {
    this.issueCounter = 0;
    const doc = parsedPdf.pdfLibDoc;
    const issues: AuditIssue[] = [];
    let linkAnnotationCount = 0;
    let linksWithExternalFileTarget = 0;

    const pages = doc.getPages();
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const pageNumber = i + 1;
      const pageWidth = page.getWidth();
      const pageHeight = page.getHeight();

      const annotsRaw = page.node.get(PDFName.of('Annots'));
      const annots = annotsRaw instanceof PDFRef ? doc.context.lookup(annotsRaw) : annotsRaw;
      if (!(annots instanceof PDFArray)) continue;

      for (let a = 0; a < annots.size(); a++) {
        const annotRef = annots.get(a);
        const annot = annotRef instanceof PDFRef ? doc.context.lookup(annotRef) : annotRef;
        if (!(annot instanceof PDFDict)) continue;

        const subtype = annot.get(PDFName.of('Subtype'))?.toString();
        if (subtype !== '/Link') continue;
        linkAnnotationCount++;

        const ref: { annotIndex: number; objNum?: number; gen?: number } = {
          annotIndex: a,
          objNum: annotRef instanceof PDFRef ? annotRef.objectNumber : undefined,
          gen: annotRef instanceof PDFRef ? annotRef.generationNumber : undefined,
        };

        const actionRaw = annot.get(PDFName.of('A'));
        const action = actionRaw instanceof PDFRef ? doc.context.lookup(actionRaw) : actionRaw;
        const actionSubtype = action instanceof PDFDict ? action.get(PDFName.of('S'))?.toString() : undefined;
        const hasDest = annot.get(PDFName.of('Dest')) !== undefined;

        const rectRaw = annot.get(PDFName.of('Rect'));
        const rect = rectRaw instanceof PDFArray
          ? rectRaw.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : 0))
          : undefined;
        const contentsRaw = annot.get(PDFName.of('Contents'));
        const contents = contentsRaw instanceof PDFString || contentsRaw instanceof PDFHexString
          ? contentsRaw.decodeText()
          : undefined;

        if (actionSubtype === '/GoToR') {
          linksWithExternalFileTarget++;
          const fileName = pdfModifierService.getLinkExternalFileName(doc, annot);
          const destPageIndex = pdfModifierService.getGoToRDestPageIndex(doc, annot);
          issues.push(this.createExternalFileIssue(pageNumber, pageWidth, pageHeight, rect, contents, fileName, ref, destPageIndex));
          continue;
        }

        if (actionRaw !== undefined || hasDest) continue; // a real, resolvable action (/URI, internal /GoTo, etc.) -- not dead

        issues.push(this.createIssue(pageNumber, pageWidth, pageHeight, rect, contents, ref));
      }
    }

    logger.info(
      `[PdfLinkDestinationValidator] ${linkAnnotationCount} Link annotation(s), ${issues.length - linksWithExternalFileTarget} with no /A and no /Dest, ${linksWithExternalFileTarget} with a /GoToR external-file target`
    );

    return {
      issues,
      metadata: { linkAnnotationCount, linksWithNoDestination: issues.length - linksWithExternalFileTarget, linksWithExternalFileTarget },
    };
  }

  private createIssue(
    pageNumber: number,
    pageWidth: number,
    pageHeight: number,
    rect: number[] | undefined,
    contents: string | undefined,
    ref: { annotIndex: number; objNum?: number; gen?: number },
  ): AuditIssue {
    const box = rect && rect.length === 4
      ? { x: rect[0], y: pageHeight - rect[3], width: rect[2] - rect[0], height: rect[3] - rect[1] }
      : undefined;

    return {
      id: `link-destination-${++this.issueCounter}`,
      source: 'link-destination-validator',
      severity: 'moderate',
      code: 'LINK-ANNOTATION-NO-TARGET',
      message: contents
        ? `Link annotation ("${contents.substring(0, 80)}") has no action and no destination -- activating it does nothing`
        : 'Link annotation has no action and no destination -- activating it does nothing',
      wcagCriteria: ['2.4.4'],
      location: `Page ${pageNumber}` + (box ? ` at (${Math.round(box.x)}, ${Math.round(box.y)})` : ''),
      category: 'links',
      suggestion:
        'This Link annotation has neither an /A action nor a /Dest destination, so it is a dead control. An automatic fix will retarget it to a real internal destination when one can be resolved unambiguously (from a matching Contents-page entry); otherwise this stays flagged for manual review.',
      context: contents ? `Annotation Contents: "${contents}"` : 'No /Contents on the annotation either',
      pageNumber,
      boundingBox: box ? { ...box, pageWidth, pageHeight } : undefined,
      deadLinkRetargetData: ref,
    };
  }

  private createExternalFileIssue(
    pageNumber: number,
    pageWidth: number,
    pageHeight: number,
    rect: number[] | undefined,
    contents: string | undefined,
    fileName: string | null,
    ref: { annotIndex: number; objNum?: number; gen?: number },
    destPageIndex: number | null,
  ): AuditIssue {
    const box = rect && rect.length === 4
      ? { x: rect[0], y: pageHeight - rect[3], width: rect[2] - rect[0], height: rect[3] - rect[1] }
      : undefined;
    const target = fileName ?? 'an unspecified external file';

    return {
      id: `link-destination-${++this.issueCounter}`,
      source: 'link-destination-validator',
      severity: 'moderate',
      code: 'LINK-ANNOTATION-EXTERNAL-FILE-TARGET',
      message: `Link annotation has a /GoToR action targeting ${target}, not this document -- activating it does nothing in this document's own context`,
      wcagCriteria: ['2.4.4'],
      location: `Page ${pageNumber}` + (box ? ` at (${Math.round(box.x)}, ${Math.round(box.y)})` : ''),
      category: 'links',
      suggestion:
        'This Link annotation points at a different file (likely a leftover reference from before this document was merged/combined). An automatic fix will retarget it to a real internal destination in this document when one can be resolved unambiguously; otherwise this stays flagged for manual review.',
      context: `GoToR target file: "${target}"`,
      pageNumber,
      boundingBox: box ? { ...box, pageWidth, pageHeight } : undefined,
      deadLinkRetargetData: { ...ref, externalDestPageIndex: destPageIndex ?? undefined },
    };
  }
}

export const pdfLinkDestinationValidator = new PdfLinkDestinationValidator();
