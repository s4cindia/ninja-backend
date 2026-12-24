/**
 * Seam-C: figure boxes over prose that cross a column gutter, a heading below
 * both columns of a two-column block, and captions that caption nothing.
 * Synthetic geometry and synthetic PDFs only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, StandardFonts, drawObject, type PDFFont, type PDFPage } from 'pdf-lib';
import { synthesizeReadingOrder, type OrderableZone, type TextBox } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import { buildStructTreeFromZones, captionsAcrossHeadings, captionCheckElements } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { serializeStructTreeAsync } from '../../../../../src/services/zone-extractor/struct-tree-serializer';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';
import { decodePageContent } from '../../../../../src/services/pdf/pdf-content-stream-io';
import { paintedPathBoxes } from '../../../../../src/services/zone-extractor/seam-c/content-stream';

type Z = OrderableZone & { id: string };
const zone = (id: string, x: number, y: number, w: number, h: number, zoneType: CanonicalZoneType = 'paragraph'): Z =>
  ({ id, pageNumber: 1, bbox: { x, y, w, h }, zoneType });
/** Lines of text filling a box, 11 pt apart, 9 pt tall. */
const lines = (x0: number, x1: number, top: number, n: number): TextBox[] =>
  Array.from({ length: n }, (_, k) => ({ x0, x1, y0: top + k * 11, y1: top + k * 11 + 9 }));
const ids = (zones: Z[], text: TextBox[]): string[] =>
  synthesizeReadingOrder(zones, undefined, new Map([[1, text]])).map((o) => (o.zone as Z).id);

/** Text of each top-level element of a built page, read from the marked content its MCIDs cover. */
async function elementTexts(loaded: PDFDocument): Promise<Array<{ tag: string; text: string }>> {
  const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
  const content = decodePageContent(loaded, 1)!;
  const lineOf = (mcid: number): string => {
    const span = content.match(new RegExp(`/MCID ${mcid}\\b[^]*?EMC`));
    return [...(span?.[0].matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g) ?? [])].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join(' ');
  };
  return (tree[0].children || []).map((c) => ({ tag: c.tag, text: (c.mcids ?? []).map(lineOf).join(' ') }));
}

/** Six rows, each two lines in each column (x 76 and 310), all inside one box of the given type per row; `draw` adds paths to each row (y = its first line's baseline). */
async function twoColumnRows(zoneType: CanonicalZoneType, size = 10, tail = '', body = 0, draw?: (page: PDFPage, y: number) => void): Promise<{ loaded: PDFDocument; zones: OrderableZone[]; text: TextBox[] }> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  bodyLines(page, font, body);
  const text: TextBox[] = [];
  const zones: OrderableZone[] = [];
  for (let r = 0; r < 6; r++) {
    const y = 700 - r * 40;
    for (const [x, label] of [[76, 'left'], [310, 'right']] as const) {
      for (const k of [0, 1]) {
        page.drawText(`${label} ${r}${k}${tail}`, { x, y: y - k * 12, size, font });
        text.push({ x0: x, x1: x + 200, y0: 800 - y + k * 12 - 8, y1: 800 - y + k * 12 + 1 });
      }
    }
    zones.push({ pageNumber: 1, zoneType, bbox: { x: 74, y: 800 - y - 10, w: 440, h: 26 } });
    draw?.(page, y);
  }
  return { loaded: await PDFDocument.load(await doc.save()), zones, text };
}

/** Body text below the rows, so the body size is the size most text is set in. */
function bodyLines(page: PDFPage, font: PDFFont, n: number): void {
  for (let k = 0; k < n; k++) page.drawText(`body ${k}`, { x: 76, y: 400 - k * 12, size: 10, font });
}

