/**
 * Structure-tree-native table checks and fixes (QC Theme E, items 1 and 2).
 * Synthetic pdf-lib fixtures only, shaped like the real defect: a /Table
 * that is the single (non-array) /K child of a RoleMap-mapped InDesign
 * paragraph tag, with its "Table N" caption as that paragraph's preceding
 * sibling, every cell TD, and no Summary.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { structureAnalyzerService } from '../../../../src/services/pdf/structure-analyzer.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import {
  applyTableStructHeaders,
  applyTableStructSummary,
  applyTrailingSourceNoteMove,
  findStructTables,
  planTableHeaders,
  planTableStructSuggestion,
  planTrailingSourceNoteMove,
  sourceNoteCell,
  tableStructElementId,
  TABLE_STRUCT_NO_HEADERS_CODE,
  TABLE_STRUCT_SUMMARY_MISSING_CODE,
  TABLE_STRUCT_TRAILING_NOTE_CODE,
} from '../../../../src/services/pdf/table-struct-check';
import { attributeDicts, getTableAttribute, getTableTextAttribute, setTableAttribute } from '../../../../src/services/pdf/table-attributes';
import { pdfTableStructValidator } from '../../../../src/services/pdf/validators/pdf-table-struct.validator';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

interface Fixture {
  doc: PDFDocument;
  table: PDFDict;
  tableRef: PDFRef;
  cells: PDFDict[][];
  /** The table's own existing Caption child's struct element, when opts.existingCaption was given. */
  existingCaption?: PDFDict;
}

/** Builds one page with a caption P and a table, every cell's text in its own MCID. */
async function build(opts: {
  rows: string[][];
  caption?: string;
  tableTag?: string;
  tableA?: 'inline-layout';
  cellA?: Record<string, Record<string, number>>; // "r,c" -> table attrs (e.g. ColSpan)
  /** Gives the table itself a real Caption child (as its first /K entry) -- the F-16 Caption-move guard's "already has one" case. */
  existingCaption?: string;
}): Promise<Fixture> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 600]);
  const pg = page.ref;
  const ctx = doc.context;
  let mcid = 0;
  let y = 560;
  const content: string[] = [];
  const mcidText = (text: string): number => {
    const id = mcid++;
    content.push(`/P <</MCID ${id}>> BDC BT /F1 9 Tf 40 ${y} Td (${text}) Tj ET EMC`);
    y -= 12;
    return id;
  };

  const docKids: PDFRef[] = [];
  if (opts.caption) {
    const capMcid = mcidText(opts.caption);
    docKids.push(ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TT'), Pg: pg, K: PDFNumber.of(capMcid) })));
  }

  const cells: PDFDict[][] = [];
  const rowRefs: PDFRef[] = [];
  opts.rows.forEach((row, r) => {
    const cellRefs: PDFRef[] = [];
    const rowDicts: PDFDict[] = [];
    row.forEach((text, c) => {
      const cell = ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: pg }) as PDFDict;
      if (text !== '') cell.set(PDFName.of('K'), PDFNumber.of(mcidText(text)));
      const attrs = opts.cellA?.[`${r},${c}`];
      if (attrs) {
        const a = ctx.obj({ O: PDFName.of('Table') }) as PDFDict;
        for (const [k, v] of Object.entries(attrs)) a.set(PDFName.of(k), PDFNumber.of(v));
        cell.set(PDFName.of('A'), a);
      }
      cellRefs.push(ctx.register(cell));
      rowDicts.push(cell);
    });
    cells.push(rowDicts);
    rowRefs.push(ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: pg, K: cellRefs })));
  });

  const tableKids: PDFRef[] = [];
  let existingCaptionDict: PDFDict | undefined;
  let existingCaptionRef: PDFRef | undefined;
  if (opts.existingCaption) {
    existingCaptionDict = ctx.obj({ Type: 'StructElem', S: PDFName.of('Caption'), Pg: pg, K: PDFNumber.of(mcidText(opts.existingCaption)) }) as PDFDict;
    existingCaptionRef = ctx.register(existingCaptionDict);
    tableKids.push(existingCaptionRef);
  }
  tableKids.push(...rowRefs);

  const table = ctx.obj({ Type: 'StructElem', S: PDFName.of(opts.tableTag ?? 'Table'), Pg: pg, K: tableKids }) as PDFDict;
  if (opts.tableA === 'inline-layout') {
    table.set(PDFName.of('A'), ctx.obj({ O: PDFName.of('Layout'), Placement: PDFName.of('Block') }));
  }
  const tableRef = ctx.register(table);
  if (existingCaptionDict) existingCaptionDict.set(PDFName.of('P'), tableRef);
  // Single, non-array /K: the wrapper's only struct child is the table.
  docKids.push(ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('_No_paragraph_style_'), Pg: pg, K: tableRef })));

  const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: docKids }));
  const roleMap = ctx.obj({ TT: PDFName.of('P'), _No_paragraph_style_: PDFName.of('P'), MyTable: PDFName.of('Table') });
  const root = ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: docElem, RoleMap: roleMap }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  writePageContent(doc, 1, content.join('\n'));
  return { doc, table, tableRef, cells, existingCaption: existingCaptionDict };
}

