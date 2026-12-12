/**
 * Figure images for the EPUB (EPUB-from-certified-PDF, Phase 1, PR 3).
 *
 * Resolves each Book Model figure's ImageRef (its marked content in the
 * PDF) to an image file on disk:
 *
 *   - one raster image and nothing else painted in the figure's marked
 *     content: the image itself, as pdfjs decodes it (so CMYK, ICC,
 *     Indexed, Separation, JPEG 2000 and soft masks all come out right),
 *     re-encoded as JPEG (an opaque photo-sized image) or PNG;
 *   - anything else (vector art, an image plus labels, several images): the
 *     figure's region of the page rendered at the configured scale
 *     (EPUB_FIGURE_RENDER_SCALE, default 2x; PNG, or JPEG when the PNG
 *     would be large);
 *   - nothing painted at all: an error, since the figure can't be shown.
 *
 * Size limits: the long side is capped (2400 px by default), a render's
 * pixel area is capped, and a file over the byte cap is scaled down until it
 * fits. Identical output files are stored once.
 *
 * Read-only. Files are written as they are made, never all held in memory.
 * Pages are processed one at a time with page.cleanup() after each.
 *
 * Event loop: pdfjs decodes and renders on the calling thread in Node; the
 * orchestrator (PR 5b) runs this stage in a worker thread. Between figures
 * and pages it yields; sharp encodes off the main thread.
 *
 * Cover (Phase 2, PR G): renderPageImage renders a whole page (page 1, for
 * the EPUB's cover when the publisher has not uploaded one) with the same
 * region render the figures use.
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import type { Block, BookModel, ConversionIssue, ImageRef, IssueSeverity } from './book-model';
import { ensureCanvasFontAliases } from '../../lib/canvas-font-aliases';
import { epubFromPdfConfig } from '../../config/epub-from-pdf.config';
import { yieldToEventLoop } from '../../utils/event-loop-lag';

const PDFJS_ROOT = path.join(process.cwd(), 'node_modules', 'pdfjs-dist');
pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(PDFJS_ROOT, 'legacy', 'build', 'pdf.worker.mjs')).href;

/** pdfjs's data folders, as it wants them: forward slashes and a trailing slash, on Windows too. */
const pdfjsDataDir = (name: string) => `${path.join(PDFJS_ROOT, name).split(path.sep).join('/')}/`;

export const DEFAULT_MAX_LONG_SIDE = 2400;
export const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_RENDER_PIXELS = 16_000_000;
/** An opaque raster at least this many pixels is a photo: JPEG. Smaller ones (icons, line art) stay PNG. */
const PHOTO_MIN_PIXELS = 40_000;
/** A rendered PNG over this size is probably photographic: re-encoded as JPEG. */
const RENDER_PNG_TO_JPEG_BYTES = 1_500_000;
/** Points of padding around a rendered figure's painted area. */
const RENDER_PADDING = 2;
const MAX_SAMPLES = 5;

export interface ImageAsset {
  /** The ImageRef id this file is for. */
  imageId: string;
  /** Path inside the EPUB's content folder, e.g. "images/img-0001.png". */
  href: string;
  mediaType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  /** extracted: the PDF's own raster; rendered: the figure's region of the page. */
  method: 'extracted' | 'rendered';
  /** The JPEG quality the file was encoded at; null for PNG. */
  jpegQuality: number | null;
  /** For a render, the scale it was made at (after the size caps); null when extracted. */
  renderScale: number | null;
  /** Absolute path of the file on disk. */
  filePath: string;
}

export interface ImageExtractionOptions {
  /** Defaults to epubFromPdfConfig.figureRenderScale. */
  renderScale?: number;
  maxLongSide?: number;
  maxImageBytes?: number;
}

export interface ImageExtractionStats {
  requested: number;
  extracted: number;
  rendered: number;
  missing: number;
  /** Figures whose file was identical to an earlier one and reuse it. */
  deduplicated: number;
  downscaled: number;
  /** Bytes written (each distinct file once). */
  totalBytes: number;
  /** The settings the run used. */
  renderScale: number;
  jpegQuality: number;
}

export interface ImageExtractionResult {
  /** By ImageRef id; a figure with no image has no entry (and an error issue). */
  assets: Record<string, ImageAsset>;
  issues: ConversionIssue[];
  stats: ImageExtractionStats;
}

