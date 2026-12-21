/**
 * Tests for PDF Table Validator
 *
 * Tests validation of table accessibility in PDF documents.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pdfTableValidator, TABLE_LIKELY_FORMULA_CODE } from '../../../../src/services/pdf/validators/pdf-table.validator';
import { structureAnalyzerService, DocumentStructure, TableInfo, TABLE_SUMMARY_NOTE } from '../../../../src/services/pdf/structure-analyzer.service';
import { pdfParserService, ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { pdfTableHeaderScopeValidator } from '../../../../src/services/pdf/validators/pdf-table-header-scope.validator';
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';

// Mock dependencies
vi.mock('../../../../src/services/pdf/structure-analyzer.service');
vi.mock('../../../../src/services/pdf/pdf-parser.service');

describe('PDFTableValidator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('validateFromFile', () => {
    it('should validate a PDF with well-structured tables', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, true, false, true), // Good data table
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      // Well-structured table should have minimal issues (maybe minor for missing summary)
      expect(result.metadata.totalTables).toBe(1);
      expect(result.metadata.tablesWithHeaders).toBe(1);
      expect(result.metadata.dataTables).toBe(1);
    });

    it('should identify critical issue for untagged table in tagged PDF', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false, ['Table not tagged']),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.summary.critical).toBe(1);

      const untaggedIssue = result.issues.find(i => i.code === 'MATTERHORN-15-001');
      expect(untaggedIssue).toBeDefined();
      expect(untaggedIssue?.severity).toBe('critical');
      expect(untaggedIssue?.message).toContain('not properly tagged');
      expect(untaggedIssue?.wcagCriteria).toContain('1.3.1');
    });

    it('should identify serious issue for table without headers', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false), // No headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.summary.serious).toBeGreaterThan(0);

      const noHeadersIssue = result.issues.find(i => i.code === 'MATTERHORN-15-002');
      expect(noHeadersIssue).toBeDefined();
      expect(noHeadersIssue?.severity).toBe('serious');
      expect(noHeadersIssue?.message).toContain('no headers');
      expect(noHeadersIssue?.wcagCriteria).toContain('1.3.1');
    });

    it('should identify moderate issue for incomplete headers on complex table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 10, 8, true, false, false), // Only header row, no header column
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const incompleteHeadersIssue = result.issues.find(i => i.code === 'TABLE-HEADERS-INCOMPLETE');
      expect(incompleteHeadersIssue).toBeDefined();
      expect(incompleteHeadersIssue?.severity).toBe('moderate');
      expect(incompleteHeadersIssue?.message).toContain('only has header row');
    });

    it('should identify moderate issue for missing scope attribute', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 5, true, false, false, ['Missing scope attribute on headers']), // Medium size table with headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const scopeIssue = result.issues.find(i => i.code === 'MATTERHORN-15-004');
      expect(scopeIssue).toBeDefined();
      expect(scopeIssue?.severity).toBe('moderate');
      expect(scopeIssue?.message).toContain('scope attribute');
    });

    it('should identify serious issue for irregular table structure', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, true, false, false, ['Irregular structure detected']),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const irregularIssue = result.issues.find(i => i.code === 'MATTERHORN-15-003');
      expect(irregularIssue).toBeDefined();
      expect(irregularIssue?.severity).toBe('serious');
      expect(irregularIssue?.message).toContain('irregular structure');
      expect(irregularIssue?.wcagCriteria).toContain('1.3.1');
      expect(irregularIssue?.wcagCriteria).toContain('1.3.2');
    });

    it('should identify minor issue for missing summary on complex table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 10, 6, true, false, false), // Large table without summary
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const summaryIssue = result.issues.find(i => i.code === 'TABLE-MISSING-SUMMARY');
      expect(summaryIssue).toBeDefined();
      expect(summaryIssue?.severity).toBe('minor');
      expect(summaryIssue?.message).toContain('lacks summary or caption');
    });

    it('reports the structure analyzer\'s summary note only as a missing summary, not irregular structure', async () => {
      // The note the analyzer adds to every table over 5 rows without a summary.
      expect(TABLE_SUMMARY_NOTE).toContain('structure');
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 10, 6, true, false, false, [TABLE_SUMMARY_NOTE]),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.map(i => i.code)).not.toContain('MATTERHORN-15-003');
      expect(result.issues.map(i => i.code)).not.toContain('TABLE-ACCESSIBILITY');
      expect(result.issues.filter(i => i.code === 'TABLE-MISSING-SUMMARY')).toHaveLength(1);
    });

    it('still reports a TH without Scope (Matterhorn 15-003) on a table over 5 rows, via the header-scope check', async () => {
      // A 7-row table: a TH header row with no /Scope attribute, then TD rows, no Headers/IDs.
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      const cellRef = (tag: 'TH' | 'TD'): PDFRef => doc.context.register(doc.context.obj({ S: PDFName.of(tag), Pg: page.ref }));
      const rowRef = (tag: 'TH' | 'TD'): PDFRef => doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: [cellRef(tag), cellRef(tag)] }));
      const rows = [rowRef('TH'), ...Array.from({ length: 6 }, () => rowRef('TD'))];
      const tableRef = doc.context.register(doc.context.obj({ S: PDFName.of('Table'), Pg: page.ref, K: rows }));
      const docRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [tableRef] }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [docRef] })));
      const parsed = { ...createMockParsedPdf(true), pdfLibDoc: doc } as ParsedPDF;

      // The analyzer's view of the same table: headers present, no summary, so it carries the summary note.
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(createMockStructure([
        createMockTable(1, 0, 7, 2, true, false, false, [TABLE_SUMMARY_NOTE]),
      ]));

      const tableResult = await pdfTableValidator.validate(parsed);
      const scopeResult = await pdfTableHeaderScopeValidator.validate(parsed);

      // The summary note no longer raises 15-003; the real 15-003 failure is still reported.
      expect(tableResult.issues.map(i => i.code)).not.toContain('MATTERHORN-15-003');
      expect(scopeResult.issues).toHaveLength(1);
      expect(scopeResult.issues[0].code).toBe('TABLE-HEADER-MISSING-SCOPE');
      expect(scopeResult.issues[0].matterhornCheckpoint).toBe('15-003');
      expect(scopeResult.metadata.thCellsMissingScope).toBe(2);
    });

    it('still reports other analyzer notes as TABLE-ACCESSIBILITY next to the summary note', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 10, 6, true, false, false, [TABLE_SUMMARY_NOTE, 'Merged cells lack span attributes']),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const other = result.issues.filter(i => i.code === 'TABLE-ACCESSIBILITY');
      expect(other).toHaveLength(1);
      expect(other[0].message).toContain('span attributes');
      expect(result.issues.map(i => i.code)).not.toContain('MATTERHORN-15-003');
    });

    it('should not flag small tables for missing summary', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 3, 2, true, false, false), // Small table
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const summaryIssue = result.issues.find(i => i.code === 'TABLE-MISSING-SUMMARY');
      expect(summaryIssue).toBeUndefined();
    });
  });

  describe('layout table detection', () => {
    it('should detect single-column table as layout table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 1, false, false, false), // Single column, no headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.layoutTables).toBe(1);
      expect(result.metadata.dataTables).toBe(0);

      const layoutIssue = result.issues.find(i => i.code === 'MATTERHORN-15-005');
      expect(layoutIssue).toBeDefined();
      expect(layoutIssue?.message).toContain('Layout table');
    });

    it('should detect single-row table as layout table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 1, 5, false, false, false), // Single row, no headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.layoutTables).toBe(1);
    });

    it('should detect small table without headers as potential layout table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 2, 2, false, false, false), // 2x2 table, no headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.layoutTables).toBeGreaterThan(0);
    });

    it('should not detect table with headers as layout table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 3, 3, true, false, false), // Has header row
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.dataTables).toBe(1);
      expect(result.metadata.layoutTables).toBe(0);
    });

    it('should not detect table with summary as layout table', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 2, 2, false, false, true), // Has summary
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.dataTables).toBe(1);
      expect(result.metadata.layoutTables).toBe(0);
    });
  });

  describe('WCAG and Matterhorn mapping', () => {
    it('should map structure issues to WCAG 1.3.1', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false), // No headers
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      for (const issue of result.issues) {
        expect(issue.wcagCriteria).toContain('1.3.1');
      }
    });

    it('should map irregular structure to both WCAG 1.3.1 and 1.3.2', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, true, false, false, ['Irregular structure']),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      const irregularIssue = result.issues.find(i => i.code === 'MATTERHORN-15-003');
      expect(irregularIssue?.wcagCriteria).toContain('1.3.1');
      expect(irregularIssue?.wcagCriteria).toContain('1.3.2');
    });

    it('should use correct Matterhorn checkpoints', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false, ['Table not tagged']), // 15-001
        createMockTable(2, 0, 5, 3, false, false, false), // 15-002
        createMockTable(3, 0, 1, 5, false, false, false), // 15-005 (layout)
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.some(i => i.code === 'MATTERHORN-15-001')).toBe(true);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(true);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-005')).toBe(true);
    });
  });

  describe('metadata calculation', () => {
    it('should correctly calculate table metadata', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, true, false, true), // Has headers and summary
        createMockTable(2, 0, 5, 3, false, false, false), // No headers, no summary
        createMockTable(3, 0, 1, 5, false, false, false), // Layout table
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.metadata.totalTables).toBe(3);
      expect(result.metadata.tablesWithHeaders).toBe(1);
      expect(result.metadata.tablesWithoutHeaders).toBe(2);
      expect(result.metadata.tablesWithSummary).toBe(1);
      expect(result.metadata.layoutTables).toBe(1);
      expect(result.metadata.dataTables).toBe(2);
    });
  });

  describe('summary calculation', () => {
    it('should correctly calculate issue summary', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false, ['Table not tagged']), // Critical
        createMockTable(2, 0, 5, 3, false, false, false), // Serious (no headers)
        createMockTable(3, 0, 10, 8, true, false, false), // Moderate (incomplete headers)
        createMockTable(4, 0, 10, 6, true, false, false), // Minor (missing summary)
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      expect(result.summary.critical).toBeGreaterThan(0);
      expect(result.summary.serious).toBeGreaterThan(0);
      expect(result.summary.moderate).toBeGreaterThan(0);
      expect(result.summary.minor).toBeGreaterThan(0);
      expect(result.summary.total).toBe(result.issues.length);
    });
  });

  describe('table dimensions in messages', () => {
    it('should include table dimensions in all issue messages', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(1, 0, 5, 3, false, false, false), // 5x3 table
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validateFromFile('/path/to/test.pdf');

      for (const issue of result.issues) {
        expect(issue.message).toMatch(/\d+×\d+/); // Contains "NxN" pattern
      }
    });
  });

  describe('formula misclassification redirect', () => {
    it('redirects a header-less, implausibly-shaped table on a confirmed-formula page', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(9, 0, 3, 20, false, false, false), // 3x20, no headers — matches real evidence
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf, new Set([9]));

      expect(result.metadata.redirectedToFormula).toBe(1);
      expect(result.metadata.dataTables).toBe(0);
      expect(result.metadata.layoutTables).toBe(0);

      const redirected = result.issues.find(i => i.code === TABLE_LIKELY_FORMULA_CODE);
      expect(redirected).toBeDefined();
      expect(redirected?.category).toBe('formula');
      expect(redirected?.severity).toBe('serious');
      expect(redirected?.pageNumber).toBe(9);
      expect(redirected?.element).toBe('table-as-formula_p9_0');
      expect(redirected?.boundingBox).toEqual({ x: 50, y: 100, width: 500, height: 300, pageWidth: 612, pageHeight: 792 });
      // Must not also emit a normal table issue for the same region
      expect(result.issues.filter(i => i.pageNumber === 9)).toHaveLength(1);
    });

    it('does not redirect when the page has no confirmed formula content', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(9, 0, 3, 20, false, false, false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      // No confirmed formula pages at all — same shape, different corroboration.
      const result = await pdfTableValidator.validate(mockParsedPdf, new Set());

      expect(result.metadata.redirectedToFormula).toBe(0);
      expect(result.issues.some(i => i.code === TABLE_LIKELY_FORMULA_CODE)).toBe(false);
    });

    it('does not redirect a table that has header structure, even on a confirmed-formula page', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(9, 0, 3, 20, true, false, false), // has a header row
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf, new Set([9]));

      expect(result.metadata.redirectedToFormula).toBe(0);
      expect(result.issues.some(i => i.code === TABLE_LIKELY_FORMULA_CODE)).toBe(false);
    });

    it('does not redirect a plausibly-shaped table, even header-less on a confirmed-formula page', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(9, 0, 6, 8, false, false, false), // 6x8 — ordinary aspect ratio
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf, new Set([9]));

      expect(result.metadata.redirectedToFormula).toBe(0);
      expect(result.issues.some(i => i.code === TABLE_LIKELY_FORMULA_CODE)).toBe(false);
    });

    it('defaults to no redirects at all when confirmedFormulaPages is omitted (backward compatible)', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const mockStructure = createMockStructure([
        createMockTable(9, 0, 3, 20, false, false, false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.redirectedToFormula).toBe(0);
    });

    it('does not redirect when structureElementIndex is missing, even if every other signal matches', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const unmatched: TableInfo = { ...createMockTable(9, 0, 3, 20, false, false, false), structureElementIndex: undefined };
      const mockStructure = createMockStructure([unmatched]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      // Without a resolvable structureElementIndex, applying the suggestion
      // would have no way to re-locate the /Table StructElem — must fall
      // back to normal table validation instead of a dead-end suggestion.
      const result = await pdfTableValidator.validate(mockParsedPdf, new Set([9]));

      expect(result.metadata.redirectedToFormula).toBe(0);
      expect(result.issues.some(i => i.code === TABLE_LIKELY_FORMULA_CODE)).toBe(false);
    });
  });

  /**
   * Regression coverage for a real X2 finding: EVERY /Table structure
   * element matched in that document (165/165) turned out to be a trivial
   * single-cell decorative box (a caption/label styling box), never a real
   * multi-row grid — confirmed by walking the real struct tree directly.
   * Two distinct defects hide behind that same trivial match:
   *  - a genuine decorative box (isGenuinelyTabularDespiteTrivialMatch
   *    false) — correctly "should be marked as artifact" (MATTERHORN-15-005).
   *  - genuinely tabular LAYOUT content spuriously paired with an unrelated
   *    decorative box (isGenuinelyTabularDespiteTrivialMatch true) — the
   *    match corroborates nothing, so this is effectively untagged as a
   *    table (MATTERHORN-15-001), not "missing headers" (no real header row
   *    exists to add TH to) or "should be artifact" (the content isn't
   *    decorative).
   * Before this fix, such a table scored only +20 ("no headers") in
   * detectLayoutTable's additive scoring — short of the 30-point threshold
   * — and was flagged as a serious MATTERHORN-15-002 "missing headers" on
   * content that has no real column grid to put headers on at all.
   */
  describe('trivial single-cell struct match (decorative box vs. spuriously-paired genuine table)', () => {
    it('routes a trivial match with genuinely tabular layout content to MATTERHORN-15-001, not 15-002 or 15-005', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(1, 0, 4, 3, false, false, false),
        structureRowCount: 1,
        structureCellCount: 1,
        isGenuinelyTabularDespiteTrivialMatch: true,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.trivialMatchNotTagged).toBe(1);
      expect(result.metadata.layoutTables).toBe(0);
      expect(result.metadata.dataTables).toBe(0);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-001');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('critical');
      expect(issue?.message).toContain('not tagged as a table');
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(false);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-005')).toBe(false);
      // Exactly one issue for this table — not also a normal table issue.
      expect(result.issues).toHaveLength(1);
    });

    it('routes a trivial match with genuinely non-tabular content to MATTERHORN-15-005, not 15-001 or 15-002', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(1, 0, 4, 3, false, false, false),
        structureRowCount: 1,
        structureCellCount: 1,
        isGenuinelyTabularDespiteTrivialMatch: false,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.trivialMatchNotTagged).toBe(0);
      expect(result.metadata.layoutTables).toBe(1);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-005');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('moderate');
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-001')).toBe(false);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(false);
    });

    it('routes a trivial match to the artifact path even when hasSummary/large-table heuristics would otherwise say "definitely data table"', async () => {
      // Regression for the exact bug found live: the trivial-match signal
      // was originally folded into detectLayoutTable's additive score
      // (+40), but hasSummary (-50) and the large-table heuristic (-20)
      // could still outweigh it, leaving a trivial match flagged as a
      // serious "missing headers" MATTERHORN-15-002 for 3 of 6 real
      // sampled cases. The fix makes the trivial-match check a decisive
      // early return, bypassing the additive score entirely.
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(1, 0, 24, 3, false, false, true), // hasSummary=true, large — "definitely data table" by the old heuristics
        structureRowCount: 1,
        structureCellCount: 1,
        isGenuinelyTabularDespiteTrivialMatch: false,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(false);
      expect(result.issues.find(i => i.code === 'MATTERHORN-15-005')).toBeDefined();
    });

    it('does not affect a table with a genuine multi-row/multi-cell struct match', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(1, 0, 5, 3, false, false, false),
        structureRowCount: 5,
        structureCellCount: 15,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.trivialMatchNotTagged).toBe(0);
      // Same shape as the pre-existing "should identify serious issue for
      // table without headers" test — unaffected by the new checks.
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(true);
    });

    it('routes a genuinely tabular trivial match to MATTERHORN-15-001 even on a confirmed-formula page with an implausible aspect ratio', async () => {
      // Regression for a real CodeRabbit finding: isLikelyMisclassifiedFormula
      // ran BEFORE the trivial-match check, so a genuinely tabular trivial
      // match on a confirmed-formula page with an implausible aspect ratio
      // was redirected to TABLE-LIKELY-FORMULA-MISSING-ACTUALTEXT instead —
      // targeting the unrelated decorative box, not the real tabular content.
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(9, 0, 3, 20, false, false, false), // same shape isLikelyMisclassifiedFormula's own tests use
        structureRowCount: 1,
        structureCellCount: 1,
        isGenuinelyTabularDespiteTrivialMatch: true,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf, new Set([9]));

      expect(result.metadata.redirectedToFormula).toBe(0);
      expect(result.metadata.trivialMatchNotTagged).toBe(1);
      expect(result.issues.some(i => i.code === TABLE_LIKELY_FORMULA_CODE)).toBe(false);
      expect(result.issues.find(i => i.code === 'MATTERHORN-15-001')).toBeDefined();
    });

    it('does not route a pageReassigned trivial match to MATTERHORN-15-005 (real corpus repro: Seam C\'s coarse Table>TR>TD for a table zone that had no LAYOUT candidate on its own page)', async () => {
      // consumeNextTable's cross-page fallback means rowCount/columnCount/
      // cells/position all describe a DIFFERENT page's LAYOUT content —
      // isGenuinelyTabularDespiteTrivialMatch is deliberately never computed
      // for this case (stays undefined), so this table reaches
      // detectLayoutTable. hasHeaderRow/hasHeaderColumn still come from this
      // element's own (trustworthy) struct walk, so it correctly lands on
      // MATTERHORN-15-002, not the wrong "mark as artifact" 15-005.
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(33, 0, 3, 2, false, false, false),
        structureRowCount: 1,
        structureCellCount: 1,
        pageReassigned: true,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.trivialMatchNotTagged).toBe(0);
      expect(result.metadata.layoutTables).toBe(0);
      expect(result.metadata.dataTables).toBe(1);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-005')).toBe(false);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-002');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('serious');
    });

    it('still routes a NON-reassigned trivial match to MATTERHORN-15-005 (pageReassigned alone does not blind the decorative-box check)', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(1, 0, 4, 3, false, false, false),
        structureRowCount: 1,
        structureCellCount: 1,
        pageReassigned: false,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.layoutTables).toBe(1);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-005');
      expect(issue).toBeDefined();
    });
  });

  describe('span-adjusted struct-tree shape overrides layout-detected rowCount/columnCount', () => {
    it('routes the real T1 p83 shape to MATTERHORN-15-002, not 15-005 (empty body + 2 RowSpan columns undercounts the layout-detected shape)', async () => {
      // The real repro: a 5-row/5-column table, last 2 columns are single
      // RowSpan=4 cells defined once on row 0, every body cell otherwise
      // empty. The LAYOUT-detected rowCount/columnCount (text clustering)
      // badly undercount this (sparse visible text) -- simulated here as
      // 2x2 -- but the real struct-tree shape (structureEffective*) is a
      // genuine 5x5 data table.
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(83, 0, 2, 2, false, false, false),
        structureRowCount: 5,
        structureCellCount: 17, // 5 (row 0) + 3*4 (body rows, cols 0-2 only)
        structureEffectiveRowCount: 5,
        structureEffectiveColumnCount: 5,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.dataTables).toBe(1);
      expect(result.metadata.layoutTables).toBe(0);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-005')).toBe(false);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-002');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('serious');
    });

    it('still routes a GENUINE single-row layout table to MATTERHORN-15-005 (the override does not make every table a data table)', async () => {
      // A real decorative box: struct tree confirms it genuinely is a
      // single row of positioned cells (no header signal at all) --
      // structureEffective* here agrees with (not undercounts) the
      // layout-detected shape, and detectLayoutTable must still flag it.
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(12, 0, 1, 3, false, false, false),
        structureRowCount: 1,
        structureCellCount: 3,
        structureEffectiveRowCount: 1,
        structureEffectiveColumnCount: 3,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.layoutTables).toBe(1);
      expect(result.metadata.dataTables).toBe(0);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(false);
      const issue = result.issues.find(i => i.code === 'MATTERHORN-15-005');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('moderate');
    });

    it('still routes a GENUINE single-column layout table to MATTERHORN-15-005', async () => {
      const mockParsedPdf = createMockParsedPdf(true);
      const table: TableInfo = {
        ...createMockTable(13, 0, 4, 1, false, false, false),
        structureRowCount: 4,
        structureCellCount: 4,
        structureEffectiveRowCount: 4,
        structureEffectiveColumnCount: 1,
      };
      const mockStructure = createMockStructure([table]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfTableValidator.validate(mockParsedPdf);

      expect(result.metadata.layoutTables).toBe(1);
      expect(result.issues.some(i => i.code === 'MATTERHORN-15-002')).toBe(false);
      expect(result.issues.find(i => i.code === 'MATTERHORN-15-005')).toBeDefined();
    });
  });
});

