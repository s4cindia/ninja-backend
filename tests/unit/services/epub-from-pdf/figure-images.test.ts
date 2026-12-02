/**
 * Figure images (EPUB-from-PDF Phase 1, PR 3). Synthetic PDFs built in-test
 * (fixtures/build-tagged-pdf.ts); images are generated pixel arrays.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { buildTaggedPdf, figureImage, mc, type SynthElement, type SynthImage, type SynthPdf } from './fixtures/build-tagged-pdf';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildBookModel } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import { collectImageRefs, extractFigureImages, type ImageExtractionOptions } from '../../../../src/services/epub-from-pdf/figure-images';
import type { BookModel } from '../../../../src/services/epub-from-pdf/book-model';
import { measureEventLoopLag } from '../../../../src/utils/event-loop-lag';

// ─── Synthetic images ────────────────────────────────────────────────────

function gradient(width: number, height: number): SynthImage {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = Math.round((x / (width - 1)) * 255);
      data[i + 1] = Math.round((y / (height - 1)) * 255);
      data[i + 2] = 128;
    }
  }
  return { image: { width, height, colorSpace: 'DeviceRGB', data } };
}

const QUAD: SynthImage = { image: { width: 2, height: 2, colorSpace: 'DeviceRGB', data: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]) } };
const CYAN: SynthImage = { image: { width: 4, height: 4, colorSpace: 'DeviceCMYK', data: new Uint8Array(4 * 4 * 4).map((_, i) => (i % 4 === 0 ? 255 : 0)) } };
const MASKED: SynthImage = {
  image: {
    width: 4, height: 4, colorSpace: 'DeviceRGB', data: new Uint8Array(4 * 4 * 3).fill(200),
    smask: new Uint8Array(16).map((_, i) => (i < 8 ? 255 : 0)),
  },
};

const fig = (mcid: number, alt = `Synthetic figure ${mcid}`, page = 0): SynthElement => ({ tag: 'Figure', alt, page, kids: [{ mcid }] });

let tmp: string;
beforeAll(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'epub-figures-')); });
afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let run = 0;
async function convert(spec: Omit<SynthPdf, 'lang'>, options: ImageExtractionOptions = {}) {
  const pdf = await buildTaggedPdf({ lang: 'en-GB', ...spec });
  const model = await buildBookModel(await readTaggedPdfTree(pdf));
  const outDir = path.join(tmp, `run-${++run}`);
  const result = await extractFigureImages(pdf, collectImageRefs(model), outDir, options);
  return { model, result, outDir };
}

async function pixel(file: string, x: number, y: number) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return Array.from(data.subarray(i, i + info.channels));
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe('extractFigureImages', () => {
  it('extracts a photo-sized raster as JPEG at its own resolution', async () => {
    const { result } = await convert({
      xobjects: { Photo: gradient(300, 200) },
      pages: [figureImage('Photo', 0, 72, 400, 300, 200) + mc('P', 1, 'Body text')],
      tree: [{ tag: 'Document', kids: [fig(0), { tag: 'P', kids: [{ mcid: 1 }] }] }],
    });
    const asset = result.assets['img-0001'];
    expect(asset).toMatchObject({ method: 'extracted', mediaType: 'image/jpeg', width: 300, height: 200, href: 'images/img-0001.jpg' });
    expect((await sharp(asset.filePath).metadata()).format).toBe('jpeg');
    expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.stats).toMatchObject({ requested: 1, extracted: 1, rendered: 0, missing: 0, renderScale: 2, jpegQuality: 85 });
    expect(asset).toMatchObject({ jpegQuality: 85, renderScale: null });
    expect(result.issues).toEqual([]);
  });

  it('keeps a small raster as PNG with its exact pixels, top row first', async () => {
    const { result } = await convert({
      xobjects: { Quad: QUAD },
      pages: [figureImage('Quad', 0, 100, 100, 40, 40)],
      tree: [fig(0)],
    });
    const asset = result.assets['img-0001'];
    expect(asset).toMatchObject({ method: 'extracted', mediaType: 'image/png', width: 2, height: 2, jpegQuality: null });
    expect(await pixel(asset.filePath, 0, 0)).toEqual([255, 0, 0]);
    expect(await pixel(asset.filePath, 1, 0)).toEqual([0, 255, 0]);
    expect(await pixel(asset.filePath, 0, 1)).toEqual([0, 0, 255]);
  });

  it('converts CMYK through pdfjs, so colours come out right', async () => {
    const { result } = await convert({
      xobjects: { Cyan: CYAN },
      pages: [figureImage('Cyan', 0, 100, 100, 40, 40)],
      tree: [fig(0)],
    });
    const [r, g, b] = await pixel(result.assets['img-0001'].filePath, 1, 1);
    expect(r).toBeLessThan(60);
    expect(b).toBeGreaterThan(180);
    expect(g).toBeGreaterThan(100);
  });

  it('keeps a soft mask as PNG transparency', async () => {
    const { result } = await convert({
      xobjects: { Masked: MASKED },
      pages: [figureImage('Masked', 0, 100, 100, 40, 40)],
      tree: [fig(0)],
    });
    const asset = result.assets['img-0001'];
    expect(asset.mediaType).toBe('image/png');
    expect((await pixel(asset.filePath, 0, 0))[3]).toBe(255);
    expect((await pixel(asset.filePath, 0, 3))[3]).toBe(0);
  });

  it('renders vector art at 2x, cropped to what the figure paints', async () => {
    const { result } = await convert({
      pages: ['/Figure <</MCID 0>> BDC 0 0 1 rg 100 100 200 50 re f EMC\n'],
      tree: [fig(0)],
    });
    const asset = result.assets['img-0001'];
    expect(asset).toMatchObject({ method: 'rendered', mediaType: 'image/png', renderScale: 2, jpegQuality: null });
    // 200 x 50 pt plus 2 pt padding each side, at 2x.
    expect(asset.width).toBeGreaterThanOrEqual(406);
    expect(asset.width).toBeLessThanOrEqual(410);
    expect(asset.height).toBeGreaterThanOrEqual(106);
    expect(asset.height).toBeLessThanOrEqual(110);
    const [r, g, b] = await pixel(asset.filePath, Math.floor(asset.width / 2), Math.floor(asset.height / 2));
    expect([r, g, b]).toEqual([0, 0, 255]);
  });

  it('renders at a higher configured scale for small labels', async () => {
    const { result } = await convert({
      pages: ['/Figure <</MCID 0>> BDC 0 0 1 rg 100 100 200 50 re f EMC\n'],
      tree: [fig(0)],
    }, { renderScale: 3 });
    const asset = result.assets['img-0001'];
    expect(asset).toMatchObject({ renderScale: 3 });
    expect(asset.width).toBeGreaterThanOrEqual(610);
    expect(asset.width).toBeLessThanOrEqual(614);
    expect(result.stats.renderScale).toBe(3);
  });

  it('renders an image with a text label as one composite figure', async () => {
    const { result } = await convert({
      xobjects: { Quad: QUAD },
      pages: [figureImage('Quad', 0, 100, 300, 100, 100) + mc('Span', 1, 'Axis label', '{F1}', 280)],
      tree: [{ tag: 'Figure', alt: 'A labelled chart', kids: [{ mcid: 0 }, { mcid: 1 }] }],
    });
    expect(result.assets['img-0001']).toMatchObject({ method: 'rendered' });
    // The label sits below the image, so the render is taller than the image alone (100 pt at 2x).
    expect(result.assets['img-0001'].height).toBeGreaterThan(210);
  });

  it('finds figures drawn through form XObjects, with the form\'s transform applied', async () => {
    const { result } = await convert({
      xobjects: {
        Box: { form: { content: '0 1 0 rg 10 10 50 30 re f', bbox: [0, 0, 100, 100] } },
        Tagged: { form: { content: '/Figure <</MCID 3>> BDC 1 0 0 rg 0 0 20 20 re f EMC', bbox: [0, 0, 100, 100] } },
      },
      pages: [
        '/Figure <</MCID 0>> BDC q 1 0 0 1 300 400 cm /Box Do Q EMC\n' +
        'q 1 0 0 1 100 100 cm /Tagged Do Q\n',
      ],
      tree: [{ tag: 'Sect', kids: [fig(0), fig(3)] }],
    });
    // 50 x 30 pt (+4) at 2x
    expect(result.assets['img-0001']).toMatchObject({ method: 'rendered', width: 108, height: 68 });
    // MCID 3 lives in the form's own MCID space; found there although the tree didn't say so.
    expect(result.assets['img-0002']).toMatchObject({ method: 'rendered', width: 48, height: 48 });
  });

  it('reports a figure that paints nothing as an error and writes no file for it', async () => {
    const { result, outDir } = await convert({
      xobjects: { Quad: QUAD },
      pages: ['/Figure <</MCID 0>> BDC EMC\n' + figureImage('Quad', 1, 100, 100, 40, 40)],
      tree: [{ tag: 'Sect', kids: [fig(0), fig(1)] }],
    });
    expect(result.assets['img-0001']).toBeUndefined();
    expect(result.issues[0]).toMatchObject({ code: 'FIGURE_IMAGE_NOT_FOUND', severity: 'error', count: 1 });
    expect(result.issues[0].samples[0]).toMatch(/^img-0001 on page 1: nothing painted/);
    expect(await fs.readdir(path.join(outDir, 'images'))).toEqual(['img-0002.png']);
  });

  it('stores identical images once', async () => {
    const { result, outDir } = await convert({
      xobjects: { Quad: QUAD },
      pages: [figureImage('Quad', 0, 100, 100, 40, 40) + figureImage('Quad', 1, 200, 100, 40, 40)],
      tree: [{ tag: 'Sect', kids: [fig(0), fig(1)] }],
    });
    expect(result.assets['img-0002'].href).toBe(result.assets['img-0001'].href);
    expect(result.assets['img-0002'].imageId).toBe('img-0002');
    expect(result.stats.deduplicated).toBe(1);
    expect(await fs.readdir(path.join(outDir, 'images'))).toHaveLength(1);
  });

  it('caps the long side and the file size', async () => {
    const { result } = await convert({
      xobjects: { Photo: gradient(300, 200) },
      pages: [figureImage('Photo', 0, 72, 400, 300, 200)],
      tree: [fig(0)],
    }, { maxLongSide: 120, maxImageBytes: 2_000 });
    const asset = result.assets['img-0001'];
    expect(asset.width).toBeLessThanOrEqual(120);
    expect(asset.width / asset.height).toBeCloseTo(1.5, 1);
    expect(asset.bytes).toBeLessThanOrEqual(2_000);
    expect(result.issues.find((i) => i.code === 'IMAGE_DOWNSCALED')).toMatchObject({ severity: 'info' });
  });

  it('handles figures on several pages', async () => {
    const { result } = await convert({
      xobjects: { Quad: QUAD },
      pages: [figureImage('Quad', 0, 100, 100, 40, 40), '/Figure <</MCID 0>> BDC 1 0 0 rg 50 50 10 10 re f EMC\n'],
      tree: [{ tag: 'Sect', kids: [fig(0, 'First', 0), fig(0, 'Second', 1)] }],
    });
    expect(result.assets['img-0001'].method).toBe('extracted');
    expect(result.assets['img-0002'].method).toBe('rendered');
  });
});

describe('extractFigureImages: event loop', () => {
  it('processes many figures page by page, reporting its worst event-loop lag', async () => {
    const pages: string[] = [];
    const tree: SynthElement[] = [];
    for (let p = 0; p < 10; p++) {
      let content = figureImage('Photo', 0, 72, 500, 300, 200);
      const kids: SynthElement[] = [fig(0, `Photo ${p}`, p)];
      for (let f = 1; f <= 3; f++) {
        content += `/Figure <</MCID ${f}>> BDC 0 0 ${f / 3} rg 72 ${100 * f} 400 80 re f 1 0 0 RG 72 ${100 * f} m 472 ${100 * f + 80} l S EMC\n`;
        kids.push(fig(f, `Chart ${p}.${f}`, p));
      }
      pages.push(content);
      tree.push({ tag: 'Sect', page: p, kids });
    }
    const pdf = await buildTaggedPdf({ lang: 'en-GB', xobjects: { Photo: gradient(300, 200) }, pages, tree });
    const refs = collectImageRefs(await buildBookModel(await readTaggedPdfTree(pdf)));
    const outDir = path.join(tmp, 'lag');

    const { result, maxEventLoopLagMs } = await measureEventLoopLag('test-figure-images', () => extractFigureImages(pdf, refs, outDir));

    expect(result.stats).toMatchObject({ requested: 40, extracted: 10, rendered: 30, missing: 0 });
    // pdfjs renders a page's region in one go on this thread; 5b runs the stage in a worker thread.
    expect(maxEventLoopLagMs).toBeLessThan(500);
  }, 120_000);
});

describe('collectImageRefs', () => {
  it('finds figures nested in lists, tables, asides and quotes, in reading order', () => {
    const f = (id: string) => ({ kind: 'figure' as const, id: null, pageIndex: 0, lang: null, alt: 'x', formula: false, caption: null, image: { id, pageIndex: 0, content: [] } });
    const model = {
      divisions: [{
        id: 'd001', title: null, continuation: false, startPageIndex: 0, blocks: [
          f('a'),
          { kind: 'list', id: null, pageIndex: 0, lang: null, ordered: false, numbering: null, items: [{ label: null, blocks: [f('b')] }] },
          { kind: 'table', id: null, pageIndex: 0, lang: null, caption: null, summary: null, head: [], foot: [],
            body: [{ cells: [{ header: false, scope: null, rowSpan: 1, colSpan: 1, headers: [], id: null, blocks: [f('c')] }] }] },
          { kind: 'aside', role: 'sidebar', id: null, pageIndex: 0, lang: null, blocks: [{ kind: 'blockquote', id: null, pageIndex: 0, lang: null, blocks: [f('d')] }] },
        ],
      }],
    } as unknown as BookModel;
    expect(collectImageRefs(model).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});