const PROSE = [
  ['Approach', 'Year', 'Description'],
  ['Integrative', '1990', 'Both sides gain'],
  ['Distributive', '1985', 'Fixed pie'],
];
const MATRIX = [
  ['Factor', 'Strength', 'Weakness', 'Opportunity', 'Threat'],
  ['Price', 'x', '', 'x', ''],
  ['Brand', '', 'x', '', 'x'],
];

describe('findStructTables', () => {
  it('finds a /Table that is the single non-array /K child of a role-mapped wrapper, with its caption', async () => {
    const { doc, tableRef } = await build({ rows: PROSE, caption: 'Table 4.1 River crossing approaches' });
    const tables = findStructTables(doc);
    expect(tables).toHaveLength(1);
    expect(tables[0].ref.objectNumber).toBe(tableRef.objectNumber);
    expect(tables[0].pageNumber).toBe(1);
    expect(tables[0].legacyId).toBe('table_p1_0');
    expect(tables[0].thCount).toBe(0);
    expect(tables[0].summary).toBeNull();
    expect(tables[0].caption).toBe('Table 4.1 River crossing approaches');
    expect(tables[0].rows.map((r) => r.map((c) => c.text))).toEqual(PROSE);
  });

  it('resolves a RoleMap-mapped table tag, which the page-index addressing cannot reach', async () => {
    const { doc } = await build({ rows: PROSE, tableTag: 'MyTable' });
    const [t] = findStructTables(doc);
    expect(t).toBeDefined();
    expect(t.legacyId).toBeNull();
  });

  it('ignores a neighbour that does not start with "Table N"', async () => {
    const { doc } = await build({ rows: PROSE, caption: 'See the approaches below' });
    expect(findStructTables(doc)[0].caption).toBeNull();
  });
});

describe('planTableHeaders', () => {
  it('prose table: header row only', async () => {
    const [t] = findStructTables((await build({ rows: PROSE })).doc);
    expect(planTableHeaders(t)).toEqual({ headerRow: true, headerColumn: false });
  });

  it('matrix of marks under text row labels: header row and header column', async () => {
    const [t] = findStructTables((await build({ rows: MATRIX })).doc);
    expect(planTableHeaders(t)).toEqual({ headerRow: true, headerColumn: true });
  });

  it('a trailing full-width source-note row does not count as data', async () => {
    const rows = [...MATRIX, ['Source: field survey']];
    const [t] = findStructTables((await build({ rows, cellA: { '3,0': { ColSpan: 5 } } })).doc);
    expect(planTableHeaders(t)).toEqual({ headerRow: true, headerColumn: true });
  });

  it('declines when a first-row cell is empty', async () => {
    const [t] = findStructTables((await build({ rows: [['', 'Year'], ['A', '1990']] })).doc);
    expect(planTableHeaders(t)).toBeNull();
  });

  it('declines a single-row table', async () => {
    const [t] = findStructTables((await build({ rows: [['A', 'B']] })).doc);
    expect(planTableHeaders(t)).toBeNull();
  });
});

