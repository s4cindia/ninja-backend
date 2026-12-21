/**
 * buildTableFromLayout on a layout table whose entries wrap over several
 * printed lines (planLayoutTableRows): one row per entry, a header row, text
 * before the table kept outside it as paragraphs, and paragraphs instead of a
 * table when the rows do not line up. The page has the shape the tagger
 * leaves: one /P sequence holding the whole box, owned by a one-cell table.
 *
 * Synthetic fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, StandardFonts } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { countNestedMcidSequences } from '../../../../src/services/pdf/nested-marked-content';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { TableInfo, TableCell, TextItem } from '../../../../src/services/pdf/structure-analyzer.service';

interface Line { text: string; x: number; y: number; size?: number; column: number }

const L = 76, R = 310, IND = 3;

/** Title, header row, entry 1 (2 lines each side), entry 2 (1 line left, 2 right). */
const GLOSSARY: Line[] = [
  { text: 'Word list', x: 72, y: 700, size: 12, column: 0 },
  { text: 'Left', x: L, y: 680, column: 0 }, { text: 'Right', x: R, y: 680, column: 1 },
  { text: 'alpha one', x: L, y: 662, column: 0 }, { text: 'alfa uno', x: R, y: 662, column: 1 },
  { text: 'more alpha', x: L + IND, y: 650, column: 0 }, { text: 'mas alfa', x: R + IND, y: 650, column: 1 },
  { text: 'beta', x: L, y: 632, column: 0 }, { text: 'beta dos', x: R, y: 632, column: 1 },
  { text: 'more beta', x: L + IND, y: 620, column: 0 }, { text: 'mas beta', x: R + IND, y: 620, column: 1 },
  { text: 'gamma', x: L, y: 602, column: 0 }, { text: 'gama', x: R, y: 602, column: 1 },
  { text: 'gama dos', x: R + IND, y: 590, column: 1 },
];

/** The left column starts an entry where the right one continues: rows do not line up. */
const MISALIGNED: Line[] = [
  { text: 'Left', x: L, y: 680, column: 0 }, { text: 'Right', x: R, y: 680, column: 1 },
  { text: 'alpha', x: L, y: 662, column: 0 }, { text: 'alfa', x: R, y: 662, column: 1 },
  { text: 'more alpha', x: L + IND, y: 650, column: 0 }, { text: 'mas alfa', x: R + IND, y: 650, column: 1 },
  { text: 'beta', x: L, y: 632, column: 0 }, { text: 'alfa end', x: R + IND, y: 632, column: 1 },
  { text: 'more beta', x: L + IND, y: 620, column: 0 }, { text: 'beta', x: R, y: 620, column: 1 },
];

const sizeOf = (l: Line) => l.size ?? 10;

function itemOf(l: Line): TextItem {
  const size = sizeOf(l);
  return {
    text: l.text, pageNumber: 1,
    position: { x: l.x, y: 0, width: l.text.length * size * 0.5, height: size },
    font: { name: 'Helvetica', size, isBold: false, isItalic: false },
    transform: [size, 0, 0, size, l.x, l.y],
  };
}

/** The layout detector's table: one row per printed line (same baseline), items by column. */
function layoutTable(lines: Line[]): TableInfo {
  const ys = [...new Set(lines.map(l => l.y))].sort((a, b) => b - a);
  const cells: TableCell[] = [];
  ys.forEach((y, row) => {
    for (const column of [0, 1]) {
      const items = lines.filter(l => l.y === y && l.column === column).map(itemOf);
      if (items.length === 0) continue;
      cells.push({
        row, column, isHeader: false, rowSpan: 1, colSpan: 1, text: items.map(i => i.text).join(' '),
        anchor: { x: items[0].position.x, baselineY: items[0].transform[5] }, sourceItems: items,
      });
    }
  });
  return {
    id: 'table_p1_0', pageNumber: 1, rowCount: ys.length, columnCount: 2,
    position: { x: 0, y: 0, width: 500, height: 800 },
    hasHeaderRow: true, hasHeaderColumn: false, hasSummary: false, cells, issues: [], isAccessible: false,
    // As the audit sets them for a matched table: the only /Table on its page.
    structureMatched: true, structureElementIndex: 0, tablesOnRealPage: 1,
  };
}

const issue: AuditIssue = { id: 'issue-t', source: 'pdf-table', severity: 'critical', code: 'MATTERHORN-15-001', message: 'layout table', element: 'table_p1_0' };

