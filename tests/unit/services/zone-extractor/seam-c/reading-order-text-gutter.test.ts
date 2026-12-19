/**
 * Reading order with the page's glyph boxes: column gutters found in the
 * text, not between (padded) zone boxes. Synthetic geometry only.
 */
import { describe, it, expect } from 'vitest';
import { synthesizeReadingOrder, findColumnGutters, type OrderableZone, type TextBox } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import { textBoxesFromItems, textExtentReasonable } from '../../../../../src/services/zone-extractor/seam-c/page-text-boxes';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';

const LEAD = 11;
const GLYPH_H = 9;
const LEFT_X = 48;
const COL_W = 240;
/** Paragraph line counts; the right column is out of phase, so no whitespace row crosses the page. */
const LEFT = [5, 4, 6, 3, 5];
const RIGHT = [3, 6, 4, 5, 4];

interface Para { id: string; x: number; top: number; lines: number }
interface Page { zones: Array<OrderableZone & { id: string }>; text: TextBox[] }

function twoColumns(gutter: number, pad: number, { startTop = 100, colW = COL_W } = {}): { paras: Para[]; page: Page } {
  const paras: Para[] = [];
  for (const [col, x, plan] of [['L', LEFT_X, LEFT], ['R', LEFT_X + colW + gutter, RIGHT]] as const) {
    let top = startTop;
    plan.forEach((n, i) => { paras.push({ id: `${col}${i}`, x, top, lines: n }); top += n * LEAD + 8; });
  }
  const page: Page = { zones: [], text: [] };
  for (const p of paras) {
    page.zones.push(zone(p.id, p.x - pad, p.top - pad, colW + 2 * pad, (p.lines - 1) * LEAD + GLYPH_H + 2 * pad));
    for (let k = 0; k < p.lines; k++) page.text.push({ x0: p.x, x1: p.x + colW, y0: p.top + k * LEAD, y1: p.top + k * LEAD + GLYPH_H });
  }
  return { paras, page };
}

function zone(id: string, x: number, y: number, w: number, h: number, zoneType: CanonicalZoneType = 'paragraph'): OrderableZone & { id: string } {
  return { id, pageNumber: 1, bbox: { x, y, w, h }, zoneType };
}

const order = (p: Page, withText = true): string[] =>
  synthesizeReadingOrder(p.zones, undefined, withText ? new Map([[1, p.text]]) : undefined).map((o) => (o.zone as OrderableZone & { id: string }).id);

const COLUMN_MAJOR = ['L0', 'L1', 'L2', 'L3', 'L4', 'R0', 'R1', 'R2', 'R3', 'R4'];

