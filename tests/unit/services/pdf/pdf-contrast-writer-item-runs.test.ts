/**
 * The contrast writer on one flagged text item that the content stream
 * draws as several runs, and its damage guard. All fixtures are synthetic.
 *
 * Partial-line pattern (modelled on a real table header): a label on a grey
 * band is drawn piece by piece, each piece placed by its own Td, and pdfjs
 * reports the whole label as one item. An earlier fix had recoloured the
 * first piece dark; the rest is still white and still fails. Judging only
 * the run at the item's left edge declined the issue as already passing.
 *
 * Damage pattern (modelled on body text next to a photo): dark text on a
 * white page, with the audit's background read from the photo beside it.
 * A fix computed against that background lightens the text toward the page
 * colour.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import {
  pdfContrastWriterService,
  isContrastDetectionFalsePositive,
  CONTRAST_FIX_DAMAGE_MARKER,
  CONTRAST_FIX_UNCHECKED_MARKER,
} from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import {
  fillColorKeysAtPaintOps,
  findRunsInItemBox,
  textRenderModesInRange,
} from '../../../../src/services/pdf/contrast-content-stream';
import {
  measureAgainstSurroundings,
  measureInkAgainstSurroundings,
  verifyContrastInRegion,
} from '../../../../src/services/pdf/color-contrast-verification';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// The damage test stands in for a pixel sampler that read a photo as the
// text's background: verification passes whatever was written.
vi.mock('../../../../src/services/pdf/color-contrast-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/color-contrast-verification')>();
  return {
    ...actual,
    verifyContrastInRegion: vi.fn(actual.verifyContrastInRegion),
    measureAgainstSurroundings: vi.fn(actual.measureAgainstSurroundings),
  };
});

const PAGE_W = 500;
const PAGE_H = 700;

async function pageWithFont(standardFont: StandardFonts = StandardFonts.Helvetica): Promise<{ doc: PDFDocument; font: string }> {
  const src = await PDFDocument.create();
  const page = src.addPage([PAGE_W, PAGE_H]);
  const font = await src.embedFont(standardFont);
  page.drawText('x', { x: 0, y: 0, size: 1, font });
  const doc = await PDFDocument.load(await src.save());
  const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  return { doc, font: fonts.keys()[0].asString() };
}

function issueFor(x: number, baselineY: number, width: number, fg: string, bg: string, ratio = 2.4): AuditIssue {
  return {
    id: 'contrast-1',
    source: 'contrast-validator',
    severity: 'serious',
    code: 'COLOR-CONTRAST',
    message: `Text has contrast ratio ${ratio}:1 (minimum 4.5:1 required for normal text)`,
    pageNumber: 1,
    boundingBox: { x, y: PAGE_H - baselineY, width, height: 10, pageWidth: PAGE_W, pageHeight: PAGE_H },
    contrastData: { foreground: fg, background: bg, ratio, requiredRatio: 4.5, isLargeText: false },
  };
}

/** Fill-colour key of the paint op that shows `text` (`(text) Tj`). */
function keyOfShow(content: string, text: string): string {
  const at = content.indexOf(`(${text}) Tj`) + `(${text}) `.length;
  const hit = fillColorKeysAtPaintOps(content).find((k) => k.start === at);
  if (!hit) throw new Error(`no paint op for ${text}`);
  return hit.key;
}

/**
 * A grey band, then one label drawn as three pieces, each placed by its own
 * Td. `firstOp` colours the first piece; the rest are white (0 0 0 0 k).
 */
function labelOnBand(font: string, firstOp: string, restOp = '0 0 0 0 k', extra = ''): string {
  return `q
0 0 0 0.3 k
40 590 420 30 re
f
Q
BT
${extra}${font} 10 Tf
1 0 0 1 60 600 Tm
${firstOp}
(Po) Tj
${restOp}
12 0 Td
(ssible) Tj
30 0 Td
(Consequences) Tj
ET
`;
}

