/**
 * MATTERHORN-15-002 / TABLE-ACCESSIBILITY header fixes must decline (not
 * fixed, manual) whenever promoting would leave no TD cell at all: a table
 * tagged as ONE cell holding the whole table (the struct tree builder's
 * shape for a detected table zone before its grid is known), the
 * header-row fix on a single-row table, the header-column fix on a
 * single-column table. Each used to make every cell a header and report
 * success. Synthetic pdf-lib fixtures only.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import { pdfStructureWriterService, NO_DATA_CELLS_ERROR } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { TableInfo, TableCell } from '../../../../src/services/pdf/structure-analyzer.service';
import type { TextItem } from '../../../../src/services/pdf/text-extractor.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

/** A tagged table with the given cells per row, each cell owning one MCID. Returns every cell dict. */
async function buildTable(rowShape: number[]): Promise<{ doc: PDFDocument; cells: PDFDict[] }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 600]);
  const ctx = doc.context;
  let mcid = 0;
  const cells: PDFDict[] = [];
  const rows = rowShape.map((n) => {
    const refs: PDFRef[] = [];
    for (let i = 0; i < n; i++) {
      const cell = ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: page.ref, K: PDFNumber.of(mcid++) }) as PDFDict;
      cells.push(cell);
      refs.push(ctx.register(cell));
    }
    return ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: page.ref, K: refs }));
  });
  const table = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Table'), Pg: page.ref, K: rows }));
  const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: table }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: docElem })));
  return { doc, cells };
}

/**
 * A tagged table whose cells hold real marked text on the page (the header
 * fixers read cell text from the content stream through each cell's MCID).
 * Each group is a list of rows, optionally wrapped in THead / TBody; a cell
 * is [tag, text]. `roleMap` maps custom cell tags to standard ones.
 */
async function buildTextTable(
  groups: Array<{ wrap?: 'THead' | 'TBody'; rows: Array<Array<[string, string]>> }>,
  roleMap: Record<string, string> = {},
): Promise<{ doc: PDFDocument; cells: PDFDict[] }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 600]);
  const ctx = doc.context;
  let mcid = 0;
  let content = '';
  const cells: PDFDict[] = [];
  const rowRef = (row: Array<[string, string]>): PDFRef => {
    const refs = row.map(([tag, text]) => {
      content += `/${tag} <</MCID ${mcid}>> BDC BT /F1 10 Tf 10 ${500 - mcid * 12} Td (${text}) Tj ET EMC\n`;
      const cell = ctx.obj({ Type: 'StructElem', S: PDFName.of(tag), Pg: page.ref, K: PDFNumber.of(mcid++) }) as PDFDict;
      cells.push(cell);
      return ctx.register(cell);
    });
    return ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: page.ref, K: refs }));
  };
  const kids = groups.flatMap((g) => {
    const rows = g.rows.map(rowRef);
    return g.wrap ? [ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of(g.wrap), K: rows }))] : rows;
  });
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(content)));
  const table = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Table'), Pg: page.ref, K: kids }));
  const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: table }));
  const root = ctx.obj({ Type: 'StructTreeRoot', K: docElem }) as PDFDict;
  if (Object.keys(roleMap).length > 0) {
    root.set(PDFName.of('RoleMap'), ctx.obj(Object.fromEntries(Object.entries(roleMap).map(([k, v]) => [k, PDFName.of(v)]))));
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
  return { doc, cells };
}

const role = (d: PDFDict): string | undefined => d.get(PDFName.of('S'))?.toString();
const issue = (code = 'MATTERHORN-15-002'): AuditIssue => ({
  id: 'i1', source: 'pdf-table', severity: 'serious', code, message: '', element: 'table_p1_0', pageNumber: 1,
}) as AuditIssue;

describe('header fixers on a one-cell table', () => {
  it('fixSimpleTableHeaders declines and leaves the single TD untouched', async () => {
    const { doc, cells } = await buildTable([1]);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(false);
    expect(r.error).toBe(NO_DATA_CELLS_ERROR);
    expect(role(cells[0])).toBe('/TD');
    expect(cells[0].get(PDFName.of('A'))).toBeUndefined();
  });

  it('fixSimpleTableColumnHeaders declines and leaves the single TD untouched', async () => {
    const { doc, cells } = await buildTable([1]);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.success).toBe(false);
    expect(r.error).toBe(NO_DATA_CELLS_ERROR);
    expect(role(cells[0])).toBe('/TD');
    expect(cells[0].get(PDFName.of('A'))).toBeUndefined();
  });

  it('is not eligible for the rule-based header fix', async () => {
    const { doc } = await buildTable([1]);
    expect(pdfStructureWriterService.isOneCellTable(doc, 'table_p1_0')).toBe(true);
    expect(pdfStructureWriterService.canFixSimpleTableHeaders(doc, 'table_p1_0', 6)).toBe(false);
  });

  it('still promotes the header row of a real grid', async () => {
    const { doc, cells } = await buildTable([2, 2]);
    expect(pdfStructureWriterService.isOneCellTable(doc, 'table_p1_0')).toBe(false);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TH', '/TD', '/TD']);
  });
});

