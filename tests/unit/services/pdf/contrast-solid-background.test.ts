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

  it('ignores a thin stroke under a uniform CTM, scaled or not', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0.5 g 0 0 100 100 re f q 2 0 0 2 0 0 cm 0 G 0.25 w 0 37 m 50 37 l S Q'), CORE);
    expect(bg?.fromFill).toBe(true);
  });

  it('still finds the fill when the stroke of a B path is thin or away from the text', async () => {
    const bg = solidBackgroundFromOperatorList(await opsFor('0.5 g 0 G 0.5 w 0 0 100 100 re B'), CORE);
    expect(bg?.fromFill).toBe(true);
    expect(bg!.rgb[0]).toBeCloseTo(0.5, 1);
  });
});

describe('solidBackgroundFromOperatorList: clipping', () => {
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