describe('synthesizeReadingOrder with text gutters', () => {
  it('a 12 pt gutter (zones padded 2 pt) reads column by column', () => {
    expect(order(twoColumns(12, 2).page)).toEqual(COLUMN_MAJOR);
  });

  it('zones 8 pt wider than their text on a 28 pt gutter read column by column', () => {
    expect(order(twoColumns(28, 4).page)).toEqual(COLUMN_MAJOR);
  });

  it('a 28 pt gutter with tight zones still reads column by column', () => {
    expect(order(twoColumns(28, 2).page)).toEqual(COLUMN_MAJOR);
  });

  it('full-width zones do not block the split: title, columns above the figure, figure, columns below', () => {
    const { page } = twoColumns(12, 2, { startTop: 100 });
    // A title touching the first paragraphs (no whitespace row under it).
    page.zones.push(zone('title', 46, 84, 496, 16, 'section-header'));
    page.text.push({ x0: 120, x1: 470, y0: 86, y1: 98 });
    // Move every paragraph starting at or below y=200 down by 120 and put a full-width figure (no text) there.
    for (const z of page.zones) if (z.id !== 'title' && z.bbox.y >= 200) z.bbox.y += 120;
    for (const t of page.text) if (t.y0 >= 200) { t.y0 += 120; t.y1 += 120; }
    page.zones.push(zone('figure', 46, 196, 496, 126, 'figure'));
    const got = order(page);
    expect(got[0]).toBe('title');
    const fig = got.indexOf('figure');
    const above = got.slice(1, fig);
    const below = got.slice(fig + 1);
    expect(above.every((id) => page.zones.find((z) => z.id === id)!.bbox.y < 196)).toBe(true);
    expect(below.every((id) => page.zones.find((z) => z.id === id)!.bbox.y > 196)).toBe(true);
    // Each band reads left column before right column.
    for (const part of [above, below]) {
      const firstR = part.findIndex((id) => id.startsWith('R'));
      expect(part.slice(firstR).every((id) => id.startsWith('R'))).toBe(true);
      expect(firstR).toBeGreaterThan(0);
    }
  });

  it('a single column with an indented block is not split', () => {
    const zones = [zone('p0', 48, 100, 500, 53), zone('quote', 90, 160, 420, 53), zone('p1', 48, 220, 500, 53)];
    const text: TextBox[] = [];
    for (const [x0, x1, top] of [[48, 548, 100], [90, 510, 160], [48, 548, 220]]) for (let k = 0; k < 5; k++) text.push({ x0, x1: k === 4 ? x1 - 200 : x1, y0: top + k * LEAD, y1: top + k * LEAD + GLYPH_H });
    expect(order({ zones, text })).toEqual(['p0', 'quote', 'p1']);
  });

  it('a list label column is not a column: each label reads before its item', () => {
    const zones: Array<OrderableZone & { id: string }> = [];
    const text: TextBox[] = [];
    for (let i = 0; i < 6; i++) {
      const top = 100 + i * 30;
      zones.push(zone(`lbl${i}`, 48, top, 8, 10, 'list-item'), zone(`item${i}`, 62, top, 480, 21, 'list-item'));
      text.push({ x0: 49, x1: 54, y0: top, y1: top + 9 }, { x0: 62, x1: 540, y0: top, y1: top + 9 }, { x0: 62, x1: 400, y0: top + 11, y1: top + 20 });
    }
    expect(order({ zones, text })).toEqual(Array.from({ length: 6 }, (_, i) => [`lbl${i}`, `item${i}`]).flat());
  });

  it('a full-width figure whose only text is a label on one side still splits the columns above and below it', () => {
    // Paragraphs starting at y >= 170 move down whole (zone and their own lines), leaving a clean band for the figure.
    const { paras, page } = twoColumns(12, 2, { startTop: 100 });
    const moved = new Set(paras.filter((p) => p.top >= 170).map((p) => p.id));
    const above = paras.filter((p) => !moved.has(p.id));
    const figTop = Math.max(...above.map((p) => p.top + (p.lines - 1) * LEAD + GLYPH_H)) + 6;
    const shift = figTop + 140 - Math.min(...paras.filter((p) => moved.has(p.id)).map((p) => p.top));
    for (const z of page.zones) if (moved.has(z.id)) z.bbox.y += shift;
    const ofMoved = (t: TextBox): boolean =>
      paras.some((p) => moved.has(p.id) && t.x0 === p.x && t.y0 >= p.top && t.y0 < p.top + p.lines * LEAD);
    for (const t of page.text.filter(ofMoved)) { t.y0 += shift; t.y1 += shift; }
    page.zones.push(zone('figure', 46, figTop, 496, 130, 'figure'));
    page.text.push({ x0: 60, x1: 90, y0: figTop + 50, y1: figTop + 58 }); // a short label inside the drawing, left of the gutter
    const got = order(page);
    const fig = got.indexOf('figure');
    expect(got.slice(0, fig).sort()).toEqual(above.map((p) => p.id).sort());
    expect(got.slice(0, fig).findIndex((id) => id.startsWith('R'))).toBe(above.filter((p) => p.id[0] === 'L').length);
    expect(got.slice(fig + 1)).toEqual([...moved].sort((a, b) => (a[0] === b[0] ? Number(a.slice(1)) - Number(b.slice(1)) : a < b ? -1 : 1)));
  });

  it('10,000 per-glyph text items on one page are ordered well within a second', () => {
    // Two columns, a 12 pt gutter at most, 100 lines each of 50 one-glyph items: 10,000 boxes.
    const lead = 7;
    const zones: Array<OrderableZone & { id: string }> = [];
    const text: TextBox[] = [];
    for (const [col, x] of [['L', 48], ['R', 300]] as const) {
      for (let line = 0; line < 100; line++) {
        const top = 40 + line * lead;
        // Per-line shift and varying glyph widths, as real per-glyph text has: ~20,000 distinct x edges.
        let gx = x + ((line * 37) % 11) * 0.137;
        for (let g = 0; g < 50; g++) { const w = 3.6 + ((line * 7 + g * 13) % 9) * 0.1; text.push({ x0: gx, x1: gx + w, y0: top, y1: top + 6 }); gx += w + 0.35; }
      }
      for (let para = 0; para < 10; para++) zones.push(zone(`${col}${para}`, x - 2, 40 + para * 10 * lead - 2, 244, 10 * lead + 2));
    }
    const started = performance.now();
    const got = synthesizeReadingOrder(zones, undefined, new Map([[1, text]])).map((o) => (o.zone as OrderableZone & { id: string }).id);
    const gutters = findColumnGutters(text);
    const ms = performance.now() - started;
    expect(got).toEqual([...Array.from({ length: 10 }, (_, i) => `L${i}`), ...Array.from({ length: 10 }, (_, i) => `R${i}`)]);
    expect(gutters).toHaveLength(1);
    expect(ms).toBeLessThan(1000);
  });

  it('without glyph boxes the zone-gap cut is unchanged (12 pt gutter still interleaves)', () => {
    expect(order(twoColumns(12, 2).page, false)).not.toEqual(COLUMN_MAJOR);
  });
});