// ─── Collecting the figures ──────────────────────────────────────────────

/** Every figure's ImageRef in the model, in reading order. */
export function collectImageRefs(model: BookModel): ImageRef[] {
  const out: ImageRef[] = [];
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      switch (b.kind) {
        case 'figure': out.push(b.image); break;
        case 'list': for (const item of b.items) visit(item.blocks); break;
        case 'table': for (const row of [...b.head, ...b.body, ...b.foot]) for (const cell of row.cells) visit(cell.blocks); break;
        case 'aside': case 'blockquote': visit(b.blocks); break;
        default: break;
      }
    }
  };
  for (const d of model.divisions) visit(d.blocks);
  return out;
}

// ─── What each marked-content sequence paints ────────────────────────────

type Matrix = [number, number, number, number, number, number];
type Rect = [number, number, number, number];

interface PaintedImage { objId: string | null; inline: PdfjsImage | null; rect: Rect; mask: boolean }

interface Painted {
  images: PaintedImage[];
  paths: Rect[];
  text: Rect[];
  /** Painting with no known extent (shadings, repeated images). */
  unbounded: number;
}

interface PdfjsImage { width: number; height: number; kind?: number; data?: Uint8Array | Uint8ClampedArray; bitmap?: unknown }

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  // m applied first, then n (PDF row-vector convention: cm concatenates m x CTM).
  return [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function transformRect(r: Rect, m: Matrix): Rect {
  const pts = [[r[0], r[1]], [r[2], r[1]], [r[0], r[3]], [r[2], r[3]]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const union = (rects: Rect[]): Rect | null => (rects.length === 0 ? null
  : [Math.min(...rects.map((r) => r[0])), Math.min(...rects.map((r) => r[1])), Math.max(...rects.map((r) => r[2])), Math.max(...rects.map((r) => r[3]))]);

/** pdfjs passes numbers as plain or typed arrays (constructPath's minMax is a Float32Array). */
function numbers(v: unknown, length: number): number[] | null {
  if (!(Array.isArray(v) || ArrayBuffer.isView(v))) return null;
  const arr = Array.from(v as ArrayLike<number>);
  return arr.length === length && arr.every((n) => typeof n === 'number' && Number.isFinite(n)) ? arr : null;
}

/** Page content is keyed "p<mcid>", content inside a form XObject "x<mcid>" (a separate MCID space). */
const key = (inForm: boolean, mcid: number) => `${inForm ? 'x' : 'p'}${mcid}`;

function emptyPainted(): Painted { return { images: [], paths: [], text: [], unbounded: 0 }; }

/** Walks a page's operator list and records, per marked-content id, what it paints and where (PDF user space). */
function paintedByMcid(ops: { fnArray: number[]; argsArray: unknown[][] }): Map<string, Painted> {
  const OPS = pdfjsLib.OPS;
  const out = new Map<string, Painted>();
  let ctm: Matrix = IDENTITY;
  const ctmStack: Matrix[] = [];
  const mcStack: (string | null)[] = [];
  let formDepth = 0;

  const current = (): Painted | null => {
    for (let i = mcStack.length - 1; i >= 0; i--) {
      const k = mcStack[i];
      if (k !== null) {
        let p = out.get(k);
        if (!p) { p = emptyPainted(); out.set(k, p); }
        return p;
      }
    }
    return null;
  };
  const unitSquare = (): Rect => transformRect([0, 0, 1, 1], ctm);

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i] ?? [];
    switch (fn) {
      case OPS.save: ctmStack.push(ctm); break;
      case OPS.restore: ctm = ctmStack.pop() ?? ctm; break;
      case OPS.transform: {
        const m = numbers(args, 6);
        if (m) ctm = multiply(m as Matrix, ctm);
        break;
      }
      case OPS.paintFormXObjectBegin:
        ctmStack.push(ctm);
        {
          const m = numbers(args[0], 6);
          if (m) ctm = multiply(m as Matrix, ctm);
        }
        formDepth++;
        break;
      case OPS.paintFormXObjectEnd:
        ctm = ctmStack.pop() ?? ctm;
        formDepth = Math.max(0, formDepth - 1);
        break;
      case OPS.beginMarkedContentProps:
        mcStack.push(typeof args[1] === 'number' ? key(formDepth > 0, args[1]) : null);
        break;
      case OPS.beginMarkedContent: mcStack.push(null); break;
      case OPS.endMarkedContent: mcStack.pop(); break;
      case OPS.paintImageXObject:
        current()?.images.push({ objId: typeof args[0] === 'string' ? args[0] : null, inline: null, rect: unitSquare(), mask: false });
        break;
      case OPS.paintInlineImageXObject:
        current()?.images.push({ objId: null, inline: (args[0] as PdfjsImage) ?? null, rect: unitSquare(), mask: false });
        break;
      case OPS.paintImageMaskXObject:
      case OPS.paintSolidColorImageMask:
        current()?.images.push({ objId: null, inline: null, rect: unitSquare(), mask: true });
        break;
      case OPS.constructPath: {
        // [paint op, path data, minMax]; a path that only clips (endPath) paints nothing.
        if (args[0] === OPS.endPath) break;
        const p = current();
        const minMax = numbers(args[2], 4);
        if (p && minMax) p.paths.push(transformRect(minMax as Rect, ctm));
        break;
      }
      case OPS.shadingFill:
      case OPS.paintImageXObjectRepeat:
      case OPS.paintImageMaskXObjectRepeat:
      case OPS.paintImageMaskXObjectGroup: {
        const p = current();
        if (p) p.unbounded++;
        break;
      }
      default: break;
    }
  }
  return out;
}

interface PdfjsTextItem { str?: string; transform?: number[]; width?: number; height?: number; type?: string; id?: string }

/** Text extents per MCID number (pdfjs's text ids don't say whether the MCID was in a form). */
async function textByMcid(page: pdfjsLib.PDFPageProxy): Promise<Map<number, Rect[]>> {
  const content = await page.getTextContent({ includeMarkedContent: true });
  const out = new Map<number, Rect[]>();
  const stack: (number | null)[] = [];
  for (const item of content.items as PdfjsTextItem[]) {
    if (item.type === 'beginMarkedContentProps' || item.type === 'beginMarkedContent') {
      const m = item.id ? /_mc(\d+)$/.exec(item.id) : null;
      stack.push(m ? Number(m[1]) : null);
    } else if (item.type === 'endMarkedContent') {
      stack.pop();
    } else if (item.str && item.str.trim() && item.transform) {
      let mcid: number | null = null;
      for (let i = stack.length - 1; i >= 0 && mcid === null; i--) mcid = stack[i];
      if (mcid === null) continue;
      const [, , , d, x, y] = item.transform;
      const h = item.height || Math.abs(d) || 0;
      const rect: Rect = [x, y - h * 0.25, x + (item.width ?? 0), y + h];
      const list = out.get(mcid) ?? [];
      list.push(rect);
      out.set(mcid, list);
    }
  }
  return out;
}

// ─── Encoding ────────────────────────────────────────────────────────────

interface Encoded { buffer: Buffer; mediaType: ImageAsset['mediaType']; width: number; height: number; downscaled: boolean; renderScale: number | null }

/** pdfjs ImageKind: 1 = 1-bit grayscale (packed, 1 is white), 2 = RGB, 3 = RGBA. */
function rawPixels(img: PdfjsImage): { data: Buffer; channels: 1 | 3 | 4 } | null {
  if (!img.data || !img.width || !img.height) return null;
  if (img.kind === 2) return { data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), channels: 3 };
  if (img.kind === 3) return { data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), channels: 4 };
  if (img.kind === 1) {
    const rowBytes = (img.width + 7) >> 3;
    const out = Buffer.alloc(img.width * img.height);
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        out[y * img.width + x] = img.data[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
      }
    }
    return { data: out, channels: 1 };
  }
  return null;
}

