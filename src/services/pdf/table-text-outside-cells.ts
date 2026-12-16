/**
 * QC D-24: text inside a tagged table's area that a structure element
 * outside the table owns. A table rebuild leaves cell text the matcher could
 * not locate with its original element (see buildTableFromLayout), so a
 * screen reader reads it outside the table and the cell reads incomplete;
 * this finds those runs, per table, for a reviewer to move into the cells.
 *
 * Only real content counts: a run is reported when its owner is outside
 * every table, is not (inside) a Caption or an Artifact, the run is not in a
 * running-head band at the top or bottom of the page, and its owner's text
 * on the page is not the table's title ("Table 3.1 ..."). The table's area
 * is the box around the text its own elements own on that page.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRef } from 'pdf-lib';
import { buildTableRowContext, findStructTables, resolveRole, tableStructElementId, type Ctx } from './table-struct-check';

/** One positioned text run from a page, in PDF user space (y up). */
export interface PageTextRun {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Innermost MCID enclosing the run, or null for untagged text. */
  mcid: number | null;
}

export interface TableTextOutsideCellsFinding {
  tableRef: PDFRef;
  elementId: string;
  runs: Array<{ page: number; sample: string }>;
}

/** Top and bottom share of the page treated as running-head bands. */
const RUNNING_HEAD_BAND = 0.06;
const SAMPLE_LENGTH = 40;
const TABLE_TITLE = /^\s*(table|tab\.)\s*[0-9IVXLC]/i;
const TABLE_ROLES = new Set(['Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot']);

function lookup(doc: PDFDocument, obj: PDFObject | undefined): PDFObject | undefined {
  return obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
}

function roleOf(ctx: Ctx, node: PDFDict): string | null {
  const s = node.get(PDFName.of('S'));
  return s instanceof PDFName ? resolveRole(ctx, s.decodeText()) : null;
}

/** Page number -> its /ParentTree array (MCID -> owner), from the number tree. */
function parentTreeArrays(doc: PDFDocument): Map<number, PDFArray> {
  const out = new Map<number, PDFArray>();
  const root = lookup(doc, doc.catalog.get(PDFName.of('StructTreeRoot')));
  const tree = root instanceof PDFDict ? lookup(doc, root.get(PDFName.of('ParentTree'))) : undefined;
  if (!(tree instanceof PDFDict)) return out;
  const byKey = new Map<number, PDFArray>();
  const walk = (node: PDFDict, depth: number): void => {
    if (depth > 32) return;
    const nums = lookup(doc, node.get(PDFName.of('Nums')));
    if (nums instanceof PDFArray) {
      for (let i = 0; i + 1 < nums.size(); i += 2) {
        const k = nums.get(i);
        const v = lookup(doc, nums.get(i + 1));
        if (k instanceof PDFNumber && v instanceof PDFArray) byKey.set(k.asNumber(), v);
      }
    }
    const kids = lookup(doc, node.get(PDFName.of('Kids')));
    if (kids instanceof PDFArray) {
      for (const kid of kids.asArray()) {
        const d = lookup(doc, kid);
        if (d instanceof PDFDict) walk(d, depth + 1);
      }
    }
  };
  walk(tree, 0);
  doc.getPages().forEach((p, i) => {
    const sp = p.node.get(PDFName.of('StructParents'));
    const arr = sp instanceof PDFNumber ? byKey.get(sp.asNumber()) : undefined;
    if (arr) out.set(i + 1, arr);
  });
  return out;
}

/** Object number of every element under each table -> index of that table (innermost table wins). */
function tableMembership(doc: PDFDocument, tables: ReadonlyArray<{ dict: PDFDict; ref: PDFRef }>): Map<number, number> {
  const member = new Map<number, number>();
  tables.forEach((t, index) => {
    const visit = (node: PDFDict, depth: number): void => {
      if (depth > 64) return;
      const k = node.get(PDFName.of('K'));
      const resolved = lookup(doc, k);
      const items = resolved instanceof PDFArray ? resolved.asArray() : k ? [k] : [];
      for (const item of items) {
        if (!(item instanceof PDFRef)) continue;
        const d = doc.context.lookup(item);
        if (!(d instanceof PDFDict) || !d.get(PDFName.of('S'))) continue;
        // Later (deeper) tables overwrite, so a nested table's elements map to it.
        member.set(item.objectNumber, index);
        visit(d, depth + 1);
      }
    };
    member.set(t.ref.objectNumber, index);
    visit(t.dict, 0);
  });
  return member;
}

