/**
 * Rows for a layout-detected table whose entries wrap over several printed
 * lines, such as a two-column glossary (term and definition in one column,
 * its translation in the next).
 *
 * The layout detector (structure-analyzer.service.ts, buildTableCells) makes
 * one row per printed line and puts each text item in the column whose
 * position is nearest. On a glossary set with a hanging indent that gives a
 * row for every wrapped line, an entry split over two or three rows, a one-cell
 * row wherever the two columns wrap differently, and the tail of a long line
 * placed in the next column. A title or a box of text above the list becomes
 * the first rows of the table, so the row naming the columns is not first.
 *
 * planLayoutTableRows regroups such a table:
 *
 *  - Each item goes to the rightmost column whose left edge it reaches.
 *  - A row starts only on a line where every column begins at its left edge.
 *    Indented lines (a hanging indent of 1.5-12 pt, the same in every line of
 *    the column) join the cell above.
 *  - Single-cell lines before the first line holding several columns stay
 *    outside the table, as paragraphs placed before it.
 *  - A first row of single short lines, one per column, names the columns:
 *    it becomes a header row with column scope.
 *  - If the lines still do not line up (one column starts an entry where
 *    another continues one, or an entry has a cell missing), the table is
 *    not built: each column's entries become paragraphs, column by column.
 *
 * It applies only when every column shows that hanging indent on at least
 * two lines, with every line starting at the left edge or at the indent.
 * Any other table is returned unchanged, so ordinary data tables are built
 * exactly as before.
 */

import type { TableCell, TableInfo } from './structure-analyzer.service';
import type { TextItem } from './text-extractor.service';

/** Two x positions closer than this (pt) are the same left edge. */
const EDGE_TOLERANCE_PT = 1;
/** Hanging indent of a continuation line, in pt from the column's edge. */
const MIN_INDENT_PT = 1.5;
const MAX_INDENT_PT = 12;
/** Indented lines a column needs before the table counts as hanging-indent. */
const MIN_CONTINUATION_LINES = 2;
/** A header cell names its column: one line of at most this many words. */
const MAX_HEADER_WORDS = 3;
/** Leading lines one paragraph apart: baseline gap over this many font sizes. */
const PARAGRAPH_GAP_FACTOR = 1.6;

export type LayoutTableRowsPlan =
  | { kind: 'unchanged' }
  | {
      kind: 'table';
      /** The regrouped table: one row per entry. */
      table: TableInfo;
      /** Text before the table (title, box text), one cell per paragraph, in reading order. */
      before: TableCell[];
      printedLines: number;
    }
  | {
      kind: 'paragraphs';
      /** Leading paragraphs, then each column's entries, column by column. */
      paragraphs: TableCell[];
      reason: string;
    };

type Line = { row: number; items: TextItem[] };
type LineCell = { kind: 'start' | 'continuation'; items: TextItem[] };

const baseline = (item: TextItem): number => item.transform?.[5] ?? 0;
const fontSize = (item: TextItem): number =>
  Math.round((Math.hypot(item.transform?.[0] ?? 0, item.transform?.[1] ?? 0) || item.font?.size || 0) * 10) / 10;
const wordCount = (items: readonly TextItem[]): number =>
  items.map(i => i.text).join(' ').trim().split(/\s+/).filter(Boolean).length;

/** Reading order: top line first (PDF y grows upward), then left to right. */
const inReadingOrder = (items: readonly TextItem[]): TextItem[] =>
  [...items].sort((a, b) => (Math.abs(baseline(a) - baseline(b)) > 0.5 ? baseline(b) - baseline(a) : a.position.x - b.position.x));

function makeCell(items: readonly TextItem[], row: number, column: number, isHeader: boolean): TableCell {
  const ordered = inReadingOrder(items);
  const first = ordered[0];
  return {
    row, column,
    text: ordered.map(i => i.text).join(' ').replace(/\s+/g, ' ').trim(),
    isHeader, rowSpan: 1, colSpan: 1,
    anchor: first ? { x: first.position.x, baselineY: baseline(first) } : undefined,
    sourceItems: ordered.length > 0 ? ordered : undefined,
  };
}

/**
 * The left edge of each column: the smallest first-item x that recurs (two
 * or more lines start there), among lines holding several columns.
 */
function columnLeftEdges(lines: readonly Line[], cellsByLine: ReadonlyMap<number, readonly TableCell[]>, columnCount: number): number[] | null {
  const edges: number[] = [];
  for (let c = 0; c < columnCount; c++) {
    const xs: number[] = [];
    for (const line of lines) {
      const cell = cellsByLine.get(line.row)?.find(k => k.column === c);
      const first = cell?.sourceItems?.reduce<TextItem | null>((m, i) => (m === null || i.position.x < m.position.x ? i : m), null);
      if (first) xs.push(first.position.x);
    }
    xs.sort((a, b) => a - b);
    const recurring = xs.find(x => xs.filter(y => Math.abs(y - x) <= EDGE_TOLERANCE_PT).length >= 2);
    if (recurring === undefined) return null;
    edges.push(recurring);
  }
  for (let c = 1; c < edges.length; c++) if (edges[c] <= edges[c - 1] + MAX_INDENT_PT) return null;
  return edges;
}

/** Groups consecutive single-cell lines into paragraphs (same font size, no wide gap). */
function leadingParagraphs(lines: readonly Line[]): TextItem[][] {
  const groups: TextItem[][] = [];
  let prev: { size: number; y: number } | null = null;
  for (const line of lines) {
    const items = inReadingOrder(line.items);
    if (items.length === 0) continue;
    const size = fontSize(items[0]);
    const y = baseline(items[0]);
    const joins = prev !== null && prev.size === size && prev.y - y <= size * PARAGRAPH_GAP_FACTOR;
    if (joins) groups[groups.length - 1].push(...items);
    else groups.push([...items]);
    prev = { size, y };
  }
  return groups;
}