function hasTransparency(data: Buffer, channels: number): boolean {
  if (channels !== 4) return false;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}

/** Encodes, keeping the long side and the file size within limits. */
async function encode(
  input: sharp.Sharp,
  width: number,
  height: number,
  format: 'png' | 'jpeg',
  maxLongSide: number,
  maxBytes: number,
): Promise<Encoded> {
  let scale = Math.min(1, maxLongSide / Math.max(width, height));
  for (let attempt = 0; ; attempt++) {
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    let pipeline = input.clone();
    if (scale < 1) pipeline = pipeline.resize(w, h, { fit: 'fill' });
    pipeline = format === 'jpeg'
      ? pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: epubFromPdfConfig.figureJpegQuality, mozjpeg: true })
      : pipeline.png({ compressionLevel: 9, adaptiveFiltering: true });
    const buffer = await pipeline.toBuffer();
    if (buffer.length <= maxBytes || attempt >= 6 || Math.max(w, h) <= 64) {
      return { buffer, mediaType: format === 'jpeg' ? 'image/jpeg' : 'image/png', width: w, height: h, downscaled: scale < 1, renderScale: null };
    }
    scale *= 0.75;
  }
}

// ─── Extracting and rendering ────────────────────────────────────────────

function resolveImage(page: pdfjsLib.PDFPageProxy, img: PaintedImage): PdfjsImage | null {
  if (img.inline) return img.inline;
  if (!img.objId) return null;
  const objs = img.objId.startsWith('g_') ? page.commonObjs : page.objs;
  try {
    return objs.has(img.objId) ? (objs.get(img.objId) as PdfjsImage) : null;
  } catch {
    return null;
  }
}

