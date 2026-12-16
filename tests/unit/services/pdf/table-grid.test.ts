/**
 * One-cell tables (TABLE-STRUCT-NO-HEADERS): grid planned from the page's
 * rules and bold header (tables/table-grid-plan.ts), rebuilt by splitting the
 * table's existing marked content per cell (tables/table-grid-split.ts,
 * tables/table-grid-writer.ts). Synthetic pdf-lib fixtures only, shaped like
 * the real defect: the whole table is one TD bound to one MCID, inside a
 * Table carrying a Layout /BBox, with full-width rules between rows.
 */
import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { findStructTables, tableStructElementId, TABLE_STRUCT_NO_HEADERS_CODE } from '../../../../src/services/pdf/table-struct-check';
import { getTableAttribute } from '../../../../src/services/pdf/table-attributes';
import { pdfTableStructValidator } from '../../../../src/services/pdf/validators/pdf-table-struct.validator';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { hasFullWidthRuleInBbox, mergeCollinearRules, planTableGrid, type Box, type PageGridGeometry, type TableGridPlan } from '../../../../src/services/pdf/tables/table-grid-plan';
import { planGridSplit, type FontMetrics } from '../../../../src/services/pdf/tables/table-grid-split';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const WIDTH = 500; // every glyph 0.5 em
const font = (doc: PDFDocument, base: string): PDFRef =>
  doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: base, Encoding: 'WinAnsiEncoding',
    FirstChar: 32, LastChar: 126, Widths: Array.from({ length: 95 }, () => WIDTH),
  }));

/** Header + two body rows, two columns, a rule under every row. Text at 10 pt. */
const ROWS = [['Name', 'Value'], ['Alpha', 'One'], ['Beta', 'Two']];
const COL_X = [50, 200];
const LINE_Y = [315, 293, 271];
const RULES = [330, 307, 285, 263];

function tableText(opts: { boldHeader?: boolean; crossingRun?: boolean; nestedAcrossCells?: boolean }, dy = 0): string {
  const parts: string[] = ['BT'];
  let x = 0;
  let y = 0;
  const moveTo = (nx: number, ny: number): void => { parts.push(`${nx - x} ${ny - y} Td`); x = nx; y = ny; };
  ROWS.forEach((row, r) => {
    parts.push(r === 0 && opts.boldHeader !== false ? '/F2 10 Tf' : '/F1 10 Tf');
    if (r === 2 && opts.crossingRun) {
      // One show operator whose second word sits in the next column (TJ gap of 13 em).
      moveTo(COL_X[0], LINE_Y[r] + dy);
      parts.push(`[(${row[0]}) -13000 (${row[1]})] TJ`);
      return;
    }
    row.forEach((text, c) => {
      moveTo(COL_X[c], LINE_Y[r] + dy);
      if (opts.nestedAcrossCells && r === 1 && c === 1) parts.push('/Span <</ActualText (x)>> BDC');
      parts.push(`(${text}) Tj`);
      if (opts.nestedAcrossCells && r === 2 && c === 0) parts.push('EMC');
    });
  });
  parts.push('ET');
  return parts.join('\n');
}

/** Vertical offset of the second table (`second`), well below the first. */
const SECOND_DY = -150;

/**
 * Builds the one-cell table page. Returns the doc, the Table and the single TD.
 * `second` adds an identical one-cell table lower on the same page (MCID 1);
 * `orphanMcid` adds a marked-content sequence with that MCID that the
 * ParentTree does not know about.
 */
