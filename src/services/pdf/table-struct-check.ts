/**
 * Structure-tree-native table checks and fixes (QC Theme E, items 1 and 2).
 *
 * Why this exists alongside structure-analyzer.service.ts's table analysis:
 * that path only validates /Table elements it can pair with a layout-detected
 * text block (analyzeTables returns `structureMatched` tables only), skips a
 * /Table that is the single (non-array) /K child of its parent, ignores the
 * RoleMap, and seeds "has header row" from bold text in the layout -- so a
 * tagged table with zero TH and a bold first line is never flagged. On T1
 * all three real tables (each nested as the sole child of a P-mapped
 * InDesign paragraph tag) shipped with no TH and no Summary, and Ninja's
 * report never mentioned them (F-14). This module walks the structure tree
 * directly and sees every /Table.
 *
 * Detection is pure (no mutation). The fixers (applyTableStructHeaders,
 * applyTableStructSummary, applyTrailingSourceNoteMove) re-find their
 * table by object number at apply time, never trusting cached positions.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRef } from 'pdf-lib';
import { decodePageContent, extractMcidText } from './pdf-content-stream-io';
import { isValidStructureTag } from './structure-tag-inventory.service';
import { getResolvedTableAttribute, getTableAttribute, getTableTextAttribute, setTableAttribute, setTableSummaryAttribute } from './table-attributes';

export const TABLE_STRUCT_NO_HEADERS_CODE = 'TABLE-STRUCT-NO-HEADERS';
export const TABLE_STRUCT_SUMMARY_MISSING_CODE = 'TABLE-STRUCT-SUMMARY-MISSING';
export const TABLE_STRUCT_TRAILING_NOTE_CODE = 'TABLE-STRUCT-TRAILING-NOTE';

/** `table-struct_r{objectNumber}` -- the issue element id both fixers resolve. */
export function tableStructElementId(ref: PDFRef): string {
  return `table-struct_r${ref.objectNumber}`;
}

export function parseTableStructElementId(id: string | undefined): number | null {
  const m = id?.match(/^table-struct_r(\d+)$/);
  return m ? parseInt(m[1], 10) : null;
}

export interface StructTableCell {
  ref: PDFRef | null;
  dict: PDFDict;
  /** Raw /S without the leading slash, e.g. 'TD' or an InDesign custom tag. */
  rawTag: string;
  /** RoleMap-resolved standard role ('TH' or 'TD'). */
  role: 'TH' | 'TD';
  rowIndex: number;
  /** Logical column, accounting for ColSpan of earlier cells in the row (not RowSpan). */
  colIndex: number;
  colSpan: number;
  text: string;
}

export interface StructTable {
  ref: PDFRef;
  dict: PDFDict;
  pageNumber: number | null;
  /**
   * The `table_p{page}_{index}` id the older layout-based table issues use
   * for this same element (index among literal /Table elements on the page,
   * page from the element's own or shallowest-subtree /Pg -- the rule
   * findTargetTable and pdf-table-header-scope.validator share), or null
   * when that rule can't address it (custom tag, or no /Pg anywhere).
   */
  legacyId: string | null;
  rows: StructTableCell[][];
  thCount: number;
  /** Summary from the /Table-owner attribute (what checkers read), or null. */
  summary: string | null;
  /** A "Table N ..." caption found for this table, or null. */
  caption: string | null;
}

export interface HeaderPlan {
  /** Promote row 0 to TH, Scope Column. */
  headerRow: boolean;
  /** Promote column 0 of every data row to TH, Scope Row. */
  headerColumn: boolean;
}

// "Table 6.1", "Table 12", "TABLE 3-2" at the start of a caption.
const CAPTION_RE = /^\s*table\s+\d+(?:[.\-–]\d+)*\b/i;
const MAX_CAPTION_CHARS = 300;
// A data cell that is a mark or a number, not prose: ticks, crosses, dashes,
// short codes, numbers, percentages, currency.
const MARK_OR_NUMBER_RE = /^[\s\d.,%$€£¥+\-–—()/:]*$/;
const MAX_MARK_CHARS = 3;

export type Ctx = {
  doc: PDFDocument;
  roleMap: Map<string, string>;
  pageByRef: Map<string, number>;
  contentCache: Map<number, string | null>;
};

/** A fresh Ctx for a single table lookup, without findStructTables' own full-document walk. */
export function buildTableRowContext(doc: PDFDocument): Ctx {
  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const rootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  const root = rootRaw ? doc.context.lookup(rootRaw) : undefined;
  const roleMap = root instanceof PDFDict ? readRoleMap(doc, root) : new Map<string, string>();
  return { doc, roleMap, pageByRef, contentCache: new Map() };
}

function lookup(doc: PDFDocument, obj: PDFObject | undefined): PDFObject | undefined {
  return obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
}

function kids(doc: PDFDocument, node: PDFDict): PDFObject[] {
  const k = node.get(PDFName.of('K'));
  if (k === undefined) return [];
  const resolved = lookup(doc, k);
  // A single struct child may be stored as a ref (resolving to a dict) -- keep the ref.
  if (resolved instanceof PDFArray) return resolved.asArray();
  return [k];
}

