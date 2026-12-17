/**
 * QC D-24: never nest one MCID marked-content sequence inside another.
 *
 * - buildTableFromLayout (MATTERHORN-15-001) reuses a cell's enclosing MCID
 *   when its sequence holds just that cell, re-pointing /ParentTree and
 *   removing the MCID from the old owner (an emptied owner is removed only
 *   when nothing else references it), and declines the table otherwise.
 * - insertMarkedContentSpans refuses any range inside (or around) an MCID
 *   sequence, for both callers' range shapes (a text run, an image Do).
 * - buildFigureFromImage skips an image inside an owned named-property MCID, declines an orphaned one.
 * - MARKED-CONTENT-NESTED-MCID counts nested MCID sequences per page.
 *
 * Synthetic fixtures only.
 */
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { findTableTextOutsideCells } from '../../../../src/services/pdf/table-text-outside-cells';
import { readPageTextRuns } from '../../../../src/services/pdf/validators/pdf-table-text-outside-cells.validator';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, PDFNull, PDFString, StandardFonts } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent, findMcidContentSpan } from '../../../../src/services/pdf/pdf-content-stream-io';
import { insertMarkedContentSpans } from '../../../../src/services/pdf/table-content-tagger';
import { countNestedMcidSequences } from '../../../../src/services/pdf/nested-marked-content';
import { isNestedMcidDecline } from '../../../../src/services/pdf/table-nested-mcid-decline';
import { PdfReferenceIndex } from '../../../../src/services/pdf/pdf-reference-index';
import { pdfNestedMarkedContentValidator } from '../../../../src/services/pdf/validators/pdf-nested-marked-content.validator';
import { pdfTableTextOutsideCellsValidator } from '../../../../src/services/pdf/validators/pdf-table-text-outside-cells.validator';
import { planSequenceSplit } from '../../../../src/services/pdf/tables/table-grid-split';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { pdfParserService, type ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { TableInfo, TableCell, TextItem } from '../../../../src/services/pdf/structure-analyzer.service';

const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

// ---------------------------------------------------------------- helpers

/** Every StructElem's /K, the ParentTree's arrays and ParentTreeNextKey, serialized: to prove an undo restores them exactly. */
function structSnapshot(doc: PDFDocument): string {
  const out: string[] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(PDFName.of('S'))) out.push(`${ref.toString()} K=${String(obj.get(PDFName.of('K')))}`);
  }
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
  const tree = doc.context.lookup(root.get(PDFName.of('ParentTree'))) as PDFDict;
  const nums = (doc.context.lookup(tree.get(PDFName.of('Nums'))) as PDFArray).asArray();
  out.push(`Nums=${nums.map(n => String(doc.context.lookup(n) ?? n)).join(' | ')}`);
  out.push(`NextKey=${String(root.get(PDFName.of('ParentTreeNextKey')))}`);
  return out.sort().join('\n');
}

function item(x: number, baselineY: number, text: string, pageNumber = 1): TextItem {
  return {
    text, pageNumber,
    position: { x, y: 0, width: text.length * 7, height: 14 },
    font: { name: 'F1', size: 14, isBold: false, isItalic: false },
    transform: [1, 0, 0, 1, x, baselineY],
  };
}

function cellOf(row: number, column: number, items: TextItem[]): TableCell {
  return { row, column, isHeader: false, rowSpan: 1, colSpan: 1, text: items.map(i => i.text).join(' '), sourceItems: items };
}

function issueFor(elementId: string): AuditIssue {
  return { id: `issue-${elementId}`, source: 'pdf-table', severity: 'critical', code: 'MATTERHORN-15-001', message: 'layout table', element: elementId };
}

const lookup = (doc: PDFDocument, ref: PDFRef) => doc.context.lookup(ref) as PDFDict;
const tagOf = (d: PDFDict | undefined) => d?.get(PDFName.of('S'))?.toString().replace(/^\//, '');
const kidsOf = (doc: PDFDocument, ref: PDFRef): PDFRef[] => {
  const k = lookup(doc, ref).get(PDFName.of('K'));
  return k instanceof PDFArray ? (k.asArray().filter(x => x instanceof PDFRef) as PDFRef[]) : [];
};

interface Line { text: string; x: number; y: number }

/**
 * `pages` pages (default 1), each drawing `lines` (one BT..ET block each),
 * with groups of lines wrapped in `/P <</MCID n>> BDC ... EMC` (group i gets
 * MCID i), and a struct tree: Document > per page [P before, Table(box) >
 * TR > TD, P after (+ an optional outside owner P)]. `owner` says which
 * element owns a page's MCIDs: the box's TD (the real one-cell-table shape)
 * or a /P outside the box. Each page's /ParentTree array maps every MCID to
 * its owner. The returned refs are page 1's.
 */
async function buildEnclosedDoc(opts: {
  lines: Line[];
  groups: number[][];
  owner: 'box-td' | 'outside-p' | 'box';
  nestInner?: boolean;
  referenceOwnerElsewhere?: boolean;
  pages?: number;
}) {
  const pageCount = opts.pages ?? 1;
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < pageCount; p++) {
    const page = src.addPage([500, 600]);
    for (const l of opts.lines) page.drawText(l.text, { x: l.x, y: l.y, size: 14, font });
  }
  const doc = await PDFDocument.load(await src.save());
  const reg = (o: Record<string, unknown>) => doc.context.register(doc.context.obj(o as never));
  const mcidK = (list: number[]) => (list.length === 1 ? PDFNumber.of(list[0]) : doc.context.obj(list.map(n => PDFNumber.of(n))));
  const mcids = opts.groups.map((_, i) => i).concat(opts.nestInner ? [opts.groups.length] : []);
  const docKids: PDFRef[] = [];
  const nums: Array<PDFNumber | PDFArray> = [];
  const perPage: Array<{ box: PDFRef; boxTd: PDFRef; outsideP: PDFRef; owner: PDFRef }> = [];

  for (let p = 0; p < pageCount; p++) {
    const pageRef = doc.getPage(p).ref;
    // Wrap the BT..ET blocks of each group, right to left so offsets hold.
    let content = decodePageContent(doc, p + 1)!;
    const blocks: Array<{ start: number; end: number }> = [];
    const re = /BT[\s\S]*?ET/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) blocks.push({ start: m.index, end: m.index + m[0].length });
    expect(blocks).toHaveLength(opts.lines.length);
    const wraps = opts.groups.map((g, mcid) => ({ start: blocks[Math.min(...g)].start, end: blocks[Math.max(...g)].end, mcid }));
    for (const w of [...wraps].sort((x, y) => y.start - x.start)) {
      const body = content.slice(w.start, w.end);
      const inner = opts.nestInner && w.mcid === 0 ? `/Span <</MCID ${opts.groups.length}>> BDC\n${body}\nEMC` : body;
      content = `${content.slice(0, w.start)}/P <</MCID ${w.mcid}>> BDC\n${inner}\nEMC${content.slice(w.end)}`;
    }
    writePageContent(doc, p + 1, content);

    const boxTd = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TD'), Pg: pageRef });
    const boxTr = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: [boxTd] });
    const box = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), Pg: pageRef, K: [boxTr] });
    const before = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: pageRef });
    const after = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: pageRef });
    const outsideP = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: pageRef });
    const owner = opts.owner === 'box-td' ? boxTd : opts.owner === 'box' ? box : outsideP;
    lookup(doc, owner).set(PDFName.of('K'), mcidK(mcids));
    lookup(doc, boxTr).set(PDFName.of('P'), box);
    lookup(doc, boxTd).set(PDFName.of('P'), boxTr);
    docKids.push(...(opts.owner === 'outside-p' ? [before, box, outsideP, after] : [before, box, after]));
    nums.push(PDFNumber.of(p), doc.context.obj(mcids.map(() => owner)));
    doc.getPage(p).node.set(PDFName.of('StructParents'), PDFNumber.of(p));
    perPage.push({ box, boxTd, outsideP, owner });
  }

  const documentRef = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: docKids });
  for (const r of docKids) lookup(doc, r).set(PDFName.of('P'), documentRef);
  const rootDict: Record<string, unknown> = {
    Type: PDFName.of('StructTreeRoot'), K: [documentRef],
    ParentTree: doc.context.obj({ Nums: nums }), ParentTreeNextKey: PDFNumber.of(pageCount),
  };
  const { box, boxTd, outsideP, owner } = perPage[0];
  if (opts.referenceOwnerElsewhere) {
    lookup(doc, owner).set(PDFName.of('ID'), PDFString.of('owner-1'));
    rootDict.IDTree = doc.context.obj({ Names: [PDFString.of('owner-1'), owner] });
  }
  const root = reg(rootDict);
  lookup(doc, documentRef).set(PDFName.of('P'), root);
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  return { doc, documentRef, box, boxTd, outsideP, owner, perPage };
}