describe('applyTableStructHeaders', () => {
  it('promotes row 0 to TH with Scope Column, written in the /A attribute array', async () => {
    const { doc, tableRef, cells } = await build({ rows: PROSE });
    const r = applyTableStructHeaders(doc, tableStructElementId(tableRef));
    expect(r.success).toBe(true);
    for (const cell of cells[0]) {
      expect(cell.get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
      expect(getTableAttribute(doc, cell, 'Scope')).toEqual(PDFName.of('Column'));
      expect(cell.get(PDFName.of('A'))).toBeInstanceOf(PDFArray);
    }
    expect(cells[1][0].get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
  });

  it('matrix: also promotes column 0 of each data row to TH with Scope Row', async () => {
    const { doc, tableRef, cells } = await build({ rows: MATRIX });
    expect(applyTableStructHeaders(doc, tableStructElementId(tableRef)).success).toBe(true);
    expect(getTableAttribute(doc, cells[0][0], 'Scope')).toEqual(PDFName.of('Column'));
    for (const row of cells.slice(1)) {
      expect(row[0].get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
      expect(getTableAttribute(doc, row[0], 'Scope')).toEqual(PDFName.of('Row'));
      expect(row[1].get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
    }
  });

  it('matrix with a trailing full-width source note: the note stays a TD (review finding on #922)', async () => {
    const rows = [...MATRIX, ['Source: field survey']];
    const { doc, tableRef, cells } = await build({ rows, cellA: { '3,0': { ColSpan: 5 } } });
    expect(applyTableStructHeaders(doc, tableStructElementId(tableRef)).after).toMatch(/column 0/);
    expect(cells[1][0].get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
    expect(cells[3][0].get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
    expect(getTableAttribute(doc, cells[3][0], 'Scope')).toBeUndefined();
  });

  it('keeps a cell\'s existing table attributes (ColSpan) when adding Scope', async () => {
    const rows = [['Region', 'Totals'], ['North', '12']];
    const { doc, tableRef, cells } = await build({ rows, cellA: { '0,1': { ColSpan: 1 } } });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    expect(getTableAttribute(doc, cells[0][1], 'ColSpan')).toEqual(PDFNumber.of(1));
    expect(getTableAttribute(doc, cells[0][1], 'Scope')).toEqual(PDFName.of('Column'));
  });

  it('is idempotent: a table that already has TH is left alone', async () => {
    const { doc, tableRef, cells } = await build({ rows: PROSE });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    const second = applyTableStructHeaders(doc, tableStructElementId(tableRef));
    expect(second.success).toBe(true);
    expect(second.after).toMatch(/already has header cells/);
    expect(cells[1][0].get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
  });

  it('fails cleanly on an unknown id', async () => {
    const { doc } = await build({ rows: PROSE });
    expect(applyTableStructHeaders(doc, 'table-struct_r99999').success).toBe(false);
    expect(applyTableStructHeaders(doc, 'table_p1_0').success).toBe(false);
  });
});

describe('applyTrailingSourceNoteMove (F-16)', () => {
  it('sourceNoteCell: a single-cell row matching the pattern qualifies', async () => {
    const rows = [...MATRIX, ['Adapted from a 2019 industry survey']];
    const { doc } = await build({ rows });
    const [t] = findStructTables(doc);
    const width = Math.max(...t.rows.map((r) => r.reduce((w, c) => w + c.colSpan, 0)));
    const last = t.rows[t.rows.length - 1];
    expect(last).toHaveLength(1);
    expect(sourceNoteCell(last, width)?.text).toBe('Adapted from a 2019 industry survey');
  });

  it('sourceNoteCell: a single non-empty full-width cell among empty siblings qualifies', async () => {
    const rows = [...MATRIX, ['Source: company records', '', '', '', '']];
    const { doc } = await build({ rows, cellA: { '3,0': { ColSpan: 5 } } });
    const [t] = findStructTables(doc);
    const noteRow = t.rows[t.rows.length - 1];
    expect(noteRow).toHaveLength(5);
    expect(sourceNoteCell(noteRow, 5)?.text).toBe('Source: company records');
  });

  it('sourceNoteCell: a last row with more than one non-empty cell never qualifies, even if one starts with "Source:"', async () => {
    const rows = [...MATRIX, ['Source: A', 'Also B', '', '', '']];
    const { doc } = await build({ rows, cellA: { '3,0': { ColSpan: 1 } } });
    const [t] = findStructTables(doc);
    const noteRow = t.rows[t.rows.length - 1];
    expect(sourceNoteCell(noteRow, 5)).toBeNull();
  });

  it('sourceNoteCell: a lone full-width cell whose text does not match the pattern does not qualify', async () => {
    const rows = [...MATRIX, ['Totals reflect Q4 only', '', '', '', '']];
    const { doc } = await build({ rows, cellA: { '3,0': { ColSpan: 5 } } });
    const [t] = findStructTables(doc);
    const noteRow = t.rows[t.rows.length - 1];
    expect(sourceNoteCell(noteRow, 5)).toBeNull();
  });

  it('planTrailingSourceNoteMove is null for a table with no trailing note row', async () => {
    const { doc } = await build({ rows: MATRIX });
    const [t] = findStructTables(doc);
    expect(planTrailingSourceNoteMove(t)).toBeNull();
  });

  it('retags a single-cell trailing note row as the Table\'s own trailing Caption, when the table has none already', async () => {
    const rows = [...MATRIX, ['Adapted from a 2019 industry survey']];
    const { doc, table, tableRef, cells } = await build({ rows });

    const before = findStructTables(doc)[0];
    expect(before.rows).toHaveLength(4);

    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(true);
    expect(result.after).toMatch(/Caption/);

    // The TR is gone -- 3 rows remain (header + 2 data rows) -- but the
    // Caption appended in its place keeps the table's own /K at 4 entries.
    const after = findStructTables(doc)[0];
    expect(after.rows).toHaveLength(3);
    const tableK = table.get(PDFName.of('K'));
    expect(tableK).toBeInstanceOf(PDFArray);
    const tableKids = (tableK as PDFArray).asArray();
    expect(tableKids).toHaveLength(4);

    // The note cell itself became the Table's own last child: retagged
    // Caption, re-parented to the TABLE (not its old parent), /A dropped,
    // MCID untouched.
    const noteCell = cells[3][0];
    expect(noteCell.get(PDFName.of('S'))).toEqual(PDFName.of('Caption'));
    expect(noteCell.get(PDFName.of('A'))).toBeUndefined();
    expect(noteCell.get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
    expect(doc.context.lookup(tableKids[tableKids.length - 1] as PDFRef)).toBe(noteCell);
    expect(noteCell.get(PDFName.of('P'))?.toString()).toBe(tableRef.toString());

    // Nothing was inserted into the table's own parent -- its /K stays the
    // original bare scalar ref to the table, not promoted to an array.
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
    const docElem = doc.context.lookup(root.get(PDFName.of('K')) as PDFRef) as PDFDict;
    const docKids = (docElem.get(PDFName.of('K')) as PDFArray).asArray();
    const wrapperRef = docKids[docKids.length - 1] as PDFRef;
    const wrapper = doc.context.lookup(wrapperRef) as PDFDict;
    expect(wrapper.get(PDFName.of('K'))).toEqual(tableRef);
  });

  it('retags a lone full-width-cell trailing note row (with empty siblings) as the Table\'s own trailing Caption', async () => {
    const rows = [...MATRIX, ['Source: company records', '', '', '', '']];
    const { doc, table, tableRef, cells } = await build({ rows, cellA: { '3,0': { ColSpan: 5 } } });

    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(true);

    const after = findStructTables(doc)[0];
    expect(after.rows).toHaveLength(3);
    expect((table.get(PDFName.of('K')) as PDFArray).size()).toBe(4);

    const noteCell = cells[3][0];
    expect(noteCell.get(PDFName.of('S'))).toEqual(PDFName.of('Caption'));
    expect(noteCell.get(PDFName.of('P'))?.toString()).toBe(tableRef.toString());
    // The row's other (always-empty) sibling cells are discarded with the TR.
    for (const empty of cells[3].slice(1)) {
      expect(findStructTables(doc)[0].rows.flat().includes(empty)).toBe(false);
    }
  });

  it('falls back to a P sibling placed right after the table when the table already has a Caption', async () => {
    const rows = [...MATRIX, ['Adapted from a 2019 industry survey']];
    const { doc, table, tableRef, cells, existingCaption } = await build({ rows, existingCaption: 'Existing table caption' });
    expect(existingCaption).toBeDefined();

    // The existing Caption is the table's first /K entry, ahead of the 4 rows.
    expect((table.get(PDFName.of('K')) as PDFArray).size()).toBe(5);

    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(true);
    expect(result.after).toMatch(/P sibling/);

    // The TR is gone, the existing Caption is untouched and still the
    // table's first child -- the table's own /K now holds [Caption, 3 TRs].
    const after = findStructTables(doc)[0];
    expect(after.rows).toHaveLength(3);
    const tableKids = (table.get(PDFName.of('K')) as PDFArray).asArray();
    expect(tableKids).toHaveLength(4);
    expect(doc.context.lookup(tableKids[0] as PDFRef)).toBe(existingCaption);
    expect(existingCaption!.get(PDFName.of('S'))).toEqual(PDFName.of('Caption'));

    // The note cell became a /P sibling placed right after the table in
    // the table's own parent's /K, exactly the legacy (pre-Caption-move)
    // behaviour -- never a second Caption on the same table.
    const noteCell = cells[3][0];
    expect(noteCell.get(PDFName.of('S'))).toEqual(PDFName.of('P'));
    expect(noteCell.get(PDFName.of('A'))).toBeUndefined();
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
    const docElem = doc.context.lookup(root.get(PDFName.of('K')) as PDFRef) as PDFDict;
    const docKids = (docElem.get(PDFName.of('K')) as PDFArray).asArray();
    const wrapperRef = docKids[docKids.length - 1] as PDFRef;
    const wrapper = doc.context.lookup(wrapperRef) as PDFDict;
    const wrapperKids = (wrapper.get(PDFName.of('K')) as PDFArray).asArray();
    expect(wrapperKids).toHaveLength(2);
    expect((wrapperKids[0] as PDFRef).objectNumber).toBe(tableRef.objectNumber);
    expect(doc.context.lookup(wrapperKids[1] as PDFRef)).toBe(noteCell);
    expect(noteCell.get(PDFName.of('P'))?.toString()).toBe(wrapperRef.toString());
  });

  it('ParentTree still resolves (page, MCID) to the retagged element after the Caption move', async () => {
    // Minimal, self-contained fixture with a real /ParentTree (the shared
    // build() helper above never constructs one) -- same Nums/Kids shape
    // pdf-table-cell-tree.validator.test.ts uses for the same kind of proof.
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 600]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const ctx = doc.context;
    const pg = page.ref;

    const headerCell = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: pg, K: PDFNumber.of(0) }));
    const headerRow = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: pg, K: [headerCell] }));
    const noteCell = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: pg, K: PDFNumber.of(1) }));
    const noteRow = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: pg, K: [noteCell] }));
    const tableRef = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Table'), Pg: pg, K: [headerRow, noteRow] }));
    ctx.lookup(headerCell, PDFDict).set(PDFName.of('P'), headerRow);
    ctx.lookup(noteCell, PDFDict).set(PDFName.of('P'), noteRow);

    const wrapper = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('P'), Pg: pg, K: tableRef }));
    const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: [wrapper] }));
    const root = ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: docElem }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), root);

    // ParentTree: Nums[0] (StructParents key) -> an array indexed by MCID.
    const pageArrRef = ctx.register(ctx.obj([headerCell, noteCell]));
    const parentTree = ctx.register(ctx.obj({ Nums: [0, pageArrRef] }));
    ctx.lookup(root, PDFDict).set(PDFName.of('ParentTree'), parentTree);

    writePageContent(doc, 1, '/P <</MCID 0>> BDC BT /F1 9 Tf 40 560 Td (Header) Tj ET EMC\n/P <</MCID 1>> BDC BT /F1 9 Tf 40 548 Td (Adapted from a 2019 industry survey) Tj ET EMC');

    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(true);

    // Resolve MCID 1 back to its owning element purely via /ParentTree
    // (page's /StructParents -> Nums -> MCID index), the same bottom-up
    // path a real MCID->StructElem lookup uses -- never by walking /P.
    const structParentsKey = (page.node.get(PDFName.of('StructParents')) as PDFNumber).asNumber();
    const parentTreeDict = ctx.lookup(root, PDFDict).get(PDFName.of('ParentTree'));
    const nums = ctx.lookup(parentTreeDict, PDFDict).get(PDFName.of('Nums')) as PDFArray;
    const numsArr = nums.asArray();
    const keyIdx = numsArr.findIndex((v) => v instanceof PDFNumber && v.asNumber() === structParentsKey);
    const pageArr = ctx.lookup(numsArr[keyIdx + 1]) as PDFArray;
    const resolved = ctx.lookup(pageArr.get(1));

    expect(resolved).toBe(ctx.lookup(noteCell));
    expect((resolved as PDFDict).get(PDFName.of('S'))).toEqual(PDFName.of('Caption'));
    expect((resolved as PDFDict).get(PDFName.of('P'))?.toString()).toBe(tableRef.toString());
  });

  it('does not move a last row with more than one non-empty cell (real multi-cell data), even if one starts with "Source:"', async () => {
    const rows = [...MATRIX, ['Source: A', 'Also B', '', '', '']];
    const { doc, table, tableRef } = await build({ rows, cellA: { '3,0': { ColSpan: 1 } } });

    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a trailing source-note row/);
    expect((table.get(PDFName.of('K')) as PDFArray).size()).toBe(4);
  });

  it('fails cleanly on an unknown id', async () => {
    const { doc } = await build({ rows: MATRIX });
    expect(applyTrailingSourceNoteMove(doc, 'table-struct_r99999').success).toBe(false);
  });

  it('is safe to call on a table with no qualifying trailing row', async () => {
    const { doc, tableRef } = await build({ rows: MATRIX });
    const result = applyTrailingSourceNoteMove(doc, tableStructElementId(tableRef));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a trailing source-note row/);
  });
});

