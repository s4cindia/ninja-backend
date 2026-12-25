/**
 * Grid rebuild of a one-cell table whose single TD also holds /Link elements
 * (tables/table-grid-writer.ts). The planner counts a link's marked content as
 * the table's; the writer must move each link whole into the cell that holds
 * its text, keep its ParentTree slots and its annotation's StructParent, and
 * decline a link whose text would land in two cells. Synthetic pdf-lib
 * fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { findStructTables, TABLE_STRUCT_NO_HEADERS_CODE } from '../../../../src/services/pdf/table-struct-check';
import { pdfTableStructValidator } from '../../../../src/services/pdf/validators/pdf-table-struct.validator';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { applyTableGrid } from '../../../../src/services/pdf/tables/table-grid-writer';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const font = (doc: PDFDocument, base: string): PDFRef =>
  doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: base, Encoding: 'WinAnsiEncoding',
    FirstChar: 32, LastChar: 126, Widths: Array.from({ length: 95 }, () => 500),
  }));

const RULES = [330, 307, 285, 263];

/**
 * A ruled 3 x 2 table with a bold header, tagged as one TD holding three
 * sequences: MCID 0 (header row and "Alpha"), MCID 1 (owned by a child
 * element, by default a /Link on "One" with an OBJR to its annotation) and
 * MCID 2 (the last row). `across` puts "Alpha" inside the link's sequence
 * too, so the link's text sits in two columns. `childTag` swaps the /Link for
 * another element.
 */
async function build(opts: { across?: boolean; childTag?: string } = {}): Promise<{ doc: PDFDocument; link: PDFRef; annot: PDFRef }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font(doc, 'Helvetica'), F2: font(doc, 'Helvetica-Bold') } }));
  const tag = opts.childTag ?? 'Link';
  const header = 'BT /F2 10 Tf 50 315 Td (Name) Tj 150 0 Td (Value) Tj ET';
  const alpha = 'BT /F1 10 Tf 50 293 Td (Alpha) Tj ET';
  const one = 'BT /F1 10 Tf 200 293 Td (One) Tj ET';
  writePageContent(doc, 1, [
    '/Artifact BMC 0 G 0.5 w', ...RULES.map((y) => `40 ${y} m 360 ${y} l S`), 'EMC',
    '/TD <</MCID 0>> BDC', header, ...(opts.across ? [] : [alpha]), 'EMC',
    `/${tag} <</MCID 1>> BDC`, ...(opts.across ? [alpha] : []), one, 'EMC',
    '/TD <</MCID 2>> BDC BT /F1 10 Tf 50 271 Td (Beta) Tj 150 0 Td (Two) Tj ET EMC',
  ].join('\n'));

  const pg = page.ref;
  const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [198, 290, 218, 302], StructParent: 1 }));
  page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  const link = ctx.register(ctx.obj({
    Type: 'StructElem', S: PDFName.of(tag), Pg: pg,
    K: tag === 'Link' ? [PDFNumber.of(1), ctx.obj({ Type: 'OBJR', Obj: annot, Pg: pg })] : [PDFNumber.of(1)],
  }));
  const td = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TD'), Pg: pg, K: [PDFNumber.of(0), link, PDFNumber.of(2)] }));
  (ctx.lookup(link) as PDFDict).set(PDFName.of('P'), td);
  const tr = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('TR'), Pg: pg, K: [td] }));
  (ctx.lookup(td) as PDFDict).set(PDFName.of('P'), tr);
  const table = ctx.register(ctx.obj({
    Type: 'StructElem', S: PDFName.of('Table'), Pg: pg, K: [tr],
    A: ctx.obj({ O: PDFName.of('Layout'), BBox: [40, 258, 360, 334] }),
  }));
  (ctx.lookup(tr) as PDFDict).set(PDFName.of('P'), table);
  const docElem = ctx.register(ctx.obj({ Type: 'StructElem', S: PDFName.of('Document'), K: [table] }));
  (ctx.lookup(table) as PDFDict).set(PDFName.of('P'), docElem);
  const parentTree = ctx.obj({ Nums: [0, ctx.obj([td, link, td]), 1, link] });
  const root = ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: docElem, ParentTree: parentTree, ParentTreeNextKey: 2 }));
  (ctx.lookup(docElem) as PDFDict).set(PDFName.of('P'), root);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }));
  return { doc, link, annot };
}

