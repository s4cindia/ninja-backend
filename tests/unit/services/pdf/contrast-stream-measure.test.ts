/**
 * contrast-stream-measure: contrast of text by page colours, per item.
 * Synthetic pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, PDFName } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { operatorListOf } from '../../../../src/services/pdf/contrast-solid-background';
import { measureItemsByStream, contrastRatioOfRgb } from '../../../../src/services/pdf/contrast-stream-measure';

async function page(content: string) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([300, 300]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.node.setFontDictionary(PDFName.of('F1'), font.ref);
  writePageContent(doc, 1, content);
  const ops = await operatorListOf(Buffer.from(await doc.save()));
  if (!ops) throw new Error('no operator list');
  return { content, ops };
}

// One item: "Header" at x 50, baseline 200, 10 pt, ~32 pt wide.
const ITEM = { x: 50, baselineY: 200, width: 32, height: 10 };
const GREY_BAND = '0.53 0.53 0.55 rg 40 190 120 25 re f';

describe('measureItemsByStream', () => {
  it('measures white text on a solid grey band by the band and text colours', async () => {
    const { content, ops } = await page(`${GREY_BAND}\nBT /F1 10 Tf 1 1 1 rg 1 0 0 1 50 200 Tm (Header) Tj ET`);
    const [m] = measureItemsByStream(content, ops, [ITEM]);
    expect(m?.text).toBe('#ffffff');
    expect(m?.background).toBe('#87878c');
    expect(m!.ratio).toBeCloseTo(contrastRatioOfRgb([1, 1, 1], [0.53, 0.53, 0.55]), 1);
    expect(m!.ratio).toBeLessThan(4.5);
  });

  it('measures text on the bare page against white', async () => {
    const { content, ops } = await page('BT /F1 10 Tf 0 0 0 rg 1 0 0 1 50 200 Tm (Header) Tj ET');
    const [m] = measureItemsByStream(content, ops, [ITEM]);
    expect(m?.ratio).toBeCloseTo(21, 1);
  });

  it('reports the worst run of an item drawn in two colours', async () => {
    // "He" black, "ader" light grey, one pdfjs item.
    const { content, ops } = await page(
      'BT /F1 10 Tf 1 0 0 1 50 200 Tm 0 0 0 rg (He) Tj 0.8 0.8 0.8 rg (ader) Tj ET'
    );
    const [m] = measureItemsByStream(content, ops, [ITEM]);
    expect(m?.text).toBe('#cccccc');
    expect(m!.ratio).toBeLessThan(2);
  });

  it('gives no measurement for text in a clipping or stroking render mode', async () => {
    for (const tr of [1, 7]) {
      const { content, ops } = await page(`${GREY_BAND}\nBT /F1 10 Tf ${tr} Tr 1 1 1 rg 1 0 0 1 50 200 Tm (Header) Tj ET`);
      expect(measureItemsByStream(content, ops, [ITEM])).toEqual([null]);
    }
  });

  it('gives no measurement where the background is not one solid fill', async () => {
    // The band stops at x 60, short of the run's end.
    const { content, ops } = await page('0.53 0.53 0.55 rg 40 190 20 25 re f\nBT /F1 10 Tf 1 1 1 rg 1 0 0 1 50 200 Tm (Header) Tj ET');
    expect(measureItemsByStream(content, ops, [ITEM])).toEqual([null]);
  });

  it('skips null items and items with no run in their box', async () => {
    const { content, ops } = await page('BT /F1 10 Tf 0 0 0 rg 1 0 0 1 50 200 Tm (Header) Tj ET');
    const out = measureItemsByStream(content, ops, [null, { ...ITEM, baselineY: 100 }, ITEM]);
    expect(out[0]).toBeNull();
    expect(out[1]).toBeNull();
    expect(out[2]?.ratio).toBeCloseTo(21, 1);
  });

  it('gives no results when the operator list is not of this content', async () => {
    const { content } = await page('BT /F1 10 Tf 0 0 0 rg 1 0 0 1 50 200 Tm (Header) Tj ET');
    const { ops: otherOps } = await page('BT /F1 10 Tf 0 0 0 rg 1 0 0 1 50 200 Tm (A) Tj (B) Tj ET');
    expect(measureItemsByStream(content, otherOps, [ITEM])).toEqual([null]);
  });
});