describe('textBoxesFromItems', () => {
  it('puts upright items in the top-left frame of the visible box and leaves out rotated ones', () => {
    const view = [10, 20, 622, 812]; // CropBox offset from the MediaBox origin
    const boxes = textBoxesFromItems([
      { str: 'abc', transform: [10, 0, 0, 10, 110, 700], width: 30 },
      { str: 'rot', transform: [0, 10, -10, 0, 300, 400], width: 30 },
      { str: '   ', transform: [10, 0, 0, 10, 110, 600], width: 10 },
    ], view);
    expect(boxes).toEqual([{ x0: 100, x1: 130, y0: 104, y1: 114 }]);
  });
});

describe('degenerate glyph geometry', () => {
  // A text item whose matrix scales it 100,000,000 points tall (a degenerate Tm, as a malformed PDF can have).
  const GIANT = { str: 'x', transform: [10, 0, 0, 100_000_000, 48, 700], width: 10 };
  const VIEW = [0, 0, 612, 792];

  it('an item taller than the page is dropped, and the page still reads column by column', () => {
    const { page } = twoColumns(12, 2);
    // The page's text as pdfjs items (baseline at the box's 80% line), plus the giant one.
    const items = page.text.map((t) => ({ str: 'w', transform: [9, 0, 0, t.y1 - t.y0, t.x0, VIEW[3] - (t.y0 + 0.8 * (t.y1 - t.y0))], width: t.x1 - t.x0 }));
    const boxes = textBoxesFromItems([...items, GIANT], VIEW);
    expect(boxes).toHaveLength(page.text.length);
    expect(boxes.every((t) => t.y1 - t.y0 < 20)).toBe(true);
    expect(textExtentReasonable(boxes, VIEW)).toBe(true);
    expect(order({ zones: page.zones, text: boxes })).toEqual(COLUMN_MAJOR);
  });

  it('a giant box reaching reading order directly allocates no large grid and falls back to zone gaps', () => {
    const { page } = twoColumns(12, 2);
    // Centred on the column text, so it is inside the region the gutter search looks at.
    const text = [...page.text, { x0: 48, x1: 58, y0: 200 - 50_000_000, y1: 200 + 50_000_000 }];
    expect(textExtentReasonable(text, VIEW)).toBe(false);
    const before = process.memoryUsage().arrayBuffers;
    const started = performance.now();
    const got = order({ zones: page.zones, text });
    const ms = performance.now() - started;
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * 1024 * 1024);
    expect(ms).toBeLessThan(1000);
    expect(got).toEqual(order(page, false)); // the zone-gap order, as without glyph boxes
    expect(findColumnGutters(text)).toEqual([]);
  });
});