async function build(opts: { boldHeader?: boolean; crossingRun?: boolean; nestedAcrossCells?: boolean; noRules?: boolean; second?: boolean; orphanMcid?: number } = {}): Promise<{ doc: PDFDocument; table: PDFDict; tableRef: PDFRef; td: PDFRef }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font(doc, 'Helvetica'), F2: font(doc, 'Helvetica-Bold') } }));
  const dys = opts.second ? [0, SECOND_DY] : [0];
  const rules = opts.noRules ? [] : dys.flatMap((dy) => RULES.map((y) => `40 ${y + dy} m 360 ${y + dy} l S`));
  const content = [
    '/Artifact BMC 0 G 0.5 w', ...rules, 'EMC',
    ...dys.flatMap((dy, i) => [`/Table <</MCID ${i}>> BDC`, tableText(opts, dy), 'EMC']),
    ...(opts.orphanMcid !== undefined ? [`/Span <</MCID ${opts.orphanMcid}>> BDC EMC`] : []),
  ].join('\n');
  writePageContent(doc, 1, content);

  const pg = page.ref;
  const oneCellTable = (mcid: number, dy: number): { table: PDFDict; tableRef: PDFRef; td: PDFRef } => {
    const td = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: pg, K: PDFNumber.of(mcid) }));
    const tr = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: pg, K: [td] }));
    const table = ctx.obj({
      Type: 'StructElem', S: PDFName.of('Table'), Pg: pg, K: [tr],
      A: ctx.obj({ O: PDFName.of('Layout'), BBox: [40, 258 + dy, 360, 334 + dy] }),
    }) as PDFDict;
    const tableRef = ctx.register(table);
    (ctx.lookup(tr) as PDFDict).set(PDFName.of('P'), tableRef);
    (ctx.lookup(td) as PDFDict).set(PDFName.of('P'), tr);
    return { table, tableRef, td };
  };
  const tables = dys.map((dy, i) => oneCellTable(i, dy));
  const { table, tableRef, td } = tables[0];
  const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: tables.map((t) => t.tableRef) }));
  for (const t of tables) t.table.set(PDFName.of('P'), docElem);
  const parentTree = ctx.obj({ Nums: [0, ctx.obj(tables.map((t) => t.td))] });
  const root = ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: docElem, ParentTree: parentTree, ParentTreeNextKey: 1 }));
  (ctx.lookup(docElem) as PDFDict).set(PDFName.of('P'), root);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }));
  return { doc, table, tableRef, td };
}

