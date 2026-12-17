/**
 * D-11b: the CMYK JPEG decode path in convertToBase64 now stays in one
 * continuous sharp pipeline (toColourspace('cmyk') -> optional .negate()
 * for Adobe-inverted samples -> toColourspace('srgb')) instead of
 * extracting raw samples and running them through convertSamplesToRgb's
 * naive, uncalibrated 'cmyk' formula (R=255*(1-C)*(1-K) etc), which is
 * exact only for achromatic ink (C=M=Y -- why image-extractor-cmyk-
 * jpeg.test.ts's white/black-only fixtures never caught the colour cast
 * this produces on anything chromatic). See the D-11b design note.
 *
 * The expected values below are the literal, stated sRGB swatches chosen
 * for this test -- NOT a value computed by round-tripping through sharp's
 * own conversion and comparing the code under test against that (that
 * would only prove self-consistency with one library's internal model,
 * not real accuracy). sharp is still used to manufacture a realistic CMYK
 * JPEG fixture from each known swatch (unavoidable -- same mechanism the
 * existing makeWhiteCmykJpeg-style fixtures use), but never to decide
 * what the "correct" decoded answer should be.
 */
import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { PDFDocument, PDFName } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { imageExtractorService } from '../../../../src/services/pdf/image-extractor.service';

// convertToBase64 is private; same cast-access pattern as
// image-extractor-cmyk-jpeg.test.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = imageExtractorService as any;

// sharp's own CMYK JPEG writer always stamps the Adobe APP14 marker but
// never actually inverts samples (see image-extractor-cmyk-jpeg.test.ts's
// makeWhiteCmykJpeg doc comment) -- stripping it avoids convertToBase64's
// marker-gated .negate() step firing on a fixture it doesn't apply to.
function stripAdobeApp14Marker(jpeg: Buffer): Buffer {
  const data = jpeg;
  let i = 2;
  while (i + 1 < data.length) {
    if (data[i] !== 0xFF) break;
    let j = i + 1;
    while (data[j] === 0xFF) j++;
    const marker = data[j];
    const markerStart = i;
    i = j + 1;
    if (marker === 0xD9 || marker === 0xDA) break;
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
    const length = (data[i] << 8) | data[i + 1];
    if (marker === 0xEE) {
      return Buffer.concat([data.subarray(0, markerStart), data.subarray(i + length)]);
    }
    i += length;
  }
  return jpeg;
}

async function makeCmykJpeg(rgb: [number, number, number], w = 8, h = 8): Promise<Buffer> {
  const rgbBuf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    rgbBuf[i * 3] = rgb[0]; rgbBuf[i * 3 + 1] = rgb[1]; rgbBuf[i * 3 + 2] = rgb[2];
  }
  const jpeg = await sharp(rgbBuf, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('cmyk').jpeg({ quality: 100 }).toBuffer();
  return stripAdobeApp14Marker(jpeg);
}

async function decodedPixel(base64: string): Promise<[number, number, number]> {
  const png = Buffer.from(base64, 'base64');
  const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return [data[0], data[1], data[2]];
}

const TOLERANCE = 12;

async function expectRecovers(original: [number, number, number]) {
  const jpeg = await makeCmykJpeg(original);
  const base64 = await svc.convertToBase64(
    new Uint8Array(jpeg), 'jpeg', 8, 8, 1024, 8, { kind: 'cmyk' }, null, true
  );
  const decoded = await decodedPixel(base64);
  const delta = original.map((v, i) => Math.abs(v - decoded[i]));
  expect(delta.every((d) => d <= TOLERANCE), `expected ${decoded} within ${TOLERANCE} of ${original}, got deltas ${delta}`).toBe(true);
}

