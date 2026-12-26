import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import zlib from 'zlib';
import { PDFName, PDFDict, PDFStream, PDFRawStream, PDFArray, PDFString, PDFHexString, PDFRef, PDFNumber, PDFContext } from 'pdf-lib';
import sharp from 'sharp';
import { pdfParserService, ParsedPDF } from './pdf-parser.service';
import { pdfModifierService } from './pdf-modifier.service';
import { decodePageContent } from './pdf-content-stream-io';
import { locateImageXObjectPlacements } from './mcid-bounding-box';
import { findMultiPanelFigureClusters } from './multi-panel-figure-grouping';
import { figureElementId, firstFigureMcid } from './figure-element-id';

/**
 * A resolved PDF /ColorSpace, reduced to exactly the shapes confirmed
 * real against live X2 image data (a 1,313-image survey): direct
 * DeviceGray/RGB/CMYK, a single /Black-colorant Separation/DeviceN (a
 * common prepress convention for simulating plain black ink via a spot
 * color -- confirmed real: `/DeviceN [/Black] /DeviceCMYK ...`), and
 * Indexed with any of those as its base. ICCBased is accepted only when
 * its /N (component count) unambiguously maps to one of gray/rgb/cmyk --
 * treating the ICC-managed data as if it were the plain device colorspace
 * of the same channel count is an approximation (no real ICC profile
 * transform is applied), acceptable here because the end use is a visual
 * description for an AI vision model, not color-accurate reproduction.
 *
 * Deliberately does NOT attempt Lab, CalRGB/CalGray, Pattern, a
 * multi-colorant DeviceN/Separation, or a non-/Black single colorant (e.g.
 * a real spot color like /PANTONE_186_C) -- none appeared in the real
 * survey, and each needs real, unverified-here machinery (Lab->RGB
 * conversion, a PDF Function evaluator for a genuine tint transform) to
 * render correctly rather than plausibly -- convertSamplesToRgb's
 * grayscale-inversion treatment for 'separation' is only correct for a
 * colorant that actually renders as black (CodeRabbit finding on PR #564,
 * confirmed real: an arbitrary spot color has its own real color via its
 * alternate space + tint transform, which a black-tint assumption would
 * silently paint wrong). resolveColorSpaceInfo returns null for all of
 * these, and callers decline (return null) rather than guess.
 */
export type ColorSpaceInfo =
  | { kind: 'gray' }
  | { kind: 'rgb' }
  | { kind: 'cmyk' }
  | { kind: 'separation' }
  | { kind: 'indexed'; base: ColorSpaceInfo; lookup: Uint8Array };

export function channelsFor(info: ColorSpaceInfo): number | null {
  switch (info.kind) {
    case 'gray': return 1;
    case 'rgb': return 3;
    case 'cmyk': return 4;
    case 'separation': return 1;
    case 'indexed': return 1; // one index byte per pixel, regardless of the base's own channel count
    default: return null;
  }
}

export function resolveColorSpaceInfo(context: PDFContext, csObj: unknown): ColorSpaceInfo | null {
  if (csObj === undefined) return null;
  const resolved = context.lookup(csObj as PDFRef);

  if (resolved instanceof PDFArray) {
    const arr = resolved.asArray();
    const kind = arr[0]?.toString();

    if (kind === '/ICCBased') {
      const stream = context.lookup(arr[1]);
      const n = stream instanceof PDFStream ? stream.dict.get(PDFName.of('N')) : undefined;
      const nNum = n instanceof PDFNumber ? n.asNumber() : undefined;
      if (nNum === 1) return { kind: 'gray' };
      if (nNum === 3) return { kind: 'rgb' };
      if (nNum === 4) return { kind: 'cmyk' };
      return null;
    }
    if (kind === '/Indexed') {
      const base = resolveColorSpaceInfo(context, arr[1]);
      const lookupObj = context.lookup(arr[3]);
      let lookup: Uint8Array | null = null;
      if (lookupObj instanceof PDFString || lookupObj instanceof PDFHexString) {
        lookup = Uint8Array.from(lookupObj.asBytes());
      } else if (lookupObj instanceof PDFRawStream || lookupObj instanceof PDFStream) {
        lookup = decodeStreamBytes(lookupObj);
      }
      if (!base || !lookup) return null;
      return { kind: 'indexed', base, lookup };
    }
    // Separation/DeviceN's convertSamplesToRgb treatment (invert the tint
    // value into a grayscale intensity) is only correct for a colorant that
    // actually renders as black -- CodeRabbit finding on PR #564, confirmed
    // real: an arbitrary spot color (e.g. /Separation /PANTONE_186_C, a
    // red) has its own alternate-space + tint-transform mapping to a real
    // color this module doesn't evaluate, and treating it as black-tint
    // would silently paint the wrong color into the image sent to Gemini.
    // Only the confirmed-real case (/Black, the standard prepress
    // convention for simulating plain black ink through a spot channel) is
    // accepted; every other colorant name declines rather than guesses.
    if (kind === '/Separation') {
      const name = arr[1]?.toString();
      return name === '/Black' ? { kind: 'separation' } : null;
    }
    if (kind === '/DeviceN') {
      const names = context.lookup(arr[1]);
      const nameArr = names instanceof PDFArray ? names.asArray() : undefined;
      // Only the single, confirmed-black-colorant case is handled -- see
      // this type's own doc comment for why a genuine multi-colorant tint
      // transform isn't attempted.
      return nameArr?.length === 1 && nameArr[0]?.toString() === '/Black' ? { kind: 'separation' } : null;
    }
    return null; // CalRGB/CalGray/Lab/Pattern -- not observed in real data
  }

  switch (resolved?.toString()) {
    case '/DeviceGray': return { kind: 'gray' };
    case '/DeviceRGB': return { kind: 'rgb' };
    case '/DeviceCMYK': return { kind: 'cmyk' };
    default: return null;
  }
}

/**
 * Resolves a stream's effective /Filter name, unwrapping a /Filter array
 * to its single element when it has exactly one -- confirmed real on a
 * live document: `/Filter [/FlateDecode]` (a legal, spec-equivalent way
 * to write a single filter, some producers always emit an array even for
 * one entry). Comparing a raw `.toString()` against a bare Name directly,
 * as this file previously did in two places, silently treated this shape
 * as an unrecognized/unsupported filter -- the image's format was never
 * detected and it was never decompressed at all. A genuine multi-element
 * chain (e.g. `[/ASCII85Decode /DCTDecode]`) is deliberately NOT resolved
 * here -- that's still an unimplemented-decoder case, not a trivial
 * wrapping one, and stays declined rather than guessed at.
 */
function resolveSingleFilterName(context: PDFContext, filterEntry: unknown): string | undefined {
  const resolved = filterEntry instanceof PDFRef ? context.lookup(filterEntry) : filterEntry;
  if (resolved === undefined || resolved === null) return undefined;
  if (resolved instanceof PDFArray) {
    return resolved.size() === 1 ? resolved.get(0)?.toString() : undefined;
  }
  return resolved.toString();
}

/**
 * Applies the stream's own /Filter, if any, to produce genuinely raw bytes
 * -- PDFRawStream.contents/PDFStream.getContents() deliberately return the
 * stream's stored (still-encoded) bytes, not decoded pixel data. Handles
 * exactly the filters confirmed real in the same survey (none, or plain
 * FlateDecode, whether written as a bare Name or a single-element array --
 * see resolveSingleFilterName); declines (returns null) for anything else
 * rather than guessing at an unimplemented decoder (e.g. LZWDecode, a
 * genuine multi-filter chain).
 */
