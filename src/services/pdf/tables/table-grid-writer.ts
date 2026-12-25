/**
 * Rebuilds a one-cell /Table as its planned grid (table-grid-plan.ts):
 * Table > TR > TH (Scope Column) for the header row, TR > TD for the rest,
 * each cell owning its own pieces of the table's existing marked content
 * (table-grid-split.ts). No text is added or moved; no marked content is nested.
 *
 * The original MCIDs keep their place (each now owned by the cell its first
 * piece belongs to, ParentTree slot re-pointed); every new piece gets a new
 * MCID from the caller's allocator, appended to the page's ParentTree array.
 * All or nothing: any failure restores the content, the Table's /K, the old
 * row and cell, and the ParentTree.
 *
 * A /Link element inside the one cell (its own marked content, plus the
 * OBJR to its annotation) moves whole into the new cell that holds its text:
 * its marked content is never cut, its ParentTree slots keep pointing at it,
 * and only its /P changes. A link whose text would fall in more than one
 * cell declines the table.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRef } from 'pdf-lib';
import type { AuditIssue } from '../../audit/base-audit.service';
import { decodePageContent, mcidSpanFingerprints, pageContentDecodeIncomplete, writePageContent } from '../pdf-content-stream-io';
import { setTableAttribute } from '../table-attributes';
import { parseTableStructElementId, type TableStructFixOutcome } from '../table-struct-check';
import { planGridSplit, type FontMetrics, type GridCell } from './table-grid-split';

export interface TableGridWriterDeps {
  /**
   * The page's next free MCID: the one place new MCIDs come from, called
   * once per table (its new cells take consecutive numbers from it). May
   * throw when that number can't be allocated safely (e.g. orphaned marked
   * content on the page); the table is then declined, unchanged.
   */
  nextMcid(doc: PDFDocument, pageNumber: number): number;
  extendParentTree(doc: PDFDocument, pageNumber: number, entries: Array<{ mcid: number; structElementRef: PDFRef }>): void;
  /** The page's ParentTree array (MCID -> struct element), or null. */
  pageParentArray(doc: PDFDocument, pageNumber: number): PDFArray | null;
  snapshotParentTree(doc: PDFDocument): { restore: () => void } | null;
  isReachableFromRoot(doc: PDFDocument, ref: PDFRef): boolean;
}

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
const nameOf = (doc: PDFDocument, d: PDFDict): string | null => {
  const s = look(doc, d.get(PDFName.of('S')));
  return s instanceof PDFName ? s.decodeText() : null;
};
const kids = (doc: PDFDocument, d: PDFDict): PDFObject[] => {
  const k = d.get(PDFName.of('K'));
  const r = look(doc, k);
  return r instanceof PDFArray ? r.asArray() : k !== undefined ? [k] : [];
};

