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

  describe('a run that several items draw from', () => {
    // One run (no positioning op inside it): dark "Name", then a word drawn
    // in the page's own white well to its right, then a dark full stop.
    // pdfjs reports the dark text and the white word as separate items.
    const line = (dark: string) =>
      `BT /F1 10 Tf 1 0 0 1 50 200 Tm ${dark} rg (Name) Tj 1 1 1 rg (            XXXXX) Tj ${dark} rg (.) Tj ET`;
    const NAME = { x: 50, baselineY: 200, width: 28, height: 10, text: 'Name' };
    const WORD = { x: 110, baselineY: 200, width: 30, height: 10, text: '            XXXXX' };
    const STOP = { x: 140, baselineY: 200, width: 3, height: 10, text: '.' };

    it('judges each item by its own shows, not a neighbour drawn later in the same run', async () => {
      const { content, ops } = await page(line('0 0 0'));
      const [name] = measureItemsByStream(content, ops, [NAME, WORD, STOP]);
      // Without the split the dark item read as white on white.
      expect(name?.text).toBe('#000000');
      expect(name!.ratio).toBeCloseTo(21, 1);
    });

    it('keeps the white reading of an invisible word that starts the run', async () => {
      const { content, ops } = await page(
        'BT /F1 10 Tf 1 0 0 1 50 200 Tm 1 1 1 rg (XXXXX) Tj 0 0 0 rg (            Name) Tj ET'
      );
      const lead = { x: 50, baselineY: 200, width: 33, height: 10, text: 'XXXXX' };
      const after = { x: 116, baselineY: 200, width: 28, height: 10, text: '            Name' };
      const [l, a] = measureItemsByStream(content, ops, [lead, after]);
      expect(l?.text).toBe('#ffffff');
      expect(l!.ratio).toBeCloseTo(1, 2);
      expect(a).toBeNull(); // no run anchored at its left edge
    });

    // White (XXXXX) at x 50, then black [3435 (XXXXX)] TJ: the offset moves
    // the pen back past the white word, so the black word starts at about
    // x 49. Sorting the items by x would give the white item the black show.
    const BACKWARD = 'BT /F1 10 Tf 1 0 0 1 50 200 Tm 1 1 1 rg (XXXXX) Tj 0 0 0 rg [3435 (XXXXX)] TJ ET';
    const WHITE = { x: 50, baselineY: 200, width: 33.4, height: 10, text: 'XXXXX' };
    const BLACK = { x: 49, baselineY: 200, width: 33.4, height: 10, text: 'XXXXX' };

    it('judges both items by the whole run when the shows go backward and read the same', async () => {
      const { content, ops } = await page(BACKWARD);
      const [white, black] = measureItemsByStream(content, ops, [WHITE, BLACK]);
      // Not split: the white word keeps the white reading (never the black
      // show's 21:1), and so does the black word, as before the split.
      expect(white?.text).toBe('#ffffff');
      expect(white!.ratio).toBeCloseTo(1, 2);
      expect(black?.text).toBe('#ffffff');
    });

    it('judges both items by the whole run when two items read the same, even left to right', async () => {
      const { content, ops } = await page(
        'BT /F1 10 Tf 1 0 0 1 50 200 Tm 0 0 0 rg (XXXXX) Tj 1 1 1 rg (            XXXXX) Tj ET'
      );
      const first = { x: 50, baselineY: 200, width: 33.4, height: 10, text: 'XXXXX' };
      const second = { x: 117, baselineY: 200, width: 33.4, height: 10, text: '            XXXXX' };
      const [a] = measureItemsByStream(content, ops, [first, second]);
      expect(a?.text).toBe('#ffffff');
    });

    it('does not split a run whose shows go backward even when the texts differ', async () => {
      const { content, ops } = await page(
        'BT /F1 10 Tf 1 0 0 1 50 200 Tm 1 1 1 rg (XXXXX) Tj 0 0 0 rg [3435 (YYYYY)] TJ ET'
      );
      const [white] = measureItemsByStream(content, ops, [WHITE, { ...BLACK, text: 'YYYYY' }]);
      expect(white === null || white.ratio < 1.5).toBe(true);
    });

    it('still splits a run when only whitespace items repeat', async () => {
      const { content, ops } = await page(line('0 0 0'));
      const gap1 = { x: 80, baselineY: 200, width: 2, height: 10, text: ' ' };
      const gap2 = { x: 143, baselineY: 200, width: 2, height: 10, text: ' ' };
      const [name] = measureItemsByStream(content, ops, [NAME, gap1, WORD, STOP, gap2]);
      expect(name?.text).toBe('#000000');
    });

    it('gives no reading when the items carry no text to split the run by', async () => {
      const { content, ops } = await page(line('0 0 0'));
      const bare = ({ text: _t, ...rest }: typeof NAME) => rest;
      const [name] = measureItemsByStream(content, ops, [bare(NAME), bare(WORD), bare(STOP)]);
      expect(name).toBeNull();
    });

    it('still measures a one-colour run that several items draw from', async () => {
      const { content, ops } = await page(
        'BT /F1 10 Tf 1 0 0 1 50 200 Tm 0.8 0.8 0.8 rg (Name) Tj (            XXXXX) Tj ET'
      );
      const [name] = measureItemsByStream(content, ops, [NAME, WORD]);
      expect(name?.text).toBe('#cccccc');
      expect(name!.ratio).toBeLessThan(2);
    });

    it('still reports the worst colour of a two-colour run only one item draws from', async () => {
      const { content, ops } = await page(line('0 0 0'));
      const [m] = measureItemsByStream(content, ops, [{ x: 50, baselineY: 200, width: 120, height: 10 }]);
      expect(m?.text).toBe('#ffffff');
    });
  });

  describe('cost on a page of many separately positioned words', () => {
    // 40 lines of 25 words, each word placed by its own Tm (one run each),
    // as on a dense table or a justified page. In the mixed version each
    // line ends in one run of two shows in two colours, read as two items.
    function bigPage(mixed: boolean) {
      const parts: string[] = ['BT /F1 8 Tf 0 0 0 rg'];
      const items: Array<{ x: number; baselineY: number; width: number; height: number; text: string }> = [];
      for (let line = 0; line < 40; line++) {
        const y = 280 - line * 6.5;
        for (let w = 0; w < 25; w++) {
          const x = 4 + w * 11;
          parts.push(`1 0 0 1 ${x} ${y} Tm (ab) Tj`);
          items.push({ x, baselineY: y, width: 8.9, height: 8, text: 'ab' });
        }
        const x = 4 + 25 * 11;
        parts.push(mixed
          ? `1 0 0 1 ${x} ${y} Tm (c) Tj 0.8 0.8 0.8 rg (   d) Tj 0 0 0 rg`
          : `1 0 0 1 ${x} ${y} Tm (c) Tj (   d) Tj`);
        items.push({ x, baselineY: y, width: 4, height: 8, text: 'c' });
        items.push({ x: x + 11, baselineY: y, width: 4.4, height: 8, text: '   d' });
      }
      parts.push('ET');
      return { content: parts.join('\n'), items };
    }

    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    function time(fn: () => void): number {
      fn(); // warm-up
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        fn();
        runs.push(performance.now() - t0);
      }
      return median(runs);
    }

    it('splitting shared two-colour runs costs at most about 1.5x a one-colour page', async () => {
      const one = bigPage(false);
      const two = bigPage(true);
      const p1 = await page(one.content);
      const p2 = await page(two.content);
      const t1 = time(() => measureItemsByStream(p1.content, p1.ops, one.items));
      const t2 = time(() => measureItemsByStream(p2.content, p2.ops, two.items));
      // A few ms of slack so timer noise on a fast run cannot fail it.
      expect(t2).toBeLessThanOrEqual(1.5 * t1 + 5);
      // And the split is made: each line's dark item is read by its own show.
      const out = measureItemsByStream(p2.content, p2.ops, two.items);
      expect(out[25]?.text).toBe('#000000');
      expect(out[26]).toBeNull(); // no run anchored at its left edge
    }, 60_000);
  });
});
