/**
 * planLayoutTableRows: rows for a layout table whose entries wrap over
 * several printed lines (a two-column glossary set with a hanging indent).
 *
 * Synthetic fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { planLayoutTableRows } from '../../../../src/services/pdf/layout-table-rows';
import type { TableInfo, TableCell, TextItem } from '../../../../src/services/pdf/structure-analyzer.service';

function item(x: number, y: number, text: string, size = 10): TextItem {
  return {
    text, pageNumber: 1,
    position: { x, y: 0, width: text.length * size * 0.5, height: size },
    font: { name: 'F1', size, isBold: false, isItalic: false },
    transform: [size, 0, 0, size, x, y],
  };
}

/** One printed line per entry of `lines`: its items by column, as the layout detector assigns them. */
function layoutTable(lines: Array<Array<TextItem[] | null>>, columnCount = 2): TableInfo {
  const cells: TableCell[] = [];
  lines.forEach((cols, row) => cols.forEach((items, column) => {
    if (!items) return;
    cells.push({
      row, column, isHeader: false, rowSpan: 1, colSpan: 1,
      text: items.map(i => i.text).join(' '),
      anchor: { x: items[0].position.x, baselineY: items[0].transform[5] },
      sourceItems: items,
    });
  }));
  return {
    id: 'table_p1_0', pageNumber: 1, rowCount: lines.length, columnCount,
    position: { x: 0, y: 0, width: 500, height: 600 },
    hasHeaderRow: true, hasHeaderColumn: false, hasSummary: false, cells, issues: [], isAccessible: false,
  };
}

// Column edges 76 and 310; continuation lines indented 3 pt.
const L = 76, R = 310, IND = 3;
const start = (x: number, y: number, t: string) => [item(x, y, t)];
const cont = (x: number, y: number, t: string) => [item(x + IND, y, t)];

/** Title, a header row, then three entries: 2 lines, 1 line, 3 lines on the left / 2 on the right. */
function glossary(): TableInfo {
  return layoutTable([
    [[item(72, 700, 'Word list', 12)], null],
    [start(L, 680, 'Left'), start(R, 680, 'Right')],
    [start(L, 662, 'alpha one'), start(R, 662, 'alfa uno')],
    [cont(L, 650, 'more alpha'), cont(R, 650, 'mas alfa')],
    [start(L, 632, 'beta'), start(R, 632, 'beta dos')],
    [start(L, 614, 'gamma'), start(R, 614, 'gama')],
    [cont(L, 602, 'gamma two'), cont(R, 602, 'gama dos')],
    [cont(L, 590, 'gamma three'), null],
  ]);
}

const shape = (cells: TableCell[]) => cells.map(c => `${c.row},${c.column}${c.isHeader ? 'H' : ''}:${c.text}`);