/** Widths for each font resource on the page (null where they can't be read). */
export function buildFontMetrics(doc: PDFDocument, pageNumber: number): (font: string) => FontMetrics | null {
  const resources = doc.getPage(pageNumber - 1).node.Resources();
  const fonts = look(doc, resources?.get(PDFName.of('Font')));
  const cache = new Map<string, FontMetrics | null>();
  const numAt = (o: PDFObject | undefined): number | null => {
    const v = look(doc, o);
    return v instanceof PDFNumber ? v.asNumber() : null;
  };
  const read = (name: string): FontMetrics | null => {
    if (!(fonts instanceof PDFDict)) return null;
    const font = look(doc, fonts.get(PDFName.of(name)));
    if (!(font instanceof PDFDict)) return null;
    const subtype = nameOf2(font, 'Subtype');
    if (subtype === 'Type0') {
      if (nameOf2(font, 'Encoding') !== 'Identity-H') return null;
      const desc = look(doc, font.get(PDFName.of('DescendantFonts')));
      const cid = desc instanceof PDFArray ? look(doc, desc.get(0)) : undefined;
      if (!(cid instanceof PDFDict)) return null;
      const widths = new Map<number, number>();
      const w = look(doc, cid.get(PDFName.of('W')));
      if (w instanceof PDFArray) {
        const a = w.asArray();
        for (let i = 0; i < a.length;) {
          const first = numAt(a[i]);
          const next = look(doc, a[i + 1]);
          if (first === null) return null;
          if (next instanceof PDFArray) {
            next.asArray().forEach((x, j) => { const v = numAt(x); if (v !== null) widths.set(first + j, v); });
            i += 2;
          } else {
            const last = numAt(a[i + 1]);
            const v = numAt(a[i + 2]);
            if (last === null || v === null) return null;
            for (let c = first; c <= last; c++) widths.set(c, v);
            i += 3;
          }
        }
      }
      return { kind: 'cid', defaultWidth: numAt(cid.get(PDFName.of('DW'))) ?? 1000, widths };
    }
    if (subtype !== 'Type1' && subtype !== 'TrueType' && subtype !== 'MMType1') return null;
    const widths = look(doc, font.get(PDFName.of('Widths')));
    const firstChar = numAt(font.get(PDFName.of('FirstChar')));
    if (!(widths instanceof PDFArray) || firstChar === null) return null;
    const descriptor = look(doc, font.get(PDFName.of('FontDescriptor')));
    const missingWidth = descriptor instanceof PDFDict ? numAt(descriptor.get(PDFName.of('MissingWidth'))) ?? 0 : 0;
    return { kind: 'simple', firstChar, widths: widths.asArray().map((x) => numAt(x) ?? missingWidth), missingWidth };
  };
  const nameOf2 = (d: PDFDict, key: string): string | null => {
    const v = look(doc, d.get(PDFName.of(key)));
    return v instanceof PDFName ? v.decodeText() : null;
  };
  return (font) => {
    if (!cache.has(font)) cache.set(font, read(font));
    return cache.get(font) ?? null;
  };
}

/** The MCID of an MCR dictionary on this page, or null. */
function mcrMcid(doc: PDFDocument, v: PDFDict, pageRef: PDFRef): number | null {
  const mcid = look(doc, v.get(PDFName.of('MCID')));
  const pg = v.get(PDFName.of('Pg'));
  if (!(mcid instanceof PDFNumber) || (pg instanceof PDFRef && pg !== pageRef && pg.toString() !== pageRef.toString())) return null;
  return mcid.asNumber();
}

/** A /Link element inside the table's one cell, and the MCIDs it owns on this page. */
interface CellLink { ref: PDFRef; dict: PDFDict; mcids: number[] }

/** A /Link's own MCIDs on this page (its OBJRs skipped). Null when it holds anything else, or no text here. */
function linkMcids(doc: PDFDocument, link: PDFDict, pageRef: PDFRef): number[] | null {
  const out: number[] = [];
  for (const kid of kids(doc, link)) {
    const v = look(doc, kid);
    if (v instanceof PDFNumber) { out.push(v.asNumber()); continue; }
    if (!(v instanceof PDFDict) || nameOf(doc, v) !== null) return null;
    const type = look(doc, v.get(PDFName.of('Type')));
    if (type instanceof PDFName && type.decodeText() === 'OBJR') continue;
    const m = mcrMcid(doc, v, pageRef);
    if (m === null) return null;
    out.push(m);
  }
  return out.length > 0 ? out : null;
}

/**
 * What a cell's /K holds: integers or MCR dictionaries on this page, and
 * /Link elements holding only their own such marked content. `mcids` covers
 * both. Null on anything else.
 */
