/**
 * PDF Nested Marked-Content Validator (QC D-24)
 *
 * Reports, one issue per page, marked-content sequences that carry an MCID
 * and are opened inside another MCID-bearing sequence: that content belongs
 * to two structure elements at once. See nested-marked-content.ts for the
 * detection rule, which matches the QC measurement tool's nested_mcid count.
 *
 * In PDF 2.0 (ISO 32000-2) content items are the leaf nodes of the structure
 * tree, so one content item can't contain another. No specific PDF/UA-1
 * Matterhorn checkpoint is claimed for it, so matterhornCheckpoint is left
 * unset, the same convention pdf-mcid-page-mismatch.validator.ts uses for a
 * structural-consistency defect.
 *
 * Detect-only: no dispatch wiring in ai-analysis.service.ts. Repairing a
 * document that already has it (flatten the nesting, then re-point the
 * /ParentTree) is a separate follow-up.
 */

import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { findNestedMcidPages } from '../nested-marked-content';
import { logger } from '../../../lib/logger';

export const NESTED_MCID_CODE = 'MARKED-CONTENT-NESTED-MCID';

export interface NestedMarkedContentValidationResult {
  issues: AuditIssue[];
  metadata: {
    pagesAffected: number;
    nestedSequences: number;
  };
}

class PdfNestedMarkedContentValidator {
  async validate(parsedPdf: ParsedPDF): Promise<NestedMarkedContentValidationResult> {
    const pages = findNestedMcidPages(parsedPdf.pdfLibDoc);
    let counter = 0;
    const issues: AuditIssue[] = pages.map(p => {
      const sample = p.examples.map(e => `MCID ${e.inner} inside MCID ${e.outer}`).join(', ');
      return {
        id: `nested-marked-content-${++counter}`,
        source: 'pdf-nested-marked-content',
        severity: 'serious',
        code: NESTED_MCID_CODE,
        message:
          `Page ${p.pageNumber} has ${p.nestedCount} marked-content sequence(s) carrying an MCID that are opened inside ` +
          `another MCID-bearing sequence (${sample}${p.nestedCount > p.examples.length ? ', ...' : ''}). That content belongs ` +
          `to two structure elements at once, so assistive technology can read it twice. In PDF 2.0 (ISO 32000-2) content ` +
          `items are the leaf nodes of the structure tree, so one content item can't contain another.`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${p.pageNumber}`,
        suggestion:
          'Give each piece of content exactly one owning structure element: remove the inner or the outer MCID sequence ' +
          'and point the /ParentTree entry at the remaining owner.',
        category: 'structure',
        element: `nested-mcid_p${p.pageNumber}`,
        pageNumber: p.pageNumber,
      };
    });
    const nestedSequences = pages.reduce((n, p) => n + p.nestedCount, 0);
    logger.info(`[PdfNestedMarkedContentValidator] ${nestedSequences} nested MCID sequence(s) on ${pages.length} page(s)`);
    return { issues, metadata: { pagesAffected: pages.length, nestedSequences } };
  }
}

export const pdfNestedMarkedContentValidator = new PdfNestedMarkedContentValidator();