describe('fixSimpleTableHeaders (pdf-structure-writer.service.ts) reuses the span-adjusted picker', () => {
  function issueFor(elementId: string): AuditIssue {
    return {
      id: `issue-${elementId}`,
      source: 'pdf-table',
      severity: 'serious',
      code: 'MATTERHORN-15-002',
      message: 'Data table has no headers',
      wcagCriteria: ['1.3.1'],
      location: elementId,
      suggestion: 'Add header row using TH tags',
      category: 'table-headers',
      element: elementId,
    } as AuditIssue;
  }

  it('real T1 p83 shape: promotes row 0 to TH Scope=Column and first-column labels to TH Scope=Row, not the modal (body-row) shape', async () => {
    // Row 0: 5 cells -- cols 3-4 each a RowSpan=4 cell, defined once on
    // row 0 and not repeated on any body row (the real page-83 shape).
    // Body rows 1-4: 3 cells each (cols 0-2), cols 1-2 empty. Raw per-row
    // cell count is [5,3,3,3,3] -- mode is 3 (a body row), which the OLD
    // modal-count picker would have wrongly promoted; the span-adjusted
    // width picker correctly identifies row 0 (width 5, the table's true
    // column count) instead.
    const rows = [
      ['Category', 'Jan', 'Feb', 'Total A', 'Total B'],
      ['Housing', '', ''],
      ['Food', '', ''],
      ['Transport', '', ''],
      ['Other', '', ''],
    ];
    const { doc, cells } = await build({
      rows,
      cellA: { '0,3': { RowSpan: 4 }, '0,4': { RowSpan: 4 } },
    });

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 0');
    expect(results[0].after).toContain('first-column cell');

    // Row 0 -> TH, Scope=Column, for all 5 cells (including the 2
    // RowSpan cells -- RowSpan attribute survival is a separate, already
    // pre-existing writeScopeAttribute gap, not asserted here).
    for (const cell of cells[0]) {
      expect(cell.get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
      expect(getTableAttribute(doc, cell, 'Scope')).toEqual(PDFName.of('Column'));
    }

    // Body rows: col 0 -> TH Scope=Row (real letter label); cols 1-2
    // (empty, data-only) stay TD, untouched.
    for (const row of cells.slice(1)) {
      expect(row[0].get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
      expect(getTableAttribute(doc, row[0], 'Scope')).toEqual(PDFName.of('Row'));
      for (const cell of row.slice(1)) {
        expect(cell.get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
        expect(getTableAttribute(doc, cell, 'Scope')).toBeUndefined();
      }
    }
  });

  it('prose table (no RowSpan, no empty body): promotes row 0 only -- no column promotion', async () => {
    const { doc, cells } = await build({ rows: PROSE });

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 0');
    expect(results[0].after).not.toContain('first-column cell');
    for (const cell of cells[0]) {
      expect(cell.get(PDFName.of('S'))).toEqual(PDFName.of('TH'));
    }
    expect(cells[1][0].get(PDFName.of('S'))).toEqual(PDFName.of('TD'));
  });
});

describe('table attributes and Summary', () => {
  it('writes Summary into the /Table-owner attribute and keeps an inline Layout attribute dict', async () => {
    const { doc, table, tableRef } = await build({ rows: PROSE, tableA: 'inline-layout' });
    const r = applyTableStructSummary(doc, tableStructElementId(tableRef), 'Table 4.1 River crossing approaches');
    expect(r.success).toBe(true);
    expect(getTableTextAttribute(doc, table, 'Summary')).toBe('Table 4.1 River crossing approaches');
    const owners = attributeDicts(doc, table).map((d) => d.get(PDFName.of('O'))?.toString());
    expect(owners).toEqual(['/Layout', '/Table']);
    expect(table.get(PDFName.of('Summary'))).toBeUndefined();
  });

  it('migrates a legacy direct /Summary key into the attribute', async () => {
    const { doc, table, tableRef } = await build({ rows: PROSE });
    table.set(PDFName.of('Summary'), PDFString.of('old'));
    const r = applyTableStructSummary(doc, tableStructElementId(tableRef), 'new');
    expect(r.before).toBe('old');
    expect(table.get(PDFName.of('Summary'))).toBeUndefined();
    expect(getTableTextAttribute(doc, table, 'Summary')).toBe('new');
  });

  it('setTableAttribute updates an existing /Table owner dict in place', async () => {
    const { doc, cells } = await build({ rows: PROSE, cellA: { '0,0': { ColSpan: 2 } } });
    setTableAttribute(doc, cells[0][0], 'Scope', PDFName.of('Column'));
    expect(attributeDicts(doc, cells[0][0])).toHaveLength(1);
  });

  it('refuses an empty summary', async () => {
    const { doc, tableRef } = await build({ rows: PROSE });
    expect(applyTableStructSummary(doc, tableStructElementId(tableRef), '  ').success).toBe(false);
  });
});

describe('pdfTableStructValidator', () => {
  const parsed = (doc: PDFDocument) => ({ pdfLibDoc: doc }) as unknown as ParsedPDF;

  it('raises no-headers and no-summary issues for a bare table', async () => {
    const { doc, tableRef } = await build({ rows: PROSE, caption: 'Table 4.1 Approaches' });
    const { issues } = await pdfTableStructValidator.validate(parsed(doc));
    expect(issues.map((i) => i.code).sort()).toEqual([TABLE_STRUCT_NO_HEADERS_CODE, TABLE_STRUCT_SUMMARY_MISSING_CODE].sort());
    expect(new Set(issues.map((i) => i.element))).toEqual(new Set([tableStructElementId(tableRef)]));
    expect(issues.every((i) => i.pageNumber === 1)).toBe(true);
  });

  it('raises nothing once the table has TH and a Summary attribute', async () => {
    const { doc, tableRef } = await build({ rows: PROSE });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    applyTableStructSummary(doc, tableStructElementId(tableRef), 'Approaches by year');
    expect((await pdfTableStructValidator.validate(parsed(doc))).issues).toEqual([]);
  });

  it('a legacy direct /Summary key does not count as a summary', async () => {
    const { doc, table } = await build({ rows: PROSE });
    table.set(PDFName.of('Summary'), PDFString.of('old'));
    const { issues } = await pdfTableStructValidator.validate(parsed(doc));
    expect(issues.some((i) => i.code === TABLE_STRUCT_SUMMARY_MISSING_CODE)).toBe(true);
  });

  it('skips a defect the layout-based table validator already reported for the same table', async () => {
    const { doc } = await build({ rows: PROSE });
    const existing = [
      { id: 'pdf-table-1', source: 'pdf-table', severity: 'serious', code: 'MATTERHORN-15-002', message: '', element: 'table_p1_0' },
    ] as AuditIssue[];
    const { issues } = await pdfTableStructValidator.validate(parsed(doc), existing);
    expect(issues.map((i) => i.code)).toEqual([TABLE_STRUCT_SUMMARY_MISSING_CODE]);
  });

  it('does NOT skip no-headers for a table the layout validator already flagged MATTERHORN-15-005 (that fixer never promotes headers)', async () => {
    // MATTERHORN-15-005's own fixer (markTableAsArtifact) only ever marks
    // a table decorative -- it never promotes headers -- so unlike
    // MATTERHORN-15-002 above, it must NOT suppress this table's own
    // no-headers check. Real repro: a genuinely tabular table that the
    // layout classifier mis-routed to -15-005 still needs its headers
    // fixed via table-struct-check.ts, since -15-005's own fix leaves it
    // headerless. SUMMARY_OWNING_CODES is untouched (still contains
    // MATTERHORN-15-005 -- out of scope for this change), so the summary
    // check alone stays suppressed.
    const { doc } = await build({ rows: PROSE });
    const existing = [
      { id: 'pdf-table-1', source: 'pdf-table', severity: 'moderate', code: 'MATTERHORN-15-005', message: '', element: 'table_p1_0' },
    ] as AuditIssue[];
    const { issues } = await pdfTableStructValidator.validate(parsed(doc), existing);
    expect(issues.map((i) => i.code)).toEqual([TABLE_STRUCT_NO_HEADERS_CODE]);
  });

  // F-16 dispatch gap: applyTrailingSourceNoteMove existed, fully tested in
  // isolation, and unreachable from any real job -- nothing emitted an
  // issue for it. Confirmed live on T1's own certification run. This locks
  // in that the validator now actually raises TABLE_STRUCT_TRAILING_NOTE_CODE
  // for the exact shape planTrailingSourceNoteMove matches.
  it('raises TABLE_STRUCT_TRAILING_NOTE_CODE for a table whose last row is a trailing source-note row', async () => {
    const { doc, tableRef } = await build({
      rows: [...PROSE, ['Adapted from a 2019 industry survey']],
      caption: 'Table 4.1 Approaches',
    });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    applyTableStructSummary(doc, tableStructElementId(tableRef), 'Approaches by year');
    const { issues, metadata } = await pdfTableStructValidator.validate(parsed(doc));
    expect(issues.map((i) => i.code)).toEqual([TABLE_STRUCT_TRAILING_NOTE_CODE]);
    expect(issues[0].element).toBe(tableStructElementId(tableRef));
    expect(metadata.tablesWithTrailingNote).toBe(1);
  });

  it('does not raise TABLE_STRUCT_TRAILING_NOTE_CODE for a normal table with no trailing note row', async () => {
    const { doc, tableRef } = await build({ rows: PROSE });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    applyTableStructSummary(doc, tableStructElementId(tableRef), 'Approaches by year');
    const { issues } = await pdfTableStructValidator.validate(parsed(doc));
    expect(issues).toEqual([]);
  });
});

describe('structureAnalyzerService sees a /Table that is a single non-array /K child', () => {
  it('matches the wrapped table (previously never descended into, so never validated)', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    const grid = [['Name', 'Age', 'City'], ['Alice', '30', 'NYC'], ['Bob', '25', 'LA'], ['Carol', '35', 'SF']];
    let y = 500;
    for (const row of grid) {
      row.forEach((text, i) => page.drawText(text, { x: [60, 200, 340][i], y, size: 12, font, color: rgb(0, 0, 0) }));
      y -= 20;
    }
    const ctx = src.context;
    const td = ctx.obj({ S: PDFName.of('TD'), Pg: page.ref });
    const tr = ctx.obj({ S: PDFName.of('TR'), K: [td] });
    const tableRef = ctx.register(ctx.obj({ S: PDFName.of('Table'), K: [tr] }));
    const wrapper = ctx.obj({ S: PDFName.of('P'), K: tableRef }); // single ref, not an array
    const docElem = ctx.obj({ S: PDFName.of('Document'), K: [wrapper] });
    src.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(ctx.obj({ Type: PDFName.of('StructTreeRoot'), K: [docElem] })));

    const parsedPdf = await pdfParserService.parseBuffer(Buffer.from(await src.save()), 'wrapped-table.pdf');
    try {
      const structure = await structureAnalyzerService.analyzeStructure(parsedPdf, {
        analyzeHeadings: false, analyzeTables: true, analyzeLists: false,
        analyzeLinks: false, analyzeReadingOrder: false, analyzeLanguage: false,
      });
      expect(structure.tables).toHaveLength(1);
      expect(structure.tables[0].id).toBe('table_p1_0');
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });
});

describe('suggestions (analyzeTableStructIssue)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = aiAnalysisService as any;
  afterEach(() => vi.restoreAllMocks());
  const issueFor = (code: string, ref: PDFRef) => ({ id: 'x', source: 'pdf-table-struct', severity: 'minor', code, message: '', element: tableStructElementId(ref) }) as AuditIssue;

  it('header fix is rule-based and auto-applied unless tables are guidance-only', async () => {
    const { doc, tableRef } = await build({ rows: MATRIX });
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_NO_HEADERS_CODE, issueFor(TABLE_STRUCT_NO_HEADERS_CODE, tableRef), doc, 'summaries-to-pdf-headers-as-guidance');
    expect(s).toMatchObject({ suggestionType: 'table-struct-header-fix', applyMode: 'apply-to-pdf', model: 'rule-based' });
    const g = await svc.analyzeTableStructIssue(TABLE_STRUCT_NO_HEADERS_CODE, issueFor(TABLE_STRUCT_NO_HEADERS_CODE, tableRef), doc, 'guidance-only');
    expect(g.applyMode).toBe('guidance-only');
  });

  it('summary from the caption, with no AI call', async () => {
    const spy = vi.spyOn(geminiService, 'generateWithSchema');
    const { doc, tableRef } = await build({ rows: PROSE, caption: 'Table 4.1 River crossing approaches' });
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_SUMMARY_MISSING_CODE, issueFor(TABLE_STRUCT_SUMMARY_MISSING_CODE, tableRef), doc, 'summaries-to-pdf-headers-as-guidance');
    expect(s).toMatchObject({ suggestionType: 'table-struct-summary-fix', value: 'Table 4.1 River crossing approaches', applyMode: 'apply-to-pdf' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('no caption: an AI draft from the cell text, never auto-applied, flagged for review', async () => {
    const spy = vi.spyOn(geminiService, 'generateWithSchema').mockResolvedValue({ data: { summary: 'River crossing approaches by year.', confidence: 0.8 }, attempts: 1 } as never);
    const { doc, tableRef } = await build({ rows: PROSE });
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_SUMMARY_MISSING_CODE, issueFor(TABLE_STRUCT_SUMMARY_MISSING_CODE, tableRef), doc, 'apply-to-pdf');
    expect(s).toMatchObject({ value: 'River crossing approaches by year.', applyMode: 'guidance-only', requiresManualReview: true });
    expect(String(spy.mock.calls[0][0])).toContain('Integrative');
  });

  it('no caption and the AI draft fails: guidance only, no filler value', async () => {
    vi.spyOn(geminiService, 'generateWithSchema').mockRejectedValue(new Error('boom'));
    const { doc, tableRef } = await build({ rows: PROSE });
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_SUMMARY_MISSING_CODE, issueFor(TABLE_STRUCT_SUMMARY_MISSING_CODE, tableRef), doc, 'apply-to-pdf');
    expect(s.value).toBeUndefined();
    expect(s).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true });
  });

  it('planTableStructSuggestion returns null once the defect is gone', async () => {
    const { doc, tableRef } = await build({ rows: PROSE });
    applyTableStructHeaders(doc, tableStructElementId(tableRef));
    expect(planTableStructSuggestion(doc, TABLE_STRUCT_NO_HEADERS_CODE, tableStructElementId(tableRef))).toBeNull();
  });

  it('trailing-note-move is rule-based and auto-applied unless tables are guidance-only', async () => {
    const { doc, tableRef } = await build({ rows: [...PROSE, ['Adapted from a 2019 industry survey']] });
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_TRAILING_NOTE_CODE, issueFor(TABLE_STRUCT_TRAILING_NOTE_CODE, tableRef), doc, 'summaries-to-pdf-headers-as-guidance');
    expect(s).toMatchObject({ suggestionType: 'table-struct-trailing-note-move', applyMode: 'apply-to-pdf', model: 'rule-based' });
    const g = await svc.analyzeTableStructIssue(TABLE_STRUCT_TRAILING_NOTE_CODE, issueFor(TABLE_STRUCT_TRAILING_NOTE_CODE, tableRef), doc, 'guidance-only');
    expect(g.applyMode).toBe('guidance-only');
  });

  it('planTableStructSuggestion returns null for TABLE_STRUCT_TRAILING_NOTE_CODE once the note row no longer qualifies', async () => {
    const { doc, tableRef } = await build({ rows: PROSE });
    expect(planTableStructSuggestion(doc, TABLE_STRUCT_TRAILING_NOTE_CODE, tableStructElementId(tableRef))).toBeNull();
  });
});