describe('planLayoutTableRows', () => {
  it('groups wrapped lines into one row per entry, keeps the title outside, and makes the column-naming row a header', () => {
    const plan = planLayoutTableRows(glossary());
    expect(plan.kind).toBe('table');
    if (plan.kind !== 'table') return;
    expect(plan.table.rowCount).toBe(4);
    expect(plan.table.hasHeaderRow).toBe(true);
    expect(plan.table.hasHeaderColumn).toBe(false);
    expect(shape(plan.table.cells)).toEqual([
      '0,0H:Left', '0,1H:Right',
      '1,0:alpha one more alpha', '1,1:alfa uno mas alfa',
      '2,0:beta', '2,1:beta dos',
      '3,0:gamma gamma two gamma three', '3,1:gama gama dos',
    ]);
    expect(plan.before.map(c => c.text)).toEqual(['Word list']);
    expect(plan.printedLines).toBe(7);
    // Every item of a merged cell is kept, in reading order, for content matching.
    const gamma = plan.table.cells.find(c => c.row === 3 && c.column === 0)!;
    expect(gamma.sourceItems?.map(i => i.transform[5])).toEqual([614, 602, 590]);
    expect(gamma.anchor).toEqual({ x: L, baselineY: 614 });
  });

  it('puts the tail of a long line back in its own column (the detector placed it in the next one)', () => {
    const t = glossary();
    // The detector's nearest-column rule put a left-column word at x=270 in column 1.
    const tail = item(270, 662, 'tail');
    const right = t.cells.find(c => c.row === 2 && c.column === 1)!;
    right.sourceItems = [tail, ...right.sourceItems!];
    const plan = planLayoutTableRows(t);
    expect(plan.kind).toBe('table');
    if (plan.kind !== 'table') return;
    expect(plan.table.cells.find(c => c.row === 1 && c.column === 0)!.text).toBe('alpha one tail more alpha');
    expect(plan.table.cells.find(c => c.row === 1 && c.column === 1)!.text).toBe('alfa uno mas alfa');
  });

  it('groups consecutive leading lines of one size into a paragraph, and starts a new one at a size change', () => {
    const t = layoutTable([
      [[item(72, 720, 'Activity', 12)], null],
      [[item(72, 704, 'first line of the box', 11)], null],
      [[item(72, 691, 'second line', 11)], null],
      [[item(72, 670, 'Word list', 12)], null],
      [start(L, 650, 'Left'), start(R, 650, 'Right')],
      [start(L, 632, 'alpha'), start(R, 632, 'alfa')],
      [cont(L, 620, 'more'), cont(R, 620, 'mas')],
      [start(L, 602, 'beta'), start(R, 602, 'beta')],
      [cont(L, 590, 'more'), cont(R, 590, 'mas')],
    ]);
    const plan = planLayoutTableRows(t);
    expect(plan.kind).toBe('table');
    if (plan.kind !== 'table') return;
    expect(plan.before.map(c => c.text)).toEqual(['Activity', 'first line of the box second line', 'Word list']);
    expect(plan.table.rowCount).toBe(3);
  });

  it('leaves an ordinary data table unchanged (every line starts at the column edge)', () => {
    const t = layoutTable([
      [start(L, 680, 'Name'), start(R, 680, 'Age')],
      [start(L, 662, 'Ann'), start(R, 662, '31')],
      [start(L, 644, 'Bo'), start(R, 644, '27')],
    ]);
    expect(planLayoutTableRows(t)).toEqual({ kind: 'unchanged' });
  });

  it('leaves a table with a right-aligned number column unchanged (its x positions are not a hanging indent)', () => {
    const t = layoutTable([
      [start(L, 680, 'Item'), start(R, 680, 'Qty')],
      [start(L, 662, 'pens'), [item(R + 5, 662, '9')]],
      [start(L, 644, 'paper'), [item(R, 644, '120')]],
      [start(L, 626, 'ink'), [item(R + 2.5, 626, '15')]],
      [start(L, 608, 'clips'), [item(R + 5, 608, '7')]],
    ]);
    expect(planLayoutTableRows(t)).toEqual({ kind: 'unchanged' });
  });

  it('leaves a table unchanged when a column has fewer than two indented lines', () => {
    const t = layoutTable([
      [start(L, 680, 'Left'), start(R, 680, 'Right')],
      [start(L, 662, 'alpha'), start(R, 662, 'alfa')],
      [cont(L, 650, 'more'), cont(R, 650, 'mas')],
      [start(L, 632, 'beta'), start(R, 632, 'beta')],
    ]);
    expect(planLayoutTableRows(t)).toEqual({ kind: 'unchanged' });
  });

  it('leaves a table unchanged when indented lines in one column sit at different indents', () => {
    const t = glossary();
    const c = t.cells.find(k => k.row === 6 && k.column === 0)!;
    c.sourceItems = [item(L + 8, 602, 'gamma two')];
    expect(planLayoutTableRows(t)).toEqual({ kind: 'unchanged' });
  });

  it('builds no table when the rows do not line up: each column\'s entries become paragraphs, column by column', () => {
    const t = layoutTable([
      [start(L, 680, 'Left'), start(R, 680, 'Right')],
      [start(L, 662, 'alpha'), start(R, 662, 'alfa')],
      [cont(L, 650, 'more alpha'), cont(R, 650, 'mas')],
      // The left column starts an entry where the right one continues.
      [start(L, 632, 'beta'), cont(R, 632, 'alfa end')],
      [cont(L, 620, 'more beta'), start(R, 620, 'beta')],
    ]);
    const plan = planLayoutTableRows(t);
    expect(plan.kind).toBe('paragraphs');
    if (plan.kind !== 'paragraphs') return;
    expect(plan.reason).toMatch(/do not line up/);
    expect(plan.paragraphs.map(p => p.text)).toEqual([
      'Left', 'alpha more alpha', 'beta more beta',
      'Right', 'alfa mas alfa end', 'beta',
    ]);
    expect(plan.paragraphs.map(p => p.row)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('builds no table when an entry has a cell missing', () => {
    const t = glossary();
    t.cells = t.cells.filter(c => !(c.row === 4 && c.column === 1));
    expect(planLayoutTableRows(t).kind).toBe('paragraphs');
  });

  it('makes no header when the first row does not just name the columns', () => {
    const t = layoutTable([
      [start(L, 680, 'alpha one two three four'), start(R, 680, 'alfa')],
      [cont(L, 668, 'more'), cont(R, 668, 'mas')],
      [start(L, 650, 'beta'), start(R, 650, 'beta')],
      [cont(L, 638, 'more'), cont(R, 638, 'mas')],
    ]);
    const plan = planLayoutTableRows(t);
    expect(plan.kind).toBe('table');
    if (plan.kind !== 'table') return;
    expect(plan.table.hasHeaderRow).toBe(false);
    expect(plan.table.cells.every(c => !c.isHeader)).toBe(true);
    expect(plan.before).toEqual([]);
  });
});
