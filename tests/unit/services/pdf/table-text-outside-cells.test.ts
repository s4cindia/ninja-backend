import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { findTableTextOutsideCells, pagesWithTableContent, type PageTextRun } from '../../../../src/services/pdf/table-text-outside-cells';
import { tableStructElementId } from '../../../../src/services/pdf/table-struct-check';

/**
 * Page 1: a 1x2 table (TD MCID 0 at x 50-100, TD MCID 1 at x 250-300, both
 * y 500-514), plus elements outside the table, each owning one MCID:
 * extra roles given per test. Runs are given directly (as pdfjs would read them).
 */
async function buildDoc(outsideRoles: string[], opts: { captionInsideTable?: boolean; layoutBBox?: number[] } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 600]);
  const reg = (o: Record<string, unknown>) => doc.context.register(doc.context.obj(o as never));
  const docElem = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('Document') });
  const table = reg({
    Type: PDFName.of('StructElem'), S: PDFName.of('Table'), P: docElem, Pg: page.ref,
    ...(opts.layoutBBox && { A: { O: PDFName.of('Layout'), BBox: opts.layoutBBox } }),
  });
  const tr = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), P: table });
  const td0 = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TD'), P: tr, Pg: page.ref, K: PDFNumber.of(0) });
  const td1 = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TD'), P: tr, Pg: page.ref, K: PDFNumber.of(1) });
  doc.context.lookup(tr, PDFDictType()).set(PDFName.of('K'), doc.context.obj([td0, td1]));
  doc.context.lookup(table, PDFDictType()).set(PDFName.of('K'), doc.context.obj([tr]));
  const slots: PDFRef[] = [td0, td1];
  const docKids: PDFRef[] = [table];
  const tableKids: PDFRef[] = [tr];
  outsideRoles.forEach((role, i) => {
    const parent = role === 'Caption' && opts.captionInsideTable ? table : docElem;
    const el = reg({ Type: PDFName.of('StructElem'), S: PDFName.of(role), P: parent, Pg: page.ref, K: PDFNumber.of(2 + i) });
    slots.push(el);
    (parent === table ? tableKids : docKids).push(el);
  });
  doc.context.lookup(table, PDFDictType()).set(PDFName.of('K'), doc.context.obj(tableKids));
  doc.context.lookup(docElem, PDFDictType()).set(PDFName.of('K'), doc.context.obj(docKids));
  const parentTree = reg({ Nums: [PDFNumber.of(0), doc.context.obj(slots)] });
  const root = reg({ Type: PDFName.of('StructTreeRoot'), K: docElem, ParentTree: parentTree, ParentTreeNextKey: PDFNumber.of(1) });
  doc.context.lookup(docElem, PDFDictType()).set(PDFName.of('P'), root);
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  return { doc, table };
}

// pdf-lib's typed lookup needs a class; every struct element here is a PDFDict.
function PDFDictType() { return PDFDict; }

const run = (text: string, x0: number, y0: number, w: number, mcid: number | null): PageTextRun => ({ text, x0, y0, x1: x0 + w, y1: y0 + 14, mcid });
const cellRuns = [run('Alpha', 50, 500, 50, 0), run('Beta', 250, 500, 50, 1)];