export function decodeStreamBytes(xObject: PDFRawStream | PDFStream): Uint8Array | null {
  const raw = xObject instanceof PDFRawStream ? xObject.contents : xObject.getContents();
  const filterEntry = xObject.dict.get(PDFName.of('Filter'));
  if (filterEntry === undefined) return raw;
  const filterName = resolveSingleFilterName(xObject.dict.context, filterEntry);
  if (filterName !== '/FlateDecode') return null;

  let inflated: Uint8Array;
  try {
    inflated = zlib.inflateSync(Buffer.from(raw));
  } catch {
    return null;
  }

  // A /Predictor > 1 in /DecodeParms is a SEPARATE encoding layer on top of
  // Flate (TIFF-style horizontal differencing, or PNG-style per-row
  // filtering) -- inflateSync only reverses the zlib compression, not this.
  // CodeRabbit finding on PR #564, confirmed real: skipping this produced a
  // structurally-valid but pixel-corrupted image (still "succeeds", never
  // throws) that could feed a plausible-looking but WRONG description to
  // Gemini -- worse than declining outright.
  const decodeParmsRaw = xObject.dict.get(PDFName.of('DecodeParms'));
  const decodeParmsObj = decodeParmsRaw !== undefined ? xObject.dict.context.lookup(decodeParmsRaw) : undefined;
  const decodeParms = decodeParmsObj instanceof PDFDict ? decodeParmsObj : undefined;
  const predictor = decodeParms?.get(PDFName.of('Predictor'));
  const predictorNum = predictor instanceof PDFNumber ? predictor.asNumber() : 1;
  if (predictorNum === 1) return inflated;

  const colorsObj = decodeParms?.get(PDFName.of('Colors'));
  const colors = colorsObj instanceof PDFNumber ? colorsObj.asNumber() : 1;
  const columnsObj = decodeParms?.get(PDFName.of('Columns'));
  const columns = columnsObj instanceof PDFNumber ? columnsObj.asNumber() : 1;
  return reversePredictor(inflated, predictorNum, colors, columns);
}

/**
 * Reverses PDF's two predictor encodings (PDF32000-1:2008 Table 8),
 * assuming 8-bit samples throughout -- matches this module's own existing
 * bitsPerComponent === 8 scope boundary (checked by convertToBase64's
 * caller). Predictor 2 is TIFF-style horizontal differencing; 10-15 are
 * the PNG predictors, each row individually tagged with its own filter
 * type byte regardless of which specific value (10-15) was declared.
 * Returns null for a genuinely malformed stream (byte count doesn't
 * divide evenly into whole rows) or an unrecognized per-row tag, rather
 * than guessing.
 */
function reversePredictor(data: Uint8Array, predictor: number, colors: number, columns: number): Uint8Array | null {
  const bpp = Math.max(1, colors);
  const rowBytes = colors * columns;
  if (rowBytes <= 0) return null;

  if (predictor === 2) {
    if (data.length % rowBytes !== 0) return null;
    const out = new Uint8Array(data.length);
    const rows = data.length / rowBytes;
    for (let r = 0; r < rows; r++) {
      const rowStart = r * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? out[rowStart + i - bpp] : 0;
        out[rowStart + i] = (data[rowStart + i] + left) & 0xff;
      }
    }
    return out;
  }

  if (predictor >= 10 && predictor <= 15) {
    const stride = rowBytes + 1; // +1 for each row's own leading filter-type tag
    if (data.length % stride !== 0) return null;
    const rows = data.length / stride;
    const out = new Uint8Array(rows * rowBytes);
    let prevRow = new Uint8Array(rowBytes);
    for (let r = 0; r < rows; r++) {
      const tag = data[r * stride];
      const rowIn = data.subarray(r * stride + 1, r * stride + 1 + rowBytes);
      const rowOut = out.subarray(r * rowBytes, (r + 1) * rowBytes);
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? rowOut[i - bpp] : 0; // left (already-decoded)
        const b = prevRow[i]; // up
        const c = i >= bpp ? prevRow[i - bpp] : 0; // upper-left
        let value: number;
        switch (tag) {
          case 0: value = rowIn[i]; break; // None
          case 1: value = rowIn[i] + a; break; // Sub
          case 2: value = rowIn[i] + b; break; // Up
          case 3: value = rowIn[i] + Math.floor((a + b) / 2); break; // Average
          case 4: value = rowIn[i] + paethPredictor(a, b, c); break; // Paeth
          default: return null; // unrecognized tag -- decline rather than guess
        }
        rowOut[i] = value & 0xff;
      }
      prevRow = rowOut;
    }
    return out;
  }

  return null; // unrecognized predictor value
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Converts genuinely-decoded pixel samples in ANY of resolveColorSpaceInfo's
 * handled shapes into plain 3-channel RGB, so the caller can always hand
 * sharp a uniform `channels: 3` raw buffer regardless of the image's real
 * PDF colorspace -- sidesteps any ambiguity in how a raw-pixel decoder
 * would otherwise need to interpret a 4-channel (CMYK vs RGBA?) or
 * 1-channel buffer itself.
 */
/**
 * `invertSeparationTint` (default true, matching every pre-existing
 * caller): whether to apply the 'separation' case's own "full ink == black"
 * inversion at all. QC brief Theme B1b (docs/qc/2026-11-23-ninja-qc-
 * T1-brief.md): a producer can set the image dict's own /Decode to
 * `[1 0]` for a single-component image, meaning it ALREADY encoded the
 * reversed range -- applying our own inversion on top would double-invert
 * and get it wrong the other way. Callers pass false when the source
 * image's own /Decode is already `[1 0]`.
 */
export function convertSamplesToRgb(
  samples: Uint8Array,
  info: ColorSpaceInfo,
  pixelCount: number,
  invertSeparationTint = true
): Uint8Array | null {
  switch (info.kind) {
    case 'gray': {
      if (samples.length < pixelCount) return null;
      const rgb = new Uint8Array(pixelCount * 3);
      for (let i = 0; i < pixelCount; i++) {
        const g = samples[i];
        rgb[i * 3] = g; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = g;
      }
      return rgb;
    }
    case 'rgb': {
      if (samples.length < pixelCount * 3) return null;
      return samples.slice(0, pixelCount * 3);
    }
    case 'cmyk': {
      if (samples.length < pixelCount * 4) return null;
      const rgb = new Uint8Array(pixelCount * 3);
      for (let i = 0; i < pixelCount; i++) {
        const c = samples[i * 4] / 255, m = samples[i * 4 + 1] / 255, y = samples[i * 4 + 2] / 255, k = samples[i * 4 + 3] / 255;
        rgb[i * 3] = Math.round(255 * (1 - c) * (1 - k));
        rgb[i * 3 + 1] = Math.round(255 * (1 - m) * (1 - k));
        rgb[i * 3 + 2] = Math.round(255 * (1 - y) * (1 - k));
      }
      return rgb;
    }
    case 'separation': {
      // A tint value of 0 means "no ink" (shows the page/background --
      // treated as white); the maximum value means full-strength colorant.
      // Confirmed real case is a /Black separation, so "full ink" ==
      // black is the correct mapping, not an arbitrary guess -- this is
      // the standard prepress convention for simulating plain black text/
      // line art through a spot channel instead of DeviceGray.
      // Exact-length check, not just a minimum (real bug, T1 QC
      // brief Theme B regression, 2026-11-24): a samples buffer LONGER
      // than pixelCount (e.g. a mis-decoded 3-channel buffer passed in by
      // a caller that expected 1) would silently pass the old `< pixelCount`
      // guard and get read at the wrong stride instead of being declined.
      if (samples.length !== pixelCount) return null;
      const rgb = new Uint8Array(pixelCount * 3);
      for (let i = 0; i < pixelCount; i++) {
        const gray = invertSeparationTint ? 255 - samples[i] : samples[i];
        rgb[i * 3] = gray; rgb[i * 3 + 1] = gray; rgb[i * 3 + 2] = gray;
      }
      return rgb;
    }
    case 'indexed': {
      const baseChannels = channelsFor(info.base);
      if (baseChannels === null || samples.length < pixelCount) return null;
      const baseSamples = new Uint8Array(pixelCount * baseChannels);
      for (let i = 0; i < pixelCount; i++) {
        const off = samples[i] * baseChannels;
        for (let c = 0; c < baseChannels; c++) {
          baseSamples[i * baseChannels + c] = info.lookup[off + c] ?? 0;
        }
      }
      return convertSamplesToRgb(baseSamples, info.base, pixelCount, invertSeparationTint);
    }
    default:
      return null;
  }
}

/**
 * Scans a JPEG codestream's marker segments for an APP14 (0xFFEE) marker
 * whose payload starts with the "Adobe" signature -- NOT a blind
 * byte-substring search, since the entropy-coded scan data between SOS
 * and EOI can contain those same literal bytes by chance. Real-world
 * convention used by libjpeg-turbo, ImageMagick, etc: a 4-component JPEG
 * written by Adobe tooling (Photoshop/InDesign/Illustrator/Distiller)
 * that carries this marker stores its CMYK samples INVERTED (0 == full
 * ink, backwards from convertSamplesToRgb's 'cmyk' case); one without the
 * marker is not inverted. Walks marker segments explicitly, stopping at
 * the first SOS (0xFFDA, where entropy-coded data begins) rather than
 * scanning the whole file, since APP14 -- if present -- always precedes it.
 */
