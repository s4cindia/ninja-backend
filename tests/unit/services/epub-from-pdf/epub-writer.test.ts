/**
 * EPUB writer (EPUB-from-PDF Phase 1, PR 4): synthetic tagged PDF -> Book
 * Model -> figure images -> EPUB, checked structurally and with EPUBCheck.
 *
 * EPUBCheck runs when EPUBCHECK_JAR points at epubcheck.jar (5.x, Java 11+;
 * EPUBCHECK_JAVA can name the java binary). CI sets it (pr-checks.yml) and
 * the test fails there if it's missing, so CI never skips it silently.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import { buildTaggedPdf, figureImage, mc, type SynthImage, type SynthPdf } from './fixtures/build-tagged-pdf';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildBookModel } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import { collectImageRefs, extractFigureImages, type ImageAsset } from '../../../../src/services/epub-from-pdf/figure-images';
import { writeEpub, EpubWriterError, type EpubPublication } from '../../../../src/services/epub-from-pdf/epub-writer';
import type { BookModel, ParaBlock } from '../../../../src/services/epub-from-pdf/book-model';
import { linkIndexLocators } from '../../../../src/services/epub-from-pdf/book-model-index';
import { notesBook } from './fixtures/notes-book';

const execFileAsync = promisify(execFile);

const ISBN = '9780306406157';
const UUID = '0f8e2a6c-4b1d-4c3e-9a7f-5d2b8c1e6a90';
const PUB: EpubPublication = { isbn: ISBN, placeholderUuid: UUID, creators: ['A. Synthetic Author'], publisher: 'Synthetic Press', modified: new Date('2026-11-30T12:00:00.000Z') };

function gradient(width: number, height: number): SynthImage {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < data.length; i += 3) { data[i] = i % 255; data[i + 1] = 128; data[i + 2] = 200; }
  return { image: { width, height, colorSpace: 'DeviceRGB', data } };
}

let tmp: string;
let model: BookModel;
let assets: Record<string, ImageAsset>;
/** The same book with page labels (i, ii, 1) and an XMP document id (Phase 2, PR B). */
let paged: BookModel;
let pagedAssets: Record<string, ImageAsset>;
const DOC_ID = 'xmp.did:synthetic-doc';
/** Footnote, cross-file endnotes, an unmatched note and reference (Phase 2, PR D). */
let notesModel: BookModel;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'epub-writer-'));
  const spec: SynthPdf = {
    lang: 'en-GB',
    title: 'A Synthetic Book',
    xobjects: { Photo: gradient(250, 170) },
    pages: [
      mc('H1', 0, 'A Synthetic Book', '{F2}', 740),
      mc('H2', 0, 'Chapter One', '{F2}', 740) + mc('P', 1, 'Opening text with a', '{F1}', 720) + mc('Link', 2, 'link to chapter two', '{F1}', 710) +
        mc('Span', 3, 'Guten Tag', '{F3}', 700) + mc('Lbl', 4, '1.', '{F1}', 680) + mc('LBody', 5, 'First point', '{F1}', 680) +
        mc('Lbl', 6, '2.', '{F1}', 670) + mc('LBody', 7, 'Second point', '{F1}', 670) +
        mc('TH', 8, 'Year', '{F2}', 640) + mc('TH', 9, 'Value', '{F2}', 640) + mc('TD', 10, '2026', '{F1}', 630) + mc('TD', 11, '42 & more', '{F1}', 630) +
        figureImage('Photo', 12, 72, 380, 250, 170) + mc('Caption', 13, 'Figure 1: A gradient', '{F1}', 360) +
        mc('H3', 14, 'A section', '{F2}', 330) + mc('P', 15, 'Section text.', '{F1}', 320),
      mc('H2', 0, 'Chapter Two', '{F2}', 740) + mc('P', 1, 'Closing text.', '{F1}', 720),
    ],
    tree: [{
      tag: 'Document', kids: [
        { tag: 'H1', page: 0, kids: [{ mcid: 0 }] },
        { tag: 'H2', page: 1, kids: [{ mcid: 0 }] },
        { tag: 'P', page: 1, kids: [{ mcid: 1 }, { tag: 'Link', kids: [{ mcid: 2 }, { link: { destPage: 2 }, page: 1 }] }, { tag: 'Span', lang: 'de-DE', kids: [{ mcid: 3 }] }] },
        { tag: 'L', page: 1, attrs: { O: '/List', ListNumbering: '/Decimal' }, kids: [
          { tag: 'LI', kids: [{ tag: 'Lbl', kids: [{ mcid: 4 }] }, { tag: 'LBody', kids: [{ mcid: 5 }] }] },
          { tag: 'LI', kids: [{ tag: 'Lbl', kids: [{ mcid: 6 }] }, { tag: 'LBody', kids: [{ mcid: 7 }] }] },
        ] },
        { tag: 'Table', page: 1, kids: [
          { tag: 'TR', kids: [{ tag: 'TH', attrs: { O: '/Table', Scope: '/Column' }, kids: [{ mcid: 8 }] }, { tag: 'TH', attrs: { O: '/Table', Scope: '/Column' }, kids: [{ mcid: 9 }] }] },
          { tag: 'TR', kids: [{ tag: 'TD', kids: [{ mcid: 10 }] }, { tag: 'TD', kids: [{ mcid: 11 }] }] },
        ] },
        { tag: 'Figure', page: 1, alt: 'A colour gradient', kids: [{ mcid: 12 }] },
        { tag: 'Caption', page: 1, kids: [{ mcid: 13 }] },
        { tag: 'H3', page: 1, kids: [{ mcid: 14 }] },
        { tag: 'P', page: 1, kids: [{ mcid: 15 }] },
        { tag: 'H2', page: 2, kids: [{ mcid: 0 }] },
        { tag: 'P', page: 2, kids: [{ mcid: 1 }] },
      ],
    }],
  };
  const pdf = await buildTaggedPdf(spec);
  model = await buildBookModel(await readTaggedPdfTree(pdf));
  const images = await extractFigureImages(pdf, collectImageRefs(model), path.join(tmp, 'work'));
  assets = images.assets;
  const pagedPdf = await buildTaggedPdf({ ...spec, pageLabels: [{ start: 0, style: 'r' }, { start: 2, style: 'D' }], xmpIds: { documentId: DOC_ID } });
  paged = await buildBookModel(await readTaggedPdfTree(pagedPdf));
  pagedAssets = (await extractFigureImages(pagedPdf, collectImageRefs(paged), path.join(tmp, 'work-paged'))).assets;
  notesModel = await buildBookModel(await readTaggedPdfTree(await buildTaggedPdf(notesBook())));
}, 60_000);

afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const LONG_DESC_P1 = 'A synthetic long description: the colour runs from dark on the left to light on the right.';
const LONG_DESC_P2 = 'A second paragraph &amp; an ampersand.';

/** The model with the gradient figure given a long description (PR J). */
function withLongDescription(m: BookModel): BookModel {
  const copy: BookModel = structuredClone(m);
  const fig = copy.divisions.flatMap((d) => d.blocks).find((b) => b.kind === 'figure' && b.alt === 'A colour gradient');
  if (!fig || fig.kind !== 'figure') throw new Error('fixture: the gradient figure is missing');
  fig.longDescription = 'A synthetic long description: the colour runs from dark on the left to light on the right.\n\nA second paragraph & an ampersand.';
  return copy;
}

async function open(file: string) {
  const zip = await JSZip.loadAsync(await fs.readFile(file));
  return { zip, text: (name: string) => zip.file(name)!.async('string') };
}

describe('writeEpub', () => {
  it('packages the book: mimetype first and stored, container, OPF, nav, one file per division, css, images', async () => {
    const out = path.join(tmp, 'book.epub');
    const result = await writeEpub(model, assets, PUB, out);

    const raw = await fs.readFile(out);
    expect(raw.subarray(30, 38).toString('latin1')).toBe('mimetype');
    expect(raw.subarray(38, 58).toString('latin1')).toBe('application/epub+zip');
    expect(raw.readUInt16LE(8)).toBe(0); // compression method: stored

    expect(result.files).toEqual([
      'mimetype', 'META-INF/container.xml',
      'OEBPS/text/d001.xhtml', 'OEBPS/text/d002.xhtml', 'OEBPS/text/d003.xhtml',
      'OEBPS/nav.xhtml', 'OEBPS/css/book.css', 'OEBPS/images/img-0001.jpg', 'OEBPS/package.opf',
    ]);
    expect(result).toMatchObject({ identifier: `urn:isbn:${ISBN}`, placeholderIdentifier: false, navEntries: 4, bytes: raw.length });
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('writes package metadata, accessibility metadata, and no conformance claim', async () => {
    const out = path.join(tmp, 'meta.epub');
    const result = await writeEpub(model, assets, PUB, out);
    const opf = await (await open(out)).text('OEBPS/package.opf');

    expect(opf).toContain(`<dc:identifier id="pub-id">urn:isbn:${ISBN}</dc:identifier>`);
    expect(opf).toContain('<dc:title>A Synthetic Book</dc:title>');
    expect(opf).toContain('<dc:language>en-GB</dc:language>');
    expect(opf).toContain('<dc:creator id="creator-1">A. Synthetic Author</dc:creator>');
    expect(opf).toContain('<dc:publisher>Synthetic Press</dc:publisher>');
    expect(opf).toContain('<meta property="dcterms:modified">2026-11-30T12:00:00Z</meta>');
    for (const m of ['accessMode">textual', 'accessMode">visual', 'accessModeSufficient">textual<', 'accessibilityFeature">structuralNavigation',
      'accessibilityFeature">tableOfContents', 'accessibilityFeature">readingOrder', 'accessibilityFeature">alternativeText', 'accessibilityHazard">unknown']) {
      expect(opf).toContain(`<meta property="schema:${m}`);
    }
    expect(opf).toContain('Its 1 image has alternative text.');
    expect(opf).not.toMatch(/conformsTo|certifiedBy/);
    expect(opf).toContain('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
    expect(opf).toContain('<item id="img-img-0001" href="images/img-0001.jpg" media-type="image/jpeg"/>');
    expect(opf).toMatch(/<spine>\s*<itemref idref="d001"\/>\s*<itemref idref="d002"\/>\s*<itemref idref="d003"\/>\s*<\/spine>/);
    expect(result.accessibility.features).toContain('alternativeText');
  });

  it('builds the nav from the certified heading levels, nested', async () => {
    const out = path.join(tmp, 'nav.epub');
    await writeEpub(model, assets, PUB, out);
    const nav = await (await open(out)).text('OEBPS/nav.xhtml');
    const ids = model.divisions.flatMap((d) => d.blocks.filter((b) => b.kind === 'heading').map((b) => `${d.id}:${b.id}`));
    const [title, ch1, sec, ch2] = ids.map((s) => s.split(':'));
    expect(nav).toContain('<nav epub:type="toc" role="doc-toc" id="toc" aria-labelledby="toc-title">');
    expect(nav.replace(/\s+/g, ' ')).toContain(
      `<ol> <li><a href="text/${title[0]}.xhtml#${title[1]}">A Synthetic Book</a> <ol> ` +
      `<li><a href="text/${ch1[0]}.xhtml#${ch1[1]}">Chapter One</a> <ol> <li><a href="text/${sec[0]}.xhtml#${sec[1]}">A section</a></li> </ol> </li> ` +
      `<li><a href="text/${ch2[0]}.xhtml#${ch2[1]}">Chapter Two</a></li> </ol> </li> </ol>`);
  });

  it('writes the chapter XHTML: levels as certified, list, table, figure, language span, resolved page link', async () => {
    const out = path.join(tmp, 'xhtml.epub');
    await writeEpub(model, assets, PUB, out);
    const d002 = await (await open(out)).text('OEBPS/text/d002.xhtml');
    const d003 = await (await open(out)).text('OEBPS/text/d003.xhtml');

    expect(d002).toContain('<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en-GB" xml:lang="en-GB">');
    expect(d002).toContain('<title>Chapter One - A Synthetic Book</title>');
    expect(d002).toMatch(/<section id="d002" role="doc-chapter" epub:type="chapter" aria-labelledby="h-\d+">\n<h2 id="h-\d+">Chapter One<\/h2>/);
    expect(d002).toMatch(/<h3 id="h-\d+">A section<\/h3>/);
    expect(d002).toMatch(/<a href="d003\.xhtml#h-\d+">link to chapter two<\/a>/);
    expect(d002).toContain('<span lang="de-DE" xml:lang="de-DE"><em>Guten Tag</em></span>');
    expect(d002).toContain('<ol><li>First point</li><li>Second point</li></ol>');
    expect(d002).toContain('<th scope="col">Year</th>');
    expect(d002).toContain('<td>42 &amp; more</td>');
    expect(d002).toContain('<figure><img src="../images/img-0001.jpg" alt="A colour gradient" width="250" height="170"/><figcaption>Figure 1: A gradient</figcaption></figure>');
    expect(d003).toContain('<p>Closing text.</p>');
  });

  it('marks section types and front/body matter, and lists landmarks in the nav (Phase 2, PR A)', async () => {
    const out = path.join(tmp, 'landmarks.epub');
    await writeEpub(model, assets, PUB, out);
    const epub = await open(out);
    const [d001, d002, nav] = await Promise.all([epub.text('OEBPS/text/d001.xhtml'), epub.text('OEBPS/text/d002.xhtml'), epub.text('OEBPS/nav.xhtml')]);

    // The book-title division names no type: front matter, no role.
    expect(d001).toContain('<body epub:type="frontmatter">');
    expect(d001).toMatch(/<section id="d001" aria-labelledby=/);
    expect(d002).toContain('<body epub:type="bodymatter">');

    const landmarks = nav.slice(nav.indexOf('<nav epub:type="landmarks"'));
    expect(landmarks).toContain('<nav epub:type="landmarks" id="landmarks" aria-labelledby="landmarks-title" hidden="hidden">');
    expect(landmarks.replace(/\s+/g, ' ')).toContain(
      '<ol> <li><a epub:type="bodymatter" href="text/d002.xhtml">Chapter One</a></li> </ol>');
    expect(landmarks).not.toContain('nav.xhtml'); // the nav is not in the spine (EPUBCheck RSC-011)
  });

  it('lists typed divisions as landmarks once each, and marks English fallback text in a non-English book', async () => {
    const typed: BookModel = structuredClone(model);
    const [d1, d2, d3] = typed.divisions;
    Object.assign(d1, { type: 'preface', matter: 'front' });
    Object.assign(d2, { type: 'chapter', matter: 'body' });
    Object.assign(d3, { type: 'index', matter: 'back', title: null });
    typed.metadata.language = 'sv';
    const out = path.join(tmp, 'landmarks-typed.epub');
    await writeEpub(typed, assets, PUB, out);
    const epub = await open(out);
    const nav = (await epub.text('OEBPS/nav.xhtml')).replace(/\s+/g, ' ');
    expect(nav).toContain(
      '<ol> <li><a epub:type="preface" href="text/d001.xhtml">A Synthetic Book</a></li> ' +
      '<li><a epub:type="bodymatter" href="text/d002.xhtml">Chapter One</a></li> ' +
      '<li><a epub:type="index" href="text/d003.xhtml" lang="en" xml:lang="en">Index</a></li>');
    expect(nav).toContain('<h2 id="landmarks-title" lang="en" xml:lang="en">Landmarks</h2>');
    expect(await epub.text('OEBPS/text/d003.xhtml')).toContain('<section id="d003" role="doc-index" epub:type="index"');
    expect(await epub.text('OEBPS/text/d003.xhtml')).toContain('<body epub:type="backmatter">');
  });

  it('writes a page-break marker per page before the heading it opens, a page-list, and pageBreakSource (Phase 2, PR B)', async () => {
    const out = path.join(tmp, 'paged.epub');
    const result = await writeEpub(paged, pagedAssets, { ...PUB, pageBreakSource: DOC_ID }, out);
    const epub = await open(out);
    const marker = (label: string) => `<div epub:type="pagebreak" role="doc-pagebreak" id="page-${label}" aria-label="${label}"></div>`;

    const files = await Promise.all(['d001', 'd002', 'd003'].map((d) => epub.text(`OEBPS/text/${d}.xhtml`)));
    expect(files[0]).toMatch(new RegExp(`<section [^>]*>\n${marker('i')}\n<h1`));
    expect(files[1]).toMatch(new RegExp(`<section [^>]*>\n${marker('ii')}\n<h2`));
    expect(files[2]).toMatch(new RegExp(`<section [^>]*>\n${marker('1')}\n<h2`));
    expect(files.join('').match(/epub:type="pagebreak"/g)).toHaveLength(3);
    // An internal link to a page lands on its marker.
    expect(files[1]).toContain('<a href="d003.xhtml#page-1">link to chapter two</a>');
    // Never directly inside a list or table, or between list items or rows.
    expect(files.join('')).not.toMatch(/<(ul|ol|table|thead|tbody|tfoot|tr)\b[^>]*>\s*<(div|span) epub:type="pagebreak"|<\/(li|tr)>\s*<(div|span) epub:type="pagebreak"/);

    const nav = (await epub.text('OEBPS/nav.xhtml')).replace(/\s+/g, ' ');
    expect(nav).toContain('<nav epub:type="page-list" id="page-list" aria-labelledby="page-list-title" hidden="hidden"> <h2 id="page-list-title">Pages</h2> ' +
      '<ol> <li><a href="text/d001.xhtml#page-i">i</a></li> <li><a href="text/d002.xhtml#page-ii">ii</a></li> <li><a href="text/d003.xhtml#page-1">1</a></li> </ol> </nav>');

    const opf = await epub.text('OEBPS/package.opf');
    expect(opf).toContain(`<meta property="pageBreakSource">${DOC_ID}</meta>`);
    expect(opf).toContain('<meta property="schema:accessibilityFeature">pageBreakMarkers</meta>');
    expect(opf).toContain('<meta property="schema:accessibilityFeature">pageNavigation</meta>');
    expect(result).toMatchObject({ pageListEntries: 3, pageLinks: { resolved: 1, unresolved: 0 } });
    expect(result.issues.map((i) => i.code)).not.toContain('PAGE_SOURCE_MISSING');
  });

  it('warns when a page-list has no pageBreakSource, and writes no page-list or page features without page labels', async () => {
    const out = path.join(tmp, 'paged-no-source.epub');
    const result = await writeEpub(paged, pagedAssets, PUB, out);
    expect(result.issues.find((i) => i.code === 'PAGE_SOURCE_MISSING')).toMatchObject({ severity: 'warning', count: 1 });
    expect(await (await open(out)).text('OEBPS/package.opf')).not.toContain('pageBreakSource');

    const plainOut = path.join(tmp, 'unpaged.epub');
    const plain = await writeEpub(model, assets, { ...PUB, pageBreakSource: DOC_ID }, plainOut);
    const epub = await open(plainOut);
    expect(await epub.text('OEBPS/nav.xhtml')).not.toContain('page-list');
    const opf = await epub.text('OEBPS/package.opf');
    expect(opf).not.toContain('pageBreakSource');
    expect(opf).not.toContain('pageBreakMarkers');
    expect(plain).toMatchObject({ pageListEntries: 0, pageLinks: { resolved: 1, unresolved: 0 } });
    expect(plain.issues.map((i) => i.code)).not.toContain('PAGE_SOURCE_MISSING');
  });

  it('writes linked index entries in one doc-index section, and claims the index feature only with links (Phase 2, PR C)', async () => {
    const indexed = (link: boolean): BookModel => {
      const m: BookModel = structuredClone(paged);
      Object.assign(m.divisions[2], { type: 'index', matter: 'back' });
      const entry = m.divisions[2].blocks.find((b): b is ParaBlock => b.kind === 'para')!;
      entry.inlines = [{ kind: 'text', text: 'Synthetic term (1999), i, 1' }];
      if (link) linkIndexLocators(m.divisions, m.source.pageLabels);
      return m;
    };
    const out = path.join(tmp, 'indexed.epub');
    await writeEpub(indexed(true), pagedAssets, { ...PUB, pageBreakSource: DOC_ID }, out);
    const epub = await open(out);
    const d003 = await epub.text('OEBPS/text/d003.xhtml');
    expect(d003).toContain('<p>Synthetic term (1999), <a href="d001.xhtml#page-i">i</a>, <a href="#page-1">1</a></p>');
    expect(d003.match(/role="doc-index"/g)).toHaveLength(1);
    expect(d003.match(/epub:type="index"/g)).toHaveLength(1);
    expect(await epub.text('OEBPS/package.opf')).toContain('<meta property="schema:accessibilityFeature">index</meta>');

    const plainOut = path.join(tmp, 'indexed-unlinked.epub');
    await writeEpub(indexed(false), pagedAssets, { ...PUB, pageBreakSource: DOC_ID }, plainOut);
    expect(await (await open(plainOut)).text('OEBPS/package.opf')).not.toContain('accessibilityFeature">index<');
  });

  it('writes noterefs, a footnote and cross-file endnotes with backlinks; unmatched notes and references stay plain (Phase 2, PR D)', async () => {
    const out = path.join(tmp, 'notes.epub');
    await writeEpub(notesModel, {}, PUB, out);
    const epub = await open(out);
    const d001 = await epub.text('OEBPS/text/d001.xhtml');
    const d003 = await epub.text('OEBPS/text/d003.xhtml');
    const backlink = (href: string) => `<p class="backlink"><a role="doc-backlink" href="${href}"><span aria-hidden="true">\u21A9</span><span class="visually-hidden">Back to text</span></a></p>`;

    expect(d001).toContain('<a href="#note-1" id="noteref-1" role="doc-noteref" epub:type="noteref">1</a>');
    expect(d001).toContain('<a href="d003.xhtml#note-3" id="noteref-2" role="doc-noteref" epub:type="noteref">2</a>');
    expect(d001).toContain('<a href="d003.xhtml#note-4" id="noteref-3" role="doc-noteref" epub:type="noteref">3</a>');
    expect(d001).toContain(`<aside class="note" id="note-1" role="doc-footnote" epub:type="footnote">\n<p>1</p>\n<p>The first footnote.</p>\n${backlink('#noteref-1')}\n</aside>`);
    // Unmatched: the note stays role="note" with no footnote semantics, the reference plain text.
    expect(d001).toContain('<aside class="note" role="note">\n<p>7</p>');
    expect(d001.match(/epub:type="footnote"/g)).toHaveLength(1);
    expect(d001.match(/role="doc-noteref"/g)).toHaveLength(3);

    expect(d003).toMatch(/<section role="doc-endnotes" epub:type="endnotes" aria-labelledby="h-\d+">\n<ol class="labelled notes" role="list">\n<li id="note-3" epub:type="endnote">/);
    expect(d003).toContain(`<p>The second note.</p>\n${backlink('d001.xhtml#noteref-2')}\n</li>\n<li id="note-4" epub:type="endnote">`);
    expect(d003).toContain(backlink('d001.xhtml#noteref-3'));
    expect(d003).not.toContain('doc-endnote"'); // the deprecated per-note role
  });

  it('marks the writer\'s backlink text as English in a non-English book', async () => {
    const sv: BookModel = structuredClone(notesModel);
    sv.metadata.language = 'sv';
    const out = path.join(tmp, 'notes-sv.epub');
    await writeEpub(sv, {}, PUB, out);
    expect(await (await open(out)).text('OEBPS/text/d001.xhtml')).toContain('<span class="visually-hidden" lang="en" xml:lang="en">Back to text</span>');
  });

  it('uses the placeholder identifier without an ISBN, and leaves the caller\'s model unchanged', async () => {
    const before = JSON.stringify(model);
    const result = await writeEpub(model, assets, { ...PUB, isbn: null }, path.join(tmp, 'placeholder.epub'));
    expect(result).toMatchObject({ identifier: `urn:uuid:${UUID}`, placeholderIdentifier: true });
    expect(JSON.stringify(model)).toBe(before);
  });

  it('refuses a book with no title, an invalid ISBN, or a figure with no image', async () => {
    const out = path.join(tmp, 'bad.epub');
    await expect(writeEpub({ ...model, metadata: { ...model.metadata, title: null } }, assets, PUB, out)).rejects.toMatchObject({ code: 'TITLE_MISSING' });
    await expect(writeEpub(model, assets, { ...PUB, isbn: '9780306406158' }, out)).rejects.toMatchObject({ code: 'INVALID_IDENTIFIER' });
    await expect(writeEpub(model, {}, PUB, out)).rejects.toBeInstanceOf(EpubWriterError);
  });

  it('writes a long description as <details> the image points to, and claims longDescription (PR J)', async () => {
    const out = path.join(tmp, 'longdesc.epub');
    const result = await writeEpub(withLongDescription(model), assets, PUB, out);
    const epub = await open(out);
    const d002 = await epub.text('OEBPS/text/d002.xhtml');
    expect(d002).toContain(
      '<figure><img src="../images/img-0001.jpg" alt="A colour gradient" aria-details="desc-img-0001" width="250" height="170"/>'
      + `<details id="desc-img-0001"><summary>Description</summary><p>${LONG_DESC_P1}</p><p>${LONG_DESC_P2}</p></details>`
      + '<figcaption>Figure 1: A gradient</figcaption></figure>',
    );
    expect(result.contentFacts.longDescriptions).toBe(1);
    expect(await epub.text('OEBPS/package.opf')).toContain('<meta property="schema:accessibilityFeature">longDescription</meta>');
    // Without one: no details, no claim.
    const plain = await writeEpub(model, assets, PUB, path.join(tmp, 'no-longdesc.epub'));
    expect(plain.contentFacts.longDescriptions).toBe(0);
  });

  it('passes EPUBCheck with no errors', async () => {
    const jar = process.env.EPUBCHECK_JAR;
    if (!jar) {
      if (process.env.CI) throw new Error('EPUBCHECK_JAR is not set: CI must run EPUBCheck (see pr-checks.yml).');
      console.warn('EPUBCHECK_JAR not set: skipping the EPUBCheck run locally.');
      return;
    }
    const outs = [path.join(tmp, 'check-isbn.epub'), path.join(tmp, 'check-placeholder.epub'), path.join(tmp, 'check-typed.epub'), path.join(tmp, 'check-paged.epub'), path.join(tmp, 'check-index.epub'), path.join(tmp, 'check-notes.epub'), path.join(tmp, 'check-longdesc.epub')];
    await writeEpub(model, assets, PUB, outs[0]);
    await writeEpub(model, assets, { ...PUB, isbn: null, creators: [], publisher: null }, outs[1]);
    // Every section role, front/back matter and English fallback landmark text in a non-English book.
    const typed: BookModel = structuredClone(model);
    Object.assign(typed.divisions[0], { type: 'preface', matter: 'front' });
    Object.assign(typed.divisions[2], { type: 'index', matter: 'back', title: null });
    typed.metadata.language = 'sv';
    await writeEpub(typed, assets, PUB, outs[2]);
    // Page-break markers, page-list and pageBreakSource.
    await writeEpub(paged, pagedAssets, { ...PUB, pageBreakSource: DOC_ID }, outs[3]);
    // Index entries linked to page markers in this file and another.
    const withIndex: BookModel = structuredClone(paged);
    Object.assign(withIndex.divisions[2], { type: 'index', matter: 'back' });
    withIndex.divisions[2].blocks.find((b): b is ParaBlock => b.kind === 'para')!.inlines = [{ kind: 'text', text: 'Synthetic term, i, ii, 1' }];
    linkIndexLocators(withIndex.divisions, withIndex.source.pageLabels);
    await writeEpub(withIndex, pagedAssets, { ...PUB, pageBreakSource: DOC_ID }, outs[4]);
    // Noterefs, a footnote, cross-file endnotes and backlinks.
    await writeEpub(notesModel, {}, PUB, outs[5]);
    // A long description: <img aria-details> + <details> (PR J), in a non-English book.
    const described = withLongDescription(model);
    described.metadata.language = 'sv';
    await writeEpub(described, assets, PUB, outs[6]);

    for (const epub of outs) {
      const report = `${epub}.json`;
      // EPUBCheck exits non-zero when it finds errors; the JSON report says which.
      const run = await execFileAsync(process.env.EPUBCHECK_JAVA || 'java', ['-Xmx256m', '-jar', jar, epub, '--json', report])
        .then(() => null, (err: { stderr?: string; message: string }) => err);
      const reportText = await fs.readFile(report, 'utf8').catch(() => {
        throw new Error(`EPUBCheck wrote no report: ${run?.stderr || run?.message || 'unknown error'}`);
      });
      const json = JSON.parse(reportText) as { messages: { severity: string; ID: string; message: string }[] };
      const problems = json.messages.filter((m) => m.severity === 'FATAL' || m.severity === 'ERROR');
      expect(problems.map((m) => `${m.ID} ${m.message}`)).toEqual([]);
      const warnings = json.messages.filter((m) => m.severity === 'WARNING');
      expect(warnings.map((m) => `${m.ID} ${m.message}`)).toEqual([]);
    }
  }, 120_000);
});
