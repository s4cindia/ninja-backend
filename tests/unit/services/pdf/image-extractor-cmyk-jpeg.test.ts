/**
 * Real-corpus investigation (CMYK alt-text extraction fix): a 4-channel
 * DeviceCMYK JPEG previously fell straight through convertToBase64's JPEG
 * branch to the naive resize/passthrough path, with zero colorspace
 * handling -- plain sharp(...).raw() also silently auto-converts a CMYK
 * JPEG down to 3-channel RGB on its own (confirmed empirically, not
 * assumed), with no Adobe-marker/inversion awareness, which is the actual
 * mechanism behind real Adobe-tool-authored CMYK JPEGs rendering
 * dark/near-black to a vision model. Exercises the real sharp decode/
 * re-encode path (via toColourspace('cmyk') to force genuine 4-channel
 * samples) with genuine JPEG buffers, not mocked ones.
 */
import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { imageExtractorService, hasAdobeApp14Marker } from '../../../../src/services/pdf/image-extractor.service';

// convertToBase64 is private; exercise via cast, same pattern as
// image-extractor-devicen-jpeg.test.ts's own svc access.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = imageExtractorService as any;

/**
 * A real, uniform-colour 8x8 genuine 4-component CMYK JPEG -- built by
 * asking sharp/libvips to do an actual RGB->CMYK colourspace conversion,
 * not a hand-built raw 4-channel buffer: sharp treats a raw buffer created
 * with channels:4 as RGBA and flattens it on JPEG save instead of writing
 * real CMYK data (confirmed empirically). sharp's own CMYK JPEG writer
 * always emits the Adobe APP14 marker and always stores samples in the
 * STANDARD, non-inverted convention (confirmed both here and against a
 * real Adobe-authored CMYK JPEG from the QC corpus) -- it never
 * reproduces the real-world "Adobe tool stores inverted ink amounts"
 * shape directly. This fixture is therefore built around a flat, exactly-
 * known colour (white, whose non-inverted CMYK is (0,0,0,0)) so the SAME
 * real codestream can numerically exercise both sides of the inversion
 * decision below.
 */
async function makeWhiteCmykJpeg(): Promise<Buffer> {
  const rgb = Buffer.alloc(8 * 8 * 3, 255);
  return sharp(rgb, { raw: { width: 8, height: 8, channels: 3 } }).toColourspace('cmyk').jpeg({ quality: 100 }).toBuffer();
}

/**
 * Strips a JPEG's APP14 (Adobe) marker segment byte-for-byte, leaving
 * every other marker/entropy-coded byte untouched -- builds a "no Adobe
 * marker" variant of an otherwise-identical codestream without hand-
 * rolling a second JPEG encoder. Safe only because this fixture's Adobe
 * transform byte is 0 (no YCCK colour transform, confirmed empirically),
 * so removing the marker doesn't change how the entropy-coded component
 * planes actually decode -- only whether hasAdobeApp14Marker can see it.
 */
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

async function meanChannelValue(base64: string): Promise<number> {
  const png = Buffer.from(base64, 'base64');
  const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (const b of data) sum += b;
  return sum / data.length;
}

describe('convertToBase64: CMYK JPEG decode', () => {
  it('fixture premise: a genuine 4-component CMYK JPEG carrying the Adobe marker', async () => {
    const jpeg = await makeWhiteCmykJpeg();
    const { info } = await sharp(jpeg).toColourspace('cmyk').raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(hasAdobeApp14Marker(new Uint8Array(jpeg))).toBe(true);
  });

  it('does not invert a CMYK JPEG with no Adobe APP14 marker, recovering the true (bright) colour', async () => {
    const jpeg = stripAdobeApp14Marker(await makeWhiteCmykJpeg());
    expect(hasAdobeApp14Marker(new Uint8Array(jpeg))).toBe(false);

    const base64 = await svc.convertToBase64(
      new Uint8Array(jpeg), 'jpeg', 8, 8, 1024, 8, { kind: 'cmyk' }, null, true
    );

    expect(base64).toBeTruthy();
    expect(await meanChannelValue(base64)).toBeGreaterThan(200);
  });

  it('inverts a CMYK JPEG that carries the Adobe APP14 marker', async () => {
    const jpeg = await makeWhiteCmykJpeg();
    expect(hasAdobeApp14Marker(new Uint8Array(jpeg))).toBe(true);

    const base64 = await svc.convertToBase64(
      new Uint8Array(jpeg), 'jpeg', 8, 8, 1024, 8, { kind: 'cmyk' }, null, true
    );

    expect(base64).toBeTruthy();
    // Blindly un-inverting this fixture's genuinely non-inverted (0,0,0,0)
    // "white" samples swaps them to (255,255,255,255) -- full ink on every
    // channel -- which the standard CMYK formula renders as black. This
    // demonstrates the marker-gated inversion branch actually fires and
    // applies the expected transform; see makeWhiteCmykJpeg's own doc
    // comment for why a fixture carrying genuinely Adobe-inverted samples
    // isn't constructible through sharp's own JPEG writer (the real-world
    // inversion direction was verified separately against real Adobe-
    // authored CMYK JPEGs from the QC corpus, not committed here).
    expect(await meanChannelValue(base64)).toBeLessThan(60);
  });

  it('returns the raw JPEG bytes unchanged when colorSpaceInfo is not cmyk (e.g. a normal RGB photo)', async () => {
    const rgbRaw = Buffer.from([200, 100, 50, 10, 20, 30, 1, 2, 3, 4, 5, 6]); // 2x2 RGB
    const jpeg = await sharp(rgbRaw, { raw: { width: 2, height: 2, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();

    const base64 = await svc.convertToBase64(new Uint8Array(jpeg), 'jpeg', 2, 2, 1024, 8, { kind: 'rgb' }, null, true);

    expect(base64).toBe(Buffer.from(jpeg).toString('base64'));
  });
});

describe('hasAdobeApp14Marker', () => {
  it('returns false for a plain JPEG with no APP14 segment', async () => {
    const rgbRaw = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    const jpeg = await sharp(rgbRaw, { raw: { width: 2, height: 2, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
    expect(hasAdobeApp14Marker(new Uint8Array(jpeg))).toBe(false);
  });

  it('returns true for a JPEG carrying a real APP14 Adobe marker', async () => {
    const jpeg = await makeWhiteCmykJpeg();
    expect(hasAdobeApp14Marker(new Uint8Array(jpeg))).toBe(true);
  });

  it('does not false-positive on a decoy "Adobe" string planted inside the entropy-coded scan data', async () => {
    const plain = await sharp(Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]), {
      raw: { width: 2, height: 2, channels: 3 },
    }).jpeg({ quality: 100 }).toBuffer();
    expect(hasAdobeApp14Marker(new Uint8Array(plain))).toBe(false);

    // Plant the literal "Adobe" ASCII bytes inside the entropy-coded scan
    // data (after SOS) -- where a blind substring search would wrongly
    // match -- to confirm the marker-framing-aware detector stops at SOS
    // instead of being fooled by this.
    const sosIndex = plain.indexOf(Buffer.from([0xff, 0xda]));
    expect(sosIndex).toBeGreaterThan(-1);
    const decoy = Buffer.from(plain);
    Buffer.from('Adobe', 'ascii').copy(decoy, sosIndex + 20);

    expect(hasAdobeApp14Marker(new Uint8Array(decoy))).toBe(false);
  });
});
