/**
 * Luminosity soft masks in pdfjs rendering on Node canvas: masked artwork is
 * drawn masked, not as its whole rectangle. Synthetic pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, StandardFonts } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { renderPageForContrastFromBuffer } from '../../../../src/services/pdf/validators/pdf-contrast.validator';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { SoftMaskFilterFactory } from '../../../../src/services/pdf/pdfjs-soft-mask-support';

const SCALE = 1.5;
const SIZE = 200;

/**
 * A page with `content`, where /GS1 is a graphics state whose luminosity soft
 * mask is black (fully transparent) everywhere except a white 30 x 30 square
 * at (50, 50). Optionally a Helvetica /F1 font.
 */
async function maskedPage(content: string, opts: { backdrop?: number[] } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([SIZE, SIZE]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  const ctx = doc.context;
  const mask = ctx.stream('0 g 0 0 200 200 re f 1 g 50 50 30 30 re f', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, SIZE, SIZE],
    Group: { S: 'Transparency', CS: 'DeviceGray' },
  });
  const smask: Record<string, unknown> = { Type: 'Mask', S: 'Luminosity', G: ctx.register(mask) };
  if (opts.backdrop) smask.BC = opts.backdrop;
  const gs = ctx.obj({ Type: 'ExtGState', SMask: ctx.obj(smask) });
  const resources = page.node.Resources() as PDFDict;
  resources.set(PDFName.of('ExtGState'), ctx.obj({ GS1: gs }));
  writePageContent(doc, 1, content);
  return Buffer.from(await doc.save());
}

async function pixelAt(buf: Buffer, x: number, y: number): Promise<number[]> {
  const r = await renderPageForContrastFromBuffer(buf, { pageNumber: 1, width: SIZE, height: SIZE, rotation: 0, content: [1] } as never);
  const px = Math.round(x * SCALE);
  const py = Math.round((SIZE - y) * SCALE);
  const i = (py * r.cw + px) * 4;
  return Array.from(r.data.slice(i, i + 3));
}

describe('soft masks in contrast rendering', () => {
  it('draws a luminosity-masked fill only where its mask is light', async () => {
    const buf = await maskedPage('q /GS1 gs 0.4 g 40 40 120 120 re f Q');
    // Inside the mask's white square: the grey fill.
    for (const v of await pixelAt(buf, 65, 65)) expect(v).toBeCloseTo(102, -1);
    // Outside it the mask is black: nothing drawn, the white page shows.
    expect(await pixelAt(buf, 120, 120)).toEqual([255, 255, 255]);
  });

  it('lets text beside masked-out artwork pass contrast', async () => {
    // Black text on the white page, under the masked-out part of a grey slab.
    const buf = await maskedPage([
      'q /GS1 gs 0.38 0.38 0.4 rg 0 90 200 40 re f Q',
      'BT /F1 9 Tf 0 0 0 rg 1 0 0 1 90 105 Tm (Body text beside a photo) Tj ET',
    ].join('\n'));
    const report = await pdfAuditService.runAuditFromBuffer(buf, 'soft-mask-test', 'test.pdf', 'custom', ['contrast']);
    expect(report.issues.filter((i) => i.code === 'COLOR-CONTRAST')).toEqual([]);
  });
});

describe('SoftMaskFilterFactory', () => {
  it('gives one marker per distinct conversion and "none" for other filters', () => {
    const f = new SoftMaskFilterFactory();
    const lum = f.addLuminosityFilter(null);
    expect(lum).toMatch(/^url\(#ninja-soft-mask-/);
    expect(f.addLuminosityFilter(null)).toBe(lum);
    const table = Array.from({ length: 256 }, (_, i) => 255 - i);
    const withMap = f.addLuminosityFilter(table);
    expect(withMap).not.toBe(lum);
    expect(f.addLuminosityFilter([...table])).toBe(withMap);
    expect(f.addAlphaFilter(null)).toBe('none');
    expect(f.addAlphaFilter(table)).toMatch(/^url\(#ninja-soft-mask-/);
    expect(f.addFilter()).toBe('none');
    expect(f.addHCMFilter()).toBe('none');
  });
});
