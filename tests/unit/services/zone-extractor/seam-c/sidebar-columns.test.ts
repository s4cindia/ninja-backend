/**
 * Seam-C reading order: a narrow sidebar beside the main column, text zones
 * split at a column gutter, and page numbers the detector labelled as text.
 * Synthetic geometry and synthetic PDFs only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { synthesizeReadingOrder, splitZonesAtTextGutters, type OrderableZone, type TextBox } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import { buildStructTreeFromZones, pageNumberZones } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { serializeStructTreeAsync } from '../../../../../src/services/zone-extractor/struct-tree-serializer';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';
import { decodePageContent } from '../../../../../src/services/pdf/pdf-content-stream-io';

type Z = OrderableZone & { id: string };
const zone = (id: string, x: number, y: number, w: number, h: number, zoneType: CanonicalZoneType = 'paragraph'): Z =>
  ({ id, pageNumber: 1, bbox: { x, y, w, h }, zoneType });
/** Lines of text filling a box, 11 pt apart, 9 pt tall. */
const lines = (x0: number, x1: number, top: number, n: number): TextBox[] =>
  Array.from({ length: n }, (_, k) => ({ x0, x1, y0: top + k * 11, y1: top + k * 11 + 9 }));
const ids = (zones: Z[], text: TextBox[] | null): string[] =>
  synthesizeReadingOrder(zones, undefined, text ? new Map([[1, text]]) : undefined).map((o) => (o.zone as Z).id);

/**
 * A page like a workbook spread: a title across the page, a wide paragraph,
 * then a list down the left column with a short boxed note beside part of it.
 * The note's 12 pt from the list is the only gap, and only over its own
 * height; the wide paragraph above it reaches into that gap.
 */
function sidebarPage(): { zones: Z[]; text: TextBox[] } {
  const zones: Z[] = [];
  const text: TextBox[] = [];
  const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
    zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
    text.push(...lines(x0, x1, top, n));
  };
  add('title', 100, 500, 40, 2, 'section-header');
  add('wide', 72, 330, 80, 6);
  for (let i = 0; i < 8; i++) add(`item${i}`, 86, 300, 160 + i * 40, 3, 'list-item');
  add('noteHead', 342, 480, 200, 1, 'section-header');
  add('noteBody', 342, 520, 220, 4);
  return { zones, text };
}

describe('reading order: a narrow sidebar beside the main column', () => {
  it('reads the main column, then the sidebar (a short column beside part of it)', () => {
    const { zones, text } = sidebarPage();
    expect(ids(zones, text)).toEqual(['title', 'wide', 'item0', 'item1', 'item2', 'item3', 'item4', 'item5', 'item6', 'item7', 'noteHead', 'noteBody']);
  });

  it('without glyph boxes, orders by zone gaps as before (the note interleaves with the list)', () => {
    const { zones } = sidebarPage();
    const got = ids(zones, null);
    expect(got.indexOf('noteHead')).toBeLessThan(got.indexOf('item7'));
  });

  it('is not a column when text overlaps it horizontally over its own height', () => {
    const { zones, text } = sidebarPage();
    // A list line at the note's height runs to x=350, past the note's left edge.
    text.push({ x0: 86, x1: 350, y0: 230, y1: 239 });
    const got = ids(zones, text);
    expect(got.indexOf('noteHead')).toBeLessThan(got.indexOf('item7'));
  });

  it('a narrow item beside the main column (a label, a page number) is not a column', () => {
    const { zones, text } = sidebarPage();
    // The note narrowed to 28 pt of text: under the minimum column width.
    const narrow = (id: string) => zones.find((z) => z.id === id)!;
    narrow('noteHead').bbox.w = 24; narrow('noteBody').bbox.w = 32;
    const kept = text.filter((t) => t.x0 < 342);
    kept.push({ x0: 342, x1: 362, y0: 200, y1: 209 }, ...lines(342, 370, 220, 4));
    const got = ids(zones, kept);
    expect(got.indexOf('noteHead')).toBeLessThan(got.indexOf('item7'));
  });

  it('reads a sidebar on the left after the main column beside it', () => {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    zones.push(zone('title', 70, 40, 470, 20, 'section-header'));
    text.push({ x0: 120, x1: 480, y0: 42, y1: 56 });
    zones.push(zone('wide', 70, 70, 470, 60));
    text.push(...lines(72, 538, 72, 5));
    zones.push(zone('note', 70, 160, 150, 50));
    text.push(...lines(72, 218, 162, 4));
    for (let i = 0; i < 6; i++) { zones.push(zone(`m${i}`, 240, 140 + i * 45, 300, 36)); text.push(...lines(242, 538, 142 + i * 45, 3)); }
    expect(ids(zones, text)).toEqual(['title', 'wide', 'm0', 'm1', 'm2', 'm3', 'm4', 'm5', 'note']);
  });

  it('reads a heading on the sidebar\'s side above all other text before both columns', () => {
    const { zones, text } = sidebarPage();
    // No title or wide paragraph; the first list item reaches near the note, so no zone gap splits the page.
    const z2 = zones.filter((z) => z.id !== 'title' && z.id !== 'wide');
    const t2 = text.filter((t) => t.y0 >= 150);
    const item0 = z2.find((z) => z.id === 'item0')!;
    item0.bbox.w = 338 - item0.bbox.x;
    for (const t of t2) if (t.y0 >= 160 && t.y0 < 190) t.x1 = 334;
    z2.push(zone('over', 340, 98, 160, 13, 'section-header'));
    t2.push({ x0: 342, x1: 498, y0: 100, y1: 109 });
    const got = ids(z2, t2);
    expect(got[0]).toBe('over');
    expect(got.slice(-2)).toEqual(['noteHead', 'noteBody']);
    expect(got.slice(1, -2)).toEqual(['item0', 'item1', 'item2', 'item3', 'item4', 'item5', 'item6', 'item7']);
  });
});

