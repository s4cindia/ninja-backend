/**
 * PDF Table-Inside-Paragraph Validator (QC F-15)
 *
 * See table-in-paragraph.ts's own header: a /Table nested inside a /P,
 * which PAC reports as "Possibly inappropriate use of a Table structure
 * element". Matterhorn 01-006 ("The structure type and attributes of a
 * structure element are not semantically appropriate"), the same checkpoint
 * pdf-span-illegal-nesting.validator.ts uses for its nesting rule.
 */

import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { findTablesInParagraphs } from '../table-in-paragraph';
import { logger } from '../../../lib/logger';

export interface TableInParagraphValidationResult {
  issues: AuditIssue[];
  metadata: { violationsFound: number; autoFixable: number };
}

class PdfTableInParagraphValidator {
  private issueCounter = 0;

  async validate(parsedPdf: ParsedPDF): Promise<TableInParagraphValidationResult> {
    this.issueCounter = 0;
    const found = findTablesInParagraphs(parsedPdf.pdfLibDoc);

    const issues: AuditIssue[] = found.map((v) => ({
      id: `table-in-paragraph-${++this.issueCounter}`,
      source: 'pdf-table-in-paragraph',
      severity: 'moderate',
      code: v.autoFixable ? 'TABLE-IN-PARAGRAPH' : 'TABLE-IN-PARAGRAPH-MANUAL',
      message:
        `A /Table is nested inside a /P (paragraph). Both are block-level structure types; a table belongs beside ` +
        'paragraphs, under a grouping element, not inside one.',
      wcagCriteria: ['1.3.1'],
      location: v.page !== null ? `Page ${v.page}` : 'Document',
      suggestion: v.autoFixable
        ? 'The paragraph wrapper will be removed and the table placed where it was, directly under its section.'
        : 'This paragraph has content of its own beside the table, or sits where a table cannot go directly -- move the table out of the paragraph manually.',
      category: 'structure',
      element: `table-in-paragraph_r${v.paragraphRef.objectNumber}`,
      pageNumber: v.page ?? undefined,
      matterhornCheckpoint: '01-006',
      matterhornHow: 'H',
    }));

    const autoFixable = found.filter((v) => v.autoFixable).length;
    logger.info(`[PdfTableInParagraphValidator] ${issues.length} table(s) inside a paragraph (${autoFixable} auto-fixable)`);
    return { issues, metadata: { violationsFound: issues.length, autoFixable } };
  }
}

export const pdfTableInParagraphValidator = new PdfTableInParagraphValidator();