/** Audits the fixture the way the audit does, returning its TABLE-STRUCT-NO-HEADERS issue. */
async function noHeadersIssue(doc: PDFDocument, existing: AuditIssue[] = []): Promise<{ issue: AuditIssue; reloaded: PDFDocument }> {
  const bytes = Buffer.from(await doc.save());
  const parsed = await pdfParserService.parseBuffer(bytes, 'one-cell-table.pdf');
  const { issues } = await pdfTableStructValidator.validate(parsed, existing);
  const issue = issues.find((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE);
  expect(issue).toBeDefined();
  return { issue: issue as AuditIssue, reloaded: await PDFDocument.load(bytes) };
}

/** Each /MCID BDC's nesting depth among MCID-bearing sequences (0 = not inside another). */
function mcidDepths(content: string): Map<number, number> {
  const out = new Map<number, number>();
  const stack: boolean[] = [];
  for (const m of content.matchAll(/(<<[^>]*>>|\/\w+)\s*BDC|\bBMC\b|\bEMC\b/g)) {
    if (m[0].endsWith('EMC')) { stack.pop(); continue; }
    const id = /\/MCID\s+(\d+)/.exec(m[0]);
    if (id) out.set(Number(id[1]), stack.filter(Boolean).length);
    stack.push(!!id);
  }
  return out;
}

/** All TABLE-STRUCT-NO-HEADERS issues for the fixture, as the audit raises them. */
async function noHeadersIssues(doc: PDFDocument): Promise<{ issues: AuditIssue[]; reloaded: PDFDocument }> {
  const bytes = Buffer.from(await doc.save());
  const parsed = await pdfParserService.parseBuffer(bytes, 'one-cell-tables.pdf');
  const { issues } = await pdfTableStructValidator.validate(parsed, []);
  return { issues: issues.filter((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE), reloaded: await PDFDocument.load(bytes) };
}

/** The page's ParentTree array (MCID -> struct element), via the fixture's flat /Nums. */
function pageParentArray(doc: PDFDocument): PDFArray {
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
  const nums = (root.get(PDFName.of('ParentTree')) instanceof PDFRef
    ? doc.context.lookup(root.get(PDFName.of('ParentTree')) as PDFRef)
    : root.get(PDFName.of('ParentTree'))) as PDFDict;
  const arr = (nums.get(PDFName.of('Nums')) as PDFArray).get(1);
  return (arr instanceof PDFRef ? doc.context.lookup(arr) : arr) as PDFArray;
}

describe('table grid: MCID allocation', () => {
  it('declines the whole table, unchanged, when the page has an orphaned MCID (no safe next MCID)', async () => {
    const { doc } = await build({ orphanMcid: 5 });
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    const contentBefore = decodePageContent(reloaded, 1);
    const table = findStructTables(reloaded)[0];
    const kBefore = table.dict.get(PDFName.of('K'))?.toString();
    const arrBefore = pageParentArray(reloaded).asArray().map(String);

    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);

    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Orphaned marked content on page 1/);
    expect(decodePageContent(reloaded, 1)).toBe(contentBefore);
    expect(table.dict.get(PDFName.of('K'))?.toString()).toBe(kBefore);
    expect(pageParentArray(reloaded).asArray().map(String)).toEqual(arrBefore);
  });

  it('gives two tables on the same page distinct, consecutive new MCIDs, each in its own ParentTree slot', async () => {
    const { doc } = await build({ second: true });
    const { issues, reloaded } = await noHeadersIssues(doc);
    expect(issues).toHaveLength(2);
    for (const i of issues) expect(i.tableGridData?.mode).toBe('grid');

    const created: number[][] = [];
    for (const i of issues) {
      const before = pageParentArray(reloaded).size();
      const r = pdfStructureWriterService.applyTableGrid(reloaded, i);
      expect(r.success).toBe(true);
      const after = pageParentArray(reloaded).size();
      created.push([...Array(after - before).keys()].map((k) => before + k));
    }

    // Each table's 6 cells: its original MCID plus 5 new ones.
    expect(created.map((c) => c.length)).toEqual([5, 5]);
    expect(created.flat()).toEqual([...Array(10).keys()].map((k) => k + 2));
    const content = decodePageContent(reloaded, 1) as string;
    const inContent = [...content.matchAll(/\/MCID\s+(\d+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
    expect(inContent).toEqual([...Array(12).keys()]);
    const arr = pageParentArray(reloaded);
    for (const m of inContent) {
      const owner = reloaded.context.lookup(arr.get(m) as PDFRef) as PDFDict;
      expect(['/TH', '/TD']).toContain(owner.get(PDFName.of('S'))?.toString());
    }
    expect([...mcidDepths(content).values()].every((d) => d === 0)).toBe(true);
  });
});

describe('table grid from page geometry', () => {
  it('plans a ruled table with a bold header row at audit time', async () => {
    const { doc, tableRef } = await build();
    const { issue } = await noHeadersIssue(doc);
    expect(issue.element).toBe(tableStructElementId(tableRef));
    const plan = issue.tableGridData as TableGridPlan;
    expect(plan.mode).toBe('grid');
    expect(plan.rows).toHaveLength(3);
    expect(plan.columnStarts).toHaveLength(2);
    expect(plan.mcids).toEqual([0]);
  });

  it('rebuilds the table as TR/TH/TD by splitting its own marked content, without nesting', async () => {
    const { doc } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    const before = decodePageContent(reloaded, 1) ?? '';

    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);

    const [t] = findStructTables(reloaded);
    expect(t.rows.map((row) => row.map((c) => c.role))).toEqual([['TH', 'TH'], ['TD', 'TD'], ['TD', 'TD']]);
    expect(t.rows.map((row) => row.map((c) => c.text.trim()))).toEqual(ROWS);
    for (const th of t.rows[0]) expect(getTableAttribute(reloaded, th.dict, 'Scope')).toEqual(PDFName.of('Column'));

    // Same text operators, in the same order; only EMC/BDC pairs added; nothing nested.
    const after = decodePageContent(reloaded, 1) ?? '';
    const strip = (s: string): string => s.replace(/\/\w+\s*<<[^>]*>>\s*BDC|\bEMC\b/g, '').replace(/\s+/g, ' ');
    expect(strip(after)).toBe(strip(before));
    const depths = mcidDepths(after);
    expect([...depths.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...depths.values()].every((d) => d === 0)).toBe(true);

    // ParentTree: one slot per MCID, each pointing at the cell that owns it.
    const root = reloaded.context.lookup(reloaded.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const nums = (root.lookup(PDFName.of('ParentTree'), PDFDict)).lookup(PDFName.of('Nums'), PDFArray);
    const arr = nums.lookup(1, PDFArray);
    expect(arr.size()).toBe(6);
    for (let m = 0; m < 6; m++) {
      const cell = reloaded.context.lookup(arr.get(m)) as PDFDict;
      const k = cell.lookup(PDFName.of('K'), PDFArray).asArray().map((x) => (x as PDFNumber).asNumber());
      expect(k).toContain(m);
    }
  });

  it('round-trips: the re-audit no longer reports the table as headerless', async () => {
    const { doc } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(pdfStructureWriterService.applyTableGrid(reloaded, issue).success).toBe(true);
    const parsed = await pdfParserService.parseBuffer(Buffer.from(await reloaded.save()), 'rebuilt.pdf');
    const { issues } = await pdfTableStructValidator.validate(parsed);
    expect(issues.filter((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE)).toHaveLength(0);
  });

  it('declines a header row that is neither bold nor shaded', async () => {
    const { issue } = await noHeadersIssue((await build({ boldHeader: false })).doc);
    expect(issue.tableGridData).toEqual({ mode: 'decline', reason: 'header-not-bold-or-shaded' });
  });

  it('declines an unruled table', async () => {
    const { issue } = await noHeadersIssue((await build({ noRules: true })).doc);
    expect(issue.tableGridData).toEqual({ mode: 'decline', reason: 'unruled' });
  });

  it('declines, changing nothing, when one show operator spans two cells', async () => {
    const { doc } = await build({ crossingRun: true });
    const { issue, reloaded } = await noHeadersIssue(doc);
    // pdfjs reports the TJ as two runs, so the plan itself is a grid; the writer measures the operator.
    expect(issue.tableGridData?.mode).toBe('grid');
    const before = decodePageContent(reloaded, 1);
    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/crosses a column edge/);
    expect(decodePageContent(reloaded, 1)).toBe(before);
    expect(findStructTables(reloaded)[0].rows).toHaveLength(1);
  });

  it('declines when a nested marked-content sequence would have to be cut', async () => {
    const { doc } = await build({ nestedAcrossCells: true });
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/nested marked-content sequence spans two cells/);
  });

  it('declines a stale plan when the page content changed after the audit', async () => {
    const { doc } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    writePageContent(reloaded, 1, `${decodePageContent(reloaded, 1)}\n`.replace('(Two) Tj', '(Tow) Tj'));
    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/changed since the audit/);
  });
});

describe('ownership: layout-path header codes on a one-cell table', () => {
  const layoutIssue = (code: string): AuditIssue => ({ id: `l-${code}`, source: 'pdf-table', severity: 'serious', code, message: '', element: 'table_p1_0', pageNumber: 1 }) as AuditIssue;

  for (const code of ['MATTERHORN-15-002', 'TABLE-ACCESSIBILITY']) {
    it(`${code} (whose fix declines a one-cell table) does not suppress TABLE-STRUCT-NO-HEADERS or its grid plan`, async () => {
      const { issue } = await noHeadersIssue((await build()).doc, [layoutIssue(code)]);
      expect(issue.tableGridData?.mode).toBe('grid');
    });
  }

  it('other header-owning codes still own it', async () => {
    const bytes = Buffer.from(await (await build()).doc.save());
    const parsed = await pdfParserService.parseBuffer(bytes, 'one-cell-table.pdf');
    const { issues } = await pdfTableStructValidator.validate(parsed, [layoutIssue('MATTERHORN-15-001')]);
    expect(issues.filter((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE)).toHaveLength(0);
  });
});

describe('dispatch (analyzeTableStructIssue)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = aiAnalysisService as any;

  it('offers the grid fix for a planned one-cell table, auto-applied unless tables are guidance-only', async () => {
    const { doc } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_NO_HEADERS_CODE, issue, reloaded, 'summaries-to-pdf-headers-as-guidance');
    expect(s).toMatchObject({ suggestionType: 'table-struct-grid-fix', applyMode: 'apply-to-pdf', model: 'rule-based' });
    const g = await svc.analyzeTableStructIssue(TABLE_STRUCT_NO_HEADERS_CODE, issue, reloaded, 'guidance-only');
    expect(g.applyMode).toBe('guidance-only');
  });

  it('keeps manual guidance when the grid declined', async () => {
    const { issue, reloaded } = await noHeadersIssue((await build({ noRules: true })).doc);
    const s = await svc.analyzeTableStructIssue(TABLE_STRUCT_NO_HEADERS_CODE, issue, reloaded, 'apply-to-pdf');
    expect(s).toMatchObject({ suggestionType: 'table-struct-header-fix', applyMode: 'guidance-only' });
  });
});