/** Pages whose /ParentTree slots point into some table: the only pages worth reading text from. */
export function pagesWithTableContent(doc: PDFDocument): number[] {
  const tables = findStructTables(doc);
  if (tables.length === 0) return [];
  const member = tableMembership(doc, tables);
  const pages: number[] = [];
  for (const [page, arr] of parentTreeArrays(doc)) {
    if (arr.asArray().some(s => s instanceof PDFRef && member.has(s.objectNumber))) pages.push(page);
  }
  return pages.sort((a, b) => a - b);
}

export function findTableTextOutsideCells(
  doc: PDFDocument,
  runsByPage: ReadonlyMap<number, readonly PageTextRun[]>,
): TableTextOutsideCellsFinding[] {
  const tables = findStructTables(doc);
  if (tables.length === 0) return [];
  const ctx = buildTableRowContext(doc);
  const member = tableMembership(doc, tables);
  const arrays = parentTreeArrays(doc);

  // Owner classification, cached per object: table index, 'skip' (Caption or
  // Artifact, or a table element of no known table), or 'outside'.
  const classCache = new Map<number, number | 'skip' | 'outside'>();
  const classify = (ref: PDFRef): number | 'skip' | 'outside' => {
    const cached = classCache.get(ref.objectNumber);
    if (cached !== undefined) return cached;
    let result: number | 'skip' | 'outside' = 'outside';
    let node: PDFObject | undefined = doc.context.lookup(ref);
    let nodeRef: PDFRef | undefined = ref;
    for (let depth = 0; depth < 64 && node instanceof PDFDict; depth++) {
      if (nodeRef && member.has(nodeRef.objectNumber)) { result = member.get(nodeRef.objectNumber)!; break; }
      const role = roleOf(ctx, node);
      if (role === 'Caption' || role === 'Artifact') { result = 'skip'; break; }
      if (role && TABLE_ROLES.has(role)) { result = 'skip'; break; }
      const parent = node.get(PDFName.of('P'));
      nodeRef = parent instanceof PDFRef ? parent : undefined;
      node = lookup(doc, parent);
    }
    classCache.set(ref.objectNumber, result);
    return result;
  };

  const runsByTable = new Map<number, Array<{ page: number; sample: string }>>();
  const pageHeights = doc.getPages().map(p => p.getHeight());
  for (const [page, runs] of runsByPage) {
    const arr = arrays.get(page);
    if (!arr) continue;
    const ownerOf = (mcid: number | null): PDFRef | null => {
      if (mcid === null || mcid < 0 || mcid >= arr.size()) return null;
      const slot = arr.get(mcid);
      return slot instanceof PDFRef ? slot : null;
    };
    // The area of each table on this page: the box around its own runs.
    const areas = new Map<number, [number, number, number, number]>();
    const outside: Array<{ run: PageTextRun; owner: PDFRef }> = [];
    for (const run of runs) {
      if (!run.text.trim()) continue;
      const owner = ownerOf(run.mcid);
      if (!owner) continue;
      const cls = classify(owner);
      if (typeof cls === 'number') {
        const a = areas.get(cls);
        areas.set(cls, a ? [Math.min(a[0], run.x0), Math.min(a[1], run.y0), Math.max(a[2], run.x1), Math.max(a[3], run.y1)] : [run.x0, run.y0, run.x1, run.y1]);
      } else if (cls === 'outside') {
        outside.push({ run, owner });
      }
    }
    if (areas.size === 0 || outside.length === 0) continue;
    const height = pageHeights[page - 1] ?? 0;
    const band = height * RUNNING_HEAD_BAND;
    // An owner whose text on this page is the table's title is not stray content.
    const ownerText = new Map<number, string>();
    for (const { run, owner } of outside) ownerText.set(owner.objectNumber, (ownerText.get(owner.objectNumber) ?? '') + run.text);
    for (const { run, owner } of outside) {
      const cx = (run.x0 + run.x1) / 2;
      const cy = (run.y0 + run.y1) / 2;
      if (height > 0 && (cy < band || cy > height - band)) continue;
      if (TABLE_TITLE.test(ownerText.get(owner.objectNumber) ?? '')) continue;
      for (const [index, a] of areas) {
        if (cx > a[0] && cx < a[2] && cy > a[1] && cy < a[3]) {
          const list = runsByTable.get(index) ?? [];
          list.push({ page, sample: run.text.trim().slice(0, SAMPLE_LENGTH) });
          runsByTable.set(index, list);
          break;
        }
      }
    }
  }

  return [...runsByTable].sort((a, b) => a[0] - b[0]).map(([index, runs]) => ({
    tableRef: tables[index].ref,
    elementId: tableStructElementId(tables[index].ref),
    runs,
  }));
}