describe('splitZonesAtTextGutters', () => {
  /** Two columns of lines (x 76-300 and 310-530) and a page of zones over them. */
  function twoColumnText(): TextBox[] {
    return [...lines(76, 300, 100, 30), ...lines(310, 530, 100, 30)];
  }

  it('splits a zone holding a line from each column into one zone per column', () => {
    const text = twoColumnText();
    const across = zone('across', 74, 98, 460, 24);
    const out = splitZonesAtTextGutters([across], new Map([[1, text]]));
    expect(out).toHaveLength(2);
    const [l, r] = out;
    expect(l.bbox.x).toBe(74);
    expect(l.bbox.x + l.bbox.w).toBe(305);
    expect(r.bbox.x).toBe(305);
    expect(r.bbox.x + r.bbox.w).toBe(534);
    expect([l.bbox.y, l.bbox.h, r.bbox.y, r.bbox.h]).toEqual([98, 24, 98, 24]);
    expect((l as Z).id).toBe('across');
  });

  it('splits where the zone\'s own text leaves a gap, though the page gutter search let text into the band', () => {
    const text = twoColumnText();
    // One left line ends at 304, inside the band between the columns.
    text[10] = { ...text[10], x1: 304 };
    const out = splitZonesAtTextGutters([zone('z', 74, 208, 460, 14)], new Map([[1, text]]));
    expect(out).toHaveLength(2);
    expect(out[0].bbox.x + out[0].bbox.w).toBe(307);
  });

  it('keeps a zone whose text runs across the gutter (a title) whole', () => {
    const text = [...twoColumnText(), { x0: 120, x1: 480, y0: 60, y1: 74 }];
    const title = zone('title', 110, 58, 380, 18, 'section-header');
    expect(splitZonesAtTextGutters([title], new Map([[1, text]]))).toEqual([title]);
  });

  it('keeps a zone with text on one side only, a table, and every zone on a page without glyph boxes', () => {
    const text = twoColumnText();
    const left = zone('left', 74, 98, 230, 24);
    const table = zone('table', 74, 98, 460, 24, 'table');
    expect(splitZonesAtTextGutters([left, table], new Map([[1, text]]))).toEqual([left, table]);
    const across = zone('across', 74, 98, 460, 24);
    expect(splitZonesAtTextGutters([across])).toEqual([across]);
  });

  it('reads the parts column by column', () => {
    const text = twoColumnText();
    const zones = [zone('top', 74, 98, 460, 112), zone('bottom', 74, 218, 460, 112)];
    const parts = splitZonesAtTextGutters(zones, new Map([[1, text]])).map((z, i) => ({ ...z, id: `${(z as Z).id}-${z.bbox.x < 300 ? 'L' : 'R'}${i}` }));
    expect(synthesizeReadingOrder(parts, undefined, new Map([[1, text]])).map((o) => o.zone.id.split('-')[1][0])).toEqual(['L', 'L', 'R', 'R']);
  });
});