describe('planTableGrid (pure)', () => {
  const item = (e: number, f: number, text: string, bold = false): PageGridGeometry['items'][number] =>
    ({ e, f, w: text.length * 5, b: 0, size: 10, rotated: false, bold, mcid: 0, chars: text.length });
  const rules = (ys: number[]): PageGridGeometry['segs'] => ys.map((y) => [40, y - 0.25, 360, y + 0.25]);
  const grid = (extra: PageGridGeometry['items'] = [], segs = rules(RULES)): PageGridGeometry => ({
    segs, fills: [],
    items: [
      ...ROWS.flatMap((row, r) => row.map((t, c) => item(COL_X[c], LINE_Y[r], t, r === 0))),
      ...extra,
    ],
  });

  it('declines text in the bbox that belongs to other marked content', () => {
    const g = grid([{ ...item(50, 280, 'x'), mcid: 9 }]);
    expect(planTableGrid(g, [40, 258, 360, 334], new Set([0]))).toEqual({ mode: 'decline', reason: 'foreign-text-in-bbox' });
  });

  it('declines a ruled row holding two entries (no rule between two body rows)', () => {
    const g = grid([], rules([330, 307, 263]));
    expect(planTableGrid(g, [40, 258, 360, 334], new Set([0]))).toEqual({ mode: 'decline', reason: 'several-entries-per-ruled-row' });
  });

  it('declines a ruled row whose columns start sub-rows with no rule between them', () => {
    // Three columns; column 0 holds one entry, columns 1 and 2 each start two more lines.
    const g: PageGridGeometry = {
      segs: rules([330, 307, 263]), fills: [],
      items: [
        item(50, 315, 'Name', true), item(150, 315, 'Kind', true), item(250, 315, 'Value', true),
        item(50, 293, 'Alpha'), item(150, 293, 'One'), item(250, 293, 'Two'),
        item(150, 281, 'Three'), item(250, 281, 'Four'),
        item(150, 269, 'Five'), item(250, 269, 'Six'),
      ],
    };
    expect(planTableGrid(g, [40, 258, 360, 334], new Set([0]))).toEqual({ mode: 'decline', reason: 'unruled-sub-rows' });
  });

  it('declines a header band holding a title above the header row with no rule between', () => {
    const g = grid([item(50, 315 + 25, 'Title', true)], rules([350, 307, 285, 263]));
    expect(planTableGrid(g, [40, 258, 360, 354], new Set([0]))).toEqual({ mode: 'decline', reason: 'header-band-gap' });
  });

  it('declines a partial-width rule in the body (row span)', () => {
    const g = grid([], [...rules(RULES), [200, 274.75, 360, 275.25]]);
    expect(planTableGrid(g, [40, 258, 360, 334], new Set([0]))).toEqual({ mode: 'decline', reason: 'row-span-rule' });
  });
});