async function extractRaster(img: PdfjsImage, maxLongSide: number, maxBytes: number): Promise<Encoded | null> {
  const raw = rawPixels(img);
  if (!raw) return null;
  const transparent = hasTransparency(raw.data, raw.channels);
  const photo = !transparent && raw.channels >= 3 && img.width * img.height >= PHOTO_MIN_PIXELS;
  const input = sharp(raw.data, { raw: { width: img.width, height: img.height, channels: raw.channels } });
  const encoded = await encode(input, img.width, img.height, photo ? 'jpeg' : 'png', maxLongSide, maxBytes);
  return encoded;
}

async function renderRegion(
  page: pdfjsLib.PDFPageProxy,
  rect: Rect,
  opts: Required<ImageExtractionOptions>,
): Promise<Encoded | null> {
  const base = page.getViewport({ scale: 1 });
  const padded: Rect = [rect[0] - RENDER_PADDING, rect[1] - RENDER_PADDING, rect[2] + RENDER_PADDING, rect[3] + RENDER_PADDING];
  const [ax, ay, bx, by] = base.convertToViewportRectangle(padded);
  const x0 = Math.max(0, Math.min(ax, bx));
  const y0 = Math.max(0, Math.min(ay, by));
  const x1 = Math.min(base.width, Math.max(ax, bx));
  const y1 = Math.min(base.height, Math.max(ay, by));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1) return null;

  const scale = Math.min(opts.renderScale, opts.maxLongSide / Math.max(w, h), Math.sqrt(MAX_RENDER_PIXELS / (w * h)));
  const viewport = page.getViewport({ scale, offsetX: -x0 * scale, offsetY: -y0 * scale });
  const width = Math.max(1, Math.ceil(w * scale));
  const height = Math.max(1, Math.ceil(h * scale));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;
  const png = await canvas.encode('png');
  const format = png.length > RENDER_PNG_TO_JPEG_BYTES ? 'jpeg' : 'png';
  if (format === 'png' && png.length <= opts.maxImageBytes) {
    return { buffer: png, mediaType: 'image/png', width, height, downscaled: scale < opts.renderScale, renderScale: scale };
  }
  const encoded = await encode(sharp(png), width, height, format, opts.maxLongSide, opts.maxImageBytes);
  return { ...encoded, downscaled: encoded.downscaled || scale < opts.renderScale, renderScale: scale * (encoded.width / width) };
}

function openPdf(pdfBytes: Uint8Array): Promise<pdfjsLib.PDFDocumentProxy> {
  return pdfjsLib.getDocument({
    data: pdfBytes.slice(),
    useSystemFonts: true,
    isEvalSupported: false,
    isOffscreenCanvasSupported: false,
    standardFontDataUrl: pdfjsDataDir('standard_fonts'),
    cMapUrl: pdfjsDataDir('cmaps'),
    cMapPacked: true,
    wasmUrl: pdfjsDataDir('wasm'),
    iccUrl: pdfjsDataDir('iccs'),
  }).promise;
}

// ─── Public API ──────────────────────────────────────────────────────────

/** A whole page rendered as an image (the EPUB's cover, PR G). */
export interface RenderedPage {
  buffer: Buffer;
  mediaType: ImageAsset['mediaType'];
  width: number;
  height: number;
  sha256: string;
}

/** Long side of a rendered cover: large enough for a reading system's library view and full-screen cover. */
export const COVER_RENDER_LONG_SIDE = 1600;

