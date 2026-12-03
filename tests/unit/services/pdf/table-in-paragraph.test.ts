/**
 * QC F-15: a /Table nested inside a /P is lifted out -- the paragraph
 * wrapper is removed and the table takes its place under its section.
 * Synthetic struct trees built with pdf-lib.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFString } from 'pdf-lib';
import type { PDFPage } from 'pdf-lib';
import { findTablesInParagraphs } from '../../../../src/services/pdf/table-in-paragraph';
import { findStructureParentMismatches } from '../../../../src/services/pdf/structure-parent-mismatch';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

interface Tree { doc: PDFDocument; page: PDFPage; sect: PDFDict; sectRef: PDFRef; paragraph: PDFRef; table: PDFRef; before: PDFRef; after: PDFRef }

function el(doc: PDFDocument, s: string, parent: PDFRef, extra: Record<string, unknown> = {}): { ref: PDFRef; dict: PDFDict } {
  const dict = doc.context.obj({ Type: 'StructElem', S: s, P: parent, ...extra }) as PDFDict;
  return { ref: doc.context.register(dict), dict };
}

function setKids(dict: PDFDict, kids: unknown[]): void {
  dict.set(PDFName.of('K'), dict.context.obj(kids as never));
}

/**
 * Root > Sect > [P "before", P wrapper > Table > TR > TD, P "after"].
 * `paragraphText` adds an MCID of the wrapper's own beside the table;
 * `sectRole` changes the parent's type; `classMap` is set on the root;
 * `tableHasPg: false` leaves the table to inherit its page from the wrapper.
 */
async function build(opts: { paragraphText?: boolean; wrapperExtra?: Record<string, unknown>; sectRole?: string; roleMapped?: boolean; classMap?: Record<string, unknown>; tableHasPg?: boolean } = {}): Promise<Tree> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const rootDict = doc.context.obj({ Type: 'StructTreeRoot' }) as PDFDict;
  const rootRef = doc.context.register(rootDict);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  if (opts.roleMapped) rootDict.set(PDFName.of('RoleMap'), doc.context.obj({ Para: 'P', Tbl: 'Table' }));
  if (opts.classMap) rootDict.set(PDFName.of('ClassMap'), doc.context.obj(opts.classMap as never));

  const sect = el(doc, opts.sectRole ?? 'Sect', rootRef);
  setKids(rootDict, [sect.ref]);
  const before = el(doc, 'P', sect.ref, { Pg: page.ref, K: 0 });
  const wrapper = el(doc, opts.roleMapped ? 'Para' : 'P', sect.ref, { Pg: page.ref, ...opts.wrapperExtra });
  const after = el(doc, 'P', sect.ref, { Pg: page.ref, K: 3 });
  setKids(sect.dict, [before.ref, wrapper.ref, after.ref]);

  const table = el(doc, opts.roleMapped ? 'Tbl' : 'Table', wrapper.ref, opts.tableHasPg === false ? {} : { Pg: page.ref });
  const tr = el(doc, 'TR', table.ref);
  const td = el(doc, 'TD', tr.ref, { Pg: page.ref, K: 2 });
  setKids(table.dict, [tr.ref]);
  setKids(tr.dict, [td.ref]);
  setKids(wrapper.dict, opts.paragraphText ? [1, table.ref] : [table.ref]);

  return { doc, page, sect: sect.dict, sectRef: sect.ref, paragraph: wrapper.ref, table: table.ref, before: before.ref, after: after.ref };
}

const issueFor = (ref: PDFRef): AuditIssue => ({
  id: 'table-in-paragraph-1', source: 'pdf-table-in-paragraph', severity: 'moderate', code: 'TABLE-IN-PARAGRAPH',
  message: 'm', location: 'Page 1', element: `table-in-paragraph_r${ref.objectNumber}`,
} as AuditIssue);

const kidObjectNumbers = (dict: PDFDict) => (dict.get(PDFName.of('K')) as PDFArray).asArray().map((r) => (r as PDFRef).objectNumber);