describe('mergeCollinearRules (pure)', () => {
  it('joins pieces of one rule that touch, keeps separate lines and far-apart pieces apart, and leaves its input unchanged', () => {
    const input = [
      { y: 100.4, x0: 140, x1: 240 }, // same line as the next one (within 1 pt), touching
      { y: 100, x0: 40, x1: 138 },
      { y: 100, x0: 300, x1: 360 }, // same line, but 60 pt away: a separate rule
      { y: 102, x0: 40, x1: 360 }, // 2 pt lower: a separate line
    ];
    const copy = input.map((r) => ({ ...r }));
    expect(mergeCollinearRules(input)).toEqual([
      { y: 100, x0: 40, x1: 240 },
      { y: 100, x0: 300, x1: 360 },
      { y: 102, x0: 40, x1: 360 },
    ]);
    expect(input).toEqual(copy);
  });

  it('joins every rule a bridging piece touches, even when the bridge sorts last', () => {
    // The bridge sits 0.5 pt lower, so it sorts after both side pieces.
    expect(mergeCollinearRules([
      { y: 700.5, x0: 45, x1: 245 },
      { y: 700.5, x0: 355, x1: 555 },
      { y: 701, x0: 245, x1: 355 },
    ])).toEqual([{ y: 700.5, x0: 45, x1: 555 }]);
  });

  it('keeps joining while the grown rule reaches another piece', () => {
    expect(mergeCollinearRules([
      { y: 100, x0: 0, x1: 100 },
      { y: 100, x0: 200, x1: 300 },
      { y: 100, x0: 400, x1: 500 },
      { y: 100.5, x0: 100, x1: 200 },
      { y: 100.6, x0: 300, x1: 400 },
    ])).toEqual([{ y: 100, x0: 0, x1: 500 }]);
  });

  it('does not let a chain of offset pieces drift the y test', () => {
    // The bridge (y 1.8) touches only the rule at 0.9; the rule at 0 is 1.8 pt
    // from the bridge, so it stays separate even though the merged rule's y
    // becomes 0.9.
    expect(mergeCollinearRules([
      { y: 0, x0: 0, x1: 10 },
      { y: 0.9, x0: 100, x1: 110 },
      { y: 1.8, x0: 5, x1: 105 },
    ])).toEqual([{ y: 0, x0: 0, x1: 10 }, { y: 0.9, x0: 5, x1: 110 }]);
  });
});

