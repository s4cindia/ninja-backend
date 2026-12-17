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
 * is the box around the text its own elements own on that page, widened to
 * the table's Layout /BBox attribute (on the table's own page) when it has
 * one -- a rebuilt table records its detected extent there, so cell text
 * the rebuild could not place counts even outside the matched text's box.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';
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
  const visited = new Set<PDFDict>();
  const walk = (node: PDFDict, depth: number): void => {
    // Each node once: a /Kids array repeating a reference (or a cycle) must
    // not make the walk exponential.
    if (depth > 32 || visited.has(node)) return;
    visited.add(node);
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
    // Each element once per table: a cycle or a repeated /K entry can't
    // make the walk exponential.
    const seen = new Set<number>([t.ref.objectNumber]);
    const visit = (node: PDFDict, depth: number): void => {
      if (depth > 64) return;
      const k = node.get(PDFName.of('K'));
      const resolved = lookup(doc, k);
      const items = resolved instanceof PDFArray ? resolved.asArray() : k ? [k] : [];
      for (const item of items) {
        if (!(item instanceof PDFRef)) continue;
        const d = doc.context.lookup(item);
        if (!(d instanceof PDFDict) || !d.get(PDFName.of('S')) || seen.has(item.objectNumber)) continue;
        seen.add(item.objectNumber);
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

type Box = [number, number, number, number];

/** The table element's Layout /BBox attribute (/A: a dict or an array of them), if any. */
function layoutBBox(doc: PDFDocument, table: PDFDict): Box | null {
  const a = lookup(doc, table.get(PDFName.of('A')));
  const owners = a instanceof PDFArray ? a.asArray().map(x => lookup(doc, x)) : [a];
  for (const o of owners) {
    if (!(o instanceof PDFDict)) continue;
    const owner = o.get(PDFName.of('O'));
    const bbox = lookup(doc, o.get(PDFName.of('BBox')));
    if (!(owner instanceof PDFName) || owner.decodeText() !== 'Layout' || !(bbox instanceof PDFArray) || bbox.size() !== 4) continue;
    const v = bbox.asArray().map(n => (n instanceof PDFNumber ? n.asNumber() : NaN));
    if (v.some(n => !Number.isFinite(n))) continue;
    return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
  }
  return null;
}

/**
 * MCIDs used inside the page's Form XObjects that carry their own
 * /StructParents. pdfjs reports Form marked content with the same id shape
 * as the page's, so these numbers are ambiguous on this page: runs carrying
 * them are left out (neither table area nor finding).
 */
function formXObjectMcids(doc: PDFDocument, pageNumber: number): Set<number> {
  const out = new Set<number>();
  const resources = doc.getPage(pageNumber - 1).node.Resources();
  const xobjects = resources ? lookup(doc, resources.get(PDFName.of('XObject'))) : undefined;
  if (!(xobjects instanceof PDFDict)) return out;
  for (const [, raw] of xobjects.entries()) {
    const stream = lookup(doc, raw);
    if (!(stream instanceof PDFRawStream)) continue;
    const subtype = stream.dict.get(PDFName.of('Subtype'));
    if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Form' || stream.dict.get(PDFName.of('StructParents')) === undefined) continue;
    let text: string;
    try {
      text = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
    } catch {
      continue;
    }
    for (const m of text.matchAll(/\/MCID\s+(\d+)/g)) out.add(Number(m[1]));
  }
  return out;
}

/** Pages whose /ParentTree slots point into some table: the only pages worth reading text from. */
export function pagesWithTableContent(doc: PDFDocument): number[] {
  const tables = findStructTables(doc);
  if (tables.length === 0) return [];
  const member = tableMembership(doc, tables);
  const pages = new Set<number>();
  for (const [page, arr] of parentTreeArrays(doc)) {
    if (arr.asArray().some(s => s instanceof PDFRef && member.has(s.objectNumber))) pages.add(page);
  }
  // A table with a Layout /BBox has an area even when none of the page's
  // text belongs to it (all of it owned by elements outside the table).
  for (const t of tables) if (t.pageNumber !== null && layoutBBox(doc, t.dict)) pages.add(t.pageNumber);
  return [...pages].sort((a, b) => a - b);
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
  const layoutBoxes = tables.map(t => ({ page: t.pageNumber, box: layoutBBox(doc, t.dict) }));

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
    const ambiguous = formXObjectMcids(doc, page);
    const ownerOf = (mcid: number | null): PDFRef | null => {
      if (mcid === null || mcid < 0 || mcid >= arr.size() || ambiguous.has(mcid)) return null;
      const slot = arr.get(mcid);
      return slot instanceof PDFRef ? slot : null;
    };
    // The area of each table on this page: the box around its own runs.
    const areas = new Map<number, Box>();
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
    layoutBoxes.forEach(({ page: p, box }, index) => {
      if (p !== page || !box) return;
      const a = areas.get(index);
      areas.set(index, a ? [Math.min(a[0], box[0]), Math.min(a[1], box[1]), Math.max(a[2], box[2]), Math.max(a[3], box[3])] : box);
    });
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