/** MCID -> struct elements reachable from the root whose /K holds it (bare number or MCR). */
function mcidOwners(doc: PDFDocument): Map<number, PDFRef[]> {
  const out = new Map<number, PDFRef[]>();
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
  const seen = new Set<number>();
  const walk = (ref: PDFRef) => {
    if (seen.has(ref.objectNumber)) return;
    seen.add(ref.objectNumber);
    const d = doc.context.lookup(ref);
    if (!(d instanceof PDFDict)) return;
    const k = d.get(PDFName.of('K'));
    const entries = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
    for (const e of entries) {
      if (e instanceof PDFNumber) out.set(e.asNumber(), [...(out.get(e.asNumber()) ?? []), ref]);
      else if (e instanceof PDFRef) {
        const r = doc.context.lookup(e);
        const mc = r instanceof PDFDict && !r.get(PDFName.of('S')) ? r.get(PDFName.of('MCID')) : undefined;
        if (mc instanceof PDFNumber) out.set(mc.asNumber(), [...(out.get(mc.asNumber()) ?? []), ref]);
        else walk(e);
      }
    }
  };
  const rk = root.get(PDFName.of('K'));
  for (const e of rk instanceof PDFArray ? rk.asArray() : [rk]) if (e instanceof PDFRef) walk(e);
  return out;
}

function parentTreeSlot(doc: PDFDocument, mcid: number, pageIndex = 0): PDFRef | undefined {
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
  const pt = root.get(PDFName.of('ParentTree')) as PDFDict;
  const nums = (pt.get(PDFName.of('Nums')) as PDFArray).asArray();
  const raw = nums[2 * pageIndex + 1];
  const arr = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  const v = (arr as PDFArray).get(mcid);
  return v instanceof PDFRef ? v : undefined;
}

const nested = (doc: PDFDocument, page = 1) => countNestedMcidSequences(decodePageContent(doc, page)!).nestedCount;

const twoCells: Line[] = [{ text: 'Alpha', x: 50, y: 500 }, { text: 'Beta', x: 250, y: 500 }];
const twoCellTable = (page = 1): TableInfo => ({
  id: `table_p${page}_0`, pageNumber: page, rowCount: 1, columnCount: 2,
  cells: [cellOf(0, 0, [item(50, 500, 'Alpha', page)]), cellOf(0, 1, [item(250, 500, 'Beta', page)])],
  position: { x: 0, y: 0, width: 400, height: 100 },
  hasHeaderRow: false, hasHeaderColumn: false, hasSummary: false, issues: [], isAccessible: false,
});
const build = (doc: PDFDocument) =>
  pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table: twoCellTable() }]);

// ---------------------------------------------------------------- buildTableFromLayout

