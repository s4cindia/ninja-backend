/**
 * Tables tagged with no TH: a regular grid (the same cells in every row, no
 * spans) with a labelled first row gets its first row promoted; anything
 * else stays manual. The table's size comes from its tags when it was
 * matched to a /Table element. Synthetic documents only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import { pdfTableValidator } from '../../../../src/services/pdf/validators/pdf-table.validator';
import { buildTableRowContext, collectRows, isRegularGridWithLabelledFirstRow, tableShapeFromTags } from '../../../../src/services/pdf/table-struct-check';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { TableInfo } from '../../../../src/services/pdf/structure-analyzer.service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const analysis = aiAnalysisService as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const validator = pdfTableValidator as any;

const CONFIG: AiRemediationConfig = {
  tableFixMode: 'summaries-to-pdf-headers-as-guidance',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
};

const ISSUE: AuditIssue = {
  id: 'pdf-table-1',
  source: 'pdf-table',
  severity: 'serious',
  code: 'MATTERHORN-15-002',
  message: 'Data table on page 1 has no headers',
  pageNumber: 1,
  element: 'table_p1_0',
  boundingBox: { x: 0, y: 0, width: 100, height: 100, pageWidth: 400, pageHeight: 600 },
} as AuditIssue;

/**
 * One page holding one /Table. `rows` gives each cell's text; a cell is
 * { text, tag?, rowSpan?, colSpan? } or a bare string (a TD). Every cell
 * gets its own MCID and a text-show in the page content.
 */
type CellSpec = string | { text: string; tag?: 'TD' | 'TH'; rowSpan?: number; colSpan?: number; cls?: string | string[] };
/** `classMap`: the root /ClassMap, class name to its attribute dictionaries' entries (undefined: no /ClassMap). */
async function buildTable(rows: CellSpec[][], classMap?: Record<string, Record<string, unknown>>): Promise<{ doc: PDFDocument; tableRef: PDFRef; rowRefs: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 600]);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  let mcid = 0;
  let content = '';
  const owners: PDFRef[] = [];
  const rowRefs: PDFRef[] = [];
  rows.forEach((row, r) => {
    const cellRefs = row.map((spec, c) => {
      const cell = typeof spec === 'string' ? { text: spec } : spec;
      const dict: Record<string, unknown> = { S: PDFName.of(cell.tag ?? 'TD'), Pg: page.ref, K: mcid };
      const attrs: Record<string, unknown> = {};
      if (cell.rowSpan) attrs.RowSpan = cell.rowSpan;
      if (cell.colSpan) attrs.ColSpan = cell.colSpan;
      if (Object.keys(attrs).length > 0) dict.A = doc.context.obj({ O: PDFName.of('Table'), ...attrs });
      if (cell.cls) dict.C = Array.isArray(cell.cls) ? doc.context.obj(cell.cls.map((n) => PDFName.of(n))) : PDFName.of(cell.cls);
      const ref = doc.context.register(doc.context.obj(dict as never));
      content += `/${cell.tag ?? 'TD'} <</MCID ${mcid}>> BDC BT /F1 10 Tf ${20 + c * 60} ${560 - r * 20} Td (${cell.text}) Tj ET EMC\n`;
      owners.push(ref);
      mcid++;
      return ref;
    });
    rowRefs.push(doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: cellRefs })));
  });
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
  const tableRef = doc.context.register(doc.context.obj({ S: PDFName.of('Table'), Pg: page.ref, K: rowRefs }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [tableRef] }));
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef], ParentTree: doc.context.obj({ Nums: [0, doc.context.obj(owners)] }) });
  if (classMap) {
    root.set(PDFName.of('ClassMap'), doc.context.obj(Object.fromEntries(Object.entries(classMap).map(([name, entries]) => [name, doc.context.obj({ O: PDFName.of('Table'), ...entries } as never)]))));
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  return { doc, tableRef, rowRefs };
}

function tagsOfRow(doc: PDFDocument, rowRef: PDFRef): string[] {
  const k = doc.context.lookup(rowRef, PDFDict).get(PDFName.of('K')) as PDFArray;
  return k.asArray().map((ref) => doc.context.lookup(ref as PDFRef, PDFDict).get(PDFName.of('S'))!.toString());
}