export function hasAdobeApp14Marker(data: Uint8Array): boolean {
  if (data.length < 4 || data[0] !== 0xFF || data[1] !== 0xD8) return false;
  let i = 2;
  while (i + 1 < data.length) {
    if (data[i] !== 0xFF) return false; // not aligned on a marker -- bail out rather than risk a false match
    let j = i + 1;
    while (j < data.length && data[j] === 0xFF) j++; // skip 0xFF fill bytes preceding the real marker code
    if (j >= data.length) return false;
    const marker = data[j];
    i = j + 1;
    if (marker === 0xD9) return false; // EOI
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue; // TEM/RSTn: no length field
    if (i + 1 >= data.length) return false;
    const length = (data[i] << 8) | data[i + 1]; // includes these 2 length bytes themselves
    if (marker === 0xEE) {
      const sig = i + 2;
      if (
        sig + 5 <= data.length &&
        data[sig] === 0x41 && data[sig + 1] === 0x64 && data[sig + 2] === 0x6F &&
        data[sig + 3] === 0x62 && data[sig + 4] === 0x65
      ) {
        return true; // "Adobe"
      }
    }
    if (marker === 0xDA) return false; // SOS -- entropy-coded data follows
    i += length;
  }
  return false;
}

interface ImagePlacement {
  xObjectName: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * Its ordinal among `/{xObjectName} Do` matches as mcidForXObject counts
   * them (in the raw text, strings included), so its image id resolves to
   * its own Figure. Absent: its index among this name's placements.
   */
  occurrence?: number;
}

interface FigureAltInfo {
  altText?: string;
  isDecorative?: boolean;
}

export interface ImageInfo {
  id: string;
  pageNumber: number;
  /**
   * The occurrence ordinal (0-based) of THIS specific on-page invocation
   * among every `Do` invocation of the same-named XObject resource on this
   * page -- NOT a raw Resources/XObject dict-entry counter. A reused image
   * resource (the same embedded image painted at more than one position, a
   * normal authoring pattern) produces one ImageInfo per invocation, each
   * carrying its own correct `position`; the first invocation is index 0,
   * the second index 1, and so on. `id` embeds this value
   * (`img_p{page}_{index}_{xObjectName}`) and pdf-modifier.service.ts's
   * mcidForXObject/figure-content-tagger.ts's locateXObjectInvocation both
   * use it the same way -- the Nth occurrence of `/{xObjectName} Do` in the
   * page's own content stream, in source order -- so extraction and
   * resolution never disagree about which invocation an id refers to. See
   * extractPageImages's own doc comment for the real conflation bug this
   * numbering replaces.
   */
  index: number;
  position: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  dimensions: {
    width: number;
    height: number;
  };
  format: 'jpeg' | 'png' | 'jbig2' | 'jpx' | 'unknown';
  colorSpace: string;
  bitsPerComponent: number;
  hasAlpha: boolean;
  fileSizeBytes: number;
  altText?: string;
  isDecorative?: boolean;
  base64?: string;
  mimeType: string;
  /**
   * Identifies the real /Figure struct element this image resolved to
   * (resolveFigureForImage), scoped to one extractImages call -- null when
   * unresolved. Two images sharing the same (non-null) key share the SAME
   * Alt/ActualText in the PDF itself (a real, common authoring pattern:
   * composite/exploded diagrams painting several XObjects inside one
   * Figure's marked-content span). Confirmed real and live on
   * T3: 18 distinct Figures each shared by 2-40 images,
   * including one case where an unrelated stock photo was swept into the
   * same span as a genuine anatomy diagram. pdf-alttext.validator.ts uses
   * this to process each such group once instead of once per image --
   * without it, N redundant AI-vision calls run against N different crops
   * of what the validator would otherwise treat as N independent issues
   * all describing "the same" alt text, and applying more than one of
   * their suggestions would silently clobber the shared /Alt via
   * setAltText (last write wins, since all N ids resolve to one dict).
   */
  figureGroupKey?: number | null;
  /**
   * Set only when figureGroupKey above came from multi-panel-figure-grouping.ts
   * (a numbered figure's several distinct /Figure panels, not the
   * identical-dict sharing case the main figureGroupKey doc comment
   * describes) -- this panel's own nearby/overlaid label text (e.g. "A",
   * "Top left"), and the whole group's own shared caption (e.g.
   * "FIGURE N-M"). Lets a group alt-text drafting call name each panel by
   * its real printed label instead of guessing from crop order alone.
   */
  multiPanelGroup?: { panelLabel: string; groupCaptionText: string };
  /**
   * True when this image's altText/isDecorative above came ONLY from this
   * file's own corrected-tokenizer fallback (resolveFigureViaCorrectedMcidScan),
   * because pdfModifierService.resolveFigureForImage's own EXACT match could
   * not resolve a Figure for this image. setAltText (the shared write path)
   * hits the identical gap at apply time and then falls back to a
   * POSITIONAL guess among the page's Figures -- correct only by
   * coincidence when the page has exactly one Figure, otherwise a real risk
   * of silently writing into the wrong one. A caller that needs to WRITE
   * this image's alt text (an operator approving an AI-drafted suggestion,
   * or a future remediation pass) must not assume setAltText can target it
   * reliably; see this field's producing code for the real, confirmed case
   * this guards (a nested, name-referenced BDC marked-content span,
   * PDF32000-1 14.6.2, that desyncs resolveFigureForImage's own BDC/EMC
   * stack tracking by exactly one level). Undefined (not false) when
   * resolveFigureForImage itself already succeeded -- the normal,
   * unambiguous case.
   */
  writeTargetUnresolved?: boolean;
  /**
   * The "figure_p{page}_mc{mcid}" id of the Figure this image resolved to
   * (figure-element-id.ts), when that Figure has an MCID of its own in /K:
   * the id the Figure's own issues, classification and drafts are stored
   * under when it was drafted as a Figure rather than as this image.
   * Undefined when no Figure was resolved.
   */
  figureElementId?: string;
}

export interface PageImages {
  pageNumber: number;
  images: ImageInfo[];
  totalImages: number;
}

export interface DocumentImages {
  pages: PageImages[];
  totalImages: number;
  imageFormats: Record<string, number>;
  imagesWithAltText: number;
  imagesWithoutAltText: number;
  decorativeImages: number;
}

export interface ExtractionOptions {
  includeBase64?: boolean;
  maxImageSize?: number;
  pageRange?: { start: number; end: number };
  formats?: ('jpeg' | 'png' | 'jbig2' | 'jpx')[];
  minWidth?: number;
  minHeight?: number;
}

class ImageExtractorService {
  private readonly DEFAULT_MAX_SIZE = 1024;
  private readonly MIN_IMAGE_SIZE = 10;