describe('header fixers that would leave no data cell', () => {
  it('header-row fix on a single-row table declines; every cell stays TD', async () => {
    const { doc, cells } = await buildTable([3]);
    expect(pdfStructureWriterService.canFixSimpleTableHeaders(doc, 'table_p1_0', 6)).toBe(false);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'row')).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(false);
    expect(r.error).toBe(NO_DATA_CELLS_ERROR);
    expect(cells.map(role)).toEqual(['/TD', '/TD', '/TD']);
  });

  it('header-column fix on a single-column table declines; every cell stays TD', async () => {
    const { doc, cells } = await buildTable([1, 1, 1]);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'column')).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.success).toBe(false);
    expect(r.error).toBe(NO_DATA_CELLS_ERROR);
    expect(cells.map(role)).toEqual(['/TD', '/TD', '/TD']);
  });

  it('unchanged: header-column fix on a single-row table still promotes only its first cell', async () => {
    const { doc, cells } = await buildTable([3]);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TD', '/TD']);
  });

  it('unchanged: header-row fix on a single-column table still promotes only its first cell', async () => {
    const { doc, cells } = await buildTable([1, 1, 1]);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TD', '/TD']);
  });
});

describe('header-row fix: counts both of its steps before changing anything', () => {
  // Rows [Name, Year] / [Label, 1]: the header row is promoted, then the
  // label column (letters in column 0, a number beside it) is promoted too.
  it('declines when the remaining data cells are already TH: nothing is changed', async () => {
    const { doc, cells } = await buildTextTable([{ rows: [[['TD', 'Name'], ['TD', 'Year']], [['TD', 'Label'], ['TH', '1']]] }]);
    expect(pdfStructureWriterService.canFixSimpleTableHeaders(doc, 'table_p1_0', 6)).toBe(false);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'row')).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r).toMatchObject({ success: false, error: NO_DATA_CELLS_ERROR, before: 'no data cells after promotion' });
    expect(cells.map(role)).toEqual(['/TD', '/TD', '/TD', '/TH']);
    expect(cells.every((c) => c.get(PDFName.of('A')) === undefined)).toBe(true);
  });

  it('control: the numeric cell is a TD, so it stays data and both steps run', async () => {
    const { doc, cells } = await buildTextTable([{ rows: [[['TD', 'Name'], ['TD', 'Year']], [['TD', 'Label'], ['TD', '1']]] }]);
    expect(pdfStructureWriterService.canFixSimpleTableHeaders(doc, 'table_p1_0', 6)).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TH', '/TH', '/TD']);
  });
});

describe('header fixers on a THead / TBody table: guard and fixer read the same rows', () => {
  it('header-column fix on a single-column table split over THead and TBody declines', async () => {
    const { doc, cells } = await buildTextTable([
      { wrap: 'THead', rows: [[['TD', 'Name']]] },
      { wrap: 'TBody', rows: [[['TD', 'Alpha']], [['TD', 'Beta']]] },
    ]);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'column')).toBe(true);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.error).toBe(NO_DATA_CELLS_ERROR);
    expect(cells.map(role)).toEqual(['/TD', '/TD', '/TD']);
  });

  it('header-column fix on a two-column THead / TBody table promotes only the first column', async () => {
    const { doc, cells } = await buildTextTable([
      { wrap: 'THead', rows: [[['TD', 'Name'], ['TD', 'Year']]] },
      { wrap: 'TBody', rows: [[['TD', 'Alpha'], ['TD', '1']]] },
    ]);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'column')).toBe(false);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TD', '/TH', '/TD']);
  });

  it('header-row fix promotes the THead row and leaves the TBody row as data', async () => {
    const { doc, cells } = await buildTextTable([
      { wrap: 'THead', rows: [[['TD', 'Name'], ['TD', 'Year']]] },
      { wrap: 'TBody', rows: [[['TD', '7'], ['TD', '1']]] },
    ]);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'row')).toBe(false);
    const [r] = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issue()]);
    expect(r.success).toBe(true);
    expect(cells.map(role)).toEqual(['/TH', '/TH', '/TD', '/TD']);
  });

  it.each([
    ['no rows', []],
    ['rows with no cells', [0, 0]],
  ] as const)('a table with %s is left to the column fixer\'s own errors, not declined as no-data-cells', async (_label, shape) => {
    const { doc } = await buildTable([...shape]);
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'column')).toBe(false);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.success).toBe(false);
    expect(r.error).not.toBe(NO_DATA_CELLS_ERROR);
  });

  it('a RoleMap-mapped data cell the column fix would not rename is not counted as promoted', async () => {
    // The column fix renames a row's first cell only when its own tag is
    // TD; a custom tag mapped to TD stays a data cell, so the guard must
    // not claim the fix would make every cell a header.
    const { doc } = await buildTextTable([{ rows: [[['Cell', 'Alpha']], [['Cell', 'Beta']]] }], { Cell: 'TD' });
    expect(pdfStructureWriterService.headerFixLeavesNoDataCells(doc, 'table_p1_0', 'column')).toBe(false);
    const [r] = pdfStructureWriterService.fixSimpleTableColumnHeaders(doc, [issue()]);
    expect(r.error).not.toBe(NO_DATA_CELLS_ERROR);
  });
});

