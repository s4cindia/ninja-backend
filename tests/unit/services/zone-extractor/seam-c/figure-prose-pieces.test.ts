/**
 * Seam-C: a Figure zone's body-prose pieces (MCIDs) are tagged P beside the
 * Figure; image pieces, small-type labels and captions stay in it. A drawing
 * beside the text does not keep the text; a drawing under it does.
 * Synthetic PDFs only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import type { OrderableZone } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import { buildStructTreeFromZones, figureProsePieces } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { tagContentStream, type ZoneTextStats } from '../../../../../src/services/zone-extractor/seam-c/content-stream';
import { serializeStructTreeAsync } from '../../../../../src/services/zone-extractor/struct-tree-serializer';

// A 1x1 grey PNG, generated, not taken from any document.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
// 54 characters: pdf-lib writes them hex-encoded, which the glyph estimate counts as 27, over the 20 a paragraph line needs.
const LINE = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk';

/** Lines at (x, top baseline), 12 pt apart. */
function textLines(page: PDFPage, font: PDFFont, x: number, top: number, lines: string[], size = 10): void {
  lines.forEach((t, k) => page.drawText(t, { x, y: top - k * 12, size, font }));
}

/** A short rule outside every zone: content between two pieces, so they get MCIDs of their own (as on real pages). */
function rule(page: PDFPage, y: number): void {
  page.drawLine({ start: { x: 20, y }, end: { x: 40, y }, thickness: 0.5 });
}

/** The figure zone used below: page space x 76-516, device y 570-700. */
const FIGURE: OrderableZone = { pageNumber: 1, zoneType: 'figure', bbox: { x: 76, y: 100, w: 440, h: 130 } };

async function build(draw: (page: PDFPage, font: PDFFont, doc: PDFDocument) => Promise<void> | void) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  await draw(page, font, doc);
  const loaded = await PDFDocument.load(await doc.save());
  const result = buildStructTreeFromZones(loaded, [FIGURE]);
  const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
  const els = (tree[0].children || []).map((c) => ({ tag: c.tag, mcids: (c.mcids ?? []).length }));
  return { result, els };
}

async function image(page: PDFPage, doc: PDFDocument): Promise<void> {
  page.drawImage(await doc.embedPng(PNG), { x: 80, y: 590, width: 100, height: 80 });
}

describe('Figure zone prose pieces', () => {
  it('tags body prose beside an image P, and keeps the image a Figure', async () => {
    const { result, els } = await build(async (page, font, doc) => {
      await image(page, doc);
      rule(page, 300);
      textLines(page, font, 200, 680, [LINE, LINE, LINE]);
    });
    expect(result.figuresWithProsePieces).toBe(1);
    expect(els).toEqual([{ tag: 'Figure', mcids: 1 }, { tag: 'P', mcids: 1 }]);
  });

  it('keeps a small-type caption in the Figure with its image', async () => {
    const { els } = await build(async (page, font, doc) => {
      await image(page, doc);
      rule(page, 300);
      textLines(page, font, 80, 580, [LINE, LINE], 7);
      rule(page, 310);
      textLines(page, font, 200, 680, [LINE, LINE, LINE]);
    });
    expect(els).toEqual([{ tag: 'Figure', mcids: 2 }, { tag: 'P', mcids: 1 }]);
  });

  it('keeps a body-size caption that opens with a caption word in the Figure', async () => {
    const { els } = await build(async (page, font, doc) => {
      await image(page, doc);
      rule(page, 300);
      textLines(page, font, 80, 580, [`Figure 2 ${LINE}`, LINE]);
      rule(page, 310);
      textLines(page, font, 200, 680, [LINE, LINE, LINE]);
    });
    expect(els).toEqual([{ tag: 'Figure', mcids: 2 }, { tag: 'P', mcids: 1 }]);
  });

  it('keeps a short body-size label in the Figure', async () => {
    const { result, els } = await build(async (page, font, doc) => {
      await image(page, doc);
      rule(page, 300);
      textLines(page, font, 200, 640, ['aaaa']);
    });
    expect(result.figuresWithProsePieces ?? 0).toBe(0);
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
  });

  it('tags a panel P whole when its drawing (an icon) is beside the text', async () => {
    const { result, els } = await build((page, font) => {
      page.drawCircle({ x: 100, y: 650, size: 15, borderWidth: 1 });
      textLines(page, font, 140, 680, [LINE, LINE, LINE]);
    });
    expect(result.figuresWithDrawings).toBe(1);
    expect(els.map((e) => e.tag)).toEqual(['P']);
  });

  it('keeps a drawn figure whole when its body-size labels sit apart, not as a paragraph', async () => {
    const { els } = await build((page, font) => {
      page.drawCircle({ x: 100, y: 650, size: 15, borderWidth: 1 });
      textLines(page, font, 140, 690, [LINE]);
      textLines(page, font, 140, 660, [LINE]);
      textLines(page, font, 140, 630, [LINE]);
    });
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
  });

  it('keeps a Figure whole when its drawing lies under the text (prose set in a diagram)', async () => {
    const { els } = await build((page, font) => {
      // Centre inside the text's estimated box (a hex string's glyph count is estimated low).
      page.drawCircle({ x: 180, y: 650, size: 30, borderWidth: 1 });
      textLines(page, font, 140, 680, [LINE, LINE, LINE, LINE]);
    });
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
  });

  it('keeps a Figure whole when a larger drawing encloses the text (its centre outside the text box)', async () => {
    const { els } = await build((page, font) => {
      page.drawCircle({ x: 200, y: 630, size: 110, borderWidth: 1 });
      textLines(page, font, 140, 690, [LINE, LINE, LINE]);
    });
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
  });
});