describe('hasFullWidthRuleInBbox (pure)', () => {
  // bbox 520 wide (85% = 442) and 70 tall (band cap = max(6, 8% of 70) = 6).
  const bbox: Box = [40, 650, 560, 720];
  const geom = (segs: Box[], bands: Box[] = []): PageGridGeometry => ({ segs, fills: [], bands, items: [] });

  it('merges abutting thin pieces into one full-width rule', () => {
    expect(hasFullWidthRuleInBbox(geom([[45, 714, 205, 715], [205, 714, 365, 715], [365, 714, 555, 715]]), bbox)).toBe(true);
  });

  it('does not count a thin rule spanning under 85% of the bbox width', () => {
    expect(hasFullWidthRuleInBbox(geom([[45, 714, 445, 715]]), bbox)).toBe(false);
  });

  it('does not count a vertical divider', () => {
    expect(hasFullWidthRuleInBbox(geom([[300, 650, 301, 720]]), bbox)).toBe(false);
  });

  it('does not count a full-width rule outside the bbox', () => {
    expect(hasFullWidthRuleInBbox(geom([[45, 600, 555, 601]]), bbox)).toBe(false);
  });

  it('counts a full-width rule drawn as two pieces and a bridge that sorts last', () => {
    expect(hasFullWidthRuleInBbox(geom([[45, 700, 245, 701], [355, 700, 555, 701], [245, 700.5, 355, 701.5]]), bbox)).toBe(true);
  });

  it('measures only the part of a rule inside the bbox width', () => {
    expect(hasFullWidthRuleInBbox(geom([[0, 714, 1000, 715]]), bbox)).toBe(true); // wider than the table, covers it
    expect(hasFullWidthRuleInBbox(geom([[500, 714, 1000, 715]]), bbox)).toBe(false); // 500 long, only 60 inside
    expect(hasFullWidthRuleInBbox(geom([], [[-300, 707, 140, 712]]), bbox)).toBe(false); // band: 440 long, 100 inside
  });

  it('counts a rule whose midline is within 2 pt of the bbox edge, but not one just past it', () => {
    expect(hasFullWidthRuleInBbox(geom([[45, 721.4, 555, 722.4]]), bbox)).toBe(true); // mid 721.9, top edge + 1.9
    expect(hasFullWidthRuleInBbox(geom([[45, 722.1, 555, 723.1]]), bbox)).toBe(false); // mid 722.6, top edge + 2.6
    expect(hasFullWidthRuleInBbox(geom([[45, 648.3, 555, 648.9]]), bbox)).toBe(true); // mid 648.6, bottom edge - 1.4
    expect(hasFullWidthRuleInBbox(geom([[45, 647.0, 555, 647.5]]), bbox)).toBe(false); // mid 647.25, bottom edge - 2.75
  });

  it('counts a thick filled bar up to the band cap, but not a taller shaded band', () => {
    expect(hasFullWidthRuleInBbox(geom([], [[45, 707, 555, 712]]), bbox)).toBe(true); // 5 pt
    expect(hasFullWidthRuleInBbox(geom([], [[45, 706, 555, 712]]), bbox)).toBe(true); // 6 pt, at the cap
    expect(hasFullWidthRuleInBbox(geom([], [[45, 680, 555, 710]]), bbox)).toBe(false); // 30 pt band
  });

  it('scales the band cap with a taller bbox (8% of its height)', () => {
    const tall: Box = [40, 500, 560, 700]; // cap = 16 pt
    expect(hasFullWidthRuleInBbox(geom([], [[45, 600, 555, 612]]), tall)).toBe(true); // 12 pt
    expect(hasFullWidthRuleInBbox(geom([], [[45, 600, 555, 620]]), tall)).toBe(false); // 20 pt
  });

  it('works on geometry with no bands list at all', () => {
    expect(hasFullWidthRuleInBbox({ segs: [[45, 714, 555, 715]], fills: [], items: [] }, bbox)).toBe(true);
  });
});