describe('a figure box over prose that crosses a column gutter', () => {
  it('is split at the gutter like a paragraph, so each column reads in its own column', async () => {
    const { loaded, zones, text } = await twoColumnRows('figure');
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(6);
    expect(result.zonesSplitAtGutters).toBe(6);
    const els = await elementTexts(loaded);
    expect(els.map((e) => e.tag)).toEqual(Array(12).fill('P'));
    const rows = [0, 1, 2, 3, 4, 5];
    expect(els.map((e) => e.text)).toEqual(rows.map((r) => `left ${r}0 left ${r}1`).concat(rows.map((r) => `right ${r}0 right ${r}1`)));
  });

  it('is split too when its text is a block of 60+ characters in a size other than the body\'s', async () => {
    // 8 pt rows over 30 lines of 10 pt body text: not body prose, but a block of text.
    const { loaded, zones, text } = await twoColumnRows('figure', 8, ' aaaa bbbb cccc', 30);
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(6);
    expect(result.zonesSplitAtGutters).toBe(6);
  });

  it('keeps a labelled vector diagram whole and a Figure: its drawing is in no MCID, so the page\'s paths are checked', async () => {
    // Each row: labels on both sides of the gutter, a box round the left label and a stroke joining it to the right one.
    const { loaded, zones, text } = await twoColumnRows('figure', 8, ' aaaa bbbb cccc', 30, (page, y) => {
      page.drawRectangle({ x: 72, y: y - 16, width: 120, height: 26, borderWidth: 1 });
      page.drawLine({ start: { x: 192, y: y - 3 }, end: { x: 308, y: y - 9 }, thickness: 1 });
    });
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
    expect(result.zonesSplitAtGutters).toBe(0);
    // The six rows stay Figures; the body text under them is a P, and its last lines, which run into the
    // footer band with no zone, a second P (band text in no zone is judged, not hidden).
    expect((await elementTexts(loaded)).map((e) => e.tag)).toEqual([...Array(6).fill('Figure'), 'P', 'P']);
  });

  it('keeps a labelled diagram whole when its only drawing is a diagonal connector nearly as wide as the box', async () => {
    const { loaded, zones, text } = await twoColumnRows('figure', 8, ' aaaa bbbb cccc', 30, (page, y) => {
      page.drawLine({ start: { x: 84, y: y + 8 }, end: { x: 504, y: y - 14 }, thickness: 1 });
    });
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
    expect(result.zonesSplitAtGutters).toBe(0);
  });

  /** Rows whose only drawing is in a form XObject in page space: its /BBox is the row, but the unit square sits at the page's corner. */
  async function formRows(): Promise<{ loaded: PDFDocument; zones: OrderableZone[]; text: TextBox[] }> {
    let r = 0;
    return twoColumnRows('figure', 8, ' aaaa bbbb cccc', 30, (page, y) => {
      const name = `Fm${r++}`;
      const form = page.doc.context.stream(`100 ${y - 10} m 180 ${y + 5} l 230 ${y - 10} l S`, { Type: 'XObject', Subtype: 'Form', BBox: [90, y - 14, 240, y + 8] });
      page.node.setXObject(PDFName.of(name), page.doc.context.register(form));
      page.pushOperators(drawObject(name));
    });
  }

  it('keeps a labelled diagram whole when its form XObject\'s resources are inherited from the page tree', async () => {
    const { loaded: built, zones, text } = await formRows();
    const leaf = built.getPage(0).node;
    leaf.Parent().set(PDFName.of('Resources'), leaf.get(PDFName.of('Resources'))!);
    leaf.delete(PDFName.of('Resources'));
    const loaded = await PDFDocument.load(await built.save());
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
  });

  it('keeps a labelled diagram whole when its only drawing is a thin diagonal across the box (not a rule)', async () => {
    const { loaded, zones, text } = await twoColumnRows('figure', 8, ' aaaa bbbb cccc', 30, (page, y) => {
      page.drawLine({ start: { x: 84, y: y }, end: { x: 504, y: y - 1.5 }, thickness: 0.5 });
    });
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
  });

  it('keeps a labelled diagram whole when it is drawn in a form XObject the unit square would place off the figure box', async () => {
    const { loaded, zones, text } = await formRows();
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
    expect(result.zonesSplitAtGutters).toBe(0);
  });

  it('bounds a rectangle drawn under a rotated CTM by all four corners (a diamond is not a thin rule)', () => {
    const c = Math.SQRT1_2;
    const [box] = paintedPathBoxes(`q ${c} ${c} ${-c} ${c} 300 300 cm 0 0 20 20 re S Q`);
    expect(box.x1 - box.x0).toBeCloseTo(20 * Math.SQRT2, 3);
    expect(box.y1 - box.y0).toBeCloseTo(20 * Math.SQRT2, 3);
    expect(box.rectilinear).toBe(false);
    expect(paintedPathBoxes('0 0 20 20 re f 0 0 m 50 0 l 50 10 l S')[1].rectilinear).toBe(true);
    expect(paintedPathBoxes('0 0 m 50 10 l S')[0].rectilinear).toBe(false);
    // A closing edge counts: `h`, a close-and-paint, and a fill's implicit closure; an open stroke has none.
    expect(paintedPathBoxes('0 0 m 50 0 l 50 10 l h S')[0].rectilinear).toBe(false);
    expect(paintedPathBoxes('0 0 m 50 0 l 50 10 l s')[0].rectilinear).toBe(false);
    expect(paintedPathBoxes('0 0 m 50 0 l 50 10 l f')[0].rectilinear).toBe(false);
    expect(paintedPathBoxes('0 0 m 50 0 l 50 10 l 60 20 m 60 30 l f')[0].rectilinear).toBe(false);
    expect(paintedPathBoxes('0 0 m 50 0 l 50 10 l S')[0].rectilinear).toBe(true);
  });

  it('still splits a list whose rows have rules: a vertical rule in the gutter and a rule under each column are layout', async () => {
    const { loaded, zones, text } = await twoColumnRows('figure', 10, '', 0, (page, y) => {
      page.drawLine({ start: { x: 293, y: y + 10 }, end: { x: 293, y: y - 16 }, thickness: 0.5 });
      page.drawRectangle({ x: 75, y: y - 15, width: 438, height: 24, borderWidth: 0.5 });   // a frame round the row
      for (const x of [76, 310]) page.drawLine({ start: { x, y: y - 15 }, end: { x: x + 200, y: y - 15 }, thickness: 0.5 });
    });
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(6);
    expect(result.zonesSplitAtGutters).toBe(6);
  });

  it('leaves text in both a split figure box and a heading zone to the heading, as when the box was a figure', async () => {
    const { loaded, zones, text } = await twoColumnRows('figure');
    // A heading zone over the first left line of the first row, listed after the figure boxes.
    zones.push({ pageNumber: 1, zoneType: 'section-header', bbox: { x: 74, y: 90, w: 204, h: 13 } });
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(6);
    const texts = (await elementTexts(loaded)).map((e) => e.text);
    expect(texts).toContain('left 00');
    expect(texts).toContain('left 01');
  });

  it('keeps a figure box whole when one side of the gutter holds short labels, not column lines', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    const text: TextBox[] = [];
    // Two columns of text over the page fix the gutter; the figure box holds two full lines on the left
    // and three short labels scattered on the right, each on its own line.
    for (let k = 0; k < 10; k++) {
      for (const x of [76, 310]) text.push({ x0: x, x1: x + 200, y0: 300 + k * 12, y1: 309 + k * 12 });
    }
    for (const k of [0, 1]) {
      page.drawText('left line aaaa bbbb cccc dddd', { x: 76, y: 700 - k * 12, size: 10, font });
      text.push({ x0: 76, x1: 276, y0: 92 + k * 12, y1: 101 + k * 12 });
    }
    for (const [x, k] of [[312, 0], [400, 1], [480, 2]] as const) {
      page.drawText('lbl', { x, y: 700 - k * 12, size: 10, font });
      text.push({ x0: x, x1: x + 20, y0: 92 + k * 12, y1: 101 + k * 12 });
    }
    const loaded = await PDFDocument.load(await doc.save());
    const zones: OrderableZone[] = [{ pageNumber: 1, zoneType: 'figure', bbox: { x: 74, y: 88, w: 440, h: 40 } }];
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
    expect(result.zonesSplitAtGutters).toBe(0);
  });

  it('keeps a figure box whole when its text is not body prose (small labels)', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    const text: TextBox[] = [];
    // One figure box over two short 6 pt labels, one each side of the gutter, above many lines of 10 pt body text.
    for (const x of [76, 310]) {
      page.drawText('label', { x, y: 700, size: 6, font });
      text.push({ x0: x, x1: x + 200, y0: 92, y1: 101 });
    }
    for (let k = 0; k < 20; k++) {
      for (const x of [76, 310]) text.push({ x0: x, x1: x + 200, y0: 400 + k * 12 - 9, y1: 400 + k * 12 });
    }
    bodyLines(page, font, 20);
    const loaded = await PDFDocument.load(await doc.save());
    const zones: OrderableZone[] = [{ pageNumber: 1, zoneType: 'figure', bbox: { x: 74, y: 88, w: 440, h: 16 } }];
    const result = buildStructTreeFromZones(loaded, zones, undefined, new Map([[1, text]]));
    expect(result.proseFiguresAcrossGutters).toBe(0);
    expect(result.zonesSplitAtGutters).toBe(0);
  });
});