/** Document > [P before, Table > TR > TD (owns MCID 0: one sequence around every line), P after]. */
async function buildDoc(lines: Line[]) {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const page = src.addPage([600, 800]);
  for (const l of lines) page.drawText(l.text, { x: l.x, y: l.y, size: sizeOf(l), font });
  const doc = await PDFDocument.load(await src.save());
  const reg = (o: Record<string, unknown>) => doc.context.register(doc.context.obj(o as never));
  const pageRef = doc.getPage(0).ref;
  let content = decodePageContent(doc, 1)!;
  const first = content.indexOf('BT');
  const last = content.lastIndexOf('ET') + 2;
  content = `${content.slice(0, first)}/P <</MCID 0>> BDC\n${content.slice(first, last)}\nEMC${content.slice(last)}`;
  writePageContent(doc, 1, content);

  const boxTd = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TD'), Pg: pageRef, K: PDFNumber.of(0) });
  const boxTr = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: [boxTd] });
  const box = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), Pg: pageRef, K: [boxTr] });
  const before = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: pageRef });
  const after = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: pageRef });
  (doc.context.lookup(boxTr) as PDFDict).set(PDFName.of('P'), box);
  (doc.context.lookup(boxTd) as PDFDict).set(PDFName.of('P'), boxTr);
  const documentRef = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [before, box, after] });
  for (const r of [before, box, after]) (doc.context.lookup(r) as PDFDict).set(PDFName.of('P'), documentRef);
  const root = reg({
    Type: PDFName.of('StructTreeRoot'), K: [documentRef],
    ParentTree: doc.context.obj({ Nums: [PDFNumber.of(0), doc.context.obj([boxTd])] }), ParentTreeNextKey: PDFNumber.of(1),
  });
  (doc.context.lookup(documentRef) as PDFDict).set(PDFName.of('P'), root);
  doc.getPage(0).node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  return { doc, documentRef, before, after };
}

const d = (doc: PDFDocument, ref: PDFRef) => doc.context.lookup(ref) as PDFDict;
const tag = (doc: PDFDocument, ref: PDFRef) => d(doc, ref).get(PDFName.of('S'))?.toString().slice(1);
const kids = (doc: PDFDocument, ref: PDFRef): PDFRef[] => {
  const k = d(doc, ref).get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray().filter((x): x is PDFRef => x instanceof PDFRef) : k instanceof PDFRef ? [k] : [];
};
/** MCIDs held by leaves under `ref`. */
const mcidsUnder = (doc: PDFDocument, ref: PDFRef): number[] => {
  const k = d(doc, ref).get(PDFName.of('K'));
  if (k instanceof PDFNumber) return [k.asNumber()];
  return kids(doc, ref).flatMap(c => mcidsUnder(doc, c));
};
/** The text each MCID's sequence shows, read from the content stream (Tj strings, hex-decoded). */
function textByMcid(doc: PDFDocument): Map<number, string> {
  const content = decodePageContent(doc, 1)!;
  const out = new Map<number, string>();
  const re = /<<\/MCID (\d+)>> BDC([\s\S]*?)EMC/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const shown = [...m[2].matchAll(/<([0-9A-Fa-f]*)> Tj/g)].map(h => Buffer.from(h[1], 'hex').toString('latin1'));
    out.set(Number(m[1]), shown.join(' '));
  }
  return out;
}
const textOf = (doc: PDFDocument, ref: PDFRef, texts: Map<number, string>) =>
  mcidsUnder(doc, ref).sort((a, b) => a - b).map(m => texts.get(m)).join(' ');