async function rowsOf(rows: CellSpec[][], classMap?: Record<string, Record<string, unknown>>) {
  const { doc, tableRef } = await buildTable(rows, classMap);
  return { doc, rows: collectRows(buildTableRowContext(doc), doc.context.lookup(tableRef, PDFDict), 1) };
}

const grid = (header: string[], bodyRows: number): CellSpec[][] => [
  header,
  ...Array.from({ length: bodyRows }, (_, r) => header.map((_h, c) => String(r * 10 + c))),
];

/** A layout-detected table the size the layout saw (not the tags). */
function layoutTable(columnCount: number, tags?: { rows: number; columns: number }): TableInfo {
  return {
    id: 'table_p1_0',
    pageNumber: 1,
    position: { x: 0, y: 0, width: 100, height: 100 },
    rowCount: 2,
    columnCount,
    hasHeaderRow: false,
    hasHeaderColumn: false,
    hasSummary: false,
    cells: [],
    issues: ['Table has no header cells (TH). Add row or column headers.'],
    isAccessible: false,
    ...(tags ? { structureMatched: true, structureEffectiveRowCount: tags.rows, structureEffectiveColumnCount: tags.columns } : {}),
  };
}

describe('isRegularGridWithLabelledFirstRow', () => {
  it('accepts a regular grid with a labelled first row', async () => {
    const { doc, rows } = await rowsOf(grid(['A', 'B', 'C'], 5));
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(true);
  });

  it('rejects rows with different numbers of cells', async () => {
    const { doc, rows } = await rowsOf([['A', 'B', 'C'], ['1', '2', '3'], ['4', '5']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });

  it('rejects a cell that spans rows', async () => {
    const { doc, rows } = await rowsOf([['A', 'B', 'C'], [{ text: '1', rowSpan: 2 }, '2', '3'], ['4', '5', '6']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });

  it('rejects a cell that spans columns', async () => {
    const { doc, rows } = await rowsOf([['A', { text: 'B', colSpan: 2 }], ['1', '2'], ['4', '5']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });

  it('rejects a first row of numbers, which is data', async () => {
    const { doc, rows } = await rowsOf([['1', '2', '3'], ['4', '5', '6']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });

  it('rejects a table that already has a TH', async () => {
    const { doc, rows } = await rowsOf([[{ text: 'A', tag: 'TH' }, 'B'], ['1', '2']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });

  it('rejects a 7-cell-per-row grid where one cell spans two columns through a /ClassMap class', async () => {
    const header = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const rows: CellSpec[][] = grid(header, 3);
    rows[1][2] = { text: '12', cls: 'Wide' };
    const { doc, rows: cells } = await rowsOf(rows, { Wide: { ColSpan: 2 } });
    expect(cells.every((r) => r.length === 7)).toBe(true);
    expect(isRegularGridWithLabelledFirstRow(doc, cells)).toBe(false);
  });

  it('rejects a row span from a class listed in a /C array', async () => {
    const rows: CellSpec[][] = grid(['A', 'B', 'C'], 3);
    rows[2][0] = { text: '20', cls: ['Plain', 'Tall'] };
    const { doc, rows: cells } = await rowsOf(rows, { Plain: { Scope: PDFName.of('Row') }, Tall: { RowSpan: 2 } });
    expect(isRegularGridWithLabelledFirstRow(doc, cells)).toBe(false);
  });

  it('declines when a cell names a class it cannot resolve (no /ClassMap, or a missing class)', async () => {
    const rows: CellSpec[][] = grid(['A', 'B', 'C'], 3);
    rows[1][1] = { text: '11', cls: 'Unknown' };
    const noMap = await rowsOf(rows);
    expect(isRegularGridWithLabelledFirstRow(noMap.doc, noMap.rows)).toBe(false);
    const withMap = await rowsOf(rows, { Other: { ColSpan: 1 } });
    expect(isRegularGridWithLabelledFirstRow(withMap.doc, withMap.rows)).toBe(false);
  });

  it('still accepts a grid whose classes carry no span', async () => {
    const rows: CellSpec[][] = grid(['A', 'B', 'C'], 3);
    rows[1][1] = { text: '11', cls: 'Plain' };
    const { doc, rows: cells } = await rowsOf(rows, { Plain: { ColSpan: 1 } });
    expect(isRegularGridWithLabelledFirstRow(doc, cells)).toBe(true);
  });

  it('lets the cell\'s own /A override its class', async () => {
    const rows: CellSpec[][] = grid(['A', 'B', 'C'], 3);
    rows[1][1] = { text: '11', cls: 'Wide', colSpan: 1 };
    const { doc, rows: cells } = await rowsOf(rows, { Wide: { ColSpan: 2 } });
    expect(isRegularGridWithLabelledFirstRow(doc, cells)).toBe(true);
  });

  it('rejects a single-row table', async () => {
    const { doc, rows } = await rowsOf([['A', 'B', 'C']]);
    expect(isRegularGridWithLabelledFirstRow(doc, rows)).toBe(false);
  });
});

describe('regularGridFirstRowFixable and the row fix', () => {
  it('promotes the first row of a 6x3 regular grid and leaves the data rows as TD', async () => {
    const { doc, rowRefs } = await buildTable(grid(['A', 'B', 'C'], 5));

    expect(pdfStructureWriterService.regularGridFirstRowFixable(doc, 'table_p1_0')).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [ISSUE]);

    expect(r.success).toBe(true);
    expect(tagsOfRow(doc, rowRefs[0])).toEqual(['/TH', '/TH', '/TH']);
    for (const row of rowRefs.slice(1)) expect(tagsOfRow(doc, row)).toEqual(['/TD', '/TD', '/TD']);
  });

  it('has no column limit for a regular grid', async () => {
    const header = Array.from({ length: 12 }, (_, i) => `H${i}`);
    const { doc } = await buildTable(grid(header, 3));
    expect(pdfStructureWriterService.regularGridFirstRowFixable(doc, 'table_p1_0')).toBe(true);
  });

  it('is false for the class-defined column span, and the 15-002 dispatch leaves it manual', async () => {
    const header = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const rows: CellSpec[][] = grid(header, 3);
    rows[1][2] = { text: '12', cls: 'Wide' };
    const { doc } = await buildTable(rows, { Wide: { ColSpan: 2 } });
    expect(pdfStructureWriterService.regularGridFirstRowFixable(doc, 'table_p1_0')).toBe(false);
    const analyzeSpy = vi.spyOn(analysis, 'analyzeTableHeaders').mockResolvedValue(null);
    const res = await analysis.dispatchIssue(ISSUE, { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } }, CONFIG, new Map(), new Map([['table_p1_0', layoutTable(14)]]), new Map());
    expect(res?.suggestionType === 'table-header-fix' && res?.model === 'rule-based').toBe(false);
    expect(analyzeSpy).toHaveBeenCalled();
    analyzeSpy.mockRestore();
  });

  it('is false for an irregular grid, and for a missing table', async () => {
    const { doc } = await buildTable([['A', 'B', 'C'], ['1', '2', '3'], ['4', '5']]);
    expect(pdfStructureWriterService.regularGridFirstRowFixable(doc, 'table_p1_0')).toBe(false);
    expect(pdfStructureWriterService.regularGridFirstRowFixable(doc, 'table_p1_5')).toBe(false);
  });
});

describe('dispatchIssue: MATTERHORN-15-002 on a tagged table', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gives the rule-based row fix to a regular grid the layout saw as too wide for the simple-table gate', async () => {
    const { doc } = await buildTable(grid(['A', 'B', 'C'], 5));
    const tableById = new Map([['table_p1_0', layoutTable(14)]]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } };
    const analyzeSpy = vi.spyOn(analysis, 'analyzeTableHeaders').mockResolvedValue(null);

    const res = await analysis.dispatchIssue(ISSUE, parsed, CONFIG, new Map(), tableById, new Map());

    expect(analyzeSpy).not.toHaveBeenCalled();
    expect(res.suggestionType).toBe('table-header-fix');
    expect(res.model).toBe('rule-based');
    expect(res.applyMode).toBe('apply-to-pdf');
  });

  it('keeps an irregular tagged table on the guidance path (manual)', async () => {
    const { doc } = await buildTable([['A', 'B', 'C'], ['1', '2', '3'], ['4', '5']]);
    const tableById = new Map([['table_p1_0', layoutTable(14)]]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } };
    const analyzeSpy = vi.spyOn(analysis, 'analyzeTableHeaders').mockResolvedValue(null);

    await analysis.dispatchIssue(ISSUE, parsed, CONFIG, new Map(), tableById, new Map());

    expect(analyzeSpy).toHaveBeenCalled();
  });

  it('leaves a regular grid manual when the layout also reads a header column', async () => {
    const { doc } = await buildTable(grid(['A', 'B', 'C'], 5));
    const bold = (text: string) => ({ text, pageNumber: 1, position: { x: 0, y: 0, width: 10, height: 10 }, font: { name: 'Helvetica-Bold', size: 10, isBold: true, isItalic: false }, transform: [1, 0, 0, 1, 0, 0] });
    const table = layoutTable(14);
    table.rowCount = 3;
    table.cells = [
      { row: 0, column: 0, text: 'A', isHeader: false, rowSpan: 1, colSpan: 1, sourceItems: [bold('A')] },
      { row: 0, column: 1, text: 'B', isHeader: false, rowSpan: 1, colSpan: 1, sourceItems: [bold('B')] },
      { row: 1, column: 0, text: 'r1', isHeader: false, rowSpan: 1, colSpan: 1, sourceItems: [bold('r1')] },
      { row: 1, column: 1, text: '1', isHeader: false, rowSpan: 1, colSpan: 1 },
      { row: 2, column: 0, text: 'r2', isHeader: false, rowSpan: 1, colSpan: 1, sourceItems: [bold('r2')] },
      { row: 2, column: 1, text: '2', isHeader: false, rowSpan: 1, colSpan: 1 },
    ];
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } };
    const analyzeSpy = vi.spyOn(analysis, 'analyzeTableHeaders').mockResolvedValue(null);

    await analysis.dispatchIssue(ISSUE, parsed, CONFIG, new Map(), new Map([['table_p1_0', table]]), new Map());

    expect(analyzeSpy).toHaveBeenCalled();
  });

  it('follows tableFixMode guidance-only', async () => {
    const { doc } = await buildTable(grid(['A', 'B', 'C'], 5));
    const tableById = new Map([['table_p1_0', layoutTable(14)]]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } };

    const res = await analysis.dispatchIssue(ISSUE, parsed, { ...CONFIG, tableFixMode: 'guidance-only' }, new Map(), tableById, new Map());

    expect(res.suggestionType).toBe('table-header-fix');
    expect(res.applyMode).toBe('guidance-only');
  });

  it('uses the tagged column count for the simple-table gate', async () => {
    // The layout saw 14 columns, the tags say 3: the gate is passed and its
    // own struct-tree probe runs. Without the tagged size it is skipped.
    const { doc } = await buildTable(grid(['A', 'B', 'C'], 5));
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } };
    const canFix = vi.spyOn(pdfStructureWriterService, 'canFixSimpleTableHeaders');

    const tagged = await analysis.dispatchIssue(ISSUE, parsed, CONFIG, new Map(), new Map([['table_p1_0', layoutTable(14, { rows: 6, columns: 3 })]]), new Map());
    expect(canFix).toHaveBeenCalledTimes(1);
    expect(tagged.rationale).toContain('3 columns');

    canFix.mockClear();
    await analysis.dispatchIssue(ISSUE, parsed, CONFIG, new Map(), new Map([['table_p1_0', layoutTable(14)]]), new Map());
    expect(canFix).not.toHaveBeenCalled();
  });
});

describe('table size from the tags', () => {
  it('reads rows and columns from the tags when the table was matched', () => {
    expect(tableShapeFromTags(layoutTable(14, { rows: 6, columns: 3 }))).toEqual({ rowCount: 6, columnCount: 3, fromTags: true });
  });

  it('falls back to the layout when the table was not matched', () => {
    expect(tableShapeFromTags(layoutTable(14))).toEqual({ rowCount: 2, columnCount: 14, fromTags: false });
  });

  it('puts the tagged size in the 15-002 message', () => {
    const issues: AuditIssue[] = validator.validateDataTable(layoutTable(14, { rows: 6, columns: 3 }), true, { width: 400, height: 600 });
    const noHeaders = issues.find((i) => i.code === 'MATTERHORN-15-002');
    expect(noHeaders?.message).toContain('(6×3)');
  });
});