// Helper functions to create mock data

function createMockParsedPdf(isTagged: boolean): ParsedPDF {
  return {
    structure: {
      pageCount: 10,
      metadata: {
        isTagged,
        language: 'en',
        title: 'Test Document',
        suspect: false,
        hasAcroForm: false,
      },
      outline: [],
      pages: Array.from({ length: 10 }, (_, i) => ({
        pageNumber: i + 1,
        width: 612,
        height: 792,
        tags: [],
        images: [],
        links: [],
        annotations: [],
      })),
    },
    pdfLibDoc: {} as ParsedPDF['pdfLibDoc'],
    pdfjsDoc: {} as ParsedPDF['pdfjsDoc'],
  };
}

function createMockTable(
  pageNumber: number,
  index: number,
  rowCount: number,
  columnCount: number,
  hasHeaderRow: boolean,
  hasHeaderColumn: boolean,
  hasSummary: boolean,
  issues: string[] = [],
  structureElementIndex: number | undefined = index
): TableInfo {
  return {
    id: `table_p${pageNumber}_${index}`,
    pageNumber,
    position: { x: 50, y: 100, width: 500, height: 300 },
    rowCount,
    columnCount,
    hasHeaderRow,
    hasHeaderColumn,
    hasSummary,
    summary: hasSummary ? 'Table showing data' : undefined,
    caption: undefined,
    cells: [],
    issues,
    isAccessible: hasHeaderRow || hasHeaderColumn,
    structureMatched: true,
    structureElementIndex,
  };
}

function createMockStructure(tables: TableInfo[]): DocumentStructure {
  return {
    isTaggedPDF: true,
    headings: {
      headings: [],
      hasProperHierarchy: true,
      hasH1: true,
      multipleH1: false,
      skippedLevels: [],
      issues: [],
    },
    tables,
    lists: [],
    links: [],
    readingOrder: {
      isLogical: true,
      hasStructureTree: true,
      issues: [],
      confidence: 0.9,
    },
    language: {
      documentLanguage: 'en',
      hasDocumentLanguage: true,
      languageChanges: [],
      issues: [],
    },
    bookmarks: [],
    formFields: [],
    accessibilityScore: 85,
    summary: {
      totalHeadings: 0,
      totalTables: tables.length,
      totalLists: 0,
      totalLinks: 0,
      totalImages: 0,
      totalFormFields: 0,
      criticalIssues: 0,
      majorIssues: 0,
      minorIssues: 0,
    },
  };
}