  async extractImages(
    parsedPdf: ParsedPDF,
    options: ExtractionOptions = {}
  ): Promise<DocumentImages> {
    const {
      includeBase64 = false,
      maxImageSize = this.DEFAULT_MAX_SIZE,
      pageRange,
      formats,
      minWidth = this.MIN_IMAGE_SIZE,
      minHeight = this.MIN_IMAGE_SIZE,
    } = options;

    const pages: PageImages[] = [];
    let totalImages = 0;
    const imageFormats: Record<string, number> = {};
    let imagesWithAltText = 0;
    let imagesWithoutAltText = 0;
    let decorativeImages = 0;

    const startPage = pageRange?.start || 1;
    const endPage = pageRange?.end || parsedPdf.structure.pageCount;

    // Computed ONCE for the whole read-only extraction pass and reused by
    // every resolveFigureForImage call below -- see that method's own doc
    // comment on precomputedFigures for why this matters (a real ~18.5s cost
    // on X2's 1313 real sub-images, confirmed via direct timing, from
    // re-walking the entire struct tree once per image instead of once here).
    const precomputedFigures = pdfModifierService.getAllFigureElements(parsedPdf.pdfLibDoc);

    // Assigns a stable small integer to each distinct Figure dict instance
    // resolveFigureForImage returns during this call -- see ImageInfo's own
    // figureGroupKey doc comment for why this exists. Relies on
    // doc.context.lookup returning the SAME cached PDFDict instance for
    // repeat lookups of the same ref (confirmed: this is how every other
    // resolveFigureForImage caller in this codebase already treats its
    // return value, e.g. setAltText's exact-match identity checks). A plain
    // Map (not WeakMap) is fine -- the figure count per document is small
    // and this map is discarded when extractImages returns.
    const figureGroupKeysByDict = new Map<PDFDict, number>();
    let nextFigureGroupKey = 1;
    // QC finding (2026-12-13): a numbered figure made of several
    // panels, each its own distinct /Figure struct element with its own
    // dict, never shares a key through the identity-based assignment
    // below on its own (each panel resolves to a genuinely different
    // dict). Pre-seeding every detected cluster's member dicts with the
    // SAME key here -- before assignFigureGroupKey ever runs -- means the
    // rest of this file, and every existing groupImageIds/isShared
    // consumer downstream (pdf-alttext.validator.ts, ai-analysis.service.ts),
    // treats a multi-panel group exactly like the pre-existing
    // one-Figure-several-placements sharing case, with no further changes
    // needed to assignFigureGroupKey's own body.
    const multiPanelGroupByDict = new Map<PDFDict, { panelLabel: string; groupCaptionText: string }>();
    for (const cluster of await findMultiPanelFigureClusters(parsedPdf.pdfLibDoc, { start: startPage, end: endPage })) {
      const key = nextFigureGroupKey++;
      cluster.figureRefs.forEach((ref, i) => {
        const dict = parsedPdf.pdfLibDoc.context.lookup(ref);
        if (dict instanceof PDFDict) {
          figureGroupKeysByDict.set(dict, key);
          multiPanelGroupByDict.set(dict, {
            panelLabel: cluster.panelLabels[i] ?? '',
            groupCaptionText: cluster.groupCaptionText,
          });
        }
      });
    }
    const assignFigureGroupKey = (figureDict: PDFDict | undefined): number | null => {
      if (!figureDict) return null;
      let key = figureGroupKeysByDict.get(figureDict);
      if (key === undefined) {
        key = nextFigureGroupKey++;
        figureGroupKeysByDict.set(figureDict, key);
      }
      return key;
    };
    const getMultiPanelGroup = (figureDict: PDFDict | undefined): { panelLabel: string; groupCaptionText: string } | null => {
      if (!figureDict) return null;
      return multiPanelGroupByDict.get(figureDict) ?? null;
    };

    // Process pages in parallel batches (smaller batch — images are memory-intensive)
    const IMAGE_BATCH_SIZE = 5;
    for (let i = startPage; i <= endPage; i += IMAGE_BATCH_SIZE) {
      const batchEnd = Math.min(i + IMAGE_BATCH_SIZE - 1, endPage);
      const batchNums = Array.from({ length: batchEnd - i + 1 }, (_, k) => i + k);
      const batchPages = await Promise.all(
        batchNums.map((pageNum) =>
          this.extractPageImages(parsedPdf, pageNum, {
            includeBase64,
            maxImageSize,
            formats,
            minWidth,
            minHeight,
            precomputedFigures,
            assignFigureGroupKey,
            getMultiPanelGroup,
          })
        )
      );

      for (const pageImages of batchPages) {
        pages.push(pageImages);
        totalImages += pageImages.totalImages;

        for (const img of pageImages.images) {
          imageFormats[img.format] = (imageFormats[img.format] || 0) + 1;

          if (img.isDecorative || img.altText === '') {
            // An explicit empty /Alt is the PDF/UA-compliant decorative marker,
            // distinct from no /Alt entry at all (img.altText === undefined).
            decorativeImages++;
          } else if (img.altText) {
            imagesWithAltText++;
          } else {
            imagesWithoutAltText++;
          }
        }
      }
    }

    return {
      pages,
      totalImages,
      imageFormats,
      imagesWithAltText,
      imagesWithoutAltText,
      decorativeImages,
    };
  }

  private async extractPageImages(
    parsedPdf: ParsedPDF,
    pageNumber: number,
    options: {
      includeBase64: boolean;
      maxImageSize: number;
      formats?: ('jpeg' | 'png' | 'jbig2' | 'jpx')[];
      minWidth: number;
      minHeight: number;
      precomputedFigures?: PDFDict[];
      assignFigureGroupKey?: (figureDict: PDFDict | undefined) => number | null;
      getMultiPanelGroup?: (figureDict: PDFDict | undefined) => { panelLabel: string; groupCaptionText: string } | null;
    }
  ): Promise<PageImages> {
    const images: ImageInfo[] = [];
    // Hoisted out of the try block below so the finally clause can clean it
    // up regardless of success/failure -- see text-extractor.service.ts's
    // own fix comment for why this matters (uncleaned pdfjs page data is a
    // real, confirmed OOM contributor).
    let page: Awaited<ReturnType<typeof parsedPdf.pdfjsDoc.getPage>> | undefined;

    try {
      page = await parsedPdf.pdfjsDoc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });

      const pdfLibPage = parsedPdf.pdfLibDoc.getPages()[pageNumber - 1];
      const resources = pdfLibPage?.node?.get(PDFName.of('Resources'));

