/**
 * PDF Nested Alternate Text Validator
 *
 * A structure element's /Alt replaces everything inside it for a screen
 * reader, so an /Alt, /ActualText or /E on an element below it is never
 * read (Acrobat's "Nested alternate text" check). Seen on a Link that wraps
 * a table-of-contents entry across a line break, with a /Span inside it
 * whose /ActualText gives one glyph's text: the Link's /Alt is read, the
 * Span's /ActualText never is.
 *
 * One issue per inner element, naming it and its nearest /Alt ancestor
 * (nested-alt-text.ts). The fix (nested-alt-text-fix) removes the outer
 * /Alt only for a Link whose annotations already carry the same text and
 * whose own text has letters of its own; everything else stays manual.
 */
import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { logger } from '../../../lib/logger';
import { findNestedAltText, nestedAltElementId } from '../nested-alt-text';

export const NESTED_ALT_TEXT_CODE = 'NESTED-ALT-TEXT';

export interface NestedAltValidationResult {
  issues: AuditIssue[];
  metadata: { nestedAltElements: number };
}

class PdfNestedAltValidator {
  private issueCounter = 0;

  async validate(parsedPdf: ParsedPDF): Promise<NestedAltValidationResult> {
    this.issueCounter = 0;
    const findings = findNestedAltText(parsedPdf.pdfLibDoc);
    const issues = findings.map((f): AuditIssue => {
      const keys = f.innerKeys.map((k) => `/${k}`).join(', ');
      return {
        id: `nested-alt-${++this.issueCounter}`,
        source: 'nested-alt-validator',
        severity: 'moderate',
        code: NESTED_ALT_TEXT_CODE,
        message: `A /${f.innerRole} element's ${keys} is never read: it sits inside a /${f.outerRole} element whose /Alt replaces everything inside it`,
        wcagCriteria: ['1.1.1', '1.3.1'],
        location: f.pageNumber !== undefined ? `Page ${f.pageNumber}` : 'Document',
        category: 'alt-text',
        suggestion: f.outerRole === 'Link'
          ? 'Remove the Link\'s /Alt when its annotations\' /Contents already describe the link, so its own text (with the inner /ActualText) is read; otherwise move the description to the annotations\' /Contents.'
          : `Remove the /${f.outerRole} element's /Alt, or move the inner element's text into it, so nothing inside goes unread.`,
        element: nestedAltElementId(f),
        ...(f.pageNumber !== undefined ? { pageNumber: f.pageNumber } : {}),
      };
    });
    logger.info(`[PdfNestedAltValidator] ${issues.length} element(s) with replacement text under an /Alt`);
    return { issues, metadata: { nestedAltElements: issues.length } };
  }
}

export const pdfNestedAltValidator = new PdfNestedAltValidator();