/** Audits the fixture as the audit does; returns its TABLE-STRUCT-NO-HEADERS issue and the reloaded doc. */
async function noHeadersIssue(doc: PDFDocument): Promise<{ issue: AuditIssue; reloaded: PDFDocument }> {
  const bytes = Buffer.from(await doc.save());
  const parsed = await pdfParserService.parseBuffer(bytes, 'one-cell-table-with-link.pdf');
  const { issues } = await pdfTableStructValidator.validate(parsed, []);
  const issue = issues.find((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE);
  expect(issue).toBeDefined();
  return { issue: issue as AuditIssue, reloaded: await PDFDocument.load(bytes) };
}

function parentTreeNums(doc: PDFDocument): PDFArray {
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
  return root.lookup(PDFName.of('ParentTree'), PDFDict).lookup(PDFName.of('Nums'), PDFArray);
}
const pageArray = (doc: PDFDocument): PDFArray => parentTreeNums(doc).lookup(1, PDFArray);

/** The writer's own dependencies, as pdfStructureWriterService.applyTableGrid passes them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const w = pdfStructureWriterService as any;
const realDeps = {
  nextMcid: (d: PDFDocument, n: number) => w.allocateNextMcidForPage(d, n),
  extendParentTree: (d: PDFDocument, n: number, e: Array<{ mcid: number; structElementRef: PDFRef }>) => w.extendParentTree(d, n, e),
  pageParentArray: (d: PDFDocument, n: number) => w.resolveParentTreePageArray(d, n),
  snapshotParentTree: (d: PDFDocument) => w.snapshotParentTreeNumbers(d),
  isReachableFromRoot: (d: PDFDocument, r: PDFRef) => w.isReachableFromRoot(d, r),
};

describe('table grid rebuild: a /Link inside the one cell', () => {
  it('plans the grid over the link\'s marked content too', async () => {
    const { doc } = await build();
    const { issue } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    if (issue.tableGridData?.mode !== 'grid') return;
    expect(issue.tableGridData.mcids).toEqual([0, 1, 2]);
  });

  it('moves the link whole into the cell holding its text; its slots and annotation stay with it', async () => {
    const { doc, link, annot } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    const linkSeqBefore = /\/Link <<\/MCID 1>> BDC[\s\S]*?EMC/.exec(decodePageContent(reloaded, 1) ?? '')?.[0];

    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);

    const [t] = findStructTables(reloaded);
    expect(t.rows.map((row) => row.map((c) => c.role))).toEqual([['TH', 'TH'], ['TD', 'TD'], ['TD', 'TD']]);
    const target = t.rows[1][1];
    const linkDict = reloaded.context.lookup(link) as PDFDict;
    expect(linkDict.get(PDFName.of('P'))?.toString()).toBe(target.ref?.toString());
    expect(target.dict.lookup(PDFName.of('K'), PDFArray).asArray().map(String)).toContain(link.toString());
    // No other cell holds the link.
    for (const [ri, row] of t.rows.entries()) {
      for (const [ci, c] of row.entries()) {
        if (ri === 1 && ci === 1) continue;
        const k = c.dict.get(PDFName.of('K'));
        expect(String(k)).not.toContain(link.toString());
      }
    }

    // The link's MCID slot and its annotation's StructParent entry still point at the link.
    expect(pageArray(reloaded).get(1).toString()).toBe(link.toString());
    expect(parentTreeNums(reloaded).get(3).toString()).toBe(link.toString());
    expect((reloaded.context.lookup(annot) as PDFDict).get(PDFName.of('StructParent'))?.toString()).toBe('1');
    // The link's OBJR is untouched.
    expect(linkDict.lookup(PDFName.of('K'), PDFArray).size()).toBe(2);

    // The link's marked-content sequence is not cut.
    const after = decodePageContent(reloaded, 1) ?? '';
    expect(after).toContain(linkSeqBefore as string);
    // Every other MCID's slot points at the cell whose /K holds it.
    const arr = pageArray(reloaded);
    for (let m = 0; m < arr.size(); m++) {
      if (m === 1) continue;
      const cell = reloaded.context.lookup(arr.get(m) as PDFRef) as PDFDict;
      expect(['/TH', '/TD']).toContain(cell.get(PDFName.of('S'))?.toString());
      expect(cell.lookup(PDFName.of('K'), PDFArray).asArray().map(String)).toContain(String(m));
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

  it('declines, changing nothing, when the link\'s text would fall in two cells', async () => {
    const { doc, link } = await build({ across: true });
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    const content = decodePageContent(reloaded, 1);
    const arr = pageArray(reloaded).asArray().map(String);
    const linkP = (reloaded.context.lookup(link) as PDFDict).get(PDFName.of('P'))?.toString();

    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/link's text would be split between table cells/);
    expect(decodePageContent(reloaded, 1)).toBe(content);
    expect(pageArray(reloaded).asArray().map(String)).toEqual(arr);
    expect((reloaded.context.lookup(link) as PDFDict).get(PDFName.of('P'))?.toString()).toBe(linkP);
    expect(findStructTables(reloaded)[0].rows.map((row) => row.length)).toEqual([1]);
  });

  it('restores the link\'s parent when a later step fails', async () => {
    const { doc, link } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    const linkP = (reloaded.context.lookup(link) as PDFDict).get(PDFName.of('P'))?.toString();
    const content = decodePageContent(reloaded, 1);

    const r = applyTableGrid(reloaded, issue, { ...realDeps, isReachableFromRoot: () => false });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not reachable/);
    expect((reloaded.context.lookup(link) as PDFDict).get(PDFName.of('P'))?.toString()).toBe(linkP);
    expect(pageArray(reloaded).get(1).toString()).toBe(link.toString());
    expect(decodePageContent(reloaded, 1)).toBe(content);
  });

  it('guard: another child element in the cell (a Span) still declines the table', async () => {
    const { doc } = await build({ childTag: 'Span' });
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Table cell no longer holds the planned marked content');
  });
});

describe('table grid rebuild: a page it cannot read in full', () => {
  it('declines the table, changing nothing, when a /Contents segment cannot be decoded', async () => {
    const { doc } = await build();
    const { issue, reloaded } = await noHeadersIssue(doc);
    expect(issue.tableGridData?.mode).toBe('grid');
    // After the audit, the page gains a segment the decoder cannot read (an unsupported filter).
    const page = reloaded.getPage(0);
    const readable = page.node.get(PDFName.of('Contents')) as PDFRef;
    const unreadable = reloaded.context.register(reloaded.context.stream(Buffer.from('q Q\n', 'latin1'), { Filter: 'JBIG2Decode' }));
    const contents = reloaded.context.obj([readable, unreadable]);
    page.node.set(PDFName.of('Contents'), contents);
    const kBefore = findStructTables(reloaded)[0].dict.get(PDFName.of('K'))?.toString();
    const arrBefore = pageArray(reloaded).asArray().map(String);

    const r = pdfStructureWriterService.applyTableGrid(reloaded, issue);

    expect(r.success).toBe(false);
    expect(r.error).toBe('Page 1 has a content stream that could not be fully decoded');
    expect(page.node.get(PDFName.of('Contents'))).toBe(contents);
    expect((contents as PDFArray).asArray().map(String)).toEqual([readable.toString(), unreadable.toString()]);
    expect(findStructTables(reloaded)[0].dict.get(PDFName.of('K'))?.toString()).toBe(kBefore);
    expect(pageArray(reloaded).asArray().map(String)).toEqual(arrBefore);
  });
});