      if (resources instanceof PDFDict) {
        const xObjects = resources.get(PDFName.of('XObject'));

        if (xObjects instanceof PDFDict) {
          const entries = [...xObjects.entries()];

          // Every Subtype /Image resource name on this page -- used to
          // filter out Form XObject `Do` invocations (and anything else
          // that isn't a directly-painted image) when walking the raw
          // content stream below. See extractImagePlacementsFromContent's
          // own doc comment for why that walk, not pdfjs's operator list,
          // is now the source of truth for both the real resource name
          // and its real on-page position.
          const imageXObjectNames = new Set<string>();
          for (const [name, ref] of entries) {
            try {
              const candidate = parsedPdf.pdfLibDoc.context.lookup(ref);
              if ((candidate instanceof PDFRawStream || candidate instanceof PDFStream) &&
                  candidate.dict.get(PDFName.of('Subtype'))?.toString() === '/Image') {
                imageXObjectNames.add(name.toString().replace('/', ''));
              }
            } catch {
              // A single malformed/dangling XObject entry shouldn't abort
              // name collection for the rest of the page -- matches the
              // main loop's own per-entry try/catch below.
            }
          }

          const pageContent = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
          const imagePlacements = pageContent
            ? this.extractImagePlacementsFromContent(pageContent, viewport.height, imageXObjectNames)
            : [];

          // Figures declaring THIS page directly via their own /Pg entry --
          // used only by resolveFigureViaCorrectedMcidScan's fallback below.
          // Deliberately a simple direct-/Pg filter, not a full re-
          // implementation of resolveElementPageRef's recursive-child/
          // resolvesToPageViaMcid fallback chain (private to
          // pdf-modifier.service.ts, and out of scope for this narrow,
          // detection-only fallback) -- MCID numbering is page-scoped, so
          // matching a corrected MCID against figures from the WRONG page
          // would risk a false match; a Figure with no direct /Pg simply
          // stays unresolved by this fallback, same outcome as today.
          const figuresOnThisPage = (options.precomputedFigures ?? []).filter((fig) => {
            const pg = fig.get(PDFName.of('Pg'));
            return pg instanceof PDFRef && pg.toString() === pdfLibPage.ref.toString();
          });

          for (const [name, ref] of entries) {
            try {
              const xObject = parsedPdf.pdfLibDoc.context.lookup(ref);

              if (xObject instanceof PDFRawStream || xObject instanceof PDFStream) {
                const subtype = xObject.dict.get(PDFName.of('Subtype'));

                if (subtype?.toString() === '/Image') {
                  // Early size filter using dict metadata — avoids decompressing tiny images
                  const dictWidth = parseInt(xObject.dict.get(PDFName.of('Width'))?.toString() || '0', 10);
                  const dictHeight = parseInt(xObject.dict.get(PDFName.of('Height'))?.toString() || '0', 10);
                  if (dictWidth < options.minWidth || dictHeight < options.minHeight) {
                    continue;
                  }

                  const xObjectName = name.toString().replace('/', '');

                  // Resolve EVERY real on-page invocation of this XObject, not
                  // just the first -- a reused image resource (the same
                  // embedded image painted at more than one position on the
                  // page, a normal, common authoring pattern) must get one
                  // ImageInfo PER occurrence, each with ITS OWN correct
                  // position. The OLD code here looped the Resources/XObject
                  // dict once per NAME and did `imagePlacements.find(...)`
                  // (always the FIRST matching placement, silently dropping
                  // every later occurrence of a reused resource) with an
                  // `imagePlacements[index]` fallback whenever no name match
                  // existed at all -- that fallback indexed a content-stream
                  // PAINT-ordered array using a Resources-dict ENUMERATION-
                  // ordered counter, two unrelated orderings that desync as
                  // soon as ANY resource on the page is reused or never
                  // painted, silently handing a COMPLETELY UNRELATED image's
                  // position (and, via fallbackToPageRender's own
                  // issue.boundingBox, an unrelated crop) to the AI alt-text
                  // generator. Confirmed real-world symptom: a client manual
                  // QC report flagged "Duplicate figure tags and alt text" on
                  // a live job (T1.pdf); this
                  // session's own investigation traced it to exactly this
                  // dict-order-vs-paint-order mismatch. `index` on the
                  // resulting ImageInfo now means "the Nth occurrence of THIS
                  // xObjectName on this page" (0-based) -- see ImageInfo's
                  // own doc comment, and mcidForXObject/locateXObjectInvocation's
                  // matching occurrence parameter (pdf-modifier.service.ts,
                  // figure-content-tagger.ts), which this numbering must stay
                  // consistent with. A resource with NO matching placement at
                  // all (never painted directly, e.g. a leftover/unused
                  // Resources entry) still gets exactly one synthetic,
                  // clearly-labeled placeholder position -- never another
                  // image's real geometry.
                  const matchingPlacements = imagePlacements.filter(p => p.xObjectName === xObjectName);
                  const placementsForThisResource = matchingPlacements.length > 0
                    ? matchingPlacements
                    : [{ xObjectName, x: 0, y: 0, width: 100, height: 100 }];

                  for (let index = 0; index < placementsForThisResource.length; index++) {
                    const placement: ImagePlacement = placementsForThisResource[index];
                    // mcidForXObject's ordinal for this placement (see extractImagePlacementsFromContent).
                    const occurrence = placement.occurrence ?? index;

                    // Resolve the SAME Figure setAltText itself would resolve for this
                    // exact image id (MCID-exact match, page-scoped positional fallback)
                    // -- see resolveFigureForImage's own doc comment for why this must be
                    // the single shared resolution used by both detection and writing.
                    const imageId = `img_p${pageNumber}_${occurrence}_${xObjectName}`;
                    let figureDict = pdfModifierService.resolveFigureForImage(
                      parsedPdf.pdfLibDoc,
                      imageId,
                      options.precomputedFigures
                    );
                    // resolveFigureForImage is the authoritative resolution,
                    // shared with setAltText's write path -- only fall back
                    // to this file's own corrected-tokenizer scan when it
                    // finds nothing, and flag the result so a caller never
                    // assumes setAltText can target this same image (see
                    // ImageInfo.writeTargetUnresolved's own doc comment).
                    let writeTargetUnresolved = false;
                    if (!figureDict && pageContent) {
                      figureDict = this.resolveFigureViaCorrectedMcidScan(
                        pageContent,
                        figuresOnThisPage,
                        xObjectName,
                        occurrence
                      );
                      if (figureDict) writeTargetUnresolved = true;
                    }
                    const structInfo: FigureAltInfo | undefined = figureDict
                      ? this.extractFigureInfo(figureDict)
                      : undefined;
                    const figureGroupKey = options.assignFigureGroupKey?.(figureDict ?? undefined) ?? null;
                    const multiPanelGroup = options.getMultiPanelGroup?.(figureDict ?? undefined) ?? null;

                    const imageInfo = await this.processImage(
                      xObject,
                      xObjectName,
                      pageNumber,
                      occurrence,
                      { x: placement.x, y: placement.y, width: placement.width, height: placement.height },
                      viewport,
                      options,
                      structInfo?.altText,
                      structInfo?.isDecorative,
                      figureGroupKey,
                      writeTargetUnresolved,
                      multiPanelGroup
                    );

                    // Real incident (2026-09-26): processImage -> decodeStreamBytes
                    // runs zlib.inflateSync + reversePredictor's hand-written
                    // per-byte pixel loop synchronously, with no yield points of
                    // its own, for every PNG/predictor-encoded image (common for
                    // scanned figures). On a 3843-image document, enough of these
                    // back-to-back delayed Node's timer phase long enough that
                    // BullMQ's own lock-renewal missed its window mid-extraction
                    // -- BullMQ concluded the (actually-alive, just busy) worker
                    // had died and silently restarted the ENTIRE audit from
                    // scratch. This explicit macrotask yield after every image
                    // guarantees the event loop gets a real chance to run pending
                    // timers regardless of how expensive any single image's
                    // decode turns out to be.
                    await new Promise<void>(resolve => setImmediate(resolve));

                    if (imageInfo && figureDict) {
                      const first = firstFigureMcid(parsedPdf.pdfLibDoc, figureDict);
                      if (first) imageInfo.figureElementId = figureElementId(pageNumber, first.mcid);
                    }

                    if (imageInfo &&
                        imageInfo.dimensions.width >= options.minWidth &&
                        imageInfo.dimensions.height >= options.minHeight) {

                      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- format comparison requires any cast
                      if (!options.formats || options.formats.includes(imageInfo.format as any)) {
                        images.push(imageInfo);
                      }
                    }
                  }
                }
              }
            } catch (err) {
              console.warn(`Failed to process image on page ${pageNumber}:`, err);
            }
          }
        }
      }
    } catch (err) {
      console.warn(`Failed to extract images from page ${pageNumber}:`, err);
    } finally {
      page?.cleanup();
    }

    return {
      pageNumber,
      images,
      totalImages: images.length,
    };
  }

  /**
   * Walks a page's own RAW, decoded content stream (NOT pdfjs's operator
   * list -- see below for why) tracking the CTM via q/Q/cm, and returns
   * one placement per literal `/xObjectName Do` invocation of a name in
   * `imageXObjectNames`, in content-stream source order, carrying the REAL
   * PDF resource name each invocation actually uses.
   *
   * This replaces a previous implementation built on pdfjs's own operator
   * list (`page.getOperatorList()`), which turned out to be a confirmed,
   * real bug, not just a theoretical risk: pdfjs's paintImageXObject/
   * paintImageXObjectRepeat operator args carry pdfjs's OWN internal
   * image-cache object id (`"img_" + idFactory.createObjId()`, confirmed
   * directly in pdfjs-dist's own worker bundle source), NEVER the literal
   * PDF content-stream resource name -- the real name (passed into
   * buildPaintImageXObject as `cacheKey`) is used only for pdfjs's own
   * internal per-page dedup cache and never makes it into the public
   * operator-list output at all. The OLD extractPageImages compared THAT
   * internal id against the real Resources/XObject dict's keys
   * (`imagePlacements.find(p => p.xObjectName === xObjectName)`) -- a
   * comparison that could never genuinely match anything, for ANY image,
   * not just reused ones (confirmed directly: this session's own test run
   * showed the name-match branch dead for ordinary, single-invocation
   * images too). It silently "worked" in the common case only by
   * accident, via the `imagePlacements[index]` fallback it fell through to
   * every single time: that fallback indexed a content-stream PAINT-
   * ordered array using a Resources-dict ENUMERATION-ordered counter, two
   * unrelated orderings that happened to align whenever every resource on
   * the page was painted exactly once, in the same relative order it was
   * declared -- and silently broke, handing one image's position to a
   * completely different image, whenever that coincidence didn't hold (a
   * reused resource, an unpainted resource, or simply a producer that
   * declares resources in a different order than it paints them).
   * Confirmed real-world symptom: a client manual QC report flagged
   * "Duplicate figure tags and alt text" on a live job
   * (T1.pdf).
   *
   * Walking the raw content-stream text directly instead sidesteps the
   * whole problem: the real name is right there in the very token this
   * function is already matching (`/name Do`), with no cross-referencing
   * against a second, differently-ordered/differently-named data source
   * needed at all -- and it keeps occurrence counting consistent with
   * mcidForXObject/locateXObjectInvocation (pdf-modifier.service.ts,
   * figure-content-tagger.ts), which walk this SAME raw content-stream
   * text the SAME way, in the SAME order.
   *
   * `imageXObjectNames` filters out non-image `Do` invocations (Form
   * XObjects, or any name this page's own Resources/XObject dict doesn't
   * declare as Subtype /Image) -- matching extractPageImages's own
   * existing scope boundary (only the page's own, directly top-level-
   * invoked /Image resources; a Form's own nested images are out of scope
   * here exactly as they were before this change).
   *
   * The walk is token-based (mcid-bounding-box.ts's
   * locateImageXObjectPlacements), so a "Do" or "cm" inside a string is
   * never read as an operator. The box comes from all four corners of the
   * image's unit square through the CTM: an image drawn mirrored, flipped
   * or rotated covers e+a..e (and so on), not e..e+|a|, and reading the
   * translation as its lower-left corner put a mirrored photo's crop one
   * image-width to its right, over the text beside it.
   *
   * Occurrence numbering is mcidForXObject's (pdf-modifier.service.ts),
   * which counts `/name Do` in the raw text, strings included: each
   * placement carries the ordinal of the match at its own name, so a
   * string holding "/Im0 Do" ahead of the real placement can't shift the
   * image id onto another Figure. When a placement's name isn't such a
   * match, the name's placements keep their index order instead.
   */
  private extractImagePlacementsFromContent(
    content: string,
    viewportHeight: number,
    imageXObjectNames: ReadonlySet<string>
  ): ImagePlacement[] {
    // Same alternation as mcidForXObject, so a match is found exactly where it finds one.
    const re = /<<((?:(?!>>).)*)>>\s*BDC|\/[\w.#+-]+\s+BMC|\bEMC\b|\/([\w.#+-]+)\s+Do\b/g;
    const ordinalAt = new Map<number, number>();
    const counts = new Map<string, number>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const name = m[2];
      if (name === undefined || !imageXObjectNames.has(name)) continue;
      const n = counts.get(name) ?? 0;
      ordinalAt.set(m.index, n);
      counts.set(name, n + 1);
    }
    const placements = locateImageXObjectPlacements(content, (name) => imageXObjectNames.has(name));
    const unmatched = new Set(placements.filter((p) => !ordinalAt.has(p.nameStart)).map((p) => p.name));
    return placements.map((p) => ({
      xObjectName: p.name,
      x: p.minX,
      y: viewportHeight - p.maxY,
      width: p.maxX - p.minX,
      height: p.maxY - p.minY,
      ...(unmatched.has(p.name) ? {} : { occurrence: ordinalAt.get(p.nameStart) }),
    }));
  }

  /**
   * Pull alt-text/decorative info out of an ALREADY-RESOLVED Figure struct
   * element (see resolveFigureForImage's own doc comment for how the
   * correct Figure is found per image -- this method's only job is reading
   * its /Alt, /ActualText and /A /Placement entries, not locating it).
   */
  private extractFigureInfo(node: PDFDict): FigureAltInfo {
    const info: FigureAltInfo = {};

    const alt = node.get(PDFName.of('Alt'));
    if (alt instanceof PDFString) {
      info.altText = alt.decodeText();
    } else if (alt instanceof PDFHexString) {
      info.altText = alt.decodeText();
    }

    const actualText = node.get(PDFName.of('ActualText'));
    // Only fall back to ActualText when /Alt is absent entirely. An explicit
    // empty /Alt ("") is a deliberate decorative marker and must be preserved,
    // not silently overwritten by a (possibly stale) non-empty /ActualText.
    if (info.altText === undefined) {
      if (actualText instanceof PDFString) {
        info.altText = actualText.decodeText();
      } else if (actualText instanceof PDFHexString) {
        info.altText = actualText.decodeText();
      }
    }

    const aRef = node.get(PDFName.of('A'));
    if (aRef) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdf-lib context.lookup requires PDFRef cast
      const a = node.context.lookup(aRef as any);
      if (a instanceof PDFDict) {
        const placement = a.get(PDFName.of('Placement'));
        if (placement?.toString() === '/Artifact') {
          info.isDecorative = true;
        }
      } else if (a instanceof PDFArray) {
        for (let i = 0; i < a.size(); i++) {
          const attrRef = a.get(i);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdf-lib context.lookup requires PDFRef cast
          const attr = node.context.lookup(attrRef as any);
          if (attr instanceof PDFDict) {
            const placement = attr.get(PDFName.of('Placement'));
            if (placement?.toString() === '/Artifact') {
              info.isDecorative = true;
              break;
            }
          }
        }
      }
    }

    return info;
  }

  /**
   * Detection-only fallback for when pdfModifierService.resolveFigureForImage
   * returns null: re-resolves the image's owning Figure using a corrected
   * MCID-for-XObject tokenizer, trying every /Figure already known to be on
   * this page (figuresOnPage) for one whose /K is this MCID.
   *
   * Confirmed real root cause this closes (certification finding F-22,
   * MATTERHORN-13-001 false positives on a real title's images): that
   * function's own BDC/EMC stack walk only recognizes the INLINE-dictionary
   * form of the BDC operator (`<< /MCID n >> BDC`, PDF32000-1 14.6.2). The
   * SAME operator also has a legal NAME-referenced form -- `/Tag /PropName
   * BDC`, where PropName is looked up in the page's /Properties resource
   * subdictionary -- used by some producers to wrap an image's `Do`
   * invocation in an INNER, non-MCID marked-content span (confirmed real:
   * `/PlacedGraphic /MC0 BDC`) nested one level inside the Figure's own
   * MCID span. That inner open is invisible to the unfixed tokenizer (it
   * matches neither the dict-BDC nor the BMC alternative), but its matching
   * EMC still pops -- wrongly closing the OUTER, real MCID span one EMC
   * early. The image's `Do` call then appears to sit outside any marked
   * content at all, even though the PDF is genuinely, correctly tagged
   * (consistent with PAC/Acrobat passing this file's tagged-content checks
   * while this codebase's own content-stream-only heuristic missed it).
   *
   * Deliberately NOT a fix to mcidForXObject/resolveFigureForImage
   * themselves: those are shared with setAltText's write path, and a
   * backend-wide change freeze is in effect for remediation code during
   * this PR. This stays scoped to detection: a title whose image this
   * resolves (that resolveFigureForImage itself could not) must be flagged
   * via ImageInfo.writeTargetUnresolved, not silently treated as fully
   * resolved -- see that field's own doc comment.
   */
  private resolveFigureViaCorrectedMcidScan(
    pageContent: string,
    figuresOnPage: PDFDict[],
    xObjectName: string,
    occurrence: number
  ): PDFDict | null {
    const mcid = this.correctedMcidForXObject(pageContent, xObjectName, occurrence);
    if (mcid === null) return null;
    return figuresOnPage.find((fig) => this.structElemHasMcidLocal(fig, mcid)) ?? null;
  }

  /**
   * Same algorithm as pdf-modifier.service.ts's own mcidForXObject, except
   * the tokenizer also recognizes the name-referenced BDC form (`/Tag
   * /PropName BDC`) as a marked-content open that carries no MCID of its
   * own -- the same treatment the dict-form tokenizer already gives a plain
   * BMC. See resolveFigureViaCorrectedMcidScan's own doc comment for why
   * this exists as a separate copy instead of a shared fix.
   */
  private correctedMcidForXObject(content: string, xObjectName: string, occurrence = 0): number | null {
    const re = /<<((?:(?!>>).)*)>>\s*BDC|\/[\w.#+-]+\s+BMC|\/[\w.#+-]+\s+\/[\w.#+-]+\s+BDC|\bEMC\b|\/([\w.#+-]+)\s+Do\b/g;
    const stack: number[] = [];
    let seen = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[2] !== undefined) {                              // `/name Do`
        if (m[2] === xObjectName) {
          if (seen === occurrence) {
            for (let i = stack.length - 1; i >= 0; i--) if (stack[i] >= 0) return stack[i];
            return null;
          }
          seen++;
        }
      } else if (m[0].endsWith('BDC') && m[1] !== undefined) { // dict-form BDC (may or may not carry /MCID)
        const mcidMatch = /\/MCID\s+(\d+)/.exec(m[1]);
        stack.push(mcidMatch ? Number(mcidMatch[1]) : -1);
      } else if (m[0].endsWith('BMC') || m[0].endsWith('BDC')) { // plain BMC, or name-referenced BDC -- neither carries its own MCID
        stack.push(-1);
      } else {
        stack.pop();                                          // EMC
      }
    }
    return null;
  }

  /** Local copy of pdf-modifier.service.ts's structElemHasMcid (same shared-function boundary as above). */
  private structElemHasMcidLocal(elem: PDFDict, mcid: number): boolean {
    const k = elem.get(PDFName.of('K'));
    if (k instanceof PDFNumber) return k.asNumber() === mcid;
    if (k instanceof PDFArray) {
      for (let i = 0; i < k.size(); i++) {
        const item = k.get(i);
        if (item instanceof PDFNumber && item.asNumber() === mcid) return true;
        if (item instanceof PDFDict) {
          const m = item.get(PDFName.of('MCID'));
          if (m instanceof PDFNumber && m.asNumber() === mcid) return true;
        }
      }
    }
    return false;
  }

  private async processImage(
    xObject: PDFRawStream | PDFStream,
    name: string,
    pageNumber: number,
    index: number,
    position: { x: number; y: number; width: number; height: number },
    viewport: pdfjsLib.PageViewport,
    options: { includeBase64: boolean; maxImageSize: number },
    altText?: string,
    isDecorative?: boolean,
    figureGroupKey?: number | null,
    writeTargetUnresolved?: boolean,
    multiPanelGroup?: { panelLabel: string; groupCaptionText: string } | null
  ): Promise<ImageInfo | null> {
    try {
      const dict = xObject.dict;
      
      const width = dict.get(PDFName.of('Width'))?.toString() || '0';
      const height = dict.get(PDFName.of('Height'))?.toString() || '0';
      const bitsPerComponent = dict.get(PDFName.of('BitsPerComponent'))?.toString() || '8';
      const colorSpace = dict.get(PDFName.of('ColorSpace'))?.toString() || '/DeviceRGB';
      // resolveSingleFilterName unwraps the confirmed-real /Filter
      // [/FlateDecode] shape to a clean '/FlateDecode' so the exact-match
      // check below fires; a genuine multi-element chain falls back to the
      // raw resolved value's own .toString() (still readable via the
      // .includes() substring checks below for a recognized filter name
      // anywhere in the chain, same as before this fix).
      const filterEntry = dict.get(PDFName.of('Filter'));
      const resolvedFilterEntry = filterEntry instanceof PDFRef ? dict.context.lookup(filterEntry) : filterEntry;
      const filter = resolveSingleFilterName(dict.context, filterEntry) ?? resolvedFilterEntry?.toString() ?? '';

      let format: ImageInfo['format'] = 'unknown';
      let mimeType = 'image/unknown';
      // Whether this image's raw samples are ones convertSamplesToRgb can
      // handle -- confirmed real cases only (see that function's own doc
      // comment): no filter at all (samples are already raw), or plain
      // FlateDecode (needs one zlib.inflateSync). LZWDecode was previously
      // lumped in here as "png" alongside FlateDecode, but decodeStreamBytes
      // has no LZW decoder -- treating it as rawSamplesFormat would always
      // fail decodeStreamBytes and correctly decline, so no separate branch
      // is needed for it here.
      const isRawSamplesFilter = filter === '' || filter === '/FlateDecode';

      if (filter.includes('DCTDecode')) {
        format = 'jpeg';
        mimeType = 'image/jpeg';
      } else if (isRawSamplesFilter) {
        format = 'png';
        mimeType = 'image/png';
      } else if (filter.includes('JBIG2Decode')) {
        format = 'jbig2';
        mimeType = 'image/jbig2';
      } else if (filter.includes('JPXDecode')) {
        format = 'jpx';
        mimeType = 'image/jp2';
      }

      // Only decompress image data when base64 output is needed.
      // For metadata-only audits, read the compressed length from the dict to avoid
      // decompressing potentially thousands of image streams (e.g. equation images).
      let imageData: Uint8Array | null = null;
      let fileSizeBytes = 0;

      if (options.includeBase64) {
        if (xObject instanceof PDFRawStream) {
          imageData = xObject.contents;
        } else {
          imageData = xObject.getContents();
        }
        fileSizeBytes = imageData.length;
      } else {
        // Use the compressed stream length from the dict (no decompression required)
        const lengthObj = dict.get(PDFName.of('Length'));
        fileSizeBytes = lengthObj ? parseInt(lengthObj.toString(), 10) || 0 : 0;
      }

      const sMask = dict.get(PDFName.of('SMask'));
      const hasAlpha = sMask !== undefined;

      const imageInfo: ImageInfo = {
        id: `img_p${pageNumber}_${index}_${name}`,
        pageNumber,
        index,
        position: {
          x: Math.round(position.x),
          y: Math.round(position.y),
          width: Math.round(position.width),
          height: Math.round(position.height),
        },
        dimensions: {
          width: parseInt(width, 10),
          height: parseInt(height, 10),
        },
        format,
        colorSpace: colorSpace.replace('/', ''),
        bitsPerComponent: parseInt(bitsPerComponent, 10),
        hasAlpha,
        fileSizeBytes,
        mimeType,
        altText,
        isDecorative,
        figureGroupKey,
        multiPanelGroup: multiPanelGroup ?? undefined,
        writeTargetUnresolved: writeTargetUnresolved || undefined,
      };

      if (options.includeBase64 && imageData && (format === 'jpeg' || format === 'png')) {
        try {
          // Real /ColorSpace + genuinely-decoded (not still-Filter-encoded)
          // samples, for the raw-samples (PNG) case -- JPEG bytes are
          // self-contained and decoded by sharp/the JPEG-SOI branch below
          // regardless of the PDF's own stated colorspace metadata, EXCEPT
          // for a DeviceN/Separation JPEG (QC brief Theme B1b,
          // the internal 2026-11-23 QC brief): its raw bytes
          // are ink amounts, not light amounts, so convertToBase64 still
          // needs colorSpaceInfo to know to invert them -- resolved for
          // both formats now, used conditionally below.
          const colorSpaceInfo = resolveColorSpaceInfo(dict.context, dict.get(PDFName.of('ColorSpace')));
          const decodedSamples = format === 'png' ? decodeStreamBytes(xObject) : null;
          // /Decode [1 0] on a single-component image means the producer
          // already encoded the reversed range -- our own inversion must
          // not stack on top of that (see convertSamplesToRgb's own doc
          // comment). No code anywhere previously read this array at all.
          const decodeArr = dict.get(PDFName.of('Decode'));
          const decodeNums = decodeArr instanceof PDFArray
            ? decodeArr.asArray().map(n => (n instanceof PDFNumber ? n.asNumber() : null))
            : null;
          const decodeAlreadyReversed = !!decodeNums && decodeNums.length >= 2 && decodeNums[0] === 1 && decodeNums[1] === 0;

          const base64 = await this.convertToBase64(
            imageData as Uint8Array,
            format,
            imageInfo.dimensions.width,
            imageInfo.dimensions.height,
            options.maxImageSize,
            imageInfo.bitsPerComponent,
            colorSpaceInfo,
            decodedSamples,
            !decodeAlreadyReversed
          );

          if (base64) {
            imageInfo.base64 = base64;
          }
        } catch (err) {
          console.warn(`Failed to convert image to base64:`, err);
        }
      }

      return imageInfo;
    } catch (err) {
      console.warn(`Failed to process image:`, err);
      return null;
    }
  }

  private async convertToBase64(
    data: Uint8Array,
    format: 'jpeg' | 'png',
    width: number,
    height: number,
    maxSize: number,
    bitsPerComponent?: number,
    colorSpaceInfo?: ColorSpaceInfo | null,
    decodedSamples?: Uint8Array | null,
    invertSeparationTint = true
  ): Promise<string | null> {
    try {
      if (format === 'jpeg') {
        if (data[0] === 0xFF && data[1] === 0xD8) {
          // QC brief Theme B1b (the internal 2026-11-23 QC brief, F-13): a one-channel DeviceN/Separation /Black JPEG's
          // own samples are ink amounts, not light amounts -- the raw bytes
          // show an inverted image to a vision model unless corrected.
          // Decodes via sharp first (JPEG is its own codec --
          // decodeStreamBytes/reversePredictor only handle Flate/LZW-style
          // filters, not DCTDecode), then reuses the SAME single-colorant
          // inversion the PNG path below already has. Falls through to the
          // raw passthrough on any failure here -- a possibly-inverted
          // image is still better than none at all.
          if (colorSpaceInfo?.kind === 'separation') {
            try {
              // Real bug, found live on T1 (QC brief Theme B
              // regression report, 2026-11-24): sharp's own raw() channel
              // count is NOT governed by the PDF's /ColorSpace -- a JPEG
              // codestream this producer emitted for a declared single-
              // colorant /DeviceN [/Black] image actually decoded as 3
              // channels, not 1, so convertSamplesToRgb's 1-byte-per-pixel
              // 'separation' read walked the buffer at the wrong stride and
              // produced a smeared/scanlined image. Forcing greyscale()
              // before raw() makes sharp itself collapse to a true single
              // intensity channel regardless of how the JPEG was actually
              // encoded, instead of trusting the PDF's own claim.
              const { data: raw, info } = await sharp(Buffer.from(data)).greyscale().raw().toBuffer({ resolveWithObject: true });
              const rgbSamples = convertSamplesToRgb(raw, colorSpaceInfo, info.width * info.height, invertSeparationTint);
              if (rgbSamples) {
                const converted = await sharp(Buffer.from(rgbSamples), {
                  raw: { width: info.width, height: info.height, channels: 3 },
                })
                  .resize(maxSize, maxSize, { fit: 'inside' })
                  .png()
                  .toBuffer();
                return converted.toString('base64');
              }
            } catch (err) {
              console.warn('Failed to decode DeviceN/Separation JPEG, using raw bytes:', err);
            }
          }

          if (colorSpaceInfo?.kind === 'cmyk') {
            try {
              // info.channels/space come from the file's own header, before
              // any .toColourspace() pipeline op takes effect -- confirmed
              // empirically (an RGB JPEG forced through .toColourspace
              // ('cmyk') still reports channels:3/space:srgb here) -- so
              // this check isn't fooled by the pipeline call below, same
              // reasoning as the separation branch above: sharp's own
              // decode isn't governed by the PDF's declared /ColorSpace.
              const { channels } = await sharp(Buffer.from(data)).metadata();
              if (channels === 4) {
                // D-11b: deliberately stays in ONE continuous sharp pipeline
                // end to end, never dropping to a raw buffer and trying to
                // re-tag it as CMYK -- sharp has no public API for that (a
                // raw 4-channel buffer is always read back as RGBA,
                // confirmed empirically). The old code did exactly that:
                // extract raw samples, manually un-invert bytes, then run
                // convertSamplesToRgb's naive, uncalibrated formula
                // (R=255*(1-C)*(1-K) etc) -- exact only for achromatic ink,
                // a real measurable colour cast on anything chromatic (see
                // D-11b design note). Staying in-pipeline means
                // toColourspace('srgb') honours whatever ICC profile the
                // JPEG itself carries, or libvips's own default CMYK
                // handling when none is embedded, instead of that naive
                // math.
                //
                // Adobe-marked CMYK JPEGs: libvips un-inverts every CMYK
                // JPEG on load, marker or not (the standalone Adobe
                // convention), but a PDF viewer paints the stored samples
                // as ink. So, as the old "255 - raw[k]" flip did, the
                // samples are inverted back -- in CMYK, before the
                // conversion. That needs pipelineColourspace('cmyk') plus
                // linear(-1, 255): toColourspace() only sets the output
                // space, and sharp applies negate() after converting to it,
                // which complements the RGB result instead. Without the
                // marker the decode is unchanged.
                const pipeline = hasAdobeApp14Marker(data)
                  ? sharp(Buffer.from(data)).pipelineColourspace('cmyk').linear(-1, 255)
                  : sharp(Buffer.from(data)).toColourspace('cmyk');
                const converted = await pipeline
                  .toColourspace('srgb')
                  .resize(maxSize, maxSize, { fit: 'inside' })
                  .png()
                  .toBuffer();
                return converted.toString('base64');
              }
            } catch (err) {
              console.warn('Failed to decode CMYK JPEG, using raw bytes:', err);
            }
          }

          if (width > maxSize || height > maxSize) {
            const resized = await sharp(Buffer.from(data))
              .resize(maxSize, maxSize, { fit: 'inside' })
              .jpeg({ quality: 85 })
              .toBuffer();
            return resized.toString('base64');
          }
          return Buffer.from(data).toString('base64');
        }
        return null;
      }

      // Real /ColorSpace resolution + genuine stream decompression --
      // confirmed live against X2 (1,313-image survey) that the old
      // code here always assumed 3-channel RGB raw samples regardless of
      // the image's real colorspace, AND fed still-Filter-encoded bytes
      // (never decompressed) straight into sharp's raw-pixel decoder --
      // silently failing (sharp throws on the size mismatch, caught below)
      // for the 88% of real images that are actually DeviceCMYK (4ch),
      // Indexed, or a single-colorant Separation/DeviceN (1ch), or that
      // use FlateDecode (raw bytes still zlib-compressed). Declines (null)
      // rather than guessing when colorspace/decompression/bit-depth isn't
      // one of the confirmed-real, handled shapes -- see
      // resolveColorSpaceInfo's and decodeStreamBytes's own doc comments.
      if (bitsPerComponent !== 8 || !colorSpaceInfo || !decodedSamples) return null;
      const rgbSamples = convertSamplesToRgb(decodedSamples, colorSpaceInfo, width * height, invertSeparationTint);
      if (!rgbSamples) return null;

      try {
        const converted = await sharp(Buffer.from(rgbSamples), {
          raw: { width, height, channels: 3 },
        })
          .resize(maxSize, maxSize, { fit: 'inside' })
          .png()
          .toBuffer();

        return converted.toString('base64');
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  async extractFromFile(
    filePath: string,
    options: ExtractionOptions = {}
  ): Promise<DocumentImages> {
    const parsedPdf = await pdfParserService.parse(filePath);
    try {
      return await this.extractImages(parsedPdf, options);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  }

  async extractFromPages(
    parsedPdf: ParsedPDF,
    pageNumbers: number[],
    options: ExtractionOptions = {}
  ): Promise<PageImages[]> {
    const pages: PageImages[] = [];
    
    for (const pageNum of pageNumbers) {
      const pageImages = await this.extractPageImages(parsedPdf, pageNum, {
        includeBase64: options.includeBase64 ?? false,
        maxImageSize: options.maxImageSize ?? this.DEFAULT_MAX_SIZE,
        formats: options.formats,
        minWidth: options.minWidth ?? this.MIN_IMAGE_SIZE,
        minHeight: options.minHeight ?? this.MIN_IMAGE_SIZE,
      });
      pages.push(pageImages);
    }
    
    return pages;
  }

  async getImageById(
    parsedPdf: ParsedPDF,
    imageId: string,
    includeBase64 = true
  ): Promise<ImageInfo | null> {
    const match = imageId.match(/^img_p(\d+)_(\d+)_(.+)$/);
    if (!match) return null;
    
    const pageNumber = parseInt(match[1], 10);
    
    const pageImages = await this.extractPageImages(parsedPdf, pageNumber, {
      includeBase64,
      maxImageSize: this.DEFAULT_MAX_SIZE,
      minWidth: 1,
      minHeight: 1,
    });
    
    return pageImages.images.find(img => img.id === imageId) || null;
  }

  async getImageStats(parsedPdf: ParsedPDF): Promise<{
    totalImages: number;
    pagesWithImages: number;
    pagesWithoutImages: number;
    averageImagesPerPage: number;
    formatDistribution: Record<string, number>;
  }> {
    const images = await this.extractImages(parsedPdf, { includeBase64: false });
    
    const pagesWithImages = images.pages.filter(p => p.totalImages > 0).length;
    
    return {
      totalImages: images.totalImages,
      pagesWithImages,
      pagesWithoutImages: images.pages.length - pagesWithImages,
      averageImagesPerPage: images.totalImages / images.pages.length,
      formatDistribution: images.imageFormats,
    };
  }
}

export const imageExtractorService = new ImageExtractorService();