describe('convertToBase64: CMYK colour accuracy (D-11b)', () => {
  it('recovers known chromatic CMYK swatches within tolerance of their stated source sRGB', async () => {
    // Moderate/soft tones, not fully-saturated primaries -- saturated
    // corner colours sit nearer the CMYK gamut boundary and pick up real
    // gamut-mapping loss even under correct colour management, which would
    // make the tolerance check legitimately flaky rather than a clean
    // signal of whether ICC-aware conversion is wired in.
    await expectRecovers([200, 140, 150]); // dusty rose
    await expectRecovers([140, 160, 120]); // sage green
    await expectRecovers([190, 160, 120]); // warm tan
    await expectRecovers([110, 120, 140]); // slate blue-grey
  });

  it('achromatic swatches (white/black) round-trip correctly too', async () => {
    await expectRecovers([255, 255, 255]);
    await expectRecovers([0, 0, 0]);
  });
});

/**
 * An Adobe-marked CMYK JPEG that a PDF viewer paints as `rgb`. libvips
 * stores CMYK JPEG samples inverted and stamps the APP14 marker; inverting
 * its ink before encoding leaves the stored samples equal to the swatch's
 * ink, which is what a viewer paints from (the marker is not consulted in a
 * PDF). The premise test below checks this with pdf.js, not sharp.
 */
async function makeAdobeCmykJpeg(rgb: [number, number, number], w = 8, h = 8): Promise<Buffer> {
  const rgbBuf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) rgbBuf.set(rgb, i * 3);
  return sharp(rgbBuf, { raw: { width: w, height: h, channels: 3 } })
    .pipelineColourspace('cmyk').linear(-1, 255).toColourspace('cmyk').jpeg({ quality: 100 }).toBuffer();
}

/** The colour pdf.js paints the JPEG with as a DeviceCMYK DCTDecode image in a PDF. */
async function renderedByPdfjs(jpeg: Buffer): Promise<[number, number, number]> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([20, 20]);
  const image = doc.context.register(doc.context.stream(jpeg, {
    Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8, Filter: 'DCTDecode',
  }));
  page.node.setXObject(PDFName.of('Im0'), image);
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 20 0 0 20 0 0 cm /Im0 Do Q')));
  const pdf = await pdfjsLib.getDocument({ data: await doc.save(), isEvalSupported: false, useWorkerFetch: false }).promise;
  try {
    const p = await pdf.getPage(1);
    const canvas = createCanvas(20, 20);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await p.render({ canvasContext: canvas.getContext('2d') as any, viewport: p.getViewport({ scale: 1 }), canvas: canvas as any }).promise;
    const px = canvas.getContext('2d').getImageData(10, 10, 1, 1).data;
    return [px[0], px[1], px[2]];
  } finally {
    await pdf.destroy();
  }
}

async function meanPixel(base64: string): Promise<[number, number, number]> {
  const { data, info } = await sharp(Buffer.from(base64, 'base64')).raw().toBuffer({ resolveWithObject: true });
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += info.channels) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
  const n = data.length / info.channels;
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}

const within = (a: number[], b: number[], tol: number): boolean => a.every((v, i) => Math.abs(v - b[i]) <= tol);

describe('convertToBase64: Adobe-marked CMYK JPEG colour', () => {
  const swatches: Array<[number, number, number]> = [[30, 110, 180], [200, 60, 40], [40, 140, 70], [90, 60, 140]];

  it('fixture premise: pdf.js paints each Adobe-marked fixture as its swatch, not its inverse', async () => {
    for (const rgb of swatches) {
      const painted = await renderedByPdfjs(await makeAdobeCmykJpeg(rgb));
      // pdf.js's own CMYK conversion differs from an ICC one by up to ~25 per channel.
      expect(within(painted, rgb, 32), `pdf.js painted ${painted} for ${rgb}`).toBe(true);
    }
  });

  it('decodes each to its swatch: the samples are un-inverted in CMYK, before the conversion to sRGB', async () => {
    for (const rgb of swatches) {
      const jpeg = await makeAdobeCmykJpeg(rgb);
      const base64 = await svc.convertToBase64(new Uint8Array(jpeg), 'jpeg', 8, 8, 1024, 8, { kind: 'cmyk' }, null, true);
      const decoded = await meanPixel(base64);
      expect(within(decoded, rgb, TOLERANCE), `decoded ${decoded.map(Math.round)} for ${rgb}`).toBe(true);
    }
  });
});