describe('buildTableFromLayout: cell text already inside tagged marked content (D-24)', () => {
  it('reuses each cell\'s enclosing MCID: no new marked content, no nesting, exactly one owner per MCID', async () => {
    const { doc, boxTd } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'box-td' });
    const before = decodePageContent(doc, 1);
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(r.after).toMatch(/2 reusing/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(nested(doc)).toBe(0);
    const owners = mcidOwners(doc);
    for (const m of [0, 1]) {
      expect(owners.get(m)).toHaveLength(1);
      const leaf = owners.get(m)![0];
      expect(tagOf(lookup(doc, leaf))).toBe('Span');
      expect(tagOf(lookup(doc, lookup(doc, leaf).get(PDFName.of('P')) as PDFRef))).toBe('TD');
      expect(parentTreeSlot(doc, m)?.objectNumber).toBe(leaf.objectNumber);
    }
    // The old one-cell TD no longer owns anything and is not rehomed as a /P.
    expect(lookup(doc, boxTd).get(PDFName.of('K'))).toBeUndefined();
    expect(lookup(doc, boxTd).get(PDFName.of('S'))).toBeUndefined();
  });

  it('removes an emptied owner outside the table when nothing else references it', async () => {
    // Only the first cell's text is tagged (by a /P outside the box); the second is untagged.
    const { doc, documentRef, outsideP } = await buildEnclosedDoc({ lines: twoCells, groups: [[0]], owner: 'outside-p' });
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(nested(doc)).toBe(0);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).not.toContain(outsideP.objectNumber);
    expect(lookup(doc, outsideP).get(PDFName.of('S'))).toBeUndefined();
    const owners = mcidOwners(doc);
    expect(owners.get(0)).toHaveLength(1);
    expect(parentTreeSlot(doc, 0)?.objectNumber).toBe(owners.get(0)![0].objectNumber);
    // The untagged cell got a new MCID of its own, not nested.
    expect(owners.get(1)).toHaveLength(1);
  });

  it('declines the table when the emptied owner is still referenced elsewhere (here: the IDTree)', async () => {
    const { doc, documentRef, outsideP, box } = await buildEnclosedDoc({
      lines: twoCells, groups: [[0]], owner: 'outside-p', referenceOwnerElsewhere: true,
    });
    const before = decodePageContent(doc, 1);
    const kidsBefore = kidsOf(doc, documentRef).map(k => k.objectNumber);
    const [r] = build(doc);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): removing the emptied element .* dangling/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toEqual(kidsBefore);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toContain(box.objectNumber);
    expect(lookup(doc, outsideP).get(PDFName.of('K'))).toEqual(PDFNumber.of(0));
    expect(parentTreeSlot(doc, 0)?.objectNumber).toBe(outsideP.objectNumber);
  });

  it('splits one sequence holding the whole table into one sequence per cell, then builds: 0 nesting, one owner per MCID', async () => {
    const { doc, boxTd } = await buildEnclosedDoc({ lines: twoCells, groups: [[0, 1]], owner: 'box-td' });
    const before = decodePageContent(doc, 1)!;
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(r.after).toMatch(/2 reusing the cell's existing marked content, split into one sequence per cell with 1 new MCID/);
    const after = decodePageContent(doc, 1)!;
    // The only change to the content: the sequence closed and reopened (same tag, new MCID) between the cells.
    expect(after.match(/<<\/MCID \d+>> BDC/g)).toEqual(['<</MCID 0>> BDC', '<</MCID 1>> BDC']);
    expect(after.replace('\nEMC /P <</MCID 1>> BDC\n', '')).toBe(before);
    expect(after.indexOf('EMC /P <</MCID 1>> BDC')).toBeGreaterThan(after.indexOf('Tj'));
    expect(nested(doc)).toBe(0);
    const owners = mcidOwners(doc);
    for (const m of [0, 1]) {
      expect(owners.get(m)).toHaveLength(1);
      const leaf = owners.get(m)![0];
      expect(tagOf(lookup(doc, leaf))).toBe('Span');
      expect(tagOf(lookup(doc, lookup(doc, leaf).get(PDFName.of('P')) as PDFRef))).toBe('TD');
      expect(parentTreeSlot(doc, m)?.objectNumber).toBe(leaf.objectNumber);
    }
    // MCID 0 and MCID 1 sit in different cells.
    const cellOfLeaf = (m: number) => (lookup(doc, owners.get(m)![0]).get(PDFName.of('P')) as PDFRef).objectNumber;
    expect(cellOfLeaf(0)).not.toBe(cellOfLeaf(1));
    expect(lookup(doc, boxTd).get(PDFName.of('K'))).toBeUndefined();
  });

  it('undoes the split when the planning then declines the table (emptied owner still referenced): page unchanged', async () => {
    const { doc, outsideP } = await buildEnclosedDoc({ lines: twoCells, groups: [[0, 1]], owner: 'outside-p', referenceOwnerElsewhere: true });
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/would leave other references to it dangling/);
    expect(r).toMatchObject({ declined: true, declineKind: 'table-rebuild-manual' });
    expect(decodePageContent(doc, 1)).toBe(before);
    // Every element's /K and the whole ParentTree are exactly as before the split.
    expect(structSnapshot(doc)).toBe(structBefore);
    expect(lookup(doc, outsideP).get(PDFName.of('K'))).toEqual(PDFNumber.of(0));
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
    const nums = ((root.get(PDFName.of('ParentTree')) as PDFDict).get(PDFName.of('Nums')) as PDFArray).asArray();
    expect((nums[1] as PDFArray).size()).toBe(1);
    expect(parentTreeSlot(doc, 0)?.objectNumber).toBe(outsideP.objectNumber);
  });

  it('declines the table when a single text operator holds two cells\' text (cannot split), leaving the page unchanged', async () => {
    const { doc, documentRef, box } = await buildEnclosedDoc({ lines: [{ text: 'Alpha     Beta', x: 50, y: 500 }], groups: [[0]], owner: 'box-td' });
    const before = decodePageContent(doc, 1);
    // Both cells' text comes from the one Tj (both items anchor on it).
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha')]), cellOf(0, 1, [item(50, 500, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): the marked content of MCID 0 cannot be split per cell: a single text operator straddles two cells/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toContain(box.objectNumber);
    expect(parentTreeSlot(doc, 0)).toBeDefined();
    expect(nested(doc)).toBe(0);
  });

  it('builds when the whole-table sequence also holds text no cell holds: it stays with the old owner, flagged for manual review', async () => {
    const lines = [...twoCells, { text: 'Not a cell', x: 50, y: 300 }];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box-td' });
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(r.after).toMatch(/1 unplaced text operator\(s\) left with the original element for manual review/);
    // The run is not any cell's text, so no cell lists it as unmatched.
    expect(r.manualReview).toEqual({ reason: expect.stringMatching(/^text sharing this table's marked content is in no cell/), runs: [] });
    expect(nested(doc)).toBe(0);
    const owners = mcidOwners(doc);
    // Alpha, Beta, and the unplaced run: three sequences, one owner each.
    expect([...owners.keys()].sort()).toEqual([0, 1, 2]);
    for (const m of [0, 1, 2]) expect(owners.get(m)).toHaveLength(1);
    expect(tagOf(lookup(doc, owners.get(2)![0]))).toBe('P');
    expect(parentTreeSlot(doc, 2)?.objectNumber).toBe(owners.get(2)![0].objectNumber);
  });

  it('builds with unmatched cell text left with the old owner (not nested) and lists each unmatched run for manual review', async () => {
    const lines = [...twoCells, { text: 'kg', x: 50, y: 480 }];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box-td' });
    // Cell (0,0) also has two runs the matcher cannot place with confidence (anchors 8pt off), like symbol
    // or unit glyphs: 'kg' really is the left-over text; 'lpha' sits on Alpha's run, already in the cell.
    // Only the run actually left outside the cells is listed.
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha'), item(58, 480, 'kg'), item(58, 500, 'lpha')]), cellOf(0, 1, [item(250, 500, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r.success).toBe(true);
    expect(r.manualReview).toEqual({
      reason: expect.stringMatching(/^1 text run\(s\) of this table could not be placed in a cell and stay with their original element outside the table/),
      runs: [{ page: 1, row: 0, column: 0, sample: 'kg' }],
    });
    expect(nested(doc)).toBe(0);
    const owners = mcidOwners(doc);
    for (const m of [0, 1, 2]) expect(owners.get(m)).toHaveLength(1);
    expect(tagOf(lookup(doc, owners.get(2)![0]))).toBe('P');
    expect(tagOf(lookup(doc, owners.get(0)![0]))).toBe('Span');
    expect(tagOf(lookup(doc, owners.get(1)![0]))).toBe('Span');
    // 'kg' lies below the box around the table's matched text; the table's
    // Layout /BBox (its detected extent) still covers it, so the audit check
    // flags it.
    const saved = await doc.save();
    const pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(saved) }).promise;
    try {
      const findings = findTableTextOutsideCells(await PDFDocument.load(saved), new Map([[1, await readPageTextRuns(pdfjsDoc, 1)]]));
      expect(findings.map(f => f.runs)).toEqual([[{ page: 1, sample: 'kg' }]]);
    } finally {
      await pdfjsDoc.destroy();
    }
  });

  it('end to end: the unmatched run left with the old owner is raised by the table-text-outside-cells check', async () => {
    const lines = [...twoCells, { text: 'kg', x: 120, y: 500 }];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box-td' });
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha'), item(128, 500, 'kg')]), cellOf(0, 1, [item(250, 500, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r.success).toBe(true);
    expect(r.manualReview?.runs).toEqual([{ page: 1, row: 0, column: 0, sample: 'kg' }]);
    const saved = await doc.save();
    const reloaded = await PDFDocument.load(saved);
    const pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(saved) }).promise;
    try {
      const runs = new Map([[1, await readPageTextRuns(pdfjsDoc, 1)]]);
      const findings = findTableTextOutsideCells(reloaded, runs);
      expect(findings).toHaveLength(1);
      expect(findings[0].runs).toEqual([{ page: 1, sample: 'kg' }]);
      // The issue names its table, so two tables' otherwise identical issues are never deduplicated into one.
      const { issues } = await pdfTableTextOutsideCellsValidator.validate({ pdfLibDoc: reloaded, pdfjsDoc } as unknown as ParsedPDF);
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(`A table (${findings[0].elementId}) on page 1`);
    } finally {
      await pdfjsDoc.destroy();
    }
  });

  it('declines any table with a cell none of whose text was located, split or not (never builds an empty cell)', async () => {
    const { doc, documentRef, box } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'box-td' });
    const before = decodePageContent(doc, 1);
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha')]), cellOf(0, 1, [item(400, 100, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r).toMatchObject({ success: false, before: 'cell text not located', after: 'unchanged' });
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): cell \(row 0, column 1\) has no text located in the content stream, so it would be built empty\. Building it would leave that text outside the table/);
    expect(isNestedMcidDecline(r.error)).toBe(true);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toContain(box.objectNumber);
  });

  it('declines the table when unmatched text remains and a cell with text received no matched run (it would be built empty)', async () => {
    const { doc, documentRef, box } = await buildEnclosedDoc({ lines: twoCells, groups: [[0, 1]], owner: 'box-td' });
    const before = decodePageContent(doc, 1);
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha')]), cellOf(0, 1, [item(400, 100, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): cell \(row 0, column 1\) has no text located in the content stream, so it would be built empty/);
    expect(r.manualReview).toBeUndefined();
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toContain(box.objectNumber);
  });

  it('builds when a one-cell sequence also holds text outside the cell: that text stays with the old owner, flagged for manual review', async () => {
    // MCID 0 wraps the second cell; MCID 1 wraps the first cell plus a line that is not in the table.
    const lines = [twoCells[0], { text: 'Not a cell', x: 50, y: 300 }, twoCells[1]];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[2], [0, 1]], owner: 'box-td' });
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(r.manualReview).toEqual({ reason: expect.stringMatching(/^text sharing this table's marked content is in no cell/), runs: [] });
    expect(nested(doc)).toBe(0);
    const owners = mcidOwners(doc);
    expect([...owners.keys()].sort()).toEqual([0, 1, 2]);
    for (const m of [0, 1, 2]) expect(owners.get(m)).toHaveLength(1);
    expect(owners.get(2)!.map(o => tagOf(lookup(doc, o)))).toEqual(['P']);
  });

  it('declines the table when a cell\'s text is already nested in two MCIDs', async () => {
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'box-td', nestInner: true });
    const before = decodePageContent(doc, 1);
    expect(nested(doc)).toBe(1);
    const [r] = build(doc);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): a cell's text is already inside nested tagged marked content/);
    expect(decodePageContent(doc, 1)).toBe(before);
  });
});