describe('a heading below both columns of a two-column block', () => {
  /**
   * Like a term list: a heading over the page, a two-column block (two terms
   * on the left, one on the right), a heading under the left column below all
   * of the right column's text, and a paragraph across the page below it.
   */
  function termPage(): { zones: Z[]; text: TextBox[] } {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
      zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
      text.push(...lines(x0, x1, top, n));
    };
    add('head', 74, 164, 160, 1, 'section-header');
    add('termL1', 72, 172, 183, 3);
    add('termL2', 72, 141, 228, 1);
    add('termR', 203, 278, 183, 3);
    add('nextHead', 74, 165, 250, 1, 'section-header');
    add('wide', 72, 296, 268, 12);
    return { zones, text };
  }

  it('is read after both columns, not between them', () => {
    const { zones, text } = termPage();
    expect(ids(zones, text)).toEqual(['head', 'termL1', 'termL2', 'termR', 'nextHead', 'wide']);
  });

  it('takes the zones under it on its side along, after both columns', () => {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
      zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
      text.push(...lines(x0, x1, top, n));
    };
    // Two columns 12 pt apart (padded boxes leave no zone gap); the right one ends at y 160, the left goes on under a heading.
    add('L1', 72, 288, 60, 9);
    add('R1', 300, 516, 60, 7);
    add('L2', 72, 288, 160, 2);
    add('R2', 300, 516, 140, 2);
    add('H', 72, 200, 200, 1, 'section-header');
    add('L3', 72, 288, 220, 6);
    add('wide', 72, 516, 300, 4);
    expect(ids(zones, text)).toEqual(['L1', 'L2', 'R1', 'R2', 'H', 'L3', 'wide']);
  });

  it('keeps its place when nothing across the page follows the columns (a sidebar is still read last)', () => {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
      zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
      text.push(...lines(x0, x1, top, n));
    };
    add('L1', 72, 288, 60, 9);
    add('R1', 300, 516, 60, 7);
    add('L2', 72, 288, 160, 2);
    add('R2', 300, 516, 140, 2);
    add('H', 72, 200, 200, 1, 'section-header');
    add('L3', 72, 288, 220, 6);
    expect(ids(zones, text)).toEqual(['L1', 'L2', 'H', 'L3', 'R1', 'R2']);
  });

  it('a column that only runs longer than the other, with no heading, keeps its place', () => {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
      zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
      text.push(...lines(x0, x1, top, n));
    };
    add('L1', 72, 288, 60, 9);
    add('R1', 300, 516, 60, 7);
    add('L2', 72, 288, 160, 2);
    add('R2', 300, 516, 140, 2);
    add('L3', 72, 288, 200, 6);
    expect(ids(zones, text)).toEqual(['L1', 'L2', 'L3', 'R1', 'R2']);
  });

  it('a heading that starts above the other column\'s last line stays in its column', () => {
    const zones: Z[] = [];
    const text: TextBox[] = [];
    const add = (id: string, x0: number, x1: number, top: number, n: number, type: CanonicalZoneType = 'paragraph') => {
      zones.push(zone(id, x0 - 2, top - 2, x1 - x0 + 4, (n - 1) * 11 + 9 + 4, type));
      text.push(...lines(x0, x1, top, n));
    };
    add('L1', 72, 288, 60, 9);
    add('R1', 300, 516, 60, 7);
    add('H', 72, 200, 160, 1, 'section-header');
    add('L2', 72, 288, 180, 6);
    add('R2', 300, 516, 160, 6);
    expect(ids(zones, text)).toEqual(['L1', 'H', 'L2', 'R1', 'R2']);
  });
});