describe('findTablesInParagraphs', () => {
  it('finds a table whose paragraph wrapper holds nothing else, as auto-fixable', async () => {
    const t = await build();
    const found = findTablesInParagraphs(t.doc);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ parentType: 'Sect', autoFixable: true, page: 1 });
    expect(found[0].paragraphRef.objectNumber).toBe(t.paragraph.objectNumber);
  });

  it('follows the RoleMap for the paragraph and table types', async () => {
    const t = await build({ roleMapped: true });
    expect(findTablesInParagraphs(t.doc)).toMatchObject([{ autoFixable: true }]);
  });

  it('flags, but does not auto-fix, a paragraph with text of its own beside the table', async () => {
    const t = await build({ paragraphText: true });
    expect(findTablesInParagraphs(t.doc)).toMatchObject([{ autoFixable: false }]);
  });

  it('does not auto-fix a wrapper that carries its own language or alternate text', async () => {
    expect(findTablesInParagraphs((await build({ wrapperExtra: { Lang: PDFString.of('fr') } })).doc)).toMatchObject([{ autoFixable: false }]);
    expect(findTablesInParagraphs((await build({ wrapperExtra: { Alt: PDFString.of('a table') } })).doc)).toMatchObject([{ autoFixable: false }]);
  });

  it('does not auto-fix when the parent cannot hold a table directly', async () => {
    expect(findTablesInParagraphs((await build({ sectRole: 'LBody' })).doc)).toMatchObject([{ autoFixable: false }]);
    expect(findTablesInParagraphs((await build({ sectRole: 'LI' })).doc)).toMatchObject([{ autoFixable: false }]);
  });

  it('does not auto-fix a wrapper with a title of its own', async () => {
    expect(findTablesInParagraphs((await build({ wrapperExtra: { T: PDFString.of('t') } })).doc)).toMatchObject([{ autoFixable: false }]);
  });

  it('still auto-fixes a wrapper whose class and attributes are layout-only', async () => {
    const t = await build({
      classMap: { Body: { O: 'Layout', LineHeight: 'Normal', TextAlign: 'Justify' } },
      wrapperExtra: { C: 'Body', A: { O: 'Layout', LineHeight: 'Normal' } },
    });
    expect(findTablesInParagraphs(t.doc)).toMatchObject([{ autoFixable: true }]);
  });

  it('does not auto-fix a wrapper whose attributes or class are not layout-only, or whose class is missing', async () => {
    expect(findTablesInParagraphs((await build({ wrapperExtra: { A: { O: 'List', ListNumbering: 'Decimal' } } })).doc)).toMatchObject([{ autoFixable: false }]);
    expect(findTablesInParagraphs((await build({ classMap: { Odd: { O: 'Table', Summary: 's' } }, wrapperExtra: { C: 'Odd' } })).doc)).toMatchObject([{ autoFixable: false }]);
    expect(findTablesInParagraphs((await build({ wrapperExtra: { C: 'Unknown' } })).doc)).toMatchObject([{ autoFixable: false }]);
  });
});

describe('fixTableInParagraph', () => {
  it('removes the wrapper and puts the table in its place, with its /P updated', async () => {
    const t = await build();

    const r = pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph));

    expect(r.success).toBe(true);
    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.table.objectNumber, t.after.objectNumber]);
    const table = t.doc.context.lookup(t.table, PDFDict);
    expect((table.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(t.sectRef.objectNumber);
    expect(findTablesInParagraphs(t.doc)).toEqual([]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
  });

  it('gives the table the page it inherited from the wrapper', async () => {
    const t = await build({ tableHasPg: false });

    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph)).success).toBe(true);

    const table = t.doc.context.lookup(t.table, PDFDict);
    expect((table.get(PDFName.of('Pg')) as PDFRef).objectNumber).toBe(t.page.ref.objectNumber);
  });

  it('puts several tables in the wrapper\'s place, in order', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const second = el(t.doc, 'Table', t.paragraph);
    setKids(wrapper, [t.table, second.ref]);

    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph)).success).toBe(true);

    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.table.objectNumber, second.ref.objectNumber, t.after.objectNumber]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
  });

  it('handles a wrapper that is its parent\'s only child', async () => {
    const t = await build();
    t.sect.set(PDFName.of('K'), t.paragraph);

    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph)).success).toBe(true);

    expect((t.sect.get(PDFName.of('K')) as PDFRef).objectNumber).toBe(t.table.objectNumber);
  });

  it('updates an indirect /K array in place', async () => {
    const t = await build();
    const arrayRef = t.doc.context.register(t.sect.get(PDFName.of('K')) as PDFArray);
    t.sect.set(PDFName.of('K'), arrayRef);

    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph)).success).toBe(true);

    expect(t.sect.get(PDFName.of('K'))).toBe(arrayRef);
    const arr = t.doc.context.lookup(arrayRef, PDFArray);
    expect(arr.asArray().map((r) => (r as PDFRef).objectNumber)).toEqual([t.before.objectNumber, t.table.objectNumber, t.after.objectNumber]);
  });

  it('declines a shape that is not auto-fixable, leaving the tree unchanged', async () => {
    const t = await build({ paragraphText: true });
    const before = kidObjectNumbers(t.sect);

    const r = pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph));

    expect(r.success).toBe(false);
    expect(r.error).toContain('Not auto-fixable');
    expect(kidObjectNumbers(t.sect)).toEqual(before);
  });

  it('applies a whole round from one precomputed batch', async () => {
    const t = await build();
    const wrapper2 = el(t.doc, 'P', t.sectRef);
    const table2 = el(t.doc, 'Table', wrapper2.ref);
    setKids(wrapper2.dict, [table2.ref]);
    setKids(t.sect, [t.before, t.paragraph, t.after, wrapper2.ref]);
    const batch = findTablesInParagraphs(t.doc);
    expect(batch).toHaveLength(2);

    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph), batch).success).toBe(true);
    expect(pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(wrapper2.ref), batch).success).toBe(true);

    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.table.objectNumber, t.after.objectNumber, table2.ref.objectNumber]);
    expect(findTablesInParagraphs(t.doc)).toEqual([]);
  });

  it('reports a batch target changed earlier in the round as stale', async () => {
    const t = await build();
    const batch = findTablesInParagraphs(t.doc);
    pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph));

    const r = pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph), batch);

    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Stale batch result:/);
  });

  it('declines a second apply once the table has been lifted', async () => {
    const t = await build();
    pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph));
    const again = pdfStructureWriterService.fixTableInParagraph(t.doc, issueFor(t.paragraph));
    expect(again.success).toBe(false);
    expect(again.error).toContain('may already be fixed');
  });
});