/**
 * Renders one page (0-based) whole, at `longSide` pixels on its long side,
 * with the figure region render (PNG, or JPEG when the PNG would be large).
 * Throws when the page doesn't exist or renders to nothing.
 */
export async function renderPageImage(
  pdfBytes: Uint8Array,
  pageIndex: number,
  longSide: number = COVER_RENDER_LONG_SIDE,
): Promise<RenderedPage> {
  ensureCanvasFontAliases();
  const pdf = await openPdf(pdfBytes);
  try {
    if (pageIndex < 0 || pageIndex >= pdf.numPages) throw new Error(`page ${pageIndex + 1} does not exist`);
    const page = await pdf.getPage(pageIndex + 1);
    try {
      const view = page.view as Rect;
      const pageLongSide = Math.max(Math.abs(view[2] - view[0]), Math.abs(view[3] - view[1]));
      const encoded = await renderRegion(page, view, {
        // The size caps, not the scale, set the size: any scale reaching longSide.
        renderScale: Math.max(1, longSide / pageLongSide) * 2,
        maxLongSide: longSide,
        maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
      });
      if (!encoded) throw new Error(`page ${pageIndex + 1} rendered to nothing`);
      return {
        buffer: encoded.buffer, mediaType: encoded.mediaType, width: encoded.width, height: encoded.height,
        sha256: createHash('sha256').update(encoded.buffer).digest('hex'),
      };
    } finally {
      page.cleanup();
    }
  } finally {
    await pdf.destroy();
  }
}

/**
 * Writes an image file for every ImageRef into `<outDir>/images/` and returns
 * the assets by ImageRef id. Figures whose image can't be found are reported
 * as errors (the build must not ship a figure with no image).
 */