describe('dispatch for a one-cell table', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = aiAnalysisService as any;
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
  const bold = (text: string): TextItem => ({
    text, pageNumber: 1, position: { x: 0, y: 0, width: 10, height: 10 },
    font: { name: 'Helvetica-Bold', size: 10, isBold: true, isItalic: false }, transform: [1, 0, 0, 1, 0, 0],
  });
  /** What the layout detector sees on the page: a regular 3-column grid with a bold header row. */
  const layoutTable = (): TableInfo => {
    const cells: TableCell[] = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        cells.push({ row: r, column: c, text: `r${r}c${c}`, isHeader: false, rowSpan: 1, colSpan: 1, ...(r === 0 ? { sourceItems: [bold(`r${r}c${c}`)] } : {}) });
      }
    }
    return {
      id: 'table_p1_0', pageNumber: 1, position: { x: 0, y: 0, width: 100, height: 100 },
      rowCount: 3, columnCount: 3, hasHeaderRow: false, hasHeaderColumn: false, hasSummary: false,
      cells, issues: [], isAccessible: false,
    };
  };

  for (const code of ['MATTERHORN-15-002', 'TABLE-ACCESSIBILITY']) {
    it(`${code}: manual guidance, never an automatic header fix`, async () => {
      const { doc } = await buildTable([1]);
      const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
      const res = await svc.dispatchIssue(issue(code), parsed, CONFIG, new Map(), new Map([['table_p1_0', layoutTable()]]), new Map());
      expect(res).toMatchObject({ suggestionType: 'table-header-fix', applyMode: 'guidance-only', requiresManualReview: true, model: 'rule-based' });
    });
  }

  it('single-row table: the header-row fix is offered as manual guidance only', async () => {
    const { doc } = await buildTable([3]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, CONFIG, new Map(), new Map([['table_p1_0', layoutTable()]]), new Map());
    expect(res).toMatchObject({ suggestionType: 'table-header-fix', applyMode: 'guidance-only', requiresManualReview: true });
  });

  it('single-column table with a bold label column: the header-column fix is offered as manual guidance only', async () => {
    const { doc } = await buildTable([1, 1, 1]);
    const t = layoutTable();
    for (const c of t.cells) c.sourceItems = c.column === 0 ? [bold(c.text)] : undefined;
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, CONFIG, new Map(), new Map([['table_p1_0', t]]), new Map());
    expect(res).toMatchObject({ suggestionType: 'table-header-fix-column', applyMode: 'guidance-only', requiresManualReview: true });
  });

  it('ambiguous orientation (bold header row and bold label column): no automatic fix, left to the AI guidance path', async () => {
    const { doc } = await buildTable([3]);
    const t = layoutTable();
    for (const c of t.cells) c.sourceItems = c.row === 0 || c.column === 0 ? [bold(c.text)] : undefined;
    const guidance = { suggestionType: 'table-header-guidance', applyMode: 'guidance-only' };
    const ai = vi.spyOn(svc, 'analyzeTableHeaders').mockResolvedValue(guidance);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, CONFIG, new Map(), new Map([['table_p1_0', t]]), new Map());
    expect(ai).toHaveBeenCalledTimes(1);
    expect(res).toBe(guidance);
    ai.mockRestore();
  });

  it("tableFixMode 'guidance-only': a one-cell table still gets the manual guidance", async () => {
    const { doc } = await buildTable([1]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, { ...CONFIG, tableFixMode: 'guidance-only' }, new Map(), new Map([['table_p1_0', layoutTable()]]), new Map());
    expect(res).toMatchObject({ suggestionType: 'table-header-fix', applyMode: 'guidance-only', requiresManualReview: true });
  });

  it("tableFixMode 'guidance-only': a real grid's header fix is guidance-only too", async () => {
    const { doc } = await buildTable([3, 3, 3]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, { ...CONFIG, tableFixMode: 'guidance-only' }, new Map(), new Map([['table_p1_0', layoutTable()]]), new Map());
    expect(res).toMatchObject({ suggestionType: 'table-header-fix', applyMode: 'guidance-only' });
    expect(res.requiresManualReview).toBeUndefined();
  });

  it('a real grid still gets the automatic header fix', async () => {
    const { doc } = await buildTable([3, 3, 3]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const res = await svc.dispatchIssue(issue(), parsed, CONFIG, new Map(), new Map([['table_p1_0', layoutTable()]]), new Map());
    expect(res).toMatchObject({ suggestionType: 'table-header-fix', applyMode: 'apply-to-pdf' });
  });
});
