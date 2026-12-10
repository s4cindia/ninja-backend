/**
 * PDF Heading-Inside-Paragraph Validator
 *
 * See heading-in-paragraph.ts's own header: a /H1-/H6 nested inside a /P,
 * the same class of defect pdf-table-in-paragraph.validator.ts (QC F-15)
 * flags for /Table. Matterhorn 01-006 ("The structure type and attributes
 * of a structure element are not semantically appropriate"), the same
 * checkpoint both of those validators use.
 */

import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { findHeadingsInParagraphs } from '../heading-in-paragraph';
import { logger } from '../../../lib/logger';

export interface HeadingInParagraphValidationResult {
  issues: AuditIssue[];
  metadata: { violationsFound: number; autoFixable: number };
}

class PdfHeadingInParagraphValidator {
  private issueCounter = 0;

  async validate(parsedPdf: ParsedPDF): Promise<HeadingInParagraphValidationResult> {
    this.issueCounter = 0;
    const found = findHeadingsInParagraphs(parsedPdf.pdfLibDoc);

    const issues: AuditIssue[] = found.map((v) => ({
      id: `heading-in-paragraph-${++this.issueCounter}`,
      source: 'pdf-heading-in-paragraph',
      severity: 'moderate',
      code: v.autoFixable ? 'HEADING-IN-PARAGRAPH' : 'HEADING-IN-PARAGRAPH-MANUAL',
      message:
        `A /H${v.headingLevel} is nested inside a /P (paragraph). Both are block-level structure types; a heading ` +
        'belongs beside paragraphs, under a grouping element, not inside one.',
      wcagCriteria: ['1.3.1'],
      location: v.page !== null ? `Page ${v.page}` : 'Document',
      suggestion: v.autoFixable
        ? 'The heading will be moved out of the paragraph and placed directly after it, under the same section.'
        : 'This paragraph sits where a heading cannot go directly -- move the heading out of the paragraph manually.',
      category: 'structure',
      element: `heading-in-paragraph_r${v.headingRef.objectNumber}`,
      pageNumber: v.page ?? undefined,
      matterhornCheckpoint: '01-006',
      matterhornHow: 'H',
    }));

    const autoFixable = found.filter((v) => v.autoFixable).length;
    logger.info(`[PdfHeadingInParagraphValidator] ${issues.length} heading(s) inside a paragraph (${autoFixable} auto-fixable)`);
    return { issues, metadata: { violationsFound: issues.length, autoFixable } };
  }
}

export const pdfHeadingInParagraphValidator = new PdfHeadingInParagraphValidator();