describe('table text outside cells (QC D-24)', () => {
  it('flags a stray unit run inside the table area owned by an element outside the table, with page and sample', async () => {
    const { doc, table } = await buildDoc(['P']);
    expect(pagesWithTableContent(doc)).toEqual([1]);
    const runs = new Map([[1, [...cellRuns, run('kg', 120, 500, 14, 2)]]]);
    expect(findTableTextOutsideCells(doc, runs)).toEqual([
      { tableRef: table, elementId: tableStructElementId(table), runs: [{ page: 1, sample: 'kg' }] },
    ]);
  });

  it('does not flag a caption next to the table, even inside its area', async () => {
    for (const captionInsideTable of [false, true]) {
      const { doc } = await buildDoc(['Caption'], { captionInsideTable });
      const runs = new Map([[1, [...cellRuns, run('Rates by year', 120, 500, 100, 2)]]]);
      expect(findTableTextOutsideCells(doc, runs)).toEqual([]);
    }
  });

  it('does not flag the table title, an Artifact, untagged text, text outside the area, or a running head', async () => {
    const { doc } = await buildDoc(['P', 'Artifact', 'P', 'P']);
    const runs = new Map([[1, [
      ...cellRuns,
      run('Table 3.1 Rates', 120, 500, 100, 2), // title owned by a P
      run('draft', 120, 500, 30, 3), // Artifact element
      run('loose', 130, 500, 30, null), // untagged
      run('Body text below', 50, 300, 120, 4), // outside the table's area
      run('Running head', 50, 590, 120, 5), // top band (and outside the area)
    ]]]);
    expect(findTableTextOutsideCells(doc, runs)).toEqual([]);
  });

  it('widens the area to the table\'s Layout /BBox: a stray run below the matched text is flagged only with it', async () => {
    const stray = run('kg', 50, 480, 14, 2); // below the matched text's box (y 500-514)
    const without = await buildDoc(['P']);
    expect(findTableTextOutsideCells(without.doc, new Map([[1, [...cellRuns, stray]]]))).toEqual([]);
    const withBox = await buildDoc(['P'], { layoutBBox: [50, 470, 300, 514] });
    expect(findTableTextOutsideCells(withBox.doc, new Map([[1, [...cellRuns, stray]]]))).toEqual([
      { tableRef: withBox.table, elementId: tableStructElementId(withBox.table), runs: [{ page: 1, sample: 'kg' }] },
    ]);
  });

  it('keeps the exclusions inside the Layout /BBox: a caption there is not flagged', async () => {
    const { doc } = await buildDoc(['Caption'], { layoutBBox: [50, 470, 300, 514] });
    expect(findTableTextOutsideCells(doc, new Map([[1, [...cellRuns, run('Rates by year', 60, 480, 100, 2)]]]))).toEqual([]);
  });

  it('walks a /ParentTree whose /Kids repeat and cycle without blowing up, and still flags', async () => {
    const { doc, table } = await buildDoc(['P']);
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
    const treeRef = root.get(PDFName.of('ParentTree')) as PDFRef;
    const leaf = doc.context.lookup(treeRef) as PDFDict;
    const leafRef = doc.context.register(doc.context.obj({ Nums: leaf.get(PDFName.of('Nums')), Limits: [0, 0] } as never));
    // A root whose /Kids name the leaf 40 times, plus the root itself (a cycle).
    const kidsRoot = doc.context.obj({} as never) as PDFDict;
    const kidsRootRef = doc.context.register(kidsRoot);
    kidsRoot.set(PDFName.of('Kids'), doc.context.obj([...Array.from({ length: 40 }, () => leafRef), kidsRootRef]));
    root.set(PDFName.of('ParentTree'), kidsRootRef);
    const t0 = Date.now();
    expect(findTableTextOutsideCells(doc, new Map([[1, [...cellRuns, run('kg', 120, 500, 14, 2)]]]))).toEqual([
      { tableRef: table, elementId: tableStructElementId(table), runs: [{ page: 1, sample: 'kg' }] },
    ]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('checks the page of a table with a Layout /BBox even when no slot on it belongs to the table', async () => {
    for (const layoutBBox of [undefined, [50, 470, 300, 514]]) {
      const { doc } = await buildDoc(['P'], { layoutBBox });
      // Every MCID on the page is owned by the outside P: the table owns no slot.
      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
      const nums = (doc.context.lookup(root.get(PDFName.of('ParentTree'))) as PDFDict).get(PDFName.of('Nums')) as PDFArray;
      const slots = nums.get(1) as PDFArray;
      const p = slots.get(2);
      slots.set(0, p);
      slots.set(1, p);
      expect(pagesWithTableContent(doc)).toEqual(layoutBBox ? [1] : []);
    }
  });

  it('does not flag anything for a document without tables', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([500, 600]);
    expect(pagesWithTableContent(doc)).toEqual([]);
    expect(findTableTextOutsideCells(doc, new Map([[1, [run('x', 10, 10, 5, 0)]]]))).toEqual([]);
  });
});
