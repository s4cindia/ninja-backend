/**
 * contrast-solid-background: which fills count as one solid background under
 * text, and the rendered-colour helper's cache and error handling.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import {
  operatorListOf,
  solidBackgroundFromOperatorList,
  findSolidBackgroundInOperatorList,
  pdfjsRenderedFillRgb,
  renderedFillCacheSize,
  RENDERED_FILL_CACHE_MAX,
} from '../../../../src/services/pdf/contrast-solid-background';
import { formatFillColorOp } from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { logger } from '../../../../src/lib/logger';

const CORE: [number, number, number, number] = [70, 70, 80, 80];

async function opsFor(content: string) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  writePageContent(doc, 1, content);
  const ops = await operatorListOf(Buffer.from(await doc.save()));
  if (!ops) throw new Error('no operator list');
  return ops;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('findSolidBackgroundInOperatorList: the fill must cover the whole run', () => {
  // A run from x 60 to 160, baseline y 100, 10 pt.
  const run = { x: 60, y: 100, width: 100, height: 10, pageHeight: 200 };
  it('does not count a fill that stops short of the first and last glyphs', async () => {
    expect(findSolidBackgroundInOperatorList(await opsFor('0.2 g 69 90 82 30 re f'), run)).toBeNull();
  });
  it('counts a fill that covers the run end to end', async () => {
    expect(findSolidBackgroundInOperatorList(await opsFor('0.2 g 55 90 110 30 re f'), run)?.fromFill).toBe(true);
  });
});

describe('solidBackgroundFromOperatorList: the fill must be a rectangle', () => {
  it('finds a rectangle fill that covers the text', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 100 100 re f'), CORE);
    expect(bg?.fromFill).toBe(true);
    expect(bg!.rgb[0]).toBeCloseTo(0.5, 1);
  });

  it('does not treat a triangle as a rectangle, even though its vertices are on its box corners', async () => {
    // The text box lies outside the triangle (beyond its diagonal).
    expect(solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 m 100 0 l 0 100 l h f'), CORE)).toBeNull();
  });

  it('does not treat a bow tie through the four corners as a rectangle', async () => {
    expect(solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 m 100 100 l 100 0 l 0 100 l h f'), CORE)).toBeNull();
  });
});

describe('solidBackgroundFromOperatorList: filled and stroked paths', () => {
  it('stays unknown when the stroke of a fill-and-stroke path (B) covers the text', async () => {
    // A white 60 pt stroke painted over the grey fill's edge, across the text.
    expect(solidBackgroundFromOperatorList(await opsFor('0.5 g 1 G 60 w 0 0 100 100 re B'), CORE)).toBeNull();
  });

  it('is unknown when a stroke under a non-uniform CTM reaches the text, however thin its nominal width', async () => {
    // 0.5 pt line, scaled x100 across and x0.01 along: drawn 50 pt wide, white, over the grey fill.
    const content = '0.5 g 0 0 100 100 re f q 100 0 0 0.01 0 0 cm 1 G 0.5 w 0.75 0 m 0.75 10000 l S Q';
    expect(solidBackgroundFromOperatorList(await opsFor(content), CORE)).toBeNull();
  });

  it('is unknown when any stroke reaches the text, however thin', async () => {
    // A 0.5 pt rule (0.25 pt scaled x2) drawn through the text.
    expect(solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 100 100 re f q 2 0 0 2 0 0 cm 0 G 0.25 w 0 37 m 50 37 l S Q'), CORE)).toBeNull();
  });

  it('ignores a stroke that stops short of the text', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 100 100 re f q 2 0 0 2 0 0 cm 0 G 0.25 w 0 30 m 50 30 l S Q'), CORE);
    expect(bg?.fromFill).toBe(true);
  });

  it('reaches as far as a sharp miter join can: the spike of a 10 pt stroke at an acute corner', async () => {
    // The apex is at y 60; the default miter limit (10) lets its spike reach past y 70.
    const content = '0.5 g 0 0 200 200 re f 1 G 10 w 59 0 m 75 60 l 91 0 l S';
    expect(solidBackgroundFromOperatorList(await opsFor(content), CORE)).toBeNull();
    // A round join stops at half the width (y 65): the fill stands.
    const round = '0.5 g 0 0 200 200 re f 1 G 10 w 1 j 59 0 m 75 60 l 91 0 l S';
    expect(solidBackgroundFromOperatorList(await opsFor(round), CORE)?.fromFill).toBe(true);
  });

  it('bounds the pen under a shear on each axis, caps included', async () => {
    // Under [2 0 2 1] the line ends at page x 67.5; its cap reaches past x 70.
    const content = '0.5 g 0 0 200 200 re f q 2 0 2 1 0 0 cm 0 G 2 w 1 J -40 69.5 m -35.75 69.5 l S Q';
    expect(solidBackgroundFromOperatorList(await opsFor(content), CORE)).toBeNull();
  });

  it('still finds the fill when the stroke of a B path is thin or away from the text', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0.5 g 0 G 0.5 w 0 0 100 100 re B'), CORE);
    expect(bg?.fromFill).toBe(true);
    expect(bg!.rgb[0]).toBeCloseTo(0.5, 1);
  });
});

describe('solidBackgroundFromOperatorList: clipping', () => {
  it('is unknown after text drawn in a clipping render mode (Tr 7), which pdfjs applies at ET', async () => {
    expect(solidBackgroundFromOperatorList(await opsFor('q BT 7 Tr ET 0.2 g 0 0 200 200 re f Q'), CORE)).toBeNull();
    // Tr 0 does not clip.
    expect(solidBackgroundFromOperatorList(await opsFor('q BT 0 Tr ET 0.2 g 0 0 200 200 re f Q'), CORE)?.fromFill).toBe(true);
  });

  it('is unknown when a clip that does not contain the text is active over the fill', async () => {
    expect(solidBackgroundFromOperatorList(await opsFor('q 0 0 10 10 re W n 0.5 g 0 0 100 100 re f Q'), CORE)).toBeNull();
  });

  it('ignores a clip that wholly contains the text (a page-sized clip)', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0 0 200 200 re W n 0.5 g 0 0 100 100 re f'), CORE);
    expect(bg?.fromFill).toBe(true);
  });

  it('drops the clip at Q', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('q 0 0 10 10 re W n Q 0.5 g 0 0 100 100 re f'), CORE);
    expect(bg?.fromFill).toBe(true);
  });
});

describe('solidBackgroundFromOperatorList: very long paths', () => {
  it('measures a path with hundreds of thousands of points without exceeding the argument limit', () => {
    const n = 300_000;
    const data = new Float32Array(3 + n * 3);
    data[0] = 0; data[1] = 0; data[2] = 0; // moveTo 0 0
    for (let i = 0; i < n; i++) {
      data[3 + i * 3] = 1; // lineTo
      data[4 + i * 3] = (i % 200) / 2;
      data[5 + i * 3] = Math.floor(i / 200) % 100;
    }
    const ops = { fnArray: [pdfjsLib.OPS.constructPath], argsArray: [[pdfjsLib.OPS.fill, [data], null]] };
    expect(() => solidBackgroundFromOperatorList(ops, CORE)).not.toThrow();
  });
});

describe('pdfjsRenderedFillRgb', () => {
  it('reports a failure at debug level rather than swallowing it silently', async () => {
    const debug = vi.spyOn(logger, 'debug');
    vi.spyOn(PDFDocument, 'create').mockRejectedValueOnce(new Error('boom'));
    expect(await pdfjsRenderedFillRgb('0.123 g')).toBeNull();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('0.123 g'));
  });

  it('keeps its cache bounded', async () => {
    vi.spyOn(PDFDocument, 'create').mockRejectedValue(new Error('fast path'));
    for (let i = 0; i < RENDERED_FILL_CACHE_MAX + 20; i++) {
      await pdfjsRenderedFillRgb(`0.${String(i).padStart(4, '0')} 0 0 rg`);
    }
    expect(renderedFillCacheSize()).toBeLessThanOrEqual(RENDERED_FILL_CACHE_MAX);
  });
});

describe('formatFillColorOp', () => {
  it.each([
    ['#000000', 'k', '0 0 0 1 k'],
    ['#808080', 'k', '0 0 0 0.498 k'],
    ['#ff0000', 'k', '0 1 1 0 k'],
    ['#336699', 'k', '0.6667 0.3333 0 0.4 k'],
    ['#808080', 'g', '0.502 g'],
    ['#ff0000', 'g', '1 0 0 rg'],
    ['#336699', 'rg', '0.2 0.4 0.6 rg'],
    ['#336699', 'scn', '0.2 0.4 0.6 rg'],
    ['#336699', null, '0.2 0.4 0.6 rg'],
  ])('%s for %s text -> %s', (hex, kind, expected) => {
    expect(formatFillColorOp(hex, kind)).toBe(expected);
  });
});
