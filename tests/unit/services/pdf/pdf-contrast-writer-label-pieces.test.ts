/**
 * The contrast writer on a flagged label drawn in several pieces over a
 * background that is not one solid drawn fill. All fixtures are synthetic.
 *
 * Pattern (modelled on a diagram): white labels on grey circles, where the
 * circles are an image (or a curved shape), and each label is drawn piece by
 * piece in one text object, each piece placed by its own Td, sometimes over
 * several lines. The colour is set once, before the text object. Fixing only
 * the piece at the item's position left the rest of the word white, and the
 * check after the fix (the darkest ink across the box) passed the label.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import {
  pdfContrastWriterService,
  isContrastFixRevertedForReview,
} from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { fillColorKeysAtPaintOps } from '../../../../src/services/pdf/contrast-content-stream';
import { verifyContrastInRegion } from '../../../../src/services/pdf/color-contrast-verification';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

vi.mock('../../../../src/services/pdf/color-contrast-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/color-contrast-verification')>();
  return { ...actual, verifyContrastInRegion: vi.fn(actual.verifyContrastInRegion) };
});

const PAGE_W = 500;
const PAGE_H = 700;
const WHITE = 'rgb:1.000,1.000,1.000';

afterEach(async () => {
  const actual = await vi.importActual<typeof import('../../../../src/services/pdf/color-contrast-verification')>(
    '../../../../src/services/pdf/color-contrast-verification',
  );
  vi.mocked(verifyContrastInRegion).mockImplementation(actual.verifyContrastInRegion);
  vi.restoreAllMocks();
});

/** A one-page document with Helvetica, and a flat grey image XObject when `withImage`. */
async function page(withImage: boolean): Promise<{ doc: PDFDocument; font: string; image: string | null }> {
  const src = await PDFDocument.create();
  const p = src.addPage([PAGE_W, PAGE_H]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  p.drawText('x', { x: 0, y: 0, size: 1, font });
  if (withImage) {
    const canvas = createCanvas(16, 16);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#999999';
    ctx.fillRect(0, 0, 16, 16);
    const png = await src.embedPng(canvas.toBuffer('image/png'));
    p.drawImage(png, { x: 0, y: 0, width: 1, height: 1 });
  }
  const doc = await PDFDocument.load(await src.save());
  const resources = doc.getPage(0).node.Resources()!;
  const fontName = resources.lookup(PDFName.of('Font'), PDFDict).keys()[0].asString();
  const image = withImage ? resources.lookup(PDFName.of('XObject'), PDFDict).keys()[0].asString() : null;
  return { doc, font: fontName, image };
}

/** A grey background over [x, y, w, h]: the image drawn there, or a filled ellipse made of curves. */
function greyBackground(image: string | null, x: number, y: number, w: number, h: number): string {
  if (image) return `q\n${w} 0 0 ${h} ${x} ${y} cm\n${image} Do\nQ\n`;
  const k = 0.5523;
  const cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2;
  return `q\n0.6 g\n${cx + rx} ${cy} m\n` +
    `${cx + rx} ${cy + k * ry} ${cx + k * rx} ${cy + ry} ${cx} ${cy + ry} c\n` +
    `${cx - k * rx} ${cy + ry} ${cx - rx} ${cy + k * ry} ${cx - rx} ${cy} c\n` +
    `${cx - rx} ${cy - k * ry} ${cx - k * rx} ${cy - ry} ${cx} ${cy - ry} c\n` +
    `${cx + k * rx} ${cy - ry} ${cx + rx} ${cy - k * ry} ${cx + rx} ${cy} c\nf\nQ\n`;
}

function issueAt(x: number, baselineY: number, width: number, fg = '#ffffff', bg = '#999999', ratio = 2.85, id = 'contrast-1'): AuditIssue {
  return {
    id,
    source: 'contrast-validator',
    severity: 'critical',
    code: 'COLOR-CONTRAST',
    message: `Text has contrast ratio ${ratio}:1 (minimum 4.5:1 required for normal text)`,
    pageNumber: 1,
    boundingBox: { x, y: PAGE_H - baselineY, width, height: 12, pageWidth: PAGE_W, pageHeight: PAGE_H },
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

/** One word drawn as three pieces on one line, white, colour set before BT. */
function oneLineLabel(font: string, bg: string, middleOp = ''): string {
  return `${bg}1 g
BT
${font} 12 Tf
1 0 0 1 100 600 Tm
(Tr) Tj
11.3 0 Td
${middleOp}(us) Tj
12.7 0 Td
(t) Tj
ET
`;
}

/** A label over three lines ("Str|ategy", "or", "Opportunit|y"), white, in one text object. */
function threeLineLabel(font: string, bg: string): string {
  return `${bg}1 g
BT
${font} 12 Tf
1 0 0 1 100 600 Tm
(Str) Tj
17.3 0 Td
(ategy) Tj
-12.3 -14 Td
(or) Tj
-10 -14 Td
(Opportunit) Tj
56.7 0 Td
(y) Tj
ET
`;
}

describe('contrast writer: a label drawn in pieces over a background that is not a solid fill', () => {
  for (const kind of ['image', 'curved shape'] as const) {
    it(`recolours every piece of a one-line label the same (${kind} background)`, async () => {
      const { doc, font, image } = await page(kind === 'image');
      const original = oneLineLabel(font, greyBackground(kind === 'image' ? image : null, 80, 560, 80, 80));
      writePageContent(doc, 1, original);
      expect(keyOfShow(original, 'us')).toBe(WHITE);

      const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 28));
      const after = decodePageContent(doc, 1)!;

      expect(result.success).toBe(true);
      const tr = keyOfShow(after, 'Tr');
      expect(tr).not.toBe(WHITE);
      expect(keyOfShow(after, 'us')).toBe(tr);
      expect(keyOfShow(after, 't')).toBe(tr);
    });
  }

  it('recolours a three-line label as one, and reports a later issue on its other lines from their own pieces without writing again', async () => {
    const { doc, font, image } = await page(true);
    const original = threeLineLabel(font, greyBackground(image, 70, 540, 110, 90));
    writePageContent(doc, 1, original);

    const first = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 48));
    const afterFirst = decodePageContent(doc, 1)!;

    expect(first.success).toBe(true);
    const fixed = keyOfShow(afterFirst, 'Str');
    expect(fixed).not.toBe(WHITE);
    for (const piece of ['ategy', 'or', 'Opportunit', 'y']) expect(keyOfShow(afterFirst, piece)).toBe(fixed);

    // The audit's own issue for the "or" line, still carrying the audited colours.
    const second = await pdfContrastWriterService.fixColorContrast(doc, issueAt(105, 586, 11, '#ffffff', '#999999', 2.85, 'contrast-2'));
    expect(second.success).toBe(true);
    expect(second.after).toContain('recoloured with its label by an earlier fix');
    expect(decodePageContent(doc, 1)).toBe(afterFirst);
  });

  it('joins a loosely set next line (about 1.53 font sizes down) whose line below has no issue of its own', async () => {
    const { doc, font, image } = await page(true);
    // 12 pt text; the first gap is 18.4 pt, the second 13.3 pt. Only the
    // first line is flagged: nothing else would reach the other two.
    const original = `${greyBackground(image, 70, 540, 110, 90)}1 g
BT
${font} 12 Tf
1 0 0 1 100 600 Tm
(Str) Tj
17.3 0 Td
(ategy) Tj
-12.3 -18.4 Td
(or) Tj
-10 -13.3 Td
(Opportunit) Tj
56.7 0 Td
(y) Tj
ET
`;
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 48));
    const after = decodePageContent(doc, 1)!;

    expect(result.success).toBe(true);
    const fixed = keyOfShow(after, 'Str');
    expect(fixed).not.toBe(WHITE);
    for (const piece of ['ategy', 'or', 'Opportunit', 'y']) expect(keyOfShow(after, piece)).toBe(fixed);
  });

  it('leaves a piece of another colour in the label unchanged', async () => {
    const { doc, font, image } = await page(true);
    // "t" is already black, with its own colour op.
    const original = oneLineLabel(font, greyBackground(image, 80, 560, 80, 80)).replace('(t) Tj', '0 g\n(t) Tj');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 28));
    const after = decodePageContent(doc, 1)!;

    expect(result.success).toBe(true);
    const tr = keyOfShow(after, 'Tr');
    expect(tr).not.toBe(WHITE);
    expect(keyOfShow(after, 'us')).toBe(tr);
    expect(keyOfShow(after, 't')).toBe(keyOfShow(original, 't'));
  });

  /** "Tr" and "us" dark grey (failing on the grey), "t" white with its own colour op. */
  function mixedLabel(font: string, image: string | null): string {
    return oneLineLabel(font, greyBackground(image, 80, 560, 80, 80))
      .replace('1 g\nBT', '0.25 g\nBT')
      .replace('(t) Tj', '1 g\n(t) Tj');
  }
  // The audit's colour is a blend of the item's runs, as when pdfjs merges them.
  const mixedIssue = (): AuditIssue => issueAt(100, 600, 28, '#d0d0d0', '#999999', 1.9);

  /**
   * Stands in for the single-run path (fixContrastIssue with skipLabel):
   * draws `pieces` black and reports success. Whether that path really fixes
   * every run depends on how the platform rasterizes the text, so the tests
   * fix its outcome instead.
   */
  function stubSingleRunPath(doc: PDFDocument, original: string, pieces: Array<'Tr' | 't'>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = pdfContrastWriterService as any;
    const real = svc.fixContrastIssue.bind(svc);
    return vi.spyOn(svc, 'fixContrastIssue').mockImplementation(async (...args: unknown[]) => {
      if (args[4] !== true) return real(...args);
      let content = original;
      if (pieces.includes('Tr')) content = content.replace('0.25 g\nBT', '0 g\nBT');
      if (pieces.includes('t')) content = content.replace('1 g\n(t) Tj', '0 g\n(t) Tj');
      writePageContent(doc, 1, content);
      return { issueId: 'contrast-1', success: true, before: 'b', after: '#000000 on #999999 (verified 5.22:1)' };
    });
  }

  it('holds the issue when the single-run fix still leaves a piece of another colour failing', async () => {
    const { doc, font, image } = await page(true);
    const original = mixedLabel(font, image);
    writePageContent(doc, 1, original);
    // "Tr" and "us" made black, the white "t" left as it is, reported as a success.
    const spy = stubSingleRunPath(doc, original, ['Tr']);

    const result = await pdfContrastWriterService.fixColorContrast(doc, mixedIssue());

    expect(spy.mock.calls.some((c) => c[4] === true)).toBe(true);
    expect(result.success).toBe(false);
    expect(isContrastFixRevertedForReview(result.error)).toBe(true);
    expect(result.error).toMatch(/neither recolouring the whole label nor the single-run fix .* left all 3 piece\(s\) verifying on their own; reverted/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });

  it('keeps the single-run fix for a piece of another colour when every piece then verifies on its own', async () => {
    const { doc, font, image } = await page(true);
    const original = mixedLabel(font, image);
    writePageContent(doc, 1, original);
    // A single-run fix that reaches every run: all three pieces drawn black.
    const spy = stubSingleRunPath(doc, original, ['Tr', 't']);

    const result = await pdfContrastWriterService.fixColorContrast(doc, mixedIssue());
    const after = decodePageContent(doc, 1)!;

    expect(spy.mock.calls.some((c) => c[4] === true)).toBe(true);
    expect(result.success).toBe(true);
    expect(result.after).toMatch(/each of the item's 3 piece\(s\) verified on its own/);
    for (const piece of ['Tr', 'us', 't']) expect(keyOfShow(after, piece)).toBe('rgb:0.000,0.000,0.000');
  });

  it('holds a label with other lines when the page cannot be rendered to measure them, writing nothing', async () => {
    const { doc, font, image } = await page(true);
    const original = threeLineLabel(font, greyBackground(image, 70, 540, 110, 90));
    writePageContent(doc, 1, original);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfContrastWriterService as any, 'extractSinglePageBuffer').mockResolvedValue(null);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 48));

    expect(result.success).toBe(false);
    expect(isContrastFixRevertedForReview(result.error)).toBe(true);
    expect(result.error).toMatch(/could not be rendered to measure the label's other lines; nothing was changed/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });

  it('holds a label whose pieces cannot be joined for manual review, writing nothing', async () => {
    const { doc, font, image } = await page(true);
    // A colour op between the pieces: one span cannot carry one colour.
    const original = oneLineLabel(font, greyBackground(image, 80, 560, 80, 80), '1 g\n');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 28));

    expect(result.success).toBe(false);
    expect(isContrastFixRevertedForReview(result.error)).toBe(true);
    expect(result.error).toMatch(/cannot be recoloured as one span.*nothing was changed/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });

  it('reverts every piece when one piece does not verify on its own after the fix', async () => {
    const { doc, font, image } = await page(true);
    const original = oneLineLabel(font, greyBackground(image, 80, 560, 80, 80));
    writePageContent(doc, 1, original);
    // The "us" piece (anchored at x 111.3) measures failing on its own.
    const actual = await vi.importActual<typeof import('../../../../src/services/pdf/color-contrast-verification')>(
      '../../../../src/services/pdf/color-contrast-verification',
    );
    vi.mocked(verifyContrastInRegion).mockImplementation(async (buffer, pageNumber, box, ...rest) => {
      const v = await actual.verifyContrastInRegion(buffer, pageNumber, box, ...rest);
      return Math.abs(box.x - 111.3) < 0.01 && v ? { ...v, passes: false, ratio: 2 } : v;
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 600, 28));

    expect(result.success).toBe(false);
    expect(isContrastFixRevertedForReview(result.error)).toBe(true);
    expect(result.error).toMatch(/1 of 3 piece\(s\) did not verify on their own; reverted/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });

  it('pulls no other line into a flagged body-text line of a paragraph', async () => {
    const { doc, font, image } = await page(true);
    // Dark grey body text on white, one text object; only the middle line,
    // drawn in two pieces, sits over a grey strip, where it fails.
    const original = `${greyBackground(image, 90, 556, 320, 16)}0.4 g
BT
${font} 12 Tf
14 TL
1 0 0 1 100 574 Tm
(The first line of the paragraph runs here) Tj
T*
(The flagged middle line) Tj
130 0 Td
(continues here) Tj
-130 -14 Td
(The last line of the paragraph runs here) Tj
ET
`;
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueAt(100, 560, 210, '#666666', '#999999', 1.9));
    const after = decodePageContent(doc, 1)!;

    expect(result.success).toBe(true);
    const middle = keyOfShow(after, 'The flagged middle line');
    expect(middle).not.toBe(keyOfShow(original, 'The flagged middle line'));
    expect(keyOfShow(after, 'continues here')).toBe(middle);
    expect(keyOfShow(after, 'The first line of the paragraph runs here')).toBe(keyOfShow(original, 'The first line of the paragraph runs here'));
    expect(keyOfShow(after, 'The last line of the paragraph runs here')).toBe(keyOfShow(original, 'The last line of the paragraph runs here'));
  });
});
