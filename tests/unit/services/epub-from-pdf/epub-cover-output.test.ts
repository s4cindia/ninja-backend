/**
 * Phase 2, PR G: the cover in the EPUB -- the image in the manifest with
 * properties="cover-image", cover.xhtml first in the spine with the image
 * and alt "Cover of <title>", a cover landmark -- and page 1 rendered as the
 * cover. EPUBCheck runs on the built and the stamped EPUB when
 * EPUBCHECK_JAR is set (CI requires it). Synthetic data only.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import JSZip from 'jszip';
import sharp from 'sharp';
import { buildTaggedPdf, mc } from './fixtures/build-tagged-pdf';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildBookModel } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import type { BookModel } from '../../../../src/services/epub-from-pdf/book-model';
import { writeEpub, type EpubCover } from '../../../../src/services/epub-from-pdf/epub-writer';
import { renderPageImage, COVER_RENDER_LONG_SIDE } from '../../../../src/services/epub-from-pdf/figure-images';
import {
  coverImageSha256, stampAccessibilityClaim, EPUB_CONFORMANCE_CLAIM,
} from '../../../../src/services/epub-from-pdf/epub-accessibility-stamp';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CLAIM = { conformsTo: EPUB_CONFORMANCE_CLAIM, certifiedBy: 'Example Certifiers Ltd', modified: new Date('2026-12-01T10:20:30Z') };
const RELEASE = { creators: ['Ada Example'], publisher: 'Example Press', hazards: ['none'], summaryOverride: null };

let pdf: Uint8Array;
let model: BookModel;
let workDir: string;
let rendered: Awaited<ReturnType<typeof renderPageImage>>;
let withCover: Buffer;
let withoutCover: Buffer;

async function write(name: string, cover: EpubCover | null): Promise<Buffer> {
  const out = path.join(workDir, name);
  await writeEpub(model, {}, { placeholderUuid: '00000000-0000-4000-8000-000000000007', creators: ['Ada Example'], publisher: 'Example Press', cover }, out);
  return fs.promises.readFile(out);
}

beforeAll(async () => {
  pdf = await buildTaggedPdf({
    lang: 'en',
    title: 'Synthetic Book',
    pages: [mc('H1', 0, 'Chapter One', '{F2}', 720) + mc('P', 1, 'First paragraph of invented text.', '{F1}', 700)],
    tree: [{ tag: 'Document', kids: [{ tag: 'H1', kids: [{ mcid: 0 }] }, { tag: 'P', kids: [{ mcid: 1 }] }] }],
  });
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'epub-cover-test-'));
  model = await buildBookModel(await readTaggedPdfTree(pdf));
  rendered = await renderPageImage(pdf, 0);
  const coverPath = path.join(workDir, 'cover.png');
  await fs.promises.writeFile(coverPath, rendered.buffer);
  withCover = await write('with-cover.epub', { filePath: coverPath, mediaType: rendered.mediaType });
  withoutCover = await write('without-cover.epub', null);
}, 60000);

async function entries(epub: Buffer) {
  const zip = await JSZip.loadAsync(epub);
  const text = (name: string) => zip.file(name)?.async('string');
  return { zip, opf: (await text('OEBPS/package.opf'))!, nav: (await text('OEBPS/nav.xhtml'))!, cover: await text('OEBPS/text/cover.xhtml') };
}

describe('page 1 rendered as the cover', () => {
  it('is the whole page at the cover size, and the same bytes every time', async () => {
    expect(rendered.mediaType).toBe('image/png');
    expect(Math.max(rendered.width, rendered.height)).toBe(COVER_RENDER_LONG_SIDE);
    // A US Letter page: portrait, in proportion.
    expect(rendered.height).toBeGreaterThan(rendered.width);
    expect(Math.abs(rendered.width / rendered.height - 612 / 792)).toBeLessThan(0.01);
    const meta = await sharp(rendered.buffer).metadata();
    expect([meta.width, meta.height]).toEqual([rendered.width, rendered.height]);
    expect((await renderPageImage(pdf, 0)).sha256).toBe(rendered.sha256);
    expect(rendered.sha256).toBe(sha(rendered.buffer));
  });

  it('throws for a page that does not exist', async () => {
    await expect(renderPageImage(pdf, 5)).rejects.toThrow('page 6 does not exist');
  });
});

describe('the cover in the EPUB', () => {
  it('puts the image in the manifest as cover-image and cover.xhtml first in the spine', async () => {
    const { opf } = await entries(withCover);
    expect(opf).toContain('<item id="cover-image" href="images/cover.png" media-type="image/png" properties="cover-image"/>');
    expect(opf).toContain('<item id="cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>');
    const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((m) => m[1]);
    expect(spine[0]).toBe('cover');
    expect(spine.slice(1)).toEqual([...model.divisions.map((d) => d.id)]);
  });

  it('shows the image alone, with alt "Cover of <title>", and the stored bytes are the given file', async () => {
    const { zip, cover } = await entries(withCover);
    expect(cover).toContain('<body epub:type="cover">');
    expect(cover).toContain('<img src="../images/cover.png" role="doc-cover" alt="Cover of Synthetic Book"/>');
    expect((cover!.match(/<img\b/g) ?? []).length).toBe(1);
    expect((await zip.file('OEBPS/images/cover.png')!.async('nodebuffer')).equals(rendered.buffer)).toBe(true);
  });

  it('lists a cover landmark first', async () => {
    const { nav } = await entries(withCover);
    const landmarks = /<nav epub:type="landmarks"[\s\S]*?<\/nav>/.exec(nav)![0];
    const types = [...landmarks.matchAll(/epub:type="([^"]+)" href="([^"]+)"/g)].map((m) => [m[1], m[2]]);
    expect(types[0]).toEqual(['cover', 'text/cover.xhtml']);
    expect(types.map((t) => t[0])).toContain('bodymatter');
  });

  it('counts the cover as an image with alt text in the metadata', async () => {
    const opf = (await entries(withCover)).opf;
    expect(opf).toContain('<meta property="schema:accessibilityFeature">alternativeText</meta>');
    expect(opf).toContain('<meta property="schema:accessMode">visual</meta>');
    // No figures: without a cover, nothing visual is claimed.
    const bare = (await entries(withoutCover)).opf;
    expect(bare).not.toContain('alternativeText');
    expect(bare).not.toContain('<meta property="schema:accessMode">visual</meta>');
  });

  it('without a cover, writes no cover item, document or landmark', async () => {
    const { zip, opf, nav } = await entries(withoutCover);
    expect(opf).not.toContain('cover');
    expect(nav).not.toContain('epub:type="cover"');
    expect(zip.file('OEBPS/text/cover.xhtml')).toBeNull();
  });
});

describe('the cover at release', () => {
  it("coverImageSha256 is the cover image's sha256, null without one; stamping keeps the cover", async () => {
    expect(await coverImageSha256(withCover)).toBe(rendered.sha256);
    expect(await coverImageSha256(withoutCover)).toBeNull();
    const stamped = await stampAccessibilityClaim(withCover, CLAIM, RELEASE);
    expect(await coverImageSha256(stamped)).toBe(rendered.sha256);
    // The stamp re-derives the features from the files: the cover's image counts there too.
    const before = (await entries(withCover)).opf;
    const after = (await entries(stamped)).opf;
    const features = (opf: string) => [...opf.matchAll(/schema:accessibilityFeature">([^<]+)</g)].map((m) => m[1]);
    expect(features(after)).toEqual(features(before));
  });

  it('passes EPUBCheck, built and stamped (CI)', async () => {
    const jar = process.env.EPUBCHECK_JAR;
    if (!jar) {
      if (process.env.CI) throw new Error('EPUBCHECK_JAR is not set: CI must run EPUBCheck (see pr-checks.yml).');
      console.warn('EPUBCHECK_JAR not set: skipping the EPUBCheck run locally.');
      return;
    }
    for (const [name, bytes] of [['built.epub', withCover], ['stamped.epub', await stampAccessibilityClaim(withCover, CLAIM, RELEASE)]] as const) {
      const file = path.join(workDir, name);
      await fs.promises.writeFile(file, bytes);
      const report = path.join(workDir, `${name}.json`);
      await execFileAsync(process.env.EPUBCHECK_JAVA || 'java', ['-Xmx256m', '-jar', jar, file, '--json', report]).catch(() => undefined);
      const messages = JSON.parse(await fs.promises.readFile(report, 'utf-8')).messages as { severity: string; message: string }[];
      expect(messages.filter((m) => m.severity === 'ERROR' || m.severity === 'FATAL')).toEqual([]);
    }
  }, 120000);
});
