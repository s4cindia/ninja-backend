/**
 * The contrast writer never draws a backplate that could hide text. Checked
 * before anything is written (backplateRefusal):
 * - rotated text: the plate is an upright box at the finding's box, measured
 *   as if the text ran left to right; vertical text runs up from its origin,
 *   so the plate would land beside it, over whatever the page drew there;
 * - a plate whose colour contrasts with the text's by less than 4.5:1.
 * Synthetic pages only. The two writer cases mirror the two shapes seen
 * live: dark text on a pale panel (a white plate) and grey text on white
 * (a black plate), both vertical labels over drawn art.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { backplateRefusal, MIN_PLATE_TEXT_CONTRAST } from '../../../../src/services/pdf/pdf-contrast-backplate';
import { textMatricesOverRun } from '../../../../src/services/pdf/contrast-content-stream';
import { pdfContrastWriterService } from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { verifyContrastInRegion, verifyBackplateContrast } from '../../../../src/services/pdf/color-contrast-verification';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// The recolour tiers are steered to fail (uncertain) so the writer reaches its
// backplate tier, and the plate's own check is steered to PASS: without the
// guard, the writer would draw the plate and report the issue fixed.
vi.mock('../../../../src/services/pdf/color-contrast-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/color-contrast-verification')>();
  return { ...actual, verifyContrastInRegion: vi.fn(actual.verifyContrastInRegion), verifyBackplateContrast: vi.fn(actual.verifyBackplateContrast) };
});

const SIZE = 300;
const UPRIGHT = { a: 1, b: 0, c: 0, d: 1 };

async function page(content: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const p = doc.addPage([SIZE, SIZE]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.node.setFontDictionary(PDFName.of('F1'), font.ref);
  writePageContent(doc, 1, content);
  return PDFDocument.load(await doc.save());
}

/** A finding for the run at (x, baseline), boxed the way it was live: as if the text ran left to right from its origin. */
const issueAt = (x: number, baseline: number, fg: string, bg: string, ratio: number): AuditIssue => ({
  id: 'contrast-1', source: 'contrast-validator', severity: 'serious', code: 'COLOR-CONTRAST', message: 'm',
  location: `Page 1 at (${x}, ${baseline})`, pageNumber: 1,
  boundingBox: { x, y: SIZE - baseline, width: 40, height: 8, pageWidth: SIZE, pageHeight: SIZE },
  contrastData: { ratio, foreground: fg, background: bg, requiredRatio: 4.5, isLargeText: false, measuredBy: 'pixels' },
} as unknown as AuditIssue);

async function fixWithPlateTierReached(doc: PDFDocument, issue: AuditIssue) {
  vi.mocked(verifyContrastInRegion).mockClear();
  vi.mocked(verifyBackplateContrast).mockClear();
  vi.mocked(verifyContrastInRegion)
    .mockResolvedValueOnce({ ratio: 1.3, passes: false, foreground: '#646b75', background: '#eff1f5', uncertain: true, variance: 0.05 })
    .mockResolvedValueOnce({ ratio: 1.5, passes: false, foreground: '#000000', background: '#eff1f5', uncertain: true, variance: 0.05 });
  vi.mocked(verifyBackplateContrast).mockResolvedValue({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });
  return pdfContrastWriterService.fixColorContrast(doc, issue);
}