function cellContent(doc: PDFDocument, cell: PDFDict, pageRef: PDFRef): { mcids: number[]; links: CellLink[] } | null {
  const mcids: number[] = [];
  const links: CellLink[] = [];
  for (const kid of kids(doc, cell)) {
    const v = look(doc, kid);
    if (v instanceof PDFNumber) { mcids.push(v.asNumber()); continue; }
    if (!(v instanceof PDFDict)) return null;
    const name = nameOf(doc, v);
    if (name === 'Link' && kid instanceof PDFRef) {
      const own = linkMcids(doc, v, pageRef);
      if (!own) return null;
      links.push({ ref: kid, dict: v, mcids: own });
      mcids.push(...own);
      continue;
    }
    if (name !== null) return null; // another child element, not marked content
    const m = mcrMcid(doc, v, pageRef);
    if (m === null) return null;
    mcids.push(m);
  }
  return { mcids, links };
}

export function applyTableGrid(doc: PDFDocument, issue: AuditIssue, deps: TableGridWriterDeps): TableStructFixOutcome {
  const fail = (error: string): TableStructFixOutcome => ({ success: false, before: 'one-cell table', after: 'unchanged', error });
  const plan = issue.tableGridData;
  if (!plan || plan.mode !== 'grid') return fail('No grid plan for this table');
  const objNum = parseTableStructElementId(issue.element);
  const pageNumber = issue.pageNumber;
  if (objNum === null || !pageNumber || pageNumber < 1 || pageNumber > doc.getPageCount()) return fail(`Unrecognised table element "${issue.element}"`);

  const tableRef = PDFRef.of(objNum, 0);
  const table = doc.context.lookup(tableRef);
  if (!(table instanceof PDFDict) || nameOf(doc, table) !== 'Table') return fail(`No /Table element with object number ${objNum}`);
  const pageRef = doc.getPage(pageNumber - 1).ref;

  // Shape: captions plus exactly one TR holding exactly one TD with only this page's marked content.
  const tableKids = kids(doc, table);
  const rowIdx = tableKids.findIndex((k) => { const d = look(doc, k); return d instanceof PDFDict && nameOf(doc, d) === 'TR'; });
  const others = tableKids.filter((_, i) => i !== rowIdx).map((k) => look(doc, k));
  if (rowIdx < 0 || others.some((d) => !(d instanceof PDFDict) || nameOf(doc, d) !== 'Caption')) return fail('Table is not a single row (plus captions)');
  const oldRowRef = tableKids[rowIdx];
  const oldRow = look(doc, oldRowRef);
  if (!(oldRowRef instanceof PDFRef) || !(oldRow instanceof PDFDict)) return fail('Table row is not an indirect element');
  const rowKids = kids(doc, oldRow);
  const oldCell = look(doc, rowKids[0]);
  const oldCellRef = rowKids[0];
  if (rowKids.length !== 1 || !(oldCellRef instanceof PDFRef) || !(oldCell instanceof PDFDict) || nameOf(doc, oldCell) !== 'TD') return fail('Table row is not a single TD');
  const held = cellContent(doc, oldCell, pageRef);
  const mcids = held?.mcids;
  if (!held || !mcids || mcids.length !== plan.mcids.length || [...mcids].sort((a, b) => a - b).some((m, i) => m !== plan.mcids[i])) {
    return fail('Table cell no longer holds the planned marked content');
  }
  const linkOf = new Map<number, CellLink>();
  for (const l of held.links) for (const m of l.mcids) linkOf.set(m, l);

  // The rebuild replaces the page's whole /Contents with what it read: a
  // segment that could not be decoded would be dropped from the page.
  if (pageContentDecodeIncomplete(doc, pageNumber)) return fail(`Page ${pageNumber} has a content stream that could not be fully decoded`);
  const original = decodePageContent(doc, pageNumber);
  if (!original) return fail(`Page ${pageNumber} has no content stream`);
  if (plan.spanFingerprints) {
    const now = mcidSpanFingerprints(original, plan.mcids);
    if (now.some((f, i) => f !== plan.spanFingerprints?.[i])) return fail('Page content changed since the audit');
  }
  const split = planGridSplit(original, plan, buildFontMetrics(doc, pageNumber));
  if (!split.ok) return fail(split.error);
  // Each link lands whole in one cell.
  const linkCell = new Map<CellLink, string>();
  for (const s of split.spans) {
    const link = linkOf.get(s.mcid);
    if (!link) continue;
    const key = s.firstCell.join(',');
    if (s.cuts.length > 0 || (linkCell.has(link) && linkCell.get(link) !== key)) return fail('A link\'s text would be split between table cells');
    linkCell.set(link, key);
  }
  if (held.links.some((l) => !linkCell.has(l))) return fail('A link\'s text was not found in the table\'s marked content');

  const pageArr = deps.pageParentArray(doc, pageNumber);
  if (!pageArr) return fail(`Page ${pageNumber} has no ParentTree array`);
  for (const m of plan.mcids) {
    const slot = pageArr.size() > m ? pageArr.get(m) : undefined;
    const owner = linkOf.get(m)?.ref ?? oldCellRef;
    if (!(slot instanceof PDFRef) || slot.toString() !== owner.toString()) {
      return fail(`ParentTree slot ${m} does not point at the ${linkOf.has(m) ? 'link' : 'table cell'}`);
    }
  }

  // MCIDs per cell, in content order. The single allocation call for this
  // fix. It runs before anything on the page or in the tree is changed, so
  // when it throws there is nothing of this table's to roll back: decline.
  let next: number;
  try {
    next = deps.nextMcid(doc, pageNumber);
  } catch (err) {
    return fail(`No MCID can be allocated on page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const pieces: Array<{ offset: number; mcid: number; cell: GridCell; isNew: boolean }> = [];
  for (const s of split.spans) {
    pieces.push({ offset: s.start, mcid: s.mcid, cell: s.firstCell, isNew: false });
    for (const c of s.cuts) pieces.push({ offset: c.offset, mcid: next++, cell: c.cell, isNew: true });
  }
  pieces.sort((a, b) => a.offset - b.offset);
  const nRows = plan.rows.length;
  const nCols = plan.columnStarts.length;
  // A cell's /K, in content order: its MCIDs, and each link it holds (once, where its text starts).
  const byCell = new Map<string, Array<number | PDFRef>>();
  for (const p of pieces) {
    const key = p.cell.join(',');
    const link = p.isNew ? undefined : linkOf.get(p.mcid);
    const owned = byCell.get(key) ?? [];
    if (!link) owned.push(p.mcid);
    else if (!owned.includes(link.ref)) owned.push(link.ref);
    byCell.set(key, owned);
  }
  for (let r = 0; r < nRows; r++) {
    if (![...Array(nCols).keys()].some((c) => byCell.has(`${r},${c}`))) return fail(`Planned row ${r} received no text`);
  }

  // Snapshot for rollback.
  const page = doc.getPage(pageNumber - 1);
  const originalContents = page.node.get(PDFName.of('Contents'));
  const originalTableK = table.get(PDFName.of('K'));
  const originalRowK = oldRow.get(PDFName.of('K'));
  const originalRowP = oldRow.get(PDFName.of('P'));
  const originalCellK = oldCell.get(PDFName.of('K'));
  const originalCellP = oldCell.get(PDFName.of('P'));
  const arrSize = pageArr.size();
  const slotBackup = plan.mcids.map((m) => [m, pageArr.get(m)] as const);
  const linkParentBackup = held.links.map((l) => [l.dict, l.dict.get(PDFName.of('P'))] as const);
  const treeSnapshot = deps.snapshotParentTree(doc);
  const created: PDFRef[] = [];
  const rollback = (error: string): TableStructFixOutcome => {
    if (originalContents !== undefined) page.node.set(PDFName.of('Contents'), originalContents);
    else writePageContent(doc, pageNumber, original);
    treeSnapshot?.restore();
    while (pageArr.size() > arrSize) pageArr.remove(pageArr.size() - 1);
    for (const [m, v] of slotBackup) pageArr.set(m, v);
    if (originalTableK !== undefined) table.set(PDFName.of('K'), originalTableK); else table.delete(PDFName.of('K'));
    if (originalRowK !== undefined) oldRow.set(PDFName.of('K'), originalRowK);
    if (originalRowP !== undefined) oldRow.set(PDFName.of('P'), originalRowP);
    if (originalCellK !== undefined) oldCell.set(PDFName.of('K'), originalCellK);
    if (originalCellP !== undefined) oldCell.set(PDFName.of('P'), originalCellP);
    for (const [link, p] of linkParentBackup) {
      if (p !== undefined) link.set(PDFName.of('P'), p); else link.delete(PDFName.of('P'));
    }
    for (const ref of created) {
      const d = doc.context.lookup(ref);
      if (d instanceof PDFDict) { d.delete(PDFName.of('K')); d.delete(PDFName.of('P')); }
    }
    return fail(error);
  };

  try {
    // Content: close the running sequence and open the next cell's, at each cut.
    let content = original;
    for (const p of [...pieces].filter((x) => x.isNew).sort((a, b) => b.offset - a.offset)) {
      const role = p.cell[0] === 0 ? 'TH' : 'TD';
      content = `${content.slice(0, p.offset)}\nEMC /${role} <</MCID ${p.mcid}>> BDC\n${content.slice(p.offset)}`;
    }
    writePageContent(doc, pageNumber, content);

    const cellRefs = new Map<string, PDFRef>();
    const rowRefs: PDFRef[] = [];
    for (let r = 0; r < nRows; r++) {
      const row = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), P: tableRef, Pg: pageRef }) as PDFDict;
      const rowRef = doc.context.register(row);
      created.push(rowRef);
      rowRefs.push(rowRef);
      const cells: PDFRef[] = [];
      for (let c = 0; c < nCols; c++) {
        const cell = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(r === 0 ? 'TH' : 'TD'), P: rowRef, Pg: pageRef }) as PDFDict;
        const owned = byCell.get(`${r},${c}`);
        if (owned) cell.set(PDFName.of('K'), doc.context.obj(owned.map((m) => (typeof m === 'number' ? PDFNumber.of(m) : m))));
        if (r === 0) setTableAttribute(doc, cell, 'Scope', PDFName.of('Column'));
        const cellRef = doc.context.register(cell);
        created.push(cellRef);
        cells.push(cellRef);
        cellRefs.set(`${r},${c}`, cellRef);
      }
      row.set(PDFName.of('K'), doc.context.obj(cells));
    }
    const newTableK = [...tableKids.slice(0, rowIdx), ...rowRefs, ...tableKids.slice(rowIdx + 1)];
    table.set(PDFName.of('K'), doc.context.obj(newTableK));
    oldRow.delete(PDFName.of('K'));
    oldRow.delete(PDFName.of('P'));
    oldCell.delete(PDFName.of('K'));
    oldCell.delete(PDFName.of('P'));
    for (const [link, key] of linkCell) link.dict.set(PDFName.of('P'), cellRefs.get(key) as PDFRef);

    // A link's MCIDs keep their slots: they still belong to the link.
    for (const p of pieces) {
      if (!p.isNew && !linkOf.has(p.mcid)) pageArr.set(p.mcid, cellRefs.get(p.cell.join(',')) as PDFRef);
    }
    deps.extendParentTree(doc, pageNumber, pieces.filter((p) => p.isNew).map((p) => ({ mcid: p.mcid, structElementRef: cellRefs.get(p.cell.join(',')) as PDFRef })));
    if (!deps.isReachableFromRoot(doc, rowRefs[0])) throw new Error('Rebuilt rows are not reachable from the structure tree root');
  } catch (err) {
    return rollback(err instanceof Error ? err.message : String(err));
  }

  const added = pieces.filter((p) => p.isNew).length;
  return {
    success: true,
    before: 'one-cell table (every row in one TD)',
    after: `Rebuilt as ${nRows} rows x ${nCols} columns from the page's rules and header: row 0 as TH (Scope Column); ${added} marked-content split(s), no text moved`,
  };
}