describe('figureProsePieces', () => {
  const stats = (size: number, lines: number, glyphs: number, lead = 'aaaa'): ZoneTextStats =>
    ({ sizes: new Map([[size, lines]]), baselines: Array.from({ length: lines }, (_, k) => 600 - 12 * k), glyphs, lead });
  it('weighs sizes by glyphs: a short heading drawn as two shows does not outvote its body lines', () => {
    const st: ZoneTextStats = { sizes: new Map([[12, 2], [10, 2]]), sizeGlyphs: new Map([[12, 8], [10, 150]]), baselines: [600, 600, 585, 572], glyphs: 158, lead: 'abcd' };
    expect(figureProsePieces([1], () => false, new Map([[1, st]]), 10)).toEqual([1]);
    // Counted by shows (no glyph sizes recorded), the same piece is not mostly body size.
    expect(figureProsePieces([1], () => false, new Map([[1, { ...st, sizeGlyphs: undefined }]]), 10)).toEqual([]);
  });

  it('takes body-size paragraph pieces, never image pieces, labels, short lines or captions', () => {
    const text = new Map<number, ZoneTextStats>([[1, stats(10, 3, 100)], [2, stats(7, 3, 100)], [3, stats(10, 1, 10)], [4, stats(10, 2, 80, 'Table 3 ')], [5, stats(10, 3, 100)],
      [6, stats(10, 3, 30)], [7, { sizes: new Map([[10, 3]]), baselines: [600, 560, 520], glyphs: 100, lead: 'aaaa' }]]);
    expect(figureProsePieces([0, 1, 2, 3, 4, 5, 6, 7], (m) => m === 0 || m === 5, text, 10)).toEqual([1]);
  });

  it('keeps a caption whose word runs straight into its number, and a piece whose bytes do not read as text (WinAnsi bullets and quotes do)', () => {
    const text = new Map<number, ZoneTextStats>([[1, stats(10, 3, 100, 'Figure2 aaaa')], [2, stats(10, 3, 100, '\x00\x12\x00\x05\x00\x07')], [3, stats(10, 3, 100, 'Mapping aaaa')], [4, stats(10, 3, 100, '\x95 aaaa \x93bbbb\x94')]]);
    expect(figureProsePieces([1, 2, 3, 4], () => false, text, 10)).toEqual([3, 4]);
  });

  it('takes a heading-sized piece (with a short line under it), never a caption, big callouts, or one with small type', () => {
    const heading = (sizeGlyphs: Array<[number, number]>, lead = 'Aaaa'): ZoneTextStats => ({
      sizes: new Map(sizeGlyphs.map(([s]) => [s, 1])), sizeGlyphs: new Map(sizeGlyphs), baselines: [600, 582, 566],
      glyphs: sizeGlyphs.reduce((t, [, n]) => t + n, 0), lead,
    });
    const text = new Map<number, ZoneTextStats>([
      [1, heading([[15, 40], [10, 12]])], // two heading lines and a short body line: a heading beside the photo
      [2, heading([[15, 40]], 'Figure 4 ')], // a caption, whatever its size
      [3, heading([[24, 3]])], // a few big letters: a diagram's callouts
      [4, heading([[15, 40], [6, 20]])], // a badge's small type with it: the photo's own text
      [5, heading([[11, 40]])], // barely above body size: not a heading size
    ]);
    expect(figureProsePieces([0, 1, 2, 3, 4, 5], (m) => m === 0, text, 10)).toEqual([1]);
  });
});

describe('tagContentStream mcidText', () => {
  it('records each MCID run\'s own text: sizes, baselines, glyphs, box and leading bytes', () => {
    const content = 'BT /F1 10 Tf 1 0 0 1 100 600 Tm (abcd)Tj ET\nBT /F1 7 Tf 1 0 0 1 100 300 Tm (ef)Tj ET\n';
    const { mcidText } = tagContentStream(content, [
      { zoneIndex: 0, tag: 'P', yTop: 700, yBottom: 500, xLeft: 0, xRight: 600 },
      { zoneIndex: 1, tag: 'P', yTop: 400, yBottom: 200, xLeft: 0, xRight: 600 },
    ]);
    expect([...mcidText.keys()]).toEqual([0, 1]);
    expect(mcidText.get(0)).toMatchObject({ baselines: [600], glyphs: 4, lead: 'abcd' });
    expect([...mcidText.get(0)!.sizes]).toEqual([[10, 1]]);
    expect(mcidText.get(0)!.box).toEqual([100, 600, 120, 610]);
    expect([...mcidText.get(1)!.sizes]).toEqual([[7, 1]]);
  });

  it('builds the leading bytes across shows, so a caption word split between shows is seen whole', () => {
    const content = 'BT /F1 10 Tf 1 0 0 1 100 600 Tm (F)Tj (igure 2 aaaa)Tj ET\n';
    const { mcidText } = tagContentStream(content, [{ zoneIndex: 0, tag: 'Figure', yTop: 700, yBottom: 500, xLeft: 0, xRight: 600 }]);
    expect(mcidText.get(0)?.lead).toBe('Figure 2 aaaa');
  });
});