describe('buildTableFromLayout D-24 decline and reference index', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports a decline with the shared manual-decline marker both apply paths recognise', async () => {
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'box-td', nestInner: true });
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, before: 'nested marked content', after: 'unchanged' });
    expect(isNestedMcidDecline(r.error)).toBe(true);
    expect(r.error).toMatch(/by hand$/);
    expect(isNestedMcidDecline('No structure tree root found')).toBe(false);
    expect(isNestedMcidDecline(undefined)).toBe(false);
  });

  it('builds the reference index once per call, on first need, and reuses it for every page', async () => {
    const { doc, documentRef, perPage } = await buildEnclosedDoc({ lines: twoCells, groups: [[0]], owner: 'outside-p', pages: 3 });
    const fullBuild = vi.spyOn(PdfReferenceIndex.prototype, 'buildFullIndex');
    const count = vi.spyOn(PdfReferenceIndex.prototype, 'countReferences');
    const results = pdfStructureWriterService.buildTableFromLayout(
      doc, [1, 2, 3].map(p => ({ issue: issueFor(`table_p${p}_0`), table: twoCellTable(p) })),
    );
    expect(results.map(r => r.success)).toEqual([true, true, true]);
    expect(count).toHaveBeenCalledTimes(3); // one emptied owner per page
    expect(fullBuild).toHaveBeenCalledTimes(1);
    const kids = kidsOf(doc, documentRef).map(k => k.objectNumber);
    for (let p = 0; p < 3; p++) {
      expect(kids).not.toContain(perPage[p].outsideP.objectNumber);
      expect(nested(doc, p + 1)).toBe(0);
      const slot = parentTreeSlot(doc, 0, p);
      expect(tagOf(lookup(doc, slot!))).toBe('Span');
    }
  });

  it('does not build the reference index when no owner is emptied (the owner keeps other content)', async () => {
    // MCID 0 wraps the first cell, MCID 1 a line outside the table; one /P outside the box owns both.
    const lines = [...twoCells, { text: 'Other', x: 50, y: 300 }];
    const { doc, documentRef, outsideP } = await buildEnclosedDoc({ lines, groups: [[0], [2]], owner: 'outside-p' });
    const fullBuild = vi.spyOn(PdfReferenceIndex.prototype, 'buildFullIndex');
    expect(build(doc)[0].success).toBe(true);
    expect(fullBuild).not.toHaveBeenCalled();
    expect(lookup(doc, outsideP).get(PDFName.of('K'))).toEqual(PDFNumber.of(1));
    expect(kidsOf(doc, documentRef).map(k => k.objectNumber)).toContain(outsideP.objectNumber);
    expect(nested(doc)).toBe(0);
  });
});

describe('PdfReferenceIndex', () => {
  it('counts references as the document stands now: removed ones drop out, new objects are picked up', async () => {
    const doc = await PDFDocument.create();
    const target = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem') }));
    const holderA = doc.context.register(doc.context.obj({ K: [target] }));
    doc.context.register(doc.context.obj({ Nested: { Ref: target }, Arr: [target, target] }));
    const index = new PdfReferenceIndex(doc);
    const fullBuild = vi.spyOn(index, 'buildFullIndex');
    expect(index.countReferences(new Set([target.objectNumber])).get(target.objectNumber)).toBe(4);
    (doc.context.lookup(holderA) as PDFDict).delete(PDFName.of('K'));
    expect(index.countReferences(new Set([target.objectNumber])).get(target.objectNumber)).toBe(3);
    doc.context.register(doc.context.obj({ Late: target }));
    expect(index.countReferences(new Set([target.objectNumber])).get(target.objectNumber)).toBe(4);
    expect(fullBuild).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- insertMarkedContentSpans guard

describe('insertMarkedContentSpans nesting guard (D-24)', () => {
  async function docWithContent(content: string, properties?: Record<string, number>) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    page.drawText('x');
    writePageContent(doc, 1, content);
    if (properties) {
      const props = doc.context.obj(Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, { MCID: v }])) as never);
      page.node.Resources()!.set(PDFName.of('Properties'), props);
    }
    return doc;
  }
  const span = (content: string, needle: string) => {
    const start = content.indexOf(needle);
    expect(start).toBeGreaterThanOrEqual(0);
    return { start, end: start + needle.length };
  };

  it('table caller shape: refuses a text run inside an MCID sequence and leaves the page unchanged', async () => {
    const c = '/P <</MCID 0>> BDC BT 50 500 Td (Alpha) Tj ET EMC';
    const doc = await docWithContent(c);
    expect(() => insertMarkedContentSpans(doc, 1, [{ range: span(c, '50 500 Td (Alpha) Tj'), id: '0:0:0' }]))
      .toThrow(/inside marked content carrying MCID 0 -- wrapping it would nest/);
    expect(decodePageContent(doc, 1)).toBe(c);
  });

  it('figure caller shape: refuses an image Do inside a named-property MCID sequence', async () => {
    const c = '/Figure /MCF BDC q 10 0 0 10 0 0 cm /Im0 Do Q EMC';
    const doc = await docWithContent(c, { MCF: 4 });
    expect(() => insertMarkedContentSpans(doc, 1, [{ range: span(c, '/Im0 Do') }], 'Figure'))
      .toThrow(/inside marked content carrying MCID 4/);
    expect(decodePageContent(doc, 1)).toBe(c);
  });

  it('refuses a range that would enclose an existing MCID sequence', async () => {
    const c = 'BT (a) Tj ET /Span <</MCID 2>> BDC BT (b) Tj ET EMC BT (c) Tj ET';
    const doc = await docWithContent(c);
    expect(() => insertMarkedContentSpans(doc, 1, [{ range: span(c, 'BT (a) Tj ET /Span <</MCID 2>> BDC BT (b) Tj ET EMC') }]))
      .toThrow(/around marked content that carries an MCID|ending inside/);
  });

  it('still wraps content inside an /Artifact sequence (no MCID: not nesting)', async () => {
    const c = '/Artifact BMC q /Im0 Do Q EMC';
    const doc = await docWithContent(c);
    const out = insertMarkedContentSpans(doc, 1, [{ range: span(c, '/Im0 Do') }], 'Figure');
    expect(out).toHaveLength(1);
    expect(countNestedMcidSequences(decodePageContent(doc, 1)!).nestedCount).toBe(0);
  });
});

