/**
 * PdfUaValidatorService.checkTableStructure — checkpoint id cleanup
 *
 * These two checkpoints previously used the literal ids '06-001'/'06-002',
 * which collide with the REAL Matterhorn 06-001/06-002 (Metadata, per
 * matterhorn-1.1.data.ts) and with at least two other independent "06" =
 * Headings mappings elsewhere in this codebase — found via a real-corpus
 * F-27 investigation. This file locks in the non-numeric replacement ids so
 * they can't silently drift back into collision.
 */
import { describe, it, expect, vi } from 'vitest';
import type { TableInfo } from '../../../../src/services/pdf/structure-analyzer.service';

const analyzeStructure = vi.fn();
vi.mock('../../../../src/services/pdf/structure-analyzer.service', () => ({
  structureAnalyzerService: { analyzeStructure },
}));
vi.mock('../../../../src/services/pdf/pdf-parser.service', () => ({
  pdfParserService: {
    parse: vi.fn().mockResolvedValue({ pdfLibDoc: {}, structure: { metadata: {} } }),
    close: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('../../../../src/services/pdf/image-extractor.service', () => ({
  imageExtractorService: {},
}));

function makeTable(overrides: Partial<TableInfo> = {}): TableInfo {
  return {
    id: `table-${Math.random()}`,
    pageNumber: 1,
    position: { x: 0, y: 0, width: 100, height: 100 },
    rowCount: 2,
    columnCount: 2,
    hasHeaderRow: true,
    hasHeaderColumn: false,
    hasSummary: false,
    cells: [],
    issues: [],
    isAccessible: true,
    ...overrides,
  };
}

describe('checkTableStructure — checkpoint ids', () => {
  it('never emits the legacy colliding ids, across every branch (no tables, headers present, headers missing, complex tables)', async () => {
    const scenarios: Array<{ tables: TableInfo[] }> = [
      { tables: [] },
      { tables: [makeTable({ hasHeaderRow: true })] },
      { tables: [makeTable({ hasHeaderRow: false, hasHeaderColumn: false, rowCount: 3 })] },
      { tables: [makeTable({ rowCount: 6, columnCount: 6 })] },
    ];

    for (const scenario of scenarios) {
      analyzeStructure.mockResolvedValueOnce(scenario);
      const checkpoints: Array<{ id: string; category: string }> = [];
      const { pdfUaValidatorService } = await import('../../../../src/services/accessibility/pdfua-validator.service');
      await (pdfUaValidatorService as unknown as {
        checkTableStructure(parsedPdf: unknown, checkpoints: Array<{ id: string; category: string }>): Promise<void>;
      }).checkTableStructure({ pdfLibDoc: {}, structure: { metadata: {} } }, checkpoints);

      const ids = checkpoints.map(c => c.id);
      expect(ids).not.toContain('06-001');
      expect(ids).not.toContain('06-002');
      expect(ids.every(id => id === 'TABLE-STRUCT-TH-SCOPE' || id === 'TABLE-STRUCT-COMPLEX-HEADERS')).toBe(true);
      expect(checkpoints.every(c => c.category === 'Table Structure')).toBe(true);
    }
  });

  it('reports TABLE-STRUCT-TH-SCOPE as fail when a table genuinely lacks header cells', async () => {
    analyzeStructure.mockResolvedValue({
      tables: [makeTable({ hasHeaderRow: false, hasHeaderColumn: false, rowCount: 4 })],
    });
    const checkpoints: Array<{ id: string; status: string }> = [];
    const { pdfUaValidatorService } = await import('../../../../src/services/accessibility/pdfua-validator.service');
    await (pdfUaValidatorService as unknown as {
      checkTableStructure(parsedPdf: unknown, checkpoints: Array<{ id: string; status: string }>): Promise<void>;
    }).checkTableStructure({ pdfLibDoc: {}, structure: { metadata: {} } }, checkpoints);

    const thScope = checkpoints.find(c => c.id === 'TABLE-STRUCT-TH-SCOPE')!;
    expect(thScope.status).toBe('fail');
  });
});