describe('backplate guard: rotated text (writer)', () => {
  it('dark vertical text on a pale panel: no white plate is drawn over the art beside it', async () => {
    const content = [
      '0.937 0.945 0.961 rg 100 80 120 120 re f',
      '0.41 0.44 0.48 rg 160 96 30 10 re f',
      'BT 0.122 0.16 0.215 rg /F1 1 Tf 0 8 -8 0 160 100 Tm (Axis label) Tj ET',
    ].join('\n');
    const doc = await page(content);
    const before = decodePageContent(doc, 1);

    const result = await fixWithPlateTierReached(doc, issueAt(160, 100, '#69707b', '#eff1f5', 4.41));

    expect(result.success).toBe(false);
    expect(result.error).toContain('did not draw a backplate: the text is rotated');
    expect(vi.mocked(verifyBackplateContrast)).not.toHaveBeenCalled();
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(decodePageContent(doc, 1)).not.toContain('NinjaBackplate');
  });

  it('grey vertical text on white: no black plate is drawn over the art beside it', async () => {
    const content = [
      '0.67 0.65 0.67 rg 150 96 30 10 re f',
      'BT 0.421 0.467 0.523 rg /F1 1 Tf 0 8 -8 0 150 100 Tm (Axis label) Tj ET',
    ].join('\n');
    const doc = await page(content);
    const before = decodePageContent(doc, 1);

    const result = await fixWithPlateTierReached(doc, issueAt(150, 100, '#aba5aa', '#ffffff', 2.42));

    expect(result.success).toBe(false);
    expect(result.error).toContain('did not draw a backplate: the text is rotated');
    expect(vi.mocked(verifyBackplateContrast)).not.toHaveBeenCalled();
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('upright text under a flipped CTM (flipped CTM and flipped Tm) gets its plate', async () => {
    // Upright on the page: y flipped by the CTM and flipped back by the text
    // matrix. The run starts right after BT, before the Tm replaces the
    // identity; only the matrix the text is drawn with counts.
    const doc = await page(`1 0 0 -1 0 ${SIZE} cm BT 0.421 0.467 0.523 rg /F1 8 Tf 1 0 0 -1 150 200 Tm (Axis label) Tj ET`);

    const result = await fixWithPlateTierReached(doc, issueAt(150, SIZE - 200, '#aba5aa', '#ffffff', 2.42));

    expect(result.success).toBe(true);
    expect(result.after).toContain('backplate #000000');
    expect(decodePageContent(doc, 1)).toContain('NinjaBackplate');
  });

  it('guard: the same grey text set upright still gets its plate', async () => {
    const doc = await page('BT 0.421 0.467 0.523 rg /F1 8 Tf 1 0 0 1 150 100 Tm (Axis label) Tj ET');

    const result = await fixWithPlateTierReached(doc, issueAt(150, 100, '#aba5aa', '#ffffff', 2.42));

    expect(result.success).toBe(true);
    expect(result.after).toContain('backplate #000000');
    expect(decodePageContent(doc, 1)).toContain('NinjaBackplate');
  });
});

describe('textMatricesOverRun', () => {
  it('reads the text matrix in effect at the run, and every one inside it', () => {
    const content = 'BT /F1 1 Tf 0 8 -8 0 160 100 Tm (a) Tj 1 0 0 1 10 10 Tm (b) Tj ET';
    const bt = content.indexOf('BT');
    const run = content.indexOf('(a)');
    expect(textMatricesOverRun(content, bt, run, content.indexOf('ET'))).toEqual([{ a: 0, b: 8, c: -8, d: 0 }, UPRIGHT]);
    expect(textMatricesOverRun(content, bt, content.indexOf('(b)'), content.indexOf('ET'))).toEqual([UPRIGHT]);
  });

  it('leaves out a matrix replaced before any text is shown', () => {
    const content = '1 0 0 -1 0 300 cm BT /F1 8 Tf 1 0 0 -1 150 200 Tm (a) Tj ET';
    const bt = content.indexOf('BT');
    expect(textMatricesOverRun(content, bt, bt + 2, content.indexOf('ET'))).toEqual([{ a: 1, b: 0, c: 0, d: -1 }]);
  });

  it('reads the matrix at each show, after Td and T* (which only translate), once per distinct matrix', () => {
    const content = 'BT 0 8 -8 0 10 10 Tm (a) Tj 0 -12 Td (b) Tj T* (c) Tj ET';
    const bt = content.indexOf('BT');
    expect(textMatricesOverRun(content, bt, bt + 2, content.indexOf('ET'))).toEqual([{ a: 0, b: 8, c: -8, d: 0 }]);
  });

  it('is the identity when the text object sets no matrix', () => {
    const content = 'BT /F1 9 Tf 40 50 Td (a) Tj ET';
    expect(textMatricesOverRun(content, 0, content.indexOf('(a)'), content.indexOf('ET'))).toEqual([UPRIGHT]);
  });
});

describe('backplateRefusal', () => {
  const ok = { ctm: { a: 1, d: 1 }, textMatrices: [UPRIGHT], requiredRatio: 4.5 };

  it('refuses a black plate behind black text (1:1)', () => {
    expect(backplateRefusal({ ...ok, plateRgb: [0, 0, 0], textRgbs: [[0, 0, 0]] })).toMatch(/only 1:1 .*could hide the text/);
  });

  it('refuses a white plate behind near-white text', () => {
    expect(backplateRefusal({ ...ok, plateRgb: [1, 1, 1], textRgbs: [[0.94, 0.95, 0.96]] })).toContain('could hide the text');
  });

  it('refuses when any known colour of the text is too close, even if another is fine', () => {
    expect(backplateRefusal({ ...ok, plateRgb: [1, 1, 1], textRgbs: [[0, 0, 0], [0.9, 0.9, 0.9]] })).toContain('could hide the text');
  });

  it('refuses when the text colour is not known', () => {
    expect(backplateRefusal({ ...ok, plateRgb: [0, 0, 0], textRgbs: [null, undefined] })).toContain('not known');
  });

  it('uses the finding\'s required ratio when it is higher than the floor', () => {
    // Black on mid grey is ~5.3:1: enough at 4.5, not at 7.
    const grey: [number, number, number] = [0.5, 0.5, 0.5];
    expect(backplateRefusal({ ...ok, plateRgb: [0, 0, 0], textRgbs: [grey] })).toBeNull();
    expect(backplateRefusal({ ...ok, requiredRatio: 7, plateRgb: [0, 0, 0], textRgbs: [grey] })).toContain('needs 7:1');
  });

  it('refuses rotated, skewed or mirrored text', () => {
    const plate = { plateRgb: [0, 0, 0] as [number, number, number], textRgbs: [[1, 1, 1] as [number, number, number]], requiredRatio: 4.5 };
    expect(backplateRefusal({ ...plate, ctm: { a: 1, d: 1 }, textMatrices: [{ a: 0, b: 8, c: -8, d: 0 }] })).toContain('rotated');
    expect(backplateRefusal({ ...plate, ctm: { a: 1, d: 1 }, textMatrices: [{ a: 8, b: 0, c: 2, d: 8 }] })).toContain('rotated');
    expect(backplateRefusal({ ...plate, ctm: { a: 1, d: 1 }, textMatrices: [{ a: -8, b: 0, c: 0, d: 8 }] })).toContain('mirrored');
    expect(backplateRefusal({ ...plate, ctm: { a: 1, d: 1 }, textMatrices: [UPRIGHT, { a: 0, b: 8, c: -8, d: 0 }] })).toContain('rotated');
  });

  it('allows a flipped CTM with a matching flipped text matrix (upright on the page)', () => {
    expect(backplateRefusal({ ctm: { a: 1, d: -1 }, textMatrices: [{ a: 8, b: 0, c: 0, d: -8 }], plateRgb: [0, 0, 0], textRgbs: [[1, 1, 1]], requiredRatio: 4.5 })).toBeNull();
  });

  it('allows a contrasting plate behind upright text', () => {
    expect(backplateRefusal({ ...ok, plateRgb: [0, 0, 0], textRgbs: [[1, 1, 1], [0.98, 0.98, 0.98]] })).toBeNull();
    expect(MIN_PLATE_TEXT_CONTRAST).toBe(4.5);
  });
});