export function planLayoutTableRows(table: TableInfo): LayoutTableRowsPlan {
  const columnCount = table.columnCount;
  if (columnCount < 2 || table.cells.length === 0) return { kind: 'unchanged' };

  const cellsByLine = new Map<number, TableCell[]>();
  for (const cell of table.cells) {
    if (!cell.sourceItems || cell.sourceItems.length === 0) return { kind: 'unchanged' };
    const list = cellsByLine.get(cell.row) ?? [];
    list.push(cell);
    cellsByLine.set(cell.row, list);
  }
  const allLines: Line[] = [...cellsByLine.keys()].sort((a, b) => a - b)
    .map(row => ({ row, items: cellsByLine.get(row)!.flatMap(c => c.sourceItems ?? []) }));

  const firstBody = allLines.findIndex(l => new Set(cellsByLine.get(l.row)!.map(c => c.column)).size >= 2);
  if (firstBody < 0) return { kind: 'unchanged' };
  const leading = allLines.slice(0, firstBody);
  const body = allLines.slice(firstBody);

  const edges = columnLeftEdges(body, cellsByLine, columnCount);
  if (!edges) return { kind: 'unchanged' };

  // Each item to the rightmost column whose left edge it reaches; then each
  // line's cell in each column starts at the edge or at the column's indent.
  const indentOf: Array<number | null> = edges.map(() => null);
  const continuationLines = edges.map(() => 0);
  const lineCells: Array<Array<LineCell | null>> = [];
  for (const line of body) {
    const byColumn: TextItem[][] = edges.map(() => []);
    for (const item of line.items) {
      let c = -1;
      for (let k = 0; k < edges.length; k++) if (item.position.x + EDGE_TOLERANCE_PT >= edges[k]) c = k;
      if (c < 0) return { kind: 'unchanged' };
      byColumn[c].push(item);
    }
    const cells: Array<LineCell | null> = [];
    for (let c = 0; c < edges.length; c++) {
      const items = byColumn[c];
      if (items.length === 0) { cells.push(null); continue; }
      const offset = Math.min(...items.map(i => i.position.x)) - edges[c];
      if (Math.abs(offset) <= EDGE_TOLERANCE_PT) { cells.push({ kind: 'start', items }); continue; }
      if (offset < MIN_INDENT_PT || offset > MAX_INDENT_PT) return { kind: 'unchanged' };
      const indent = indentOf[c];
      if (indent !== null && Math.abs(indent - offset) > EDGE_TOLERANCE_PT) return { kind: 'unchanged' };
      if (indent === null) indentOf[c] = offset;
      continuationLines[c]++;
      cells.push({ kind: 'continuation', items });
    }
    lineCells.push(cells);
  }
  if (continuationLines.some(n => n < MIN_CONTINUATION_LINES)) return { kind: 'unchanged' };

  const before = leadingParagraphs(leading);

  // Rows: a line where every column starts opens a row; a line where every
  // present column continues joins it. Anything else does not line up.
  const rows: TextItem[][][] = [];
  const rowLineCounts: number[][] = [];
  let misaligned: string | null = null;
  for (let i = 0; i < lineCells.length && !misaligned; i++) {
    const cells = lineCells[i];
    const present = cells.filter((x): x is LineCell => x !== null);
    if (present.length === edges.length && present.every(x => x.kind === 'start')) {
      rows.push(cells.map(x => [...x!.items]));
      rowLineCounts.push(cells.map(() => 1));
    } else if (present.every(x => x.kind === 'continuation') && rows.length > 0) {
      cells.forEach((x, c) => {
        if (!x) return;
        rows[rows.length - 1][c].push(...x.items);
        rowLineCounts[rowLineCounts.length - 1][c]++;
      });
    } else {
      misaligned = present.some(x => x.kind === 'start')
        ? 'a line starts an entry in some columns but not in every column'
        : 'a column continues an entry before any entry starts';
    }
  }

  if (misaligned) {
    // Per column: an entry starts at the left edge, indented lines join it.
    const columnEntries: TextItem[][] = [];
    for (let c = 0; c < edges.length; c++) {
      let current: TextItem[] | null = null;
      for (const cells of lineCells) {
        const x = cells[c];
        if (!x) continue;
        if (x.kind === 'start' || current === null) {
          current = [...x.items];
          columnEntries.push(current);
        } else {
          current.push(...x.items);
        }
      }
    }
    const paragraphs = [...before, ...columnEntries].map((items, k) => makeCell(items, k, 0, false));
    return { kind: 'paragraphs', paragraphs, reason: `the rows do not line up after grouping wrapped lines (${misaligned})` };
  }

  const first = rows[0];
  const hasHeaderRow = rows.length > 1
    && rowLineCounts[0].every(n => n === 1)
    && first.every(items => wordCount(items) <= MAX_HEADER_WORDS);

  const cells: TableCell[] = [];
  rows.forEach((row, r) => row.forEach((items, c) => {
    if (items.length > 0) cells.push(makeCell(items, r, c, hasHeaderRow && r === 0));
  }));
  return {
    kind: 'table',
    table: { ...table, rowCount: rows.length, columnCount: edges.length, hasHeaderRow, hasHeaderColumn: false, cells },
    before: before.map((items, k) => makeCell(items, k, 0, false)),
    printedLines: body.length,
  };
}