describe('contrast writer: one flagged item drawn as several runs on a solid fill', () => {
  it('fixes the pieces that still fail when the first piece already passes, instead of declining the item', async () => {
    const { doc, font } = await pageWithFont();
    const original = labelOnBand(font, '0 0 0 1 k');
    writePageContent(doc, 1, original);
    const white = keyOfShow(original, 'ssible');
    expect(white).toBe('rgb:1.000,1.000,1.000');

    // The audit's sample landed on the dark first piece.
    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 110, '#0a0a0a', '#b3b3b3'));
    const after = decodePageContent(doc, 1)!;

    expect(isContrastDetectionFalsePositive(result.error)).toBe(false);
    expect(result.success).toBe(true);
    expect(result.after).toContain('recoloured 2 of 3 text runs');
    expect(keyOfShow(after, 'ssible')).not.toBe(white);
    expect(keyOfShow(after, 'Consequences')).not.toBe(white);
    // The piece that already passed is left exactly as it was.
    expect(keyOfShow(after, 'Po')).toBe(keyOfShow(original, 'Po'));
  });

  it('holds the item for a visual check, changing nothing, only when every piece passes', async () => {
    const { doc, font } = await pageWithFont();
    const original = labelOnBand(font, '0 0 0 1 k', '0 0 0 1 k');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 110, '#0a0a0a', '#b3b3b3'));

    expect(isContrastDetectionFalsePositive(result.error)).toBe(true);
    expect(result.error).toContain('All 3 text runs');
    expect(result.error).toMatch(/lowest \d+\.\d\d:1 for text #[0-9a-f]{6}, required 4\.5:1; audit measured #0a0a0a on #b3b3b3/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });

  it('rolls back the backplate exclusions of the runs it reverts when another run cannot be fixed', async () => {
    const { doc, font } = await pageWithFont();
    const original = labelOnBand(font, '0 0 0 0 k');
    writePageContent(doc, 1, original);
    const exclusions = [{ x: 1, y: 1, width: 1, height: 1 }];
    // The last run (fixed first) gets a backplate and registers its area;
    // the next one cannot be fixed, so the whole item is reverted.
    const writer = pdfContrastWriterService as unknown as { fixOneRun: (...args: unknown[]) => Promise<unknown> };
    const spy = vi.spyOn(writer, 'fixOneRun')
      .mockImplementationOnce(async (...args: unknown[]) => {
        (args[7] as typeof exclusions).push({ x: 150, y: 595, width: 80, height: 15 });
        return { issueId: 'contrast-1', success: true, before: 'a', after: 'backplate' };
      })
      .mockResolvedValueOnce({ issueId: 'contrast-1', success: false, before: 'a', after: 'unknown', error: 'no colour reaches it' });

    try {
      const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 110, '#ffffff', '#b3b3b3'), undefined, exclusions);

      expect(result.success).toBe(false);
      expect(result.error).toContain('reverted all of them');
      expect(decodePageContent(doc, 1)).toBe(original);
      expect(exclusions).toEqual([{ x: 1, y: 1, width: 1, height: 1 }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not decline text that is not drawn in fill mode (Tr 1, a light stroke)', async () => {
    const { doc, font } = await pageWithFont();
    // Dark fill, but stroked only, in white: a reader sees white on grey.
    const original = labelOnBand(font, '0 0 0 1 k', '0 0 0 1 k', '1 Tr\n1 1 1 RG\n');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 18, '#ffffff', '#b3b3b3'));

    expect(isContrastDetectionFalsePositive(result.error)).toBe(false);
  });
});

describe('contrast writer: damage guard', () => {
  it('reverts a fix that lightens dark text on white beside a dark image, and leaves it for manual review', async () => {
    const { doc, font } = await pageWithFont();
    // A dark image right of the line, standing in for a photo.
    const png = await doc.embedPng(darkPng());
    const res = doc.getPage(0).node.Resources()!;
    res.set(PDFName.of('XObject'), doc.context.obj({ Im0: png.ref }));
    const original = `q
120 0 0 120 200 560 cm
/Im0 Do
Q
BT
0.137 0.122 0.125 rg
${font} 10 Tf
1 0 0 1 60 600 Tm
(Body text beside) Tj
ET
`;
    writePageContent(doc, 1, original);
    // The sampler reads the photo as background, so every write "verifies".
    vi.mocked(verifyContrastInRegion).mockResolvedValue({
      ratio: 8, passes: true, foreground: '#f0f0f0', background: '#333333', uncertain: false, variance: 0,
    });

    try {
      const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 80, '#231f20', '#333333', 1.2));

      expect(result.success).toBe(false);
      expect(result.error?.startsWith(CONTRAST_FIX_DAMAGE_MARKER)).toBe(true);
      expect(result.error).toContain('left for manual review');
      expect(decodePageContent(doc, 1)).toBe(original);
    } finally {
      vi.mocked(verifyContrastInRegion).mockReset();
    }
  });

  it('reverts the fix when the check after it fails, instead of keeping it unchecked or throwing', async () => {
    const { doc, font } = await pageWithFont();
    const original = labelOnBand(font, '0 0 0 0 k').replace(/12 0 Td\r?\n\(ssible\) Tj\r?\n30 0 Td\r?\n\(Consequences\) Tj\r?\n/, '');
    writePageContent(doc, 1, original);
    vi.mocked(measureAgainstSurroundings)
      .mockResolvedValueOnce([{ ratio: 2.1, text: '#ffffff', surroundings: '#b3b3b3' }])
      .mockRejectedValueOnce(new Error('render worker timed out'));

    try {
      const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 12, '#ffffff', '#b3b3b3'));

      expect(result.success).toBe(false);
      expect(result.error?.startsWith(CONTRAST_FIX_UNCHECKED_MARKER)).toBe(true);
      expect(result.error).toContain('left for manual review');
      expect(decodePageContent(doc, 1)).toBe(original);
    } finally {
      vi.mocked(measureAgainstSurroundings).mockReset();
    }
  });

  it('measures text against the median of the pixels around it, not against a neighbouring dark block', () => {
    // 60 x 30 white canvas; dark text pixels in a box; a dark block to its right.
    const cw = 60, ch = 30;
    const data = new Uint8ClampedArray(cw * ch * 4).fill(255);
    const paint = (x0: number, y0: number, x1: number, y1: number, v: number): void => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * cw + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = v;
      }
    };
    paint(44, 0, 60, 30, 40); // the "photo"
    paint(12, 12, 16, 18, 30); // glyph strokes
    paint(20, 12, 24, 18, 30);
    const box = { x: 10, top: 10, w: 30, h: 10 };

    const dark = measureInkAgainstSurroundings(data, cw, ch, box)!;
    expect(dark.surroundings).toBe('#ffffff');
    expect(dark.ratio).toBeGreaterThan(10);

    paint(12, 12, 16, 18, 235); // the same glyphs, lightened
    paint(20, 12, 24, 18, 235);
    const light = measureInkAgainstSurroundings(data, cw, ch, box)!;
    expect(light.ratio).toBeLessThan(1.3);
    expect(measureInkAgainstSurroundings(data, cw, ch, { x: 100, top: 0, w: 5, h: 5 })).toBeNull();
  });
});

