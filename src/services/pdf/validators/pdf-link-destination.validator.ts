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
 * Detect-only: no dispatch branch in ai-analysis.service.ts drives an
 * automatic fix for LINK-ANNOTATION-NO-TARGET, matching
 * INDEX-ENTRY-MISSING-PAGE-LINK's own precedent (see that code's doc
 * comment in pdf-link-completeness.validator.ts) -- there is no safe way
 * to guess what a dead link was ever supposed to point to, so this is
 * manual-review guidance only, never an auto-removal of the annotation.
 *
 * WCAG 2.4.4 (Link Purpose - In Context) -- an activatable control whose
 * own purpose/destination is entirely undefined. No Matterhorn checkpoint
 * maps to this shape specifically: Checkpoint 28's own Link-annotation
 * conditions (28-011/28-012) are about structural nesting and the
 * Contents/alt description, not about whether the annotation's action
 * exists at all.
 */

import { PDFName, PDFArray, PDFDict, PDFRef, PDFString, PDFHexString, PDFNumber } from 'pdf-lib';
import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { logger } from '../../../lib/logger';

export interface LinkDestinationValidationResult {
  issues: AuditIssue[];
  metadata: {
    linkAnnotationCount: number;
    linksWithNoDestination: number;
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

        const hasAction = annot.get(PDFName.of('A')) !== undefined;
        const hasDest = annot.get(PDFName.of('Dest')) !== undefined;
        if (hasAction || hasDest) continue;

        const rectRaw = annot.get(PDFName.of('Rect'));
        const rect = rectRaw instanceof PDFArray
          ? rectRaw.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : 0))
          : undefined;
        const contentsRaw = annot.get(PDFName.of('Contents'));
        const contents = contentsRaw instanceof PDFString || contentsRaw instanceof PDFHexString
          ? contentsRaw.decodeText()
          : undefined;

        issues.push(this.createIssue(pageNumber, pageWidth, pageHeight, rect, contents));
      }
    }

    logger.info(
      `[PdfLinkDestinationValidator] ${linkAnnotationCount} Link annotation(s), ${issues.length} with no /A and no /Dest`
    );

    return {
      issues,
      metadata: { linkAnnotationCount, linksWithNoDestination: issues.length },
    };
  }

  private createIssue(pageNumber: number, pageWidth: number, pageHeight: number, rect: number[] | undefined, contents: string | undefined): AuditIssue {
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
        'Manual review recommended -- this Link annotation has neither an /A action nor a /Dest destination, so it is a dead control. Either remove it or add the real target it was meant to point to; which of the two is correct cannot be inferred automatically.',
      context: contents ? `Annotation Contents: "${contents}"` : 'No /Contents on the annotation either',
      pageNumber,
      boundingBox: box ? { ...box, pageWidth, pageHeight } : undefined,
    };
  }
}

export const pdfLinkDestinationValidator = new PdfLinkDestinationValidator();