export async function extractFigureImages(
  pdfBytes: Uint8Array,
  refs: ImageRef[],
  outDir: string,
  options: ImageExtractionOptions = {},
): Promise<ImageExtractionResult> {
  const opts: Required<ImageExtractionOptions> = {
    renderScale: options.renderScale ?? epubFromPdfConfig.figureRenderScale,
    maxLongSide: options.maxLongSide ?? DEFAULT_MAX_LONG_SIDE,
    maxImageBytes: options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
  };
  const issues = new Map<string, { severity: IssueSeverity; message: string; count: number; samples: string[] }>();
  const report = (code: string, severity: IssueSeverity, message: string, sample?: string) => {
    const i = issues.get(code) ?? { severity, message, count: 0, samples: [] };
    i.count++;
    if (sample && i.samples.length < MAX_SAMPLES) i.samples.push(sample);
    issues.set(code, i);
  };
  const stats: ImageExtractionStats = {
    requested: refs.length, extracted: 0, rendered: 0, missing: 0, deduplicated: 0, downscaled: 0, totalBytes: 0,
    renderScale: opts.renderScale, jpegQuality: epubFromPdfConfig.figureJpegQuality,
  };
  const assets: Record<string, ImageAsset> = {};
  const byHash = new Map<string, ImageAsset>();
  const missing = (ref: ImageRef, why: string) => {
    stats.missing++;
    report('FIGURE_IMAGE_NOT_FOUND', 'error', 'Figures whose image could not be found in the PDF (nothing is painted in their marked content). Check the figure\'s tagging and re-certify.', `${ref.id}${ref.pageIndex !== null ? ` on page ${ref.pageIndex + 1}` : ''}: ${why}`);
  };

  // Group by the figure's first page; content on other pages is reported and ignored.
  const byPage = new Map<number, ImageRef[]>();
  for (const ref of refs) {
    const pageIndex = ref.pageIndex ?? ref.content.find((c) => c.pageIndex !== null)?.pageIndex ?? null;
    if (pageIndex === null || ref.content.length === 0) { missing(ref, 'no marked content'); continue; }
    if (ref.content.some((c) => c.pageIndex !== null && c.pageIndex !== pageIndex)) {
      report('FIGURE_SPANS_PAGES', 'warning', 'Figures whose marked content spans pages; only the first page\'s part was used.', `${ref.id} on page ${pageIndex + 1}`);
    }
    const list = byPage.get(pageIndex) ?? [];
    list.push(ref);
    byPage.set(pageIndex, list);
  }
  if (byPage.size === 0) return { assets, issues: toIssues(issues), stats };

  ensureCanvasFontAliases();
  const imagesDir = path.join(outDir, 'images');
  await fs.mkdir(imagesDir, { recursive: true });

  const pdf = await openPdf(pdfBytes);

  try {
    for (const pageIndex of [...byPage.keys()].sort((a, b) => a - b)) {
      const pageRefs = byPage.get(pageIndex)!;
      if (pageIndex >= pdf.numPages) { for (const ref of pageRefs) missing(ref, 'page out of range'); continue; }
      const page = await pdf.getPage(pageIndex + 1);
      try {
        const painted = paintedByMcid(await page.getOperatorList());
        const text = await textByMcid(page);

        for (const ref of pageRefs) {
          const merged = emptyPainted();
          for (const c of ref.content) {
            if (c.pageIndex !== null && c.pageIndex !== pageIndex) continue;
            // An MCR with /Stm is in a form's MCID space; fall back to the other space when a PDF doesn't say.
            const first = painted.get(key(c.inXObject, c.mcid));
            const p = first ?? painted.get(key(!c.inXObject, c.mcid));
            if (p) {
              merged.images.push(...p.images);
              merged.paths.push(...p.paths);
              merged.unbounded += p.unbounded;
            }
            merged.text.push(...(text.get(c.mcid) ?? []));
          }

          let encoded: Encoded | null = null;
          let method: ImageAsset['method'] = 'rendered';
          const single = merged.images.length === 1 && !merged.images[0].mask && merged.paths.length === 0
            && merged.text.length === 0 && merged.unbounded === 0 ? merged.images[0] : null;
          if (single) {
            const img = resolveImage(page, single);
            if (img && !img.bitmap) {
              encoded = await extractRaster(img, opts.maxLongSide, opts.maxImageBytes);
              if (encoded) method = 'extracted';
            }
          }
          if (!encoded) {
            const area = union([...merged.images.map((i) => i.rect), ...merged.paths, ...merged.text]);
            if (!area) { missing(ref, merged.unbounded > 0 ? 'only unbounded painting (e.g. a shading)' : 'nothing painted'); continue; }
            try {
              encoded = await renderRegion(page, area, opts);
            } catch (err) {
              report('IMAGE_RENDER_FAILED', 'error', 'Figures whose region of the page could not be rendered.', `${ref.id} on page ${pageIndex + 1}: ${(err as Error).message}`);
              continue;
            }
            if (!encoded) { missing(ref, 'empty region'); continue; }
          }

          if (encoded.downscaled) {
            stats.downscaled++;
            report('IMAGE_DOWNSCALED', 'info', 'Images scaled down to fit the size limits.', ref.id);
          }
          const sha256 = createHash('sha256').update(encoded.buffer).digest('hex');
          const existing = byHash.get(sha256);
          if (existing) {
            assets[ref.id] = { ...existing, imageId: ref.id };
            stats.deduplicated++;
          } else {
            const ext = encoded.mediaType === 'image/jpeg' ? 'jpg' : 'png';
            const fileName = `${ref.id}.${ext}`;
            const filePath = path.join(imagesDir, fileName);
            await fs.writeFile(filePath, encoded.buffer);
            const asset: ImageAsset = {
              imageId: ref.id, href: `images/${fileName}`, mediaType: encoded.mediaType,
              width: encoded.width, height: encoded.height, bytes: encoded.buffer.length, sha256, method, filePath,
              jpegQuality: encoded.mediaType === 'image/jpeg' ? epubFromPdfConfig.figureJpegQuality : null,
              renderScale: method === 'rendered' ? encoded.renderScale : null,
            };
            assets[ref.id] = asset;
            byHash.set(sha256, asset);
            stats.totalBytes += asset.bytes;
          }
          if (method === 'extracted') stats.extracted++;
          else stats.rendered++;
          await yieldToEventLoop();
        }
      } finally {
        page.cleanup();
      }
      await yieldToEventLoop();
    }
  } finally {
    await pdf.destroy();
  }

  return { assets, issues: toIssues(issues), stats };
}

function toIssues(map: Map<string, { severity: IssueSeverity; message: string; count: number; samples: string[] }>): ConversionIssue[] {
  const order: IssueSeverity[] = ['error', 'warning', 'info'];
  return [...map.entries()]
    .map(([code, i]) => ({ code, ...i }))
    .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
}