describe('captions that caption nothing', () => {
  it('skips a zone with no tagging record when listing a page\'s elements, instead of failing the build', () => {
    const a: OrderableZone = { pageNumber: 1, zoneType: 'caption', bbox: { x: 0, y: 100, w: 10, h: 10 } };
    const missing: OrderableZone = { pageNumber: 1, zoneType: 'figure', bbox: { x: 0, y: 200, w: 10, h: 10 } };
    const b: OrderableZone = { pageNumber: 1, zoneType: 'section-header', bbox: { x: 0, y: 300, w: 10, h: 10 } };
    const meta = new Map([[a, { tag: 'Caption', isArtifact: false, index: 0 }], [b, { tag: 'H1', isArtifact: false, index: 2 }]]);
    const els = captionCheckElements([{ zone: a }, { zone: missing }, { zone: b }], meta, () => true, (_, tag) => tag);
    expect(els).toEqual([{ index: 0, tag: 'Caption', y: 105 }, { index: 2, tag: 'H1', y: 305 }]);
  });

  // Elements stacked down the page in reading order, 20 pt apart (each one's middle).
  const tags = (seq: string[]): string[] => {
    const hit = captionsAcrossHeadings(seq.map((tag, i) => ({ tag, y: 100 + i * 20 })));
    return seq.map((t, i) => (hit.has(i) ? 'P' : t));
  };

  it('tags P a caption with a heading between it and the figure, and no figure or table after it on the page', () => {
    expect(tags(['Figure', 'H3', 'Caption', 'P'])).toEqual(['Figure', 'H3', 'P', 'P']);
  });

  it('tags P a caption with a heading on each side between it and a figure or table', () => {
    expect(tags(['Figure', 'H3', 'Caption', 'H3', 'Table'])).toEqual(['Figure', 'H3', 'P', 'H3', 'Table']);
  });

  it('keeps a caption next to its figure or table on either side, headings or not on the other', () => {
    expect(tags(['Figure', 'Caption'])).toEqual(['Figure', 'Caption']);
    expect(tags(['Caption', 'Table'])).toEqual(['Caption', 'Table']);
    expect(tags(['Figure', 'H3', 'Caption', 'P', 'Table'])).toEqual(['Figure', 'H3', 'Caption', 'P', 'Table']);
  });

  it('keeps a caption whose heading neighbour in reading order is not between it and the figure on the page (the other column\'s heading)', () => {
    // Caption at y 300, then the other column's heading at the top (y 80), then the table below the caption (y 400).
    const hit = captionsAcrossHeadings([{ tag: 'Caption', y: 300 }, { tag: 'H3', y: 80 }, { tag: 'P', y: 120 }, { tag: 'Table', y: 400 }]);
    expect(hit.size).toBe(0);
  });

  it('keeps a caption with no figure or table on its page, headings or not', () => {
    expect(tags(['P', 'Caption', 'P'])).toEqual(['P', 'Caption', 'P']);
    expect(tags(['Caption', 'H3', 'P'])).toEqual(['Caption', 'H3', 'P']);
    expect(tags(['H3', 'Caption', 'H3', 'P'])).toEqual(['H3', 'Caption', 'H3', 'P']);
  });

  it('the build ignores a figure box with nothing in it, and tags the caption P in the tree and the content', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    page.drawText('figure label', { x: 76, y: 740, size: 9, font });
    page.drawText('Heading', { x: 76, y: 700, size: 14, font });
    page.drawText('caption text', { x: 76, y: 600, size: 9, font });
    const loaded = await PDFDocument.load(await doc.save());
    const zones: OrderableZone[] = [
      { pageNumber: 1, zoneType: 'figure', bbox: { x: 74, y: 50, w: 200, h: 14 } },
      { pageNumber: 1, zoneType: 'section-header', bbox: { x: 74, y: 86, w: 200, h: 20 } },
      // An empty figure box between the heading and the caption: dropped by the build.
      { pageNumber: 1, zoneType: 'figure', bbox: { x: 74, y: 120, w: 200, h: 60 } },
      { pageNumber: 1, zoneType: 'caption', bbox: { x: 74, y: 190, w: 200, h: 14 } },
    ];
    const result = buildStructTreeFromZones(loaded, zones);
    expect(result.captionsAcrossHeadings).toBe(1);
    expect((await elementTexts(loaded)).map((e) => [e.tag, e.text])).toEqual([['Figure', 'figure label'], ['H1', 'Heading'], ['P', 'caption text']]);
    expect(decodePageContent(loaded, 1)).not.toContain('/Caption');
  });

  it('keeps a caption under its figure', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    page.drawText('Heading', { x: 76, y: 700, size: 14, font });
    page.drawText('figure label', { x: 76, y: 650, size: 9, font });
    page.drawText('caption text', { x: 76, y: 600, size: 9, font });
    const loaded = await PDFDocument.load(await doc.save());
    const zones: OrderableZone[] = [
      { pageNumber: 1, zoneType: 'section-header', bbox: { x: 74, y: 86, w: 200, h: 20 } },
      { pageNumber: 1, zoneType: 'figure', bbox: { x: 74, y: 136, w: 200, h: 30 } },
      { pageNumber: 1, zoneType: 'caption', bbox: { x: 74, y: 190, w: 200, h: 14 } },
    ];
    const result = buildStructTreeFromZones(loaded, zones);
    expect(result.captionsAcrossHeadings).toBe(0);
    expect((await elementTexts(loaded)).map((e) => e.tag)).toEqual(['H1', 'Figure', 'Caption']);
  });
});