describe('buildTableFromLayout: entries that wrap over several printed lines', () => {
  it('builds one row per entry with a header row, the title before the table as a paragraph, no nesting', async () => {
    const { doc, documentRef, before, after } = await buildDoc(GLOSSARY);
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table: layoutTable(GLOSSARY) }]);
    expect(r.success).toBe(true);
    expect(r.before).toBe('Untagged layout table (8x2, 14 cells)');
    expect(r.after).toMatch(/^Built Table\/4 TR\/8 cells/);
    expect(r.after).toMatch(/wrapped lines grouped into one row per entry \(7 printed lines, 4 rows\); 1 paragraph\(s\) of text before the table kept outside it/);
    expect(r.manualReview).toBeUndefined();
    expect(countNestedMcidSequences(decodePageContent(doc, 1)!).nestedCount).toBe(0);

    // Reading order in the parent: P before, the title P, the table, P after.
    const order = kids(doc, documentRef);
    expect(order.map(k => tag(doc, k))).toEqual(['P', 'P', 'Table', 'P']);
    expect(order[0].objectNumber).toBe(before.objectNumber);
    expect(order[3].objectNumber).toBe(after.objectNumber);

    const texts = textByMcid(doc);
    expect(textOf(doc, order[1], texts)).toBe('Word list');
    const rows = kids(doc, order[2]);
    expect(rows.map(tr => kids(doc, tr).map(c => tag(doc, c)).join(','))).toEqual(['TH,TH', 'TD,TD', 'TD,TD', 'TD,TD']);
    expect(rows.map(tr => kids(doc, tr).map(c => textOf(doc, c, texts)))).toEqual([
      ['Left', 'Right'],
      ['alpha one more alpha', 'alfa uno mas alfa'],
      ['beta more beta', 'beta dos mas beta'],
      ['gamma', 'gama gama dos'],
    ]);
    for (const th of kids(doc, rows[0])) {
      const a = d(doc, th).get(PDFName.of('A')) as PDFArray;
      const attrs = a.asArray().map(x => (x instanceof PDFRef ? doc.context.lookup(x) : x) as PDFDict);
      expect(attrs.find(x => x.get(PDFName.of('O'))?.toString() === '/Table')?.get(PDFName.of('Scope'))?.toString()).toBe('/Column');
    }
    // Each MCID has one owner, and /ParentTree points at it.
    const all = [order[1], order[2]].flatMap(x => mcidsUnder(doc, x));
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort((a, b) => a - b)).toEqual([...texts.keys()].sort((a, b) => a - b));
  });

  it('keeps the title out of the table\'s Layout /BBox', async () => {
    const { doc, documentRef } = await buildDoc(GLOSSARY);
    pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table: layoutTable(GLOSSARY) }]);
    const table = kids(doc, documentRef).find(k => tag(doc, k) === 'Table')!;
    const a = d(doc, table).get(PDFName.of('A'));
    const bbox = ((a instanceof PDFRef ? doc.context.lookup(a) : a) as PDFDict).get(PDFName.of('BBox')) as PDFArray;
    const top = (bbox.get(3) as PDFNumber).asNumber();
    expect(top).toBeLessThan(700);
    expect(top).toBeGreaterThanOrEqual(680);
  });

  it('builds paragraphs, column by column, and no table when the rows do not line up', async () => {
    const { doc, documentRef } = await buildDoc(MISALIGNED);
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table: layoutTable(MISALIGNED) }]);
    expect(r.success).toBe(true);
    expect(r.after).toMatch(/^Not built as a table: the rows do not line up .*; built 6 paragraph\(s\), column by column/);
    expect(countNestedMcidSequences(decodePageContent(doc, 1)!).nestedCount).toBe(0);
    const order = kids(doc, documentRef);
    expect(order.map(k => tag(doc, k))).toEqual(['P', 'P', 'P', 'P', 'P', 'P', 'P', 'P']);
    const texts = textByMcid(doc);
    expect(order.slice(1, 7).map(p => textOf(doc, p, texts))).toEqual([
      'Left', 'alpha more alpha', 'beta more beta',
      'Right', 'alfa mas alfa alfa end', 'beta',
    ]);
  });

  it('builds the table as detected, not paragraphs, when another table follows it on the page', async () => {
    // Removing this /Table would pair the next /Table on the page with this layout table on re-audit.
    const { doc, documentRef } = await buildDoc(MISALIGNED);
    const table = { ...layoutTable(MISALIGNED), tablesOnRealPage: 2 };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table }]);
    expect(r.success).toBe(true);
    expect(r.after).toMatch(/^Built Table\//);
    expect(r.after).toContain('another table follows on this page, so it is built as detected');
    expect(kids(doc, documentRef).map(k => tag(doc, k))).toEqual(['P', 'Table', 'P']);
    expect(countNestedMcidSequences(decodePageContent(doc, 1)!).nestedCount).toBe(0);
  });

  it('builds the table as detected, not paragraphs, for a table matched from another page', async () => {
    const { doc, documentRef } = await buildDoc(MISALIGNED);
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table: { ...layoutTable(MISALIGNED), pageReassigned: true } }]);
    expect(r.success).toBe(true);
    expect(kids(doc, documentRef).map(k => tag(doc, k))).toEqual(['P', 'Table', 'P']);
  });

  it('builds an ordinary table exactly as before (no regrouping, no paragraphs)', async () => {
    const lines: Line[] = [
      { text: 'Name', x: L, y: 680, column: 0 }, { text: 'Age', x: R, y: 680, column: 1 },
      { text: 'Ann', x: L, y: 662, column: 0 }, { text: '31', x: R, y: 662, column: 1 },
    ];
    const { doc, documentRef } = await buildDoc(lines);
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue, table: layoutTable(lines) }]);
    expect(r.success).toBe(true);
    expect(r.before).toBe('Untagged layout table (2x2, 4 cells)');
    expect(r.after).toMatch(/^Built Table\/2 TR\/4 cells, 4 tagged MCID span\(s\) \(4 reusing the cell's existing marked content, split into one sequence per cell with 3 new MCID\(s\)\)$/);
    expect(kids(doc, documentRef).map(k => tag(doc, k))).toEqual(['P', 'Table', 'P']);
  });
});