describe('page numbers the detector labelled as text', () => {
  // Page 400 x 600: header band y >= 528, footer band y <= 60 (device space).
  async function pageWith(entries: Array<{ text: string; x: number; y: number; zoneType?: CanonicalZoneType }>) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 600]);
    const zones: OrderableZone[] = [];
    for (const e of entries) {
      page.drawText(e.text, { x: e.x, y: e.y, size: 10, font });
      const w = font.widthOfTextAtSize(e.text, 10);
      zones.push({ pageNumber: 1, zoneType: e.zoneType ?? 'paragraph', bbox: { x: e.x - 1, y: 600 - e.y - 10, w: w + 2, h: 14 } });
    }
    return { doc: await PDFDocument.load(await doc.save()), zones };
  }

  it('marks a lone number or roman numeral in the top or bottom band as pagination', async () => {
    const { doc, zones } = await pageWith([
      { text: 'Body text of the page.', x: 50, y: 300 },
      { text: '47', x: 190, y: 30 },
      { text: 'xii', x: 340, y: 570, zoneType: 'section-header' },
    ]);
    const got = pageNumberZones(doc, zones);
    expect(got.size).toBe(2);
    expect(got.get(zones[1])).toBe('footer');
    expect(got.get(zones[2])).toBe('header');
    expect(got.has(zones[0])).toBe(false);
  });

  it('keeps a number in the body, text with a number in the band, a figure label and non-numeral letters', async () => {
    const { doc, zones } = await pageWith([
      { text: '12', x: 50, y: 300 },
      { text: 'Page 12 of the book', x: 50, y: 30 },
      { text: '3', x: 300, y: 30, zoneType: 'figure' },
      // A lone letter (a figure label) and malformed numerals are not page numbers.
      { text: 'c', x: 340, y: 30 },
      { text: 'ic', x: 340, y: 570 },
      { text: 'iiii', x: 200, y: 570 },
    ]);
    expect(pageNumberZones(doc, zones).size).toBe(0);
  });

  it('never marks a list item, or a number inside a table, figure or list zone', async () => {
    const { doc, zones } = await pageWith([
      { text: '7', x: 60, y: 30, zoneType: 'list-item' },
      { text: '8', x: 150, y: 30 },
      { text: '9', x: 250, y: 30 },
      { text: '10', x: 340, y: 30 },
    ]);
    // Containers around the second, third and fourth numbers (top-left frame).
    zones.push(
      { pageNumber: 1, zoneType: 'table', bbox: { x: 130, y: 540, w: 50, h: 50 } },
      { pageNumber: 1, zoneType: 'figure', bbox: { x: 230, y: 540, w: 50, h: 50 } },
      { pageNumber: 1, zoneType: 'list-item', bbox: { x: 320, y: 540, w: 50, h: 50 } },
    );
    expect(pageNumberZones(doc, zones).size).toBe(0);
  });

  it('the built tree leaves the page number out of the page\'s structure', async () => {
    const { doc, zones } = await pageWith([
      { text: 'First paragraph.', x: 50, y: 400 },
      { text: 'Second paragraph.', x: 50, y: 300 },
      { text: '47', x: 190, y: 30 },
    ]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.pageNumberZones).toBe(1);
    const { tree } = await serializeStructTreeAsync((await doc.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    expect((tree[0].children || []).map((c) => c.tag)).toEqual(['P', 'P']);
  });
});

describe('end to end: a two-column page whose zones each hold a line from both columns', () => {
  it('builds each column\'s text as its own elements, left column first', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    const text: TextBox[] = [];
    const zones: OrderableZone[] = [];
    // Six rows; each row is one zone over a line in each column (x 76 and 310).
    for (let r = 0; r < 6; r++) {
      const y = 700 - r * 40;
      for (const [x, label] of [[76, 'left'], [310, 'right']] as const) {
        page.drawText(`${label} ${r}`, { x, y, size: 10, font });
        text.push({ x0: x, x1: x + 200, y0: 800 - y - 8, y1: 800 - y + 1 });
      }
      zones.push({ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 74, y: 800 - y - 10, w: 440, h: 14 } });
    }
    const loaded = await PDFDocument.load(await doc.save());
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.zonesSplitAtGutters).toBe(6);
    const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    // Each element's text: the line drawn inside its marked content (pdf-lib draws hex strings).
    const content = decodePageContent(loaded, 1)!;
    const lineOf = (mcid: number): string => {
      const span = content.match(new RegExp(`/MCID ${mcid}\\b[^]*?EMC`));
      const hex = span?.[0].match(/<([0-9A-Fa-f]+)>\s*Tj/)?.[1] ?? '';
      return Buffer.from(hex, 'hex').toString('latin1');
    };
    const texts = (tree[0].children || []).map((c) => (c.mcids ?? []).map(lineOf).join(' '));
    expect(texts).toEqual([0, 1, 2, 3, 4, 5].map((r) => `left ${r}`).concat([0, 1, 2, 3, 4, 5].map((r) => `right ${r}`)));
  });
});