// ---------------------------------------------------------------- buildFigureFromImage

describe('buildFigureFromImage: image inside a named-property MCID (D-24)', () => {
  it.each([
    ['owned by a Figure (its /ParentTree slot): skipped as already tagged', 'Figure'],
    ['owned by a /P, not a Figure: declined (manual), not reported as an existing Figure', 'P'],
    ['owned by no structure element: declined (manual), not reported as already tagged', null],
  ] as const)('an image whose named-property MCID is %s, never nested', async (_label, ownerRole) => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawText('Nearby paragraph text', { x: 50, y: 500, size: 14 });
    page.drawImage(await src.embedPng(PNG), { x: 50, y: 100, width: 100, height: 80 });
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [{ pageNumber: 1, bbox: { x: 0, y: 0, w: 400, h: 300 }, zoneType: 'paragraph' }];
    expect(buildStructTreeFromZones(doc, zones).elements).toBeGreaterThan(0);
    const content = decodePageContent(doc, 1)!;
    const m = /\/Artifact\s+BMC\s+\/([\w.#+-]+)\s+Do\s+EMC/.exec(content)!;
    const xObjectName = m[1];
    // The image's own Figure, through a named property list carrying the MCID.
    writePageContent(doc, 1, content.replace(m[0], `/Figure /MCF BDC /${xObjectName} Do EMC`));
    doc.getPage(0).node.Resources()!.set(PDFName.of('Properties'), doc.context.obj({ MCF: { MCID: 90 } } as never));
    if (ownerRole) {
      // An element (a Figure, or a /P holding the image) with MCID 90, in the page's /ParentTree slot 90.
      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
      const nums = doc.context.lookup((doc.context.lookup(root.get(PDFName.of('ParentTree'))) as PDFDict).get(PDFName.of('Nums'))) as PDFArray;
      const key = (doc.getPage(0).node.get(PDFName.of('StructParents')) as PDFNumber).asNumber();
      const idx = nums.asArray().findIndex((v, i) => i % 2 === 0 && (v as PDFNumber).asNumber() === key);
      const arr = doc.context.lookup(nums.get(idx + 1)) as PDFArray;
      const figure = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(ownerRole), Pg: doc.getPage(0).ref, K: PDFNumber.of(90) } as never));
      while (arr.size() < 90) arr.push(PDFNull);
      arr.push(figure);
    }

    const tmpPath = path.join(os.tmpdir(), `zzz-d24-figure-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
    fs.writeFileSync(tmpPath, Buffer.from(await doc.save()));
    const parsedPdf: ParsedPDF = await pdfParserService.parse(tmpPath);
    try {
      const before = decodePageContent(doc, 1)!;
      const props = (name: string) => (name === 'MCF' ? 90 : null);
      expect(countNestedMcidSequences(before, props).nestedCount).toBe(0);
      const results = await pdfStructureWriterService.buildFigureFromImage(doc, parsedPdf, [
        { imageId: `img_p1_0_${xObjectName}`, pageNumber: 1, position: { x: 50, y: 100, width: 100, height: 80 } },
      ]);
      if (ownerRole === 'Figure') {
        expect(results[0].success).toBe(true);
        expect(results[0].skipped).toBe(true);
        expect(results[0].after).toMatch(/already inside tagged content \(\/Figure MCID 90\)/);
      } else if (ownerRole === 'P') {
        expect(results[0]).toMatchObject({ success: false, declined: true });
        expect(results[0].error).toMatch(/^Figure declined \(manual\): .* \(MCID 90\) owned by a \/P element, not a Figure/);
      } else {
        expect(results[0]).toMatchObject({ success: false, declined: true });
        expect(results[0].error).toMatch(/^Figure declined \(manual\): .* inside marked content \(\/Figure MCID 90\) that no structure element owns/);
      }
      const after = decodePageContent(doc, 1)!;
      expect(after).toBe(before);
      expect(countNestedMcidSequences(after, props).nestedCount).toBe(0);
    } finally {
      await pdfParserService.close(parsedPdf);
      fs.unlinkSync(tmpPath);
    }
  }, 30_000);
});

// ---------------------------------------------------------------- review follow-ups

describe('D-24 review follow-ups', () => {
  it('declines when text outside the cells shares a sequence owned by the table element the rebuild replaces', async () => {
    const lines = [...twoCells, { text: 'Not a cell', x: 50, y: 300 }];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box' });
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true, declineKind: 'table-rebuild-manual' });
    expect(r.error).toMatch(/^Table rebuild declined \(manual\): the marked content of MCID 0 holds text outside the cells and is owned by the table element the rebuild replaces/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
  });

  it('declines, page unchanged, when the content already uses an MCID past the page\'s /ParentTree array', async () => {
    // Alpha is tagged (MCID 0, the array's only slot); Beta needs a new MCID; MCID 5 is in use but has no slot.
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0]], owner: 'outside-p' });
    writePageContent(doc, 1, `${decodePageContent(doc, 1)!}\n/Span <</MCID 5>> BDC EMC`);
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true, before: 'ParentTree out of step' });
    expect(r.error).toMatch(/uses MCID 5, past its 1-entry \/ParentTree array/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
  });

  it('a declined table leaves no /StructParents or /ParentTree entry from the preflight behind', async () => {
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'box-td' });
    // Page 1 has no /StructParents yet, so the preflight must assign one; the empty-cell decline then undoes it.
    doc.getPage(0).node.delete(PDFName.of('StructParents'));
    const structBefore = structSnapshot(doc);
    const table: TableInfo = { ...twoCellTable(), cells: [cellOf(0, 0, [item(50, 500, 'Alpha')]), cellOf(0, 1, [item(400, 100, 'Beta')])] };
    const [r] = pdfStructureWriterService.buildTableFromLayout(doc, [{ issue: issueFor('table_p1_0'), table }]);
    expect(r.success).toBe(false);
    expect(doc.getPage(0).node.get(PDFName.of('StructParents'))).toBeUndefined();
    expect(structSnapshot(doc)).toBe(structBefore);
  });

  it('never treats an MCR with /Stm (Form XObject content) as the page MCID', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    const owner = doc.context.obj({ S: PDFName.of('P'), Pg: page.ref } as never) as PDFDict;
    const svc = pdfStructureWriterService as unknown as { kEntryIsMcidOnPage(d: PDFDocument, o: PDFDict, e: unknown, m: number, p: PDFRef): boolean };
    const mcr = (extra: Record<string, unknown>) => doc.context.obj({ Type: PDFName.of('MCR'), MCID: PDFNumber.of(3), ...extra } as never);
    expect(svc.kEntryIsMcidOnPage(doc, owner, mcr({}), 3, page.ref)).toBe(true);
    const stm = doc.context.register(doc.context.obj({}));
    expect(svc.kEntryIsMcidOnPage(doc, owner, mcr({ Stm: stm }), 3, page.ref)).toBe(false);
  });

  it.each(['scalar', 'indirect array'])('unlinks an emptied owner from a parent whose /K is a %s', async (shape) => {
    const doc = await PDFDocument.create();
    const reg = (o: Record<string, unknown>) => doc.context.register(doc.context.obj(o as never));
    const parent = reg({ S: PDFName.of('Sect') });
    const owner = reg({ S: PDFName.of('P'), P: parent, K: PDFNumber.of(0) });
    const sibling = reg({ S: PDFName.of('P'), P: parent });
    lookup(doc, parent).set(PDFName.of('K'), shape === 'scalar' ? owner : doc.context.register(doc.context.obj([owner, sibling])));
    const svc = pdfStructureWriterService as unknown as { applyOwnerEdit(d: PDFDocument, e: { ref: PDFRef; remaining: unknown[]; remove: boolean }): void };
    svc.applyOwnerEdit(doc, { ref: owner, remaining: [], remove: true });
    const k = lookup(doc, parent).get(PDFName.of('K'));
    if (shape === 'scalar') expect(k).toBeUndefined();
    else expect((k as PDFArray).asArray().map(x => (x as PDFRef).objectNumber)).toEqual([sibling.objectNumber]);
    // Neutered once no parent reference is left.
    expect(lookup(doc, owner).get(PDFName.of('S'))).toBeUndefined();
  });

  it('counts the \' and " show operators as text outside the cells', () => {
    const svc = pdfStructureWriterService as unknown as { showsTextOutsideRanges(c: string, s: { start: number; end: number }, r: Array<{ start: number; end: number }>): boolean };
    for (const body of ["(kg) '", '0 0 (kg) "', '(kg) Tj', '[(kg)] TJ']) {
      const c = `BT ${body} ET`;
      expect(svc.showsTextOutsideRanges(c, { start: 0, end: c.length }, [])).toBe(true);
    }
    const blank = "BT (   ) ' ET";
    expect(svc.showsTextOutsideRanges(blank, { start: 0, end: blank.length }, [])).toBe(false);
  });

  it('the splitter fails on a sequence that holds another tagged (MCID) sequence', () => {
    const c = '/P <</MCID 0>> BDC BT (a) Tj ET /Span <</MCID 5>> BDC BT (b) Tj ET EMC EMC';
    const r = planSequenceSplit(c, [0], () => ({ cell: null } as never));
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/holds another tagged \(MCID 5\) marked-content sequence/) });
    const named = '/P <</MCID 0>> BDC BT (a) Tj ET /Span /M#43F BDC BT (b) Tj ET EMC EMC';
    expect(planSequenceSplit(named, [0], () => ({ cell: null } as never), n => (n === 'MCF' ? 7 : null)))
      .toEqual({ ok: false, error: expect.stringMatching(/MCID 7/) });
  });
});

describe('D-24 review, round 2', () => {
  it('reads /MCID as a key, not as the value of another key: <</Custom /MCID /MCID 5>>', () => {
    expect(countNestedMcidSequences('/P <</Custom /MCID /MCID 5>> BDC /Span <</MCID 4>> BDC EMC EMC').examples).toEqual([{ outer: 5, inner: 4 }]);
  });

  it('keeps the outer MCID when its property dictionary ends in a hex string: /ActualText <FEFF>>>', () => {
    expect(countNestedMcidSequences('/P <</MCID 3 /ActualText <FEFF>>> BDC\n/Span <</MCID 4>> BDC EMC EMC').examples).toEqual([{ outer: 3, inner: 4 }]);
  });

  it('declines a split whose new MCIDs would collide with one a named property list already carries', async () => {
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0, 1]], owner: 'box-td' });
    // The page's /ParentTree array has one slot (MCID 0); MCID 1 is already used, but only through /MC1.
    writePageContent(doc, 1, `${decodePageContent(doc, 1)!}\n/Span /MC1 BDC EMC`);
    doc.getPage(0).node.Resources()!.set(PDFName.of('Properties'), doc.context.obj({ MC1: { MCID: 1 } } as never));
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true });
    expect(r.error).toMatch(/already uses MCID 1 \(through a named property list\), at or past the next free \/ParentTree slot 1/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
  });

  it.each([
    ['reused (one sequence per cell)', [[0], [1]], 'outside-p', /carries \/ActualText, which would be lost or no longer match its content once the cell takes that content/],
    ['reused from the table being replaced (it owns one sequence per cell)', [[0], [1]], 'box', /carries \/ActualText, which would be lost or no longer match its content once the cell takes that content/],
    ['split (one sequence for the table)', [[0, 1]], 'box-td', /carries \/ActualText, which would no longer match its content once the sequence is split per cell/],
  ] as const)('declines, page unchanged, when the owner of text to be %s carries /ActualText', async (_label, groups, owner, message) => {
    const built = await buildEnclosedDoc({ lines: twoCells, groups: groups.map(g => [...g]), owner });
    const { doc } = built;
    lookup(doc, built.owner).set(PDFName.of('ActualText'), PDFString.of('Alpha and Beta'));
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true });
    expect(r.error).toMatch(message);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
    expect(lookup(doc, built.owner).get(PDFName.of('ActualText'))).toBeDefined();
  });

  it('matches a bare MCID only on the owner\'s inherited page, never on every page', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([100, 100]);
    const page2 = doc.addPage([100, 100]);
    const parent = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), Pg: page2.ref } as never));
    const owner = doc.context.obj({ S: PDFName.of('P'), P: parent } as never) as PDFDict;
    const svc = pdfStructureWriterService as unknown as { kEntryIsMcidOnPage(d: PDFDocument, o: PDFDict, e: unknown, m: number, p: PDFRef): boolean };
    expect(svc.kEntryIsMcidOnPage(doc, owner, PDFNumber.of(0), 0, page2.ref)).toBe(true);
    expect(svc.kEntryIsMcidOnPage(doc, owner, PDFNumber.of(0), 0, page1.ref)).toBe(false);
    // An explicit /Pg on an MCR still wins.
    const mcr = doc.context.obj({ Type: PDFName.of('MCR'), Pg: page1.ref, MCID: PDFNumber.of(0) } as never);
    expect(svc.kEntryIsMcidOnPage(doc, owner, mcr, 0, page1.ref)).toBe(true);
    // No page anywhere on a multi-page document: no match.
    const orphan = doc.context.obj({ S: PDFName.of('P') } as never) as PDFDict;
    expect(svc.kEntryIsMcidOnPage(doc, orphan, PDFNumber.of(0), 0, page1.ref)).toBe(false);
  });

  it('declines when text outside the cells sits in a sequence owned by another table rebuilt in the same batch', async () => {
    const lines = [...twoCells, { text: 'Not a cell', x: 50, y: 300 }, { text: 'Gamma', x: 50, y: 200 }];
    // Table B's own element (the box) directly owns MCID 0, which holds table A's cells and a stray run.
    const { doc, documentRef, box } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box' });
    const tableA = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), P: documentRef, Pg: doc.getPage(0).ref } as never));
    const docKids = lookup(doc, documentRef).get(PDFName.of('K')) as PDFArray;
    docKids.push(tableA);
    const tableAInfo = twoCellTable();
    const tableBInfo: TableInfo = { ...twoCellTable(), id: 'table_p1_1', rowCount: 1, columnCount: 1, cells: [cellOf(0, 0, [item(50, 200, 'Gamma')])] };
    const results = pdfStructureWriterService.buildTableFromLayout(
      doc,
      [{ issue: issueFor('A'), table: tableAInfo }, { issue: issueFor('B'), table: tableBInfo }],
      new Map([['issue-A', { dict: lookup(doc, tableA), ref: tableA }], ['issue-B', { dict: lookup(doc, box), ref: box }]]),
    );
    const a = results.find(x => x.issueId === 'issue-A')!;
    expect(a).toMatchObject({ success: false, declined: true });
    expect(a.error).toMatch(/holds text outside the cells and is owned by the table element the rebuild replaces/);
    // B, whose element owns that text, declines too: retiring it would leave MCID 0 on a detached owner.
    const b = results.find(x => x.issueId === 'issue-B')!;
    expect(b).toMatchObject({ success: false, declined: true });
    expect(parentTreeSlot(doc, 0)?.objectNumber).toBe(box.objectNumber);
    expect(mcidOwners(doc).get(0)?.map(r => r.objectNumber)).toEqual([box.objectNumber]);
  });
});

describe('D-24 review, round 3', () => {
  it('reads an MCID whose dictionary separates tokens with a NUL byte', () => {
    expect(countNestedMcidSequences('/P <</Flag\x00true /MCID 5>> BDC /Span <</MCID 4>> BDC EMC EMC').examples).toEqual([{ outer: 5, inner: 4 }]);
  });

  it('a comment ending in "<" inside a property dictionary does not swallow the closing >>', () => {
    expect(countNestedMcidSequences('/P <</MCID 3 % note <\n>> BDC /Span <</MCID 4>> BDC EMC EMC').examples).toEqual([{ outer: 3, inner: 4 }]);
  });

  it.each([
    ['an escaped parenthesis inside a string', '/P <</Alt (a\\) /MCID 9) /MCID 2>> BDC', 2],
    ['"<<" inside a string', '/P <</Alt (<< /MCID 9) /MCID 2>> BDC', 2],
    ['a comment holding /MCID', '/P <</Lang (en) % /MCID 9\n/MCID 2>> BDC', 2],
    ['an indirect /MCID (not a direct integer)', '/P <</MCID 5 0 R /Lang (en)>> BDC', null],
    ['an indirect value before /MCID', '/P <</X 5 0 R /MCID 2>> BDC', 2],
    ['a negative /MCID', '/P <</MCID -1>> BDC', null],
  ] as const)('scanner edge case: %s', (_label, open, outer) => {
    const r = countNestedMcidSequences(`${open} /Span <</MCID 4>> BDC EMC EMC`);
    expect(r.examples).toEqual(outer === null ? [] : [{ outer, inner: 4 }]);
  });

  it('a decline leaves no /StructParents or /ParentTree entry behind, when the page had none and content already uses an MCID', async () => {
    // Neither cell is tagged; an MCID sequence outside the cells has no /ParentTree slot (the page has no mapping).
    const lines = [...twoCells, { text: 'Not a cell', x: 50, y: 300 }];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[2]], owner: 'outside-p' });
    doc.getPage(0).node.delete(PDFName.of('StructParents'));
    const structBefore = structSnapshot(doc);
    const before = decodePageContent(doc, 1);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true });
    expect(doc.getPage(0).node.get(PDFName.of('StructParents'))).toBeUndefined();
    expect(structSnapshot(doc)).toBe(structBefore);
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('allocates new MCIDs from the same scan as the preflight: "/MCID 99" inside an /ActualText string is not an MCID', async () => {
    // Alpha is tagged (MCID 0, the only slot); Beta needs a new MCID, which must be 1.
    const { doc, outsideP } = await buildEnclosedDoc({ lines: twoCells, groups: [[0]], owner: 'outside-p' });
    writePageContent(doc, 1, `${decodePageContent(doc, 1)!}\n/Span <</ActualText (see /MCID 99)>> BDC EMC`);
    const [r] = build(doc);
    expect(r.success).toBe(true);
    expect(nested(doc)).toBe(0);
    expect(decodePageContent(doc, 1)).toMatch(/<<\s*\/MCID 1\s*>>/);
    expect(decodePageContent(doc, 1)).not.toMatch(/\/MCID 100/);
    const owners = mcidOwners(doc);
    for (const m of [0, 1]) expect(owners.get(m)).toHaveLength(1);
    expect(parentTreeSlot(doc, 1)).toBeDefined();
    expect(parentTreeSlot(doc, 0)?.objectNumber).not.toBe(outsideP.objectNumber);
  });

  it('declines before any change when the table\'s parent does not list it in /K', async () => {
    const { doc, documentRef, box } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'outside-p' });
    const kids = lookup(doc, documentRef).get(PDFName.of('K')) as PDFArray;
    kids.remove(kids.asArray().findIndex(r => r instanceof PDFRef && r.objectNumber === box.objectNumber));
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = pdfStructureWriterService.buildTableFromLayout(
      doc, [{ issue: issueFor('table_p1_0'), table: twoCellTable() }], new Map([['issue-table_p1_0', { dict: lookup(doc, box), ref: box }]]),
    );
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/does not list it in its \/K/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
  });

  it.each([
    ['an image (Do)', 'q 10 0 0 10 0 0 cm /Im0 Do Q'],
    ['a stroked path', '0 0 m 10 10 l S'],
  ])('declines reuse of a cell\'s MCID whose sequence also paints %s, page unchanged', async (_label, paint) => {
    const { doc } = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'outside-p' });
    const content = decodePageContent(doc, 1)!;
    const at = content.indexOf('EMC');
    writePageContent(doc, 1, `${content.slice(0, at)}${paint}\n${content.slice(at)}`);
    const before = decodePageContent(doc, 1);
    const structBefore = structSnapshot(doc);
    const [r] = build(doc);
    expect(r).toMatchObject({ success: false, declined: true });
    expect(r.error).toMatch(/the marked content of MCID 0 also paints an image or graphics outside the cell's text/);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(structSnapshot(doc)).toBe(structBefore);
  });
});

describe('D-24 review, round 4', () => {
  it('ends an MCID\'s span at its EMC operator, not at "EMC" in a string, hex string or comment', () => {
    const c = '/P <</MCID 0>> BDC BT (EMC) Tj <454D43> Tj ET % EMC\nBT (x) Tj ET EMC';
    const span = findMcidContentSpan(c, 0)!;
    expect(c.slice(span.end)).toBe('EMC');
    const nestedC = '/P <</MCID 0>> BDC /Span <</MCID 1>> BDC (a) Tj EMC (b) Tj EMC';
    expect(findMcidContentSpan(nestedC, 0)!.end).toBe(nestedC.lastIndexOf('EMC'));
  });

  it('scans a long sequence in linear time: 100,000 BT/ET pairs in well under 3 s', () => {
    const c = `/P <</MCID 0>> BDC\n${'BT (x) Tj ET\n'.repeat(100_000)}EMC`;
    const t0 = performance.now();
    const span = findMcidContentSpan(c, 0)!;
    const ms = performance.now() - t0;
    expect(span.end).toBe(c.lastIndexOf('EMC'));
    expect(ms).toBeLessThan(3000);
  }, 60_000);

  it('a cell\'s sequence holding the text "EMC" in a literal string, then text outside the cell, is not reused whole', async () => {
    // MCID 0: Alpha, then "EMC", then a line outside the table; MCID 1: Beta.
    const lines = [twoCells[0], { text: 'EMC', x: 50, y: 300 }, { text: 'Not a cell', x: 50, y: 200 }, twoCells[1]];
    const { doc } = await buildEnclosedDoc({ lines, groups: [[0, 1, 2], [3]], owner: 'outside-p' });
    const content = decodePageContent(doc, 1)!;
    expect(content).toContain('<454D43>');
    writePageContent(doc, 1, content.replace('<454D43>', '(EMC)'));
    const [r] = build(doc);
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    // The text after "(EMC)" is outside the cell: it stays with the old owner, flagged for review.
    expect(r.manualReview).toBeDefined();
    expect(nested(doc)).toBe(0);
  });

  it.each([
    ['child first', 'child-first'],
    ['parent first', 'parent-first'],
  ] as const)('reusing MCIDs from a parent and its emptied child (%s) leaves no link to the removed child', async (_label, order) => {
    // The /P outside the table owns one MCID directly and one through a child /Span.
    const built = await buildEnclosedDoc({ lines: twoCells, groups: [[0], [1]], owner: 'outside-p' });
    const { doc, outsideP } = built;
    const pageRef = doc.getPage(0).ref;
    const childMcid = order === 'child-first' ? 0 : 1;
    const parentMcid = 1 - childMcid;
    const span = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Span'), P: outsideP, Pg: pageRef, K: PDFNumber.of(childMcid) } as never));
    lookup(doc, outsideP).set(PDFName.of('K'), doc.context.obj(order === 'child-first' ? [span, PDFNumber.of(parentMcid)] : [PDFNumber.of(parentMcid), span]));
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
    const nums = (root.get(PDFName.of('ParentTree')) as PDFDict).get(PDFName.of('Nums')) as PDFArray;
    const arr = nums.get(1) as PDFArray;
    arr.set(childMcid, span);
    const [r] = build(doc);
    expect(r.success).toBe(true);
    const k = lookup(doc, outsideP).get(PDFName.of('K'));
    const refs = (k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k]).filter((e): e is PDFRef => e instanceof PDFRef);
    expect(refs.map(x => x.objectNumber)).not.toContain(span.objectNumber);
    // Every element still in the tree has a role.
    for (const [, owners] of mcidOwners(doc)) for (const o of owners) expect(lookup(doc, o).get(PDFName.of('S'))).toBeDefined();
    expect(nested(doc)).toBe(0);
  });

  it('a retired table\'s element that keeps leftover text takes its inherited page with it when rehomed', async () => {
    const lines = [...twoCells, { text: 'Not a cell', x: 50, y: 300 }];
    const { doc, boxTd } = await buildEnclosedDoc({ lines, groups: [[0, 2]], owner: 'box-td', pages: 2 });
    // The TD has no /Pg of its own; it inherits page 1 from the old Table. /Document has none.
    lookup(doc, boxTd).delete(PDFName.of('Pg'));
    const [r] = build(doc);
    expect(r.success).toBe(true);
    const leftoverOwner = mcidOwners(doc).get(2)!;
    expect(leftoverOwner).toHaveLength(1);
    expect(leftoverOwner[0].objectNumber).toBe(boxTd.objectNumber);
    const pg = lookup(doc, boxTd).get(PDFName.of('Pg'));
    expect(pg instanceof PDFRef && pg.objectNumber).toBe(doc.getPage(0).ref.objectNumber);
  });
});

describe('marked-content scanner (D-24 review)', () => {
  it('reads only the property list\'s own top-level /MCID, not text inside a string or nested dictionary', () => {
    expect(countNestedMcidSequences('/P <</Alt (see /MCID 9)>> BDC /Span <</MCID 1>> BDC EMC EMC').nestedCount).toBe(0);
    expect(countNestedMcidSequences('/P <</A <</MCID 9>> >> BDC /Span <</MCID 1>> BDC EMC EMC').nestedCount).toBe(0);
    expect(countNestedMcidSequences('/P <</ActualText (x) /MCID 2>> BDC /Span <</MCID 1>> BDC EMC EMC').examples).toEqual([{ outer: 2, inner: 1 }]);
  });

  it('resolves a property name written with #xx escapes to its decoded resource key', () => {
    const c = '/P <</MCID 0>> BDC /Span /M#43F BDC EMC EMC';
    expect(countNestedMcidSequences(c, n => (n === 'MCF' ? 4 : null)).examples).toEqual([{ outer: 0, inner: 4 }]);
  });

  it('counts through deep plain nesting in one streaming pass', () => {
    const depth = 20_000;
    const c = `/P <</MCID 0>> BDC ${'/X BMC '.repeat(depth)}/Span <</MCID 1>> BDC EMC ${'EMC '.repeat(depth)}EMC /Q <</MCID 2>> BDC EMC`;
    const t0 = Date.now();
    expect(countNestedMcidSequences(c)).toEqual({ nestedCount: 1, examples: [{ outer: 0, inner: 1 }] });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('PdfReferenceIndex holder generation (D-24 review)', () => {
  it('re-reads a holder stored under a non-zero generation', async () => {
    const doc = await PDFDocument.create();
    const target = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem') }));
    const holder = PDFRef.of(doc.context.nextRef().objectNumber, 3);
    doc.context.assign(holder, doc.context.obj({ K: [target] }));
    expect(new PdfReferenceIndex(doc).countReferences(new Set([target.objectNumber])).get(target.objectNumber)).toBe(1);
  });
});

describe('table-text-outside-cells page runs (D-24 review)', () => {
  it('leaves out text inside an Artifact sequence, even one opened inside tagged content', async () => {
    const src = await PDFDocument.create();
    src.addPage([400, 400]).drawText('x', { x: 10, y: 10, size: 12, font: await src.embedFont(StandardFonts.Helvetica) });
    const doc = await PDFDocument.load(await src.save());
    const font = /\/(F\w*|\w+-\d+)\s+[\d.]+\s+Tf/.exec(decodePageContent(doc, 1)!)![1];
    writePageContent(doc, 1, `/P <</MCID 0>> BDC BT /${font} 12 Tf 50 300 Td (keep) Tj ET /Artifact BMC BT /${font} 12 Tf 50 200 Td (drop) Tj ET EMC EMC`);
    const pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(await doc.save()) }).promise;
    try {
      const runs = await readPageTextRuns(pdfjsDoc, 1);
      expect(runs.map(r => [r.text, r.mcid])).toEqual([['keep', 0]]);
    } finally {
      await pdfjsDoc.destroy();
    }
  });
});

// ---------------------------------------------------------------- validator

describe('MARKED-CONTENT-NESTED-MCID (D-24)', () => {
  it('counts MCID sequences opened inside another MCID sequence, like the QC measurement tool', () => {
    const c = [
      '/P <</MCID 0>> BDC',
      '  /Span <</MCID 1>> BDC (a) Tj EMC', // nested
      '  /Artifact BMC (b) Tj EMC', // artifact: not counted here
      '  /Span <</ActualText (c)>> BDC (c) Tj EMC', // no MCID: not counted
      '  /Span /MC0 BDC (d) Tj EMC', // named property carrying MCID 2: nested
      'EMC',
      '/P <</MCID 3>> BDC (e) Tj EMC', // not nested
    ].join('\n');
    expect(countNestedMcidSequences(c, name => (name === 'MC0' ? 2 : null))).toEqual({
      nestedCount: 2,
      examples: [{ outer: 0, inner: 1 }, { outer: 0, inner: 2 }],
    });
    expect(countNestedMcidSequences(c).nestedCount).toBe(1); // unresolved named form: no MCID
  });

  it('reports one serious issue per affected page, with the count, citing PDF 2.0 and no PDF/UA-1 checkpoint', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]).drawText('x');
    doc.addPage([300, 300]).drawText('y');
    writePageContent(doc, 1, '/P <</MCID 0>> BDC /Span <</MCID 1>> BDC EMC /Span <</MCID 2>> BDC EMC EMC');
    writePageContent(doc, 2, '/P <</MCID 0>> BDC EMC /P <</MCID 1>> BDC EMC');
    const { issues, metadata } = await pdfNestedMarkedContentValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
    expect(issues).toHaveLength(1);
    expect(metadata).toEqual({ pagesAffected: 1, nestedSequences: 2 });
    const [i] = issues;
    expect(i.code).toBe('MARKED-CONTENT-NESTED-MCID');
    expect(i.severity).toBe('serious');
    expect(i.pageNumber).toBe(1);
    expect(i.message).toMatch(/^Page 1 has 2 marked-content sequence\(s\)/);
    expect(i.message).toMatch(/PDF 2\.0 \(ISO 32000-2\) content items are the leaf nodes of the structure tree/);
    expect(i.matterhornCheckpoint).toBeUndefined();
  });
});