describe('planGridSplit (pure)', () => {
  const metrics = (): FontMetrics => ({ kind: 'simple', firstChar: 32, widths: Array.from({ length: 95 }, () => WIDTH), missingWidth: 0 });
  const plan: TableGridPlan = { mode: 'grid', rot: 0, mcids: [0], rows: [[330, 307], [307, 285], [285, 263]], columnStarts: COL_X };

  it('declines when the table sequence holds non-text content', () => {
    const content = `/Table <</MCID 0>> BDC BT /F1 10 Tf 50 315 Td (Name) Tj ET 40 300 m 360 300 l S EMC`;
    expect(planGridSplit(content, plan, metrics)).toEqual({ ok: false, error: 'table content holds non-text content (m)' });
  });

  it('declines when a font has no widths', () => {
    const content = `/Table <</MCID 0>> BDC BT /F1 10 Tf 50 315 Td (Name) Tj ET EMC`;
    expect(planGridSplit(content, plan, () => null)).toEqual({ ok: false, error: 'no widths for font F1' });
  });

  it('cuts at each change of cell, before the next show operator', () => {
    const content = `/Table <</MCID 0>> BDC BT /F1 10 Tf 50 315 Td (Name) Tj 150 0 Td (Value) Tj ET EMC`;
    const r = planGridSplit(content, plan, metrics);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spans[0].firstCell).toEqual([0, 0]);
    expect(r.spans[0].cuts).toEqual([{ offset: content.indexOf('(Value)'), cell: [0, 1] }]);
  });
});