function rawTagOf(node: PDFDict): string | null {
  const s = node.get(PDFName.of('S'));
  return s instanceof PDFName ? s.toString().replace(/^\//, '') : null;
}

export function resolveRole(ctx: Ctx, raw: string): string {
  let name = raw;
  const seen = new Set<string>();
  while (!isValidStructureTag(name) && ctx.roleMap.has(name) && !seen.has(name)) {
    seen.add(name);
    name = ctx.roleMap.get(name)!;
  }
  return name;
}

export function readRoleMap(doc: PDFDocument, root: PDFDict): Map<string, string> {
  const out = new Map<string, string>();
  const rm = lookup(doc, root.get(PDFName.of('RoleMap')));
  if (!(rm instanceof PDFDict)) return out;
  for (const [k, v] of rm.entries()) {
    const target = lookup(doc, v);
    if (target instanceof PDFName) out.set(k.toString().replace(/^\//, ''), target.toString().replace(/^\//, ''));
  }
  return out;
}

function pageNumberOf(ctx: Ctx, pg: PDFObject | undefined): number | null {
  return pg instanceof PDFRef ? ctx.pageByRef.get(pg.toString()) ?? null : null;
}

/** Own /Pg, else the shallowest /Pg in the subtree (level by level) -- same rule as resolveElementPageRef. */
function ownOrSubtreePage(ctx: Ctx, node: PDFDict, depth = 6): number | null {
  const own = pageNumberOf(ctx, node.get(PDFName.of('Pg')));
  if (own !== null) return own;
  let level: PDFDict[] = [node];
  for (let d = 0; d < depth && level.length > 0; d++) {
    const next: PDFDict[] = [];
    for (const n of level) {
      for (const kid of kids(ctx.doc, n)) {
        const c = lookup(ctx.doc, kid);
        if (c instanceof PDFDict) next.push(c);
      }
    }
    for (const c of next) {
      const p = pageNumberOf(ctx, c.get(PDFName.of('Pg')));
      if (p !== null) return p;
    }
    level = next;
  }
  return null;
}

function pageContent(ctx: Ctx, page: number): string | null {
  if (!ctx.contentCache.has(page)) {
    let content: string | null = null;
    try {
      content = decodePageContent(ctx.doc, page);
    } catch {
      content = null;
    }
    ctx.contentCache.set(page, content);
  }
  return ctx.contentCache.get(page) ?? null;
}

/** Text under a struct element: its MCIDs (and nested elements') in /K order, via the page content streams. */
function elementText(ctx: Ctx, node: PDFDict, inheritedPage: number | null, depth = 0): string {
  if (depth > 12) return '';
  const page = pageNumberOf(ctx, node.get(PDFName.of('Pg'))) ?? inheritedPage;
  const parts: string[] = [];
  for (const kid of kids(ctx.doc, node)) {
    const k = lookup(ctx.doc, kid);
    if (k instanceof PDFNumber) {
      const content = page !== null ? pageContent(ctx, page) : null;
      if (content) parts.push(extractMcidText(content, k.asNumber()));
    } else if (k instanceof PDFDict) {
      const mcid = k.get(PDFName.of('MCID'));
      if (mcid instanceof PDFNumber) {
        const mcrPage = pageNumberOf(ctx, k.get(PDFName.of('Pg'))) ?? page;
        const content = mcrPage !== null ? pageContent(ctx, mcrPage) : null;
        if (content) parts.push(extractMcidText(content, mcid.asNumber()));
      } else if (k.get(PDFName.of('S')) !== undefined) {
        parts.push(elementText(ctx, k, page, depth + 1));
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function colSpanOf(ctx: Ctx, cell: PDFDict): number {
  const v = lookup(ctx.doc, getTableAttribute(ctx.doc, cell, 'ColSpan'));
  const n = v instanceof PDFNumber ? v.asNumber() : 1;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** Every TR under `table` (direct, or nested in THead/TBody/TFoot), with colSpan-aware colIndex and cell text. */
export function collectRows(ctx: Ctx, table: PDFDict, page: number | null): StructTableCell[][] {
  const rows: StructTableCell[][] = [];
  const visitRowContainer = (node: PDFDict, depth: number): void => {
    for (const kid of kids(ctx.doc, node)) {
      const child = lookup(ctx.doc, kid);
      if (!(child instanceof PDFDict)) continue;
      const raw = rawTagOf(child);
      if (!raw) continue;
      const role = resolveRole(ctx, raw);
      if ((role === 'THead' || role === 'TBody' || role === 'TFoot') && depth < 2) {
        visitRowContainer(child, depth + 1);
      } else if (role === 'TR') {
        const rowIndex = rows.length;
        const row: StructTableCell[] = [];
        let col = 0;
        for (const cellKid of kids(ctx.doc, child)) {
          const cell = lookup(ctx.doc, cellKid);
          if (!(cell instanceof PDFDict)) continue;
          const cellRaw = rawTagOf(cell);
          if (!cellRaw) continue;
          const cellRole = resolveRole(ctx, cellRaw);
          if (cellRole !== 'TH' && cellRole !== 'TD') continue;
          const colSpan = colSpanOf(ctx, cell);
          row.push({
            ref: cellKid instanceof PDFRef ? cellKid : null,
            dict: cell,
            rawTag: cellRaw,
            role: cellRole,
            rowIndex,
            colIndex: col,
            colSpan,
            text: elementText(ctx, cell, pageNumberOf(ctx, child.get(PDFName.of('Pg'))) ?? page),
          });
          col += colSpan;
        }
        rows.push(row);
      }
    }
  };
  visitRowContainer(table, 0);
  return rows;
}

/** A legible "Table N" caption: printable text, not a decode artefact. */
function legibleCaption(text: string): string | null {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!CAPTION_RE.test(t)) return null;
  const printable = [...t].filter((ch) => ch >= ' ' && ch !== '�').length;
  if (printable / t.length < 0.95) return null;
  return t.length > MAX_CAPTION_CHARS ? `${t.slice(0, MAX_CAPTION_CHARS - 1).trimEnd()}…` : t;
}

type Frame = { node: PDFDict; parent: Frame | null; structSiblings: PDFDict[]; index: number; page: number | null };

/**
 * The table's caption: a /Caption child of the table, else the nearest
 * struct sibling (preceding first, then following) whose text starts
 * "Table N", looked for at the table's own level and then at each wrapper
 * level above it while the table is its wrapper's only struct child (T1's
 * tables sit alone inside a P-mapped InDesign paragraph tag, with the
 * caption as that paragraph's preceding sibling).
 */
function findCaption(ctx: Ctx, frame: Frame): string | null {
  for (const kid of kids(ctx.doc, frame.node)) {
    const c = lookup(ctx.doc, kid);
    if (c instanceof PDFDict && rawTagOf(c) && resolveRole(ctx, rawTagOf(c)!) === 'Caption') {
      const cap = legibleCaption(elementText(ctx, c, frame.page));
      if (cap) return cap;
    }
  }
  let f: Frame | null = frame;
  for (let level = 0; f && level < 4; level++) {
    const order = [f.index - 1, f.index + 1];
    for (const i of order) {
      const sib = f.structSiblings[i];
      if (!sib) continue;
      const cap = legibleCaption(elementText(ctx, sib, f.page));
      if (cap) return cap;
    }
    // Climb only through a wrapper whose sole struct child is this node.
    if (!f.parent || f.structSiblings.length !== 1) break;
    f = f.parent;
  }
  return null;
}

/** Every /Table element (RoleMap-resolved) in document order. */
export function findStructTables(doc: PDFDocument): StructTable[] {
  const rootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  const root = lookup(doc, rootRaw);
  if (!(root instanceof PDFDict)) return [];

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const ctx: Ctx = { doc, roleMap: readRoleMap(doc, root), pageByRef, contentCache: new Map() };

  const tables: StructTable[] = [];
  const legacyIndexByPage = new Map<number, number>();
  const seen = new Set<string>();

  const visitChildren = (parentFrame: Frame | null, node: PDFDict, page: number | null, depth: number): void => {
    if (depth > 64) return;
    const structKids: Array<{ dict: PDFDict; ref: PDFRef | null }> = [];
    for (const kid of kids(doc, node)) {
      const c = lookup(doc, kid);
      if (!(c instanceof PDFDict) || !rawTagOf(c)) continue;
      if (kid instanceof PDFRef) {
        if (seen.has(kid.toString())) continue;
        seen.add(kid.toString());
      }
      structKids.push({ dict: c, ref: kid instanceof PDFRef ? kid : null });
    }
    const siblings = structKids.map((k) => k.dict);
    structKids.forEach(({ dict, ref }, index) => {
      const childPage = pageNumberOf(ctx, dict.get(PDFName.of('Pg'))) ?? page;
      const frame: Frame = { node: dict, parent: parentFrame, structSiblings: siblings, index, page: childPage };
      const raw = rawTagOf(dict)!;
      if (resolveRole(ctx, raw) === 'Table' && ref) {
        const ownPage = ownOrSubtreePage(ctx, dict);
        let legacyId: string | null = null;
        if (raw === 'Table' && ownPage !== null) {
          const idx = legacyIndexByPage.get(ownPage) ?? 0;
          legacyIndexByPage.set(ownPage, idx + 1);
          legacyId = `table_p${ownPage}_${idx}`;
        }
        const tablePage = ownPage ?? childPage;
        const rows = collectRows(ctx, dict, tablePage);
        tables.push({
          ref,
          dict,
          pageNumber: tablePage,
          legacyId,
          rows,
          thCount: rows.reduce((n, r) => n + r.filter((c) => c.role === 'TH').length, 0),
          summary: getTableTextAttribute(doc, dict, 'Summary'),
          caption: findCaption(ctx, { ...frame, page: tablePage }),
        });
      }
      visitChildren(frame, dict, childPage, depth + 1);
    });
  };

  visitChildren(null, root, null, 0);
  return tables;
}

export function logicalWidth(row: StructTableCell[]): number {
  return row.reduce((w, c) => w + c.colSpan, 0);
}

/**
 * True when the tagged table is a regular grid whose first row can be
 * promoted to headers: at least two rows, the same number of cells in every
 * row, no cell spanning rows or columns (through its /A or a /ClassMap
 * class; an unreadable class declines), no TH anywhere yet, and a letter in
 * every first-row cell (a row of numbers or blanks is data, not labels).
 * Read-only.
 */
export function isRegularGridWithLabelledFirstRow(doc: PDFDocument, rows: StructTableCell[][]): boolean {
  if (rows.length < 2) return false;
  const width = rows[0].length;
  if (width === 0) return false;
  // A span may come from the cell's own /A or from a class its /C names
  // (the root /ClassMap). A class that can't be read counts as a span: the
  // grid is then not known to be regular, and the table stays manual.
  const spans = (cell: StructTableCell, key: 'RowSpan' | 'ColSpan'): boolean => {
    const { value, unresolved } = getResolvedTableAttribute(doc, cell.dict, key);
    if (unresolved) return true;
    const v = lookup(doc, value);
    return v instanceof PDFNumber && v.asNumber() > 1;
  };
  for (const row of rows) {
    if (row.length !== width) return false;
    for (const cell of row) {
      if (cell.role !== 'TD' || cell.colSpan !== 1 || spans(cell, 'RowSpan') || spans(cell, 'ColSpan')) return false;
    }
  }
  return rows[0].every((c) => /\p{L}/u.test(c.text));
}

/**
 * A layout-detected table's rows and columns, taken from its tags when it
 * was matched to a /Table element (the layout clustering can merge or split
 * columns), else from the layout.
 */
export function tableShapeFromTags(table: {
  rowCount: number;
  columnCount: number;
  structureMatched?: boolean;
  structureEffectiveRowCount?: number;
  structureEffectiveColumnCount?: number;
}): { rowCount: number; columnCount: number; fromTags: boolean } {
  if (table.structureMatched && table.structureEffectiveRowCount != null && table.structureEffectiveColumnCount != null) {
    return { rowCount: table.structureEffectiveRowCount, columnCount: table.structureEffectiveColumnCount, fromTags: true };
  }
  return { rowCount: table.rowCount, columnCount: table.columnCount, fromTags: false };
}

/**
 * Picks the header-row index for a table with no TH, by span-adjusted
 * (ColSpan-aware) width rather than raw per-row cell count -- a row's
 * logicalWidth can disagree with its raw cell count whenever an EARLIER
 * row holds RowSpan cells this row doesn't repeat (the real repro: a
 * table where row 0 has 5 real cells, 2 of them RowSpan=4, and every body
 * row has only 3 real cells -- a raw-count mode would wrongly match a
 * body row). Also the single shared picker used by both
 * fixSimpleTableHeaders (pdf-structure-writer.service.ts) and
 * planTableHeaders below -- deliberately ONE implementation, not two kept
 * in sync by hand.
 *
 * Searches only the first `maxLeadingRowsToSkip` rows for the first whose
 * logicalWidth equals the table's own max logicalWidth across ALL
 * non-empty rows (the table's true column count) -- the same leading-rows
 * bound fixSimpleTableHeaders has always used (real data: most genuine
 * header rows sit within the first few rows; a later row is never
 * considered a header candidate, however wide). Returns null when no row
 * in range matches -- refuses rather than guesses.
 */
export function pickHeaderRowIndex(rows: StructTableCell[][], maxLeadingRowsToSkip = 4): number | null {
  const nonEmpty = rows.filter((r) => r.length > 0);
  if (nonEmpty.length === 0) return null;
  const width = Math.max(...nonEmpty.map(logicalWidth));
  for (let i = 0; i < Math.min(rows.length, maxLeadingRowsToSkip); i++) {
    if (rows[i].length > 0 && logicalWidth(rows[i]) === width) return i;
  }
  return null;
}

/**
 * Decides which headers a table with no TH should get, or null when the
 * shape gives no safe basis (left as guidance for an operator).
 *
 * Row 0 is a header row when the table has at least one data row and every
 * row-0 cell has text and row 0 spans the table's full width. A trailing
 * single full-width row (a source note, e.g. "Adapted from...") is not a
 * data row.
 *
 * Column 0 is also a header column when every data row starts with a text
 * label and every other data cell is a mark or a number (at most a few
 * characters) -- a tick-mark comparison matrix, whose cells are ticks
 * under row and column labels. A table of prose cells never qualifies: there
 * column 0 is as likely to be data as a label.
 */
/** Non-empty rows, the table's logical width, and the data rows below `headerRowIndex` (trailing full-width notes excluded). */
function headerAndDataRows(
  allRows: StructTableCell[][],
  headerRowIndex = 0,
): { rows: StructTableCell[][]; width: number; dataRows: StructTableCell[][] } {
  const rows = allRows.filter((r) => r.length > 0);
  const width = rows.length > 0 ? Math.max(...rows.map(logicalWidth)) : 0;
  let dataRows = rows.slice(headerRowIndex + 1);
  while (dataRows.length > 0) {
    const last = dataRows[dataRows.length - 1];
    if (last.length === 1 && last[0].colSpan >= width && width > 1) dataRows = dataRows.slice(0, -1);
    else break;
  }
  return { rows, width, dataRows };
}

/**
 * Whether the first column is ALSO a header column, given the rows below
 * `headerRowIndex` are the real data rows: every one starts with a text
 * label and every other data cell is a mark or a number (at most a few
 * characters) -- a tick-mark comparison matrix, whose cells are ticks
 * under row and column labels. A table of prose cells never
 * qualifies: there column 0 is as likely to be data as a label. The one
 * shared implementation planTableHeaders and fixSimpleTableHeaders
 * (pdf-structure-writer.service.ts) both call, generalized to an
 * arbitrary header-row index since fixSimpleTableHeaders' own header row
 * is not always row 0 (see pickHeaderRowIndex's own doc comment).
 *
 * Returns the resolved `dataRows` alongside the verdict so a caller that
 * promotes column 0 acts on the EXACT rows this decision was based on
 * (trailing full-width note row(s) already excluded), instead of
 * re-deriving "what are the data rows" a second time and risking it
 * disagreeing with the rows actually checked here.
 */
export function pickHeaderColumn(
  rows: StructTableCell[][],
  headerRowIndex: number,
): { headerColumn: boolean; dataRows: StructTableCell[][] } {
  const { width, dataRows } = headerAndDataRows(rows, headerRowIndex);
  if (dataRows.length === 0) return { headerColumn: false, dataRows };

  const labelled = dataRows.every((r) => r[0] && r[0].colIndex === 0 && /\p{L}/u.test(r[0].text));
  const others = dataRows.flatMap((r) => r.slice(1));
  const marksOnly =
    others.length > 0 &&
    others.every((c) => {
      const t = c.text.trim();
      return t.length <= MAX_MARK_CHARS || MARK_OR_NUMBER_RE.test(t);
    });
  return { headerColumn: width > 1 && labelled && marksOnly, dataRows };
}

export function planTableHeaders(table: StructTable): HeaderPlan | null {
  const { rows, dataRows } = headerAndDataRows(table.rows, 0);
  if (rows.length < 2) return null;
  if (dataRows.length === 0) return null;

  // Row 0 only (maxLeadingRowsToSkip=1) -- this planner, unlike
  // fixSimpleTableHeaders, has never considered a later row a header
  // candidate, only whether row 0 itself qualifies.
  if (pickHeaderRowIndex(rows, 1) !== 0) return null;
  const header = rows[0];
  if (!header.every((c) => c.text.trim().length > 0)) return null;

  return { headerRow: true, headerColumn: pickHeaderColumn(rows, 0).headerColumn };
}

export interface TableStructFixOutcome {
  success: boolean;
  before: string;
  after: string;
  error?: string;
}

function findByObjectNumber(doc: PDFDocument, objNum: number): StructTable | null {
  return findStructTables(doc).find((t) => t.ref.objectNumber === objNum) ?? null;
}

function promote(doc: PDFDocument, cell: StructTableCell, scope: 'Row' | 'Column'): void {
  cell.dict.set(PDFName.of('S'), PDFName.of('TH'));
  setTableAttribute(doc, cell.dict, 'Scope', PDFName.of(scope));
}

/** Promotes header cells per planTableHeaders, writing Scope on each. Idempotent. */
export function applyTableStructHeaders(doc: PDFDocument, elementId: string | undefined): TableStructFixOutcome {
  const objNum = parseTableStructElementId(elementId);
  if (objNum === null) {
    return { success: false, before: 'unknown', after: 'unknown', error: `Unrecognised table element id "${elementId}"` };
  }
  const table = findByObjectNumber(doc, objNum);
  if (!table) return { success: false, before: 'unknown', after: 'unknown', error: `No /Table element with object number ${objNum}` };
  if (table.thCount > 0) {
    return { success: true, before: `${table.thCount} header cell(s)`, after: 'Table already has header cells; nothing changed' };
  }
  const plan = planTableHeaders(table);
  if (!plan) {
    return { success: false, before: 'no header cells', after: 'unchanged', error: 'Table shape gives no safe basis for choosing header cells' };
  }

  const { rows, dataRows } = headerAndDataRows(table.rows);
  let promoted = 0;
  for (const cell of rows[0]) {
    promote(doc, cell, 'Column');
    promoted++;
  }
  if (plan.headerColumn) {
    // Data rows only: a trailing full-width source note labels nothing.
    for (const row of dataRows) {
      const first = row[0];
      if (first && first.colIndex === 0 && first.role === 'TD' && /\p{L}/u.test(first.text)) {
        promote(doc, first, 'Row');
        promoted++;
      }
    }
  }
  return {
    success: true,
    before: 'no header cells (every cell TD)',
    after: `Promoted ${promoted} cell(s) to TH: row 0 (Scope Column)${plan.headerColumn ? ' and column 0 (Scope Row)' : ''}`,
  };
}

/** Writes the Summary into the table's /Table-owner attribute (and drops a legacy direct /Summary key). */
export function applyTableStructSummary(doc: PDFDocument, elementId: string | undefined, summary: string | null | undefined): TableStructFixOutcome {
  const objNum = parseTableStructElementId(elementId);
  if (objNum === null) {
    return { success: false, before: 'unknown', after: 'unknown', error: `Unrecognised table element id "${elementId}"` };
  }
  const text = summary?.trim();
  if (!text) return { success: false, before: 'unknown', after: 'unknown', error: 'No summary text to write' };
  const table = findByObjectNumber(doc, objNum);
  if (!table) return { success: false, before: 'unknown', after: 'unknown', error: `No /Table element with object number ${objNum}` };
  const before = setTableSummaryAttribute(doc, table.dict, text);
  return { success: true, before: before ?? 'None', after: text };
}

/** A trailing single-cell or lone-full-width-cell row's text, e.g. "Adapted from a 2019 industry survey of..." or "Source: company records." -- never a broader "this looks like a footnote" guess. */
export const SOURCE_NOTE_RE = /^(adapted from|source:|note:)/i;

/**
 * The one cell carrying `row`'s real content, when `row` qualifies as a
 * source/attribution note eligible to move out of its table (F-16):
 * either a single-cell row (one TD/TH, no siblings), or a row with
 * exactly one non-empty cell whose own colSpan equals the table's width
 * (any sibling cells are empty either way) -- AND that cell's text
 * matches SOURCE_NOTE_RE. A last row with more than one non-empty cell
 * never qualifies, even when one of those cells happens to start with a
 * similar word: real multi-cell data is never this shape.
 */
export function sourceNoteCell(row: StructTableCell[], width: number): StructTableCell | null {
  if (row.length === 0) return null;
  if (row.length === 1) {
    return SOURCE_NOTE_RE.test(row[0].text.trim()) ? row[0] : null;
  }
  const nonEmpty = row.filter((c) => c.text.trim().length > 0);
  if (nonEmpty.length !== 1 || nonEmpty[0].colSpan !== width) return null;
  return SOURCE_NOTE_RE.test(nonEmpty[0].text.trim()) ? nonEmpty[0] : null;
}

/**
 * Whether `table`'s LAST row is a source-note row eligible for
 * applyTrailingSourceNoteMove, and if so the cell carrying its content.
 *
 * The table's width comes from every OTHER row, never the candidate row
 * itself: a real note row with padding cells alongside its one real cell
 * (the "exactly one non-empty cell ... all other cells in that row empty"
 * shape) has a logicalWidth of its own that over-counts the padding on
 * top of the one cell's full-width ColSpan -- counting the candidate row
 * in the max would inflate "the table's width" to that over-count and
 * then compare the cell's ColSpan against ITS OWN inflated total, never
 * matching. The table's real width is whatever its header/data rows
 * already agree on.
 */
export function planTrailingSourceNoteMove(table: StructTable): StructTableCell | null {
  const rows = table.rows.filter((r) => r.length > 0);
  if (rows.length < 2) return null;
  const width = Math.max(...rows.slice(0, -1).map(logicalWidth));
  return sourceNoteCell(rows[rows.length - 1], width);
}

/** True when parentRef's own /K (array or promoted bare ref) already contains targetRef -- the shape both insertIntoKidsAfterLocal and removeFromKidsLocal below require to succeed. */
function kArrayContains(doc: PDFDocument, parentRef: PDFRef, targetRef: PDFRef): boolean {
  const parent = doc.context.lookup(parentRef);
  if (!(parent instanceof PDFDict)) return false;
  const k = parent.get(PDFName.of('K'));
  if (k instanceof PDFRef && k.objectNumber === targetRef.objectNumber) return true;
  const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  return kResolved instanceof PDFArray && kResolved.asArray().some((item) => item instanceof PDFRef && item.objectNumber === targetRef.objectNumber);
}

/**
 * Local mirror of pdf-structure-writer.service.ts's own insertIntoKidsAfter
 * -- this module's two fixers (applyTableStructHeaders,
 * applyTableStructSummary above) already mutate the struct tree directly
 * rather than delegating to that service, so this stays here too. Caller
 * must confirm kArrayContains(doc, parentRef, afterRef) first.
 */
function insertIntoKidsAfterLocal(doc: PDFDocument, parentRef: PDFRef, afterRef: PDFRef, newRef: PDFRef): void {
  const parent = doc.context.lookup(parentRef) as PDFDict;
  const k = parent.get(PDFName.of('K'));
  if (k instanceof PDFRef && k.objectNumber === afterRef.objectNumber) {
    parent.set(PDFName.of('K'), doc.context.obj([afterRef, newRef]));
    return;
  }
  const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  const arr = (kResolved as PDFArray).asArray();
  const idx = arr.findIndex((item) => item instanceof PDFRef && item.objectNumber === afterRef.objectNumber);
  (kResolved as PDFArray).insert(idx + 1, newRef);
}

/** Local mirror of pdf-structure-writer.service.ts's own removeFromKids -- see insertIntoKidsAfterLocal's doc comment for why this stays here. Caller must confirm kArrayContains(doc, parentRef, targetRef) first. */
function removeFromKidsLocal(doc: PDFDocument, parentRef: PDFRef, targetRef: PDFRef): void {
  const parent = doc.context.lookup(parentRef) as PDFDict;
  const k = parent.get(PDFName.of('K'));
  const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  const filtered = (kResolved as PDFArray).asArray().filter((item) => !(item instanceof PDFRef && item.objectNumber === targetRef.objectNumber));
  parent.set(PDFName.of('K'), doc.context.obj(filtered));
}

/**
 * Finds the table's own struct-tree parent (where the relocated note
 * lands, right after the table), and the last row's TR + its immediate
 * container (the table itself, or a nested THead/TBody/TFoot) -- everything
 * applyTrailingSourceNoteMove needs, re-found by object number rather than
 * trusting any cached position (same discipline as findByObjectNumber).
 * Mirrors collectRows' own THead/TBody/TFoot walk, since StructTable.rows
 * doesn't carry TR refs or container refs, only decoded cells.
 */
function locateLastRow(doc: PDFDocument, ctx: Ctx, tableRef: PDFRef): { tableParentRef: PDFRef; trRef: PDFRef; trContainerRef: PDFRef } | null {
  const rootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  if (!(rootRaw instanceof PDFRef)) return null;
  const root = doc.context.lookup(rootRaw);
  if (!(root instanceof PDFDict)) return null;

  let tableParentRef: PDFRef | null = null;
  let tableDict: PDFDict | null = null;
  const findParent = (node: PDFDict, nodeRef: PDFRef, depth: number): boolean => {
    if (depth > 64) return false;
    for (const kid of kids(doc, node)) {
      if (!(kid instanceof PDFRef)) continue;
      const c = lookup(doc, kid);
      if (!(c instanceof PDFDict)) continue;
      if (kid.objectNumber === tableRef.objectNumber) {
        tableParentRef = nodeRef;
        tableDict = c;
        return true;
      }
      if (findParent(c, kid, depth + 1)) return true;
    }
    return false;
  };
  if (!findParent(root, rootRaw, 0) || !tableParentRef || !tableDict) return null;

  let trRef: PDFRef | null = null;
  let trContainerRef: PDFRef | null = null;
  const visitRows = (containerDict: PDFDict, containerRef: PDFRef, depth: number): void => {
    for (const kid of kids(doc, containerDict)) {
      if (!(kid instanceof PDFRef)) continue;
      const child = lookup(doc, kid);
      if (!(child instanceof PDFDict)) continue;
      const raw = rawTagOf(child);
      if (!raw) continue;
      const role = resolveRole(ctx, raw);
      if ((role === 'THead' || role === 'TBody' || role === 'TFoot') && depth < 2) {
        visitRows(child, kid, depth + 1);
      } else if (role === 'TR') {
        trRef = kid;
        trContainerRef = containerRef;
      }
    }
  };
  visitRows(tableDict, tableRef, 0);
  if (!trRef || !trContainerRef) return null;
  return { tableParentRef, trRef, trContainerRef };
}

/** Whether `tableDict` already has a direct Caption child (checked at the table's own /K level only -- a caption found by findCaption's sibling-climbing search doesn't count: that's a different struct element entirely, outside the table). */
function tableHasCaptionChild(doc: PDFDocument, ctx: Ctx, tableDict: PDFDict): boolean {
  for (const kid of kids(doc, tableDict)) {
    const c = lookup(doc, kid);
    if (!(c instanceof PDFDict)) continue;
    const raw = rawTagOf(c);
    if (raw && resolveRole(ctx, raw) === 'Caption') return true;
  }
  return false;
}

/** Appends newRef as parentRef's own new LAST kid, promoting a bare /K ref (or absent /K) to an array when needed. Local mirror of insertIntoKidsAfterLocal/removeFromKidsLocal above, for the same reason. */
function appendToKidsLocal(doc: PDFDocument, parentRef: PDFRef, newRef: PDFRef): void {
  const parent = doc.context.lookup(parentRef) as PDFDict;
  const k = parent.get(PDFName.of('K'));
  const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  if (kResolved instanceof PDFArray) {
    kResolved.push(newRef);
    return;
  }
  if (k !== undefined) {
    parent.set(PDFName.of('K'), doc.context.obj([k, newRef]));
    return;
  }
  parent.set(PDFName.of('K'), newRef);
}

/**
 * Moves a table's trailing source/attribution note row out of the table's
 * rows -- not just excluded from data-row consideration the way
 * headerAndDataRows already is (that only affects header-row/header-column
 * detection, no struct-tree mutation).
 *
 * When the table has no Caption of its own yet, the note cell is RETAGGED
 * TD/TH -> Caption and becomes the Table's own new LAST child (PDF/UA
 * allows Caption as a Table's first or last child) -- this is what PAC
 * 2026 wants: a /P sitting inside the table's ruled visual frame reads as
 * "Possibly inappropriate use of a P structure element", where a Caption
 * in that same visual position is the semantically correct tag. When the
 * table already has a Caption (never two on one Table), this falls back to
 * the original behaviour: renamed TD/TH -> P, relocated as a sibling
 * placed immediately after the table in the table's own parent's /K.
 *
 * Either way the cell is relocated IN PLACE (same struct element object,
 * only its /S and /P change); MCID bindings on it are untouched (same
 * MCID-safe convention as pdf-structure-writer.service.ts's own
 * renameElement), so /ParentTree -- which resolves content MCIDs straight
 * to the owning element's own object, never by walking /P -- keeps
 * resolving to this same element with no new wiring needed. The row's
 * remaining (always-empty) sibling cells, and the now-empty TR, are
 * discarded with it.
 *
 * All K-array preconditions are checked BEFORE any mutation (same
 * preflight-before-mutation discipline as the Tables effort's PR #552):
 * a late failure here would otherwise leave the note cell renamed and
 * detached from the row but not yet re-attached anywhere.
 */
export function applyTrailingSourceNoteMove(doc: PDFDocument, elementId: string | undefined): TableStructFixOutcome {
  const objNum = parseTableStructElementId(elementId);
  if (objNum === null) {
    return { success: false, before: 'unknown', after: 'unknown', error: `Unrecognised table element id "${elementId}"` };
  }
  const table = findByObjectNumber(doc, objNum);
  if (!table) return { success: false, before: 'unknown', after: 'unknown', error: `No /Table element with object number ${objNum}` };

  const noteCell = planTrailingSourceNoteMove(table);
  if (!noteCell || !noteCell.ref) {
    return { success: false, before: 'unknown', after: 'unchanged', error: "Table's last row is not a trailing source-note row eligible to move" };
  }

  const ctx = buildTableRowContext(doc);
  const location = locateLastRow(doc, ctx, table.ref);
  if (!location) {
    return { success: false, before: 'unknown', after: 'unchanged', error: "Could not locate the table's parent or the row's own container in the structure tree" };
  }
  const { tableParentRef, trRef, trContainerRef } = location;

  if (!kArrayContains(doc, tableParentRef, table.ref)) {
    return { success: false, before: 'unknown', after: 'unchanged', error: "Table's own parent /K does not contain the table -- cannot position the new P" };
  }
  if (!kArrayContains(doc, trContainerRef, trRef)) {
    return { success: false, before: 'unknown', after: 'unchanged', error: "Row's container /K is not an array -- cannot safely remove the row" };
  }

  const asCaption = !tableHasCaptionChild(doc, ctx, table.dict);

  removeFromKidsLocal(doc, trContainerRef, trRef);
  const noteDict = doc.context.lookup(noteCell.ref);
  if (noteDict instanceof PDFDict) {
    noteDict.set(PDFName.of('S'), PDFName.of(asCaption ? 'Caption' : 'P'));
    noteDict.set(PDFName.of('P'), asCaption ? table.ref : tableParentRef);
    noteDict.delete(PDFName.of('A'));
  }
  if (asCaption) {
    appendToKidsLocal(doc, table.ref, noteCell.ref);
  } else {
    insertIntoKidsAfterLocal(doc, tableParentRef, table.ref, noteCell.ref);
  }

  return {
    success: true,
    before: 'Trailing row inside the Table, tagged as a table cell',
    after: asCaption
      ? "Retagged as a Caption and moved to become the Table's own last child"
      : 'Moved out of the Table into a P sibling placed immediately after it',
  };
}

/**
 * What a TABLE-STRUCT-* issue should become, decided from the table as it
 * stands (no AI): a deterministic header promotion, header guidance, a
 * caption-based summary, or the cell text for an AI-drafted summary that an
 * operator must review. Never a filler summary ("a table with N rows").
 */
export type TableStructSuggestionInput =
  | { kind: 'header-fix'; plan: HeaderPlan; table: StructTable }
  | { kind: 'header-guidance'; table: StructTable }
  | { kind: 'summary-caption'; caption: string; table: StructTable }
  | { kind: 'summary-draft'; tableText: string; table: StructTable }
  | { kind: 'summary-guidance'; table: StructTable }
  | { kind: 'trailing-note-move'; cell: StructTableCell; table: StructTable };

export function planTableStructSuggestion(
  doc: PDFDocument,
  code: string,
  elementId: string | undefined,
): TableStructSuggestionInput | null {
  const objNum = parseTableStructElementId(elementId);
  if (objNum === null) return null;
  const table = findByObjectNumber(doc, objNum);
  if (!table) return null;

  if (code === TABLE_STRUCT_NO_HEADERS_CODE) {
    if (table.thCount > 0) return null;
    const plan = planTableHeaders(table);
    return plan ? { kind: 'header-fix', plan, table } : { kind: 'header-guidance', table };
  }
  if (code === TABLE_STRUCT_SUMMARY_MISSING_CODE) {
    if (table.summary) return null;
    if (table.caption) return { kind: 'summary-caption', caption: table.caption, table };
    const hasText = table.rows.some((r) => r.some((c) => c.text.trim().length > 0));
    return hasText ? { kind: 'summary-draft', tableText: tableAsText(table), table } : { kind: 'summary-guidance', table };
  }
  if (code === TABLE_STRUCT_TRAILING_NOTE_CODE) {
    const cell = planTrailingSourceNoteMove(table);
    return cell ? { kind: 'trailing-note-move', cell, table } : null;
  }
  return null;
}

/** Plain-text rendering of a table's cells, row by row, for drafting a summary or description. */
export function tableAsText(table: StructTable, maxChars = 4000): string {
  const lines = table.rows
    .filter((r) => r.length > 0)
    .map((r, i) => `Row ${i + 1}: ${r.map((c) => `${c.role === 'TH' ? '[header] ' : ''}${c.text || '(empty)'}`).join(' | ')}`);
  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n…` : out;
}