describe('findRunsInItemBox / textRenderModesInRange', () => {
  it('returns every non-blank run anchored inside the item, in stream order', () => {
    const c = 'BT /F1 10 Tf 1 0 0 1 60 600 Tm (Po) Tj 12 0 Td ( ) Tj 3 0 Td (ssible) Tj 200 0 Td (Far) Tj ET';
    const runs = findRunsInItemBox(c, { x: 60, baselineY: 600, width: 60, height: 10 });
    expect(runs.map((r) => c.slice(r.start, r.lastShowEnd).match(/\((.*)\)/)![1])).toEqual(['Po', 'ssible']);
    expect(findRunsInItemBox(c, { x: 60, baselineY: 640, width: 60, height: 10 })).toEqual([]);
  });

  it('tracks Tr across BT/ET and through q/Q', () => {
    const c = '3 Tr BT (a) Tj ET q 0 Tr BT (b) Tj ET Q BT (c) Tj ET';
    expect(textRenderModesInRange(c, 0, c.length)).toEqual([3, 0, 3]);
    expect(textRenderModesInRange(c, c.indexOf('(b)'), c.length)).toEqual([0, 3]);
  });
});

/** A 4 x 4 solid #333333 PNG. */
function darkPng(): Uint8Array {
  return Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGMwRgIMxHEA+NQJkSIm9Y0AAAAASUVORK5CYII=',
    'base64'
  ));
}

// Small type kerned pair by pair: each run is placed by its own Td and a
// few are two narrow glyphs ("ta", "ik"), under the 10 px the ink sampler
// reads at least, so a run's box also catches the stem of the "b" after it. Runs are fixed last to first; once a neighbour is
// recoloured, an ink sample taken just before a narrow run's own write
// already reads the new colour, the rendered check sees no change, and the
// whole item was reverted. Each run is now compared against its ink as
// sampled before any run of the item was written.
describe('fixColorContrast: many tiny kerned runs on a solid fill', () => {
  it('recolours every run, comparing each against its ink before any run was written', async () => {
    const { doc, font } = await pageWithFont(StandardFonts.HelveticaBold);
    const pieces = ['Sa', 'ta', 'bl', 'ik', 'bl', 'um', ' ', 'ta', 'bl', 'es'];
    const size = 5.76;
    const metrics = await (await PDFDocument.create()).embedFont(StandardFonts.HelveticaBold);
    const widths = pieces.map((piece) => metrics.widthOfTextAtSize(piece, size));
    let x = 100;
    const shows: string[] = [];
    pieces.forEach((piece, i) => {
      shows.push(`${i === 0 ? `${size} 0 0 ${size} ${x} 400 Tm` : `${(widths[i - 1] / size).toFixed(3)} 0 Td`}\n(${piece}) Tj`);
      x += widths[i];
    });
    const content = `0.725 0.725 0.737 rg\n90 392 120 20 re\nf\nBT\n0 0 0 0 k\n/${font} 1 Tf\n${shows.join('\n')}\nET\n`;
    writePageContent(doc, 1, content);

    const issue = { ...issueFor(100, 400, x - 100, '#ffffff', '#b9b9bc', 1.96), boundingBox: {
      x: 100, y: PAGE_H - 400, width: x - 100, height: size, pageWidth: PAGE_W, pageHeight: PAGE_H,
    } };
    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    const after = decodePageContent(doc, 1)!;
    // Every piece with glyphs is recoloured (a lone space has no ink to fix).
    for (const piece of pieces.filter((p) => p.trim() !== '')) {
      expect(keyOfShow(after, piece)).not.toBe(keyOfShow(content, piece));
    }
  });
});
