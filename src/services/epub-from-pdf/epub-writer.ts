/**
 * EPUB writer (EPUB-from-certified-PDF, Phase 1, PR 4): Book Model + figure
 * images -> an EPUB 3 file.
 *
 * Package layout:
 *   mimetype                    stored first, uncompressed
 *   META-INF/container.xml
 *   OEBPS/package.opf           metadata, manifest, spine
 *   OEBPS/nav.xhtml             the table of contents, built from the headings
 *   OEBPS/text/d001.xhtml ...   one file per Book Model division
 *   OEBPS/css/book.css
 *   OEBPS/images/...            the figure files (PR 3), each stored once
 *
 * Heading levels are written as certified, not renumbered per file: the
 * nav nests by those levels, and a reader moving between files keeps the
 * book's real hierarchy.
 *
 * Metadata: dc:identifier is the EPUB ISBN (urn:isbn:) when set, otherwise
 * the build's placeholder urn:uuid (delivery is blocked until an ISBN is
 * set, upstream). dc:title, dc:language, creators and publisher as given;
 * dcterms:modified. schema.org accessibility metadata is derived from what
 * the book holds and claims nothing it can't show (epub-accessibility-
 * metadata.ts); the hazard is "unknown" here, and the release stamp writes
 * the confirmed hazards, creators, publisher and summary. Never written here: dcterms:conformsTo
 * and a11y:certifiedBy (added at release, after the checks).
 *
 * Section semantics (Phase 2, PR A): each division's type becomes a DPUB-ARIA
 * role and epub:type on its <section>, its matter (front/body/back) an
 * epub:type on <body>, and the nav gets a landmarks list (bodymatter and
 * the first preface, introduction, bibliography, glossary, appendix and
 * index). No "toc" landmark: the nav document is not in the spine, and
 * EPUBCheck refuses a link to a non-spine document (RSC-011).
 *
 * Pages (Phase 2, PR B): each page-break marker the converter placed gets an
 * id from its printed label (page-xii, page-12) and aria-label; the nav gets
 * a hidden page-list in page order, and the package a pageBreakSource
 * naming the paginated source (given by the caller: the print ISBN, or for
 * now the PDF's XMP document id). Internal links to a page land on its
 * marker.
 *
 * Index (Phase 2, PR C): the converter links index locators to their pages
 * (book-model-index.ts); they resolve to the page markers like any page
 * link, and the "index" accessibility feature is claimed only when the
 * index has at least one such link.
 *
 * Notes (Phase 2, PR D): references the converter matched to a note
 * (book-model-notes.ts) get ids and link to the note, and the note back
 * to its first reference, across files where needed.
 *
 * Cover (Phase 2, PR G): given a cover image (the publisher's upload or page
 * 1 rendered), it is stored as images/cover.<ext> with properties
 * "cover-image", and text/cover.xhtml -- the image alone, alt "Cover of
 * <title>" -- goes first in the spine, with a "cover" landmark.
 */

import { accessModesFor, accessibilityFeaturesFor, generatedAccessibilitySummary, type ContentFacts } from './epub-accessibility-metadata';
import JSZip from 'jszip';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import path from 'path';
import type { Block, BookDivision, BookModel, ConversionIssue, DivisionType, Inline, IssueSeverity } from './book-model';
import { DIVISION_SEMANTICS } from './book-model-semantics';
import { indexHasLinks } from './book-model-index';
import type { ImageAsset } from './figure-images';
import { inlineText } from './book-model-inlines';
import { blocksToXhtml, EpubWriterError, langAttrs, xmlAttr, xmlText, type XhtmlContext } from './epub-xhtml';
import { isValidIsbn13 } from './epub-settings';
import { yieldToEventLoop } from '../../utils/event-loop-lag';

export { EpubWriterError } from './epub-xhtml';

const MAX_SAMPLES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EpubPublication {
  /** The EPUB edition's own ISBN-13 (digits), or null: the placeholder identifier is used. */
  isbn: string | null;
  /** UUID for the placeholder identifier; keep it stable across rebuilds of the same job. */
  placeholderUuid: string;
  /** Overrides the model's title (the certified PDF's). */
  title?: string | null;
  creators?: string[];
  publisher?: string | null;
  /** dcterms:modified; defaults to now. */
  modified?: Date;
  /** What the page-list's page numbers come from (pageBreakSource): urn:isbn: of the print edition, or another identifier. */
  pageBreakSource?: string | null;
  /** The cover image (PR G); none: the EPUB has no cover. */
  cover?: EpubCover | null;
}

export interface EpubCover {
  /** The image file on disk, written into the EPUB as is. */
  filePath: string;
  mediaType: 'image/jpeg' | 'image/png';
}

/** Where the cover goes inside OEBPS/. */
export const COVER_DOCUMENT_HREF = 'text/cover.xhtml';
export const coverImageHref = (mediaType: EpubCover['mediaType']) => `images/cover.${mediaType === 'image/jpeg' ? 'jpg' : 'png'}`;

export interface EpubAccessibilityMetadata {
  accessModes: string[];
  accessModeSufficient: string[];
  features: string[];
  hazards: string[];
  summary: string;
}

export interface EpubWriteResult {
  filePath: string;
  bytes: number;
  sha256: string;
  /** dc:identifier as written. */
  identifier: string;
  /** True when the identifier is the placeholder (no EPUB ISBN yet). */
  placeholderIdentifier: boolean;
  accessibility: EpubAccessibilityMetadata;
  /** What the metadata was derived from; the build records it so the summary can be regenerated later. */
  contentFacts: ContentFacts;
  /** Entries in the nav's table of contents. */
  navEntries: number;
  /** Entries in the nav's page-list (0: none written). */
  pageListEntries: number;
  /** Internal links to a page: written as links, or kept as plain text (no content on or after the page). */
  pageLinks: { resolved: number; unresolved: number };
  /** Paths inside the zip, in order. */
  files: string[];
  issues: ConversionIssue[];
}

const NAV_TITLES: Record<string, string> = {
  en: 'Contents', de: 'Inhalt', fr: 'Table des matières', es: 'Índice', it: 'Indice', nl: 'Inhoud', pt: 'Índice',
};

const CSS = `body { margin: 0 5%; line-height: 1.5; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; break-after: avoid; page-break-after: avoid; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; }
figcaption { font-size: 0.9em; margin-top: 0.25em; }
table { border-collapse: collapse; margin: 1em 0; }
caption { text-align: left; font-weight: bold; margin-bottom: 0.25em; }
th, td { border: 1px solid #666; padding: 0.25em 0.5em; vertical-align: top; text-align: left; }
aside { margin: 1em 0; padding: 0.5em 1em; border: 1px solid #999; }
aside.note { border: none; border-top: 1px solid #999; padding: 0.5em 0 0; font-size: 0.9em; }
ol.labelled, ul.labelled { list-style: none; padding-left: 0; }
.lbl { margin-right: 0.25em; }
div.cover { margin: 0; text-align: center; }
div.cover img { max-height: 100vh; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
`;

const CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

const fileOf = (divisionId: string) => `${divisionId}.xhtml`;

function xhtmlDocument(lang: string, title: string, body: string, cssHref: string, bodyType?: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"${langAttrs(lang)}>
<head>
<meta charset="UTF-8"/>
<title>${xmlText(title)}</title>
<link rel="stylesheet" type="text/css" href="${cssHref}"/>
</head>
<body${bodyType ? ` epub:type="${bodyType}"` : ''}>
${body}
</body>
</html>
`;
}

// ─── Navigation ──────────────────────────────────────────────────────────

interface TocEntry { level: number; text: string; href: string; children: TocEntry[] }

function buildToc(model: BookModel, bookTitle: string): TocEntry[] {
  const root: TocEntry[] = [];
  const stack: TocEntry[] = [];
  for (const d of model.divisions) {
    for (const b of d.blocks) {
      if (b.kind !== 'heading' || !b.id) continue;
      const entry: TocEntry = { level: b.level, text: inlineText(b.inlines), href: `text/${fileOf(d.id)}#${b.id}`, children: [] };
      while (stack.length > 0 && stack[stack.length - 1].level >= entry.level) stack.pop();
      (stack.length > 0 ? stack[stack.length - 1].children : root).push(entry);
      stack.push(entry);
    }
  }
  if (root.length === 0 && model.divisions.length > 0) {
    root.push({ level: 1, text: bookTitle, href: `text/${fileOf(model.divisions[0].id)}`, children: [] });
  }
  return root;
}

const countEntries = (entries: TocEntry[]): number => entries.reduce((n, e) => n + 1 + countEntries(e.children), 0);

function tocToXhtml(entries: TocEntry[], indent: string): string {
  const items = entries.map((e) => {
    const link = `<a href="${xmlAttr(e.href)}">${xmlText(e.text)}</a>`;
    return e.children.length > 0
      ? `${indent}  <li>${link}\n${tocToXhtml(e.children, `${indent}    `)}\n${indent}  </li>`
      : `${indent}  <li>${link}</li>`;
  });
  return `${indent}<ol>\n${items.join('\n')}\n${indent}</ol>`;
}

interface Landmark { epubType: string; href: string; text: string; english: boolean }

/** Landmark types listed after toc and bodymatter, each for its first division only. */
const LANDMARK_TYPES: DivisionType[] = ['preface', 'introduction', 'bibliography', 'glossary', 'appendix', 'index'];
const LANDMARK_FALLBACK_TEXT: Record<string, string> = {
  bodymatter: 'Start of content', preface: 'Preface', introduction: 'Introduction', bibliography: 'Bibliography',
  glossary: 'Glossary', appendix: 'Appendix', index: 'Index',
};

/** cover (when there is one), bodymatter and the typed divisions, in reading order. */
function buildLandmarks(model: BookModel, hasCover: boolean): Landmark[] {
  const marks: Landmark[] = hasCover ? [{ epubType: 'cover', href: COVER_DOCUMENT_HREF, text: 'Cover', english: true }] : [];
  const seen = new Set<string>();
  const add = (epubType: string, d: BookDivision) => {
    if (seen.has(epubType)) return;
    seen.add(epubType);
    const text = d.title?.trim();
    marks.push({ epubType, href: `text/${fileOf(d.id)}`, text: text || LANDMARK_FALLBACK_TEXT[epubType], english: !text });
  };
  for (const d of model.divisions) {
    if (d.matter === 'body') add('bodymatter', d);
    if (d.type && LANDMARK_TYPES.includes(d.type)) add(DIVISION_SEMANTICS[d.type].epubType, d);
  }
  return marks;
}

interface PageMarker { pageIndex: number; label: string; id: string; file: string }

function pageListNav(markers: PageMarker[], bookIsEnglish: boolean): string {
  if (markers.length === 0) return '';
  const en = bookIsEnglish ? '' : ' lang="en" xml:lang="en"';
  const items = markers.map((m) => `  <li><a href="text/${xmlAttr(m.file)}#${xmlAttr(m.id)}">${xmlText(m.label)}</a></li>`);
  return `
<nav epub:type="page-list" id="page-list" aria-labelledby="page-list-title" hidden="hidden">
<h2 id="page-list-title"${en}>Pages</h2>
<ol>
${items.join('\n')}
</ol>
</nav>`;
}

function navDocument(lang: string, toc: TocEntry[], model: BookModel, markers: PageMarker[], hasCover: boolean): string {
  const primary = lang.split('-')[0].toLowerCase();
  const known = NAV_TITLES[primary];
  // Text in another language than the book's says so.
  const en = ' lang="en" xml:lang="en"';
  const bookIsEnglish = primary === 'en';
  const titleLang = known ? '' : en;
  const title = known ?? NAV_TITLES.en;
  const landmarks = buildLandmarks(model, hasCover).map((m) =>
    `  <li><a epub:type="${m.epubType}" href="${xmlAttr(m.href)}"${m.english && !bookIsEnglish ? en : ''}>${xmlText(m.text)}</a></li>`);
  const landmarksNav = landmarks.length === 0 ? '' : `
<nav epub:type="landmarks" id="landmarks" aria-labelledby="landmarks-title" hidden="hidden">
<h2 id="landmarks-title"${bookIsEnglish ? '' : en}>Landmarks</h2>
<ol>
${landmarks.join('\n')}
</ol>
</nav>`;
  const body = `<nav epub:type="toc" role="doc-toc" id="toc" aria-labelledby="toc-title">
<h1 id="toc-title"${titleLang}>${xmlText(title)}</h1>
${tocToXhtml(toc, '')}
</nav>${landmarksNav}${pageListNav(markers, bookIsEnglish)}`;
  return xhtmlDocument(lang, title, body, 'css/book.css');
}

// ─── Accessibility metadata ──────────────────────────────────────────────

/** The content facts the accessibility metadata rules need, from the model (epub-accessibility-metadata.ts). */
function factsOf(model: BookModel, tocEntries: number, pageBreakMarkers: number, pageListEntries: number, hasCover: boolean): ContentFacts {
  const facts: ContentFacts = {
    // The cover is an image with alt text too.
    headings: 0, tocEntries, images: hasCover ? 1 : 0, imagesWithoutAlt: 0, tables: 0, pageBreakMarkers, pageListEntries,
    indexLinks: indexHasLinks(model.divisions) ? 1 : 0, noteRefs: 0, longDescriptions: 0,
  };
  const matched = model.report.stats.notes?.matched;
  facts.noteRefs = matched ? matched.ref + matched.link + matched.label : 0;
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.kind === 'figure') { facts.images++; if (b.longDescription) facts.longDescriptions++; }
      else if (b.kind === 'heading') facts.headings++;
      else if (b.kind === 'table') { facts.tables++; for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks); }
      else if (b.kind === 'list') { for (const i of b.items) visit(i.blocks); }
      else if (b.kind === 'aside' || b.kind === 'blockquote') visit(b.blocks);
    }
  };
  for (const d of model.divisions) visit(d.blocks);
  return facts;
}

/** Build-time metadata: hazards are not confirmed yet ("unknown"); the release stamp writes the confirmed ones. */
function accessibilityOf(facts: ContentFacts): EpubAccessibilityMetadata {
  return {
    ...accessModesFor(facts),
    features: accessibilityFeaturesFor(facts),
    hazards: ['unknown'],
    summary: generatedAccessibilitySummary(facts, { hazardsConfirmed: false }),
  };
}

// ─── Package document ────────────────────────────────────────────────────

interface ManifestItem { id: string; href: string; mediaType: string; properties?: string }

function packageDocument(args: {
  identifier: string; title: string; lang: string; creators: string[]; publisher: string | null; modified: Date;
  pageBreakSource: string | null; a11y: EpubAccessibilityMetadata; manifest: ManifestItem[]; spine: string[];
}): string {
  const meta: string[] = [
    `<dc:identifier id="pub-id">${xmlText(args.identifier)}</dc:identifier>`,
    `<dc:title>${xmlText(args.title)}</dc:title>`,
    `<dc:language>${xmlText(args.lang)}</dc:language>`,
    ...args.creators.map((c, i) => `<dc:creator id="creator-${i + 1}">${xmlText(c)}</dc:creator>`),
    ...(args.publisher ? [`<dc:publisher>${xmlText(args.publisher)}</dc:publisher>`] : []),
    `<meta property="dcterms:modified">${args.modified.toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>`,
    ...(args.pageBreakSource ? [`<meta property="pageBreakSource">${xmlText(args.pageBreakSource)}</meta>`] : []),
    ...args.a11y.accessModes.map((m) => `<meta property="schema:accessMode">${m}</meta>`),
    ...args.a11y.accessModeSufficient.map((m) => `<meta property="schema:accessModeSufficient">${m}</meta>`),
    ...args.a11y.features.map((f) => `<meta property="schema:accessibilityFeature">${f}</meta>`),
    ...args.a11y.hazards.map((h) => `<meta property="schema:accessibilityHazard">${h}</meta>`),
    `<meta property="schema:accessibilitySummary">${xmlText(args.a11y.summary)}</meta>`,
  ];
  const manifest = args.manifest.map((m) =>
    `<item id="${xmlAttr(m.id)}" href="${xmlAttr(m.href)}" media-type="${m.mediaType}"${m.properties ? ` properties="${m.properties}"` : ''}/>`);
  const spine = args.spine.map((id) => `<itemref idref="${xmlAttr(id)}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="${xmlAttr(args.lang)}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
${meta.map((m) => `  ${m}`).join('\n')}
</metadata>
<manifest>
${manifest.map((m) => `  ${m}`).join('\n')}
</manifest>
<spine>
${spine.map((s) => `  ${s}`).join('\n')}
</spine>
</package>
`;
}

// ─── Internal page links ─────────────────────────────────────────────────

/** Every page an internal link points at, and how many such links there are. */
function linkedPages(model: BookModel): { pages: Set<number>; links: number } {
  const pages = new Set<number>();
  let links = 0;
  const inl = (inlines: Inline[]) => {
    for (const i of inlines) {
      if (i.kind === 'link' && i.target.kind === 'page') { pages.add(i.target.pageIndex); links++; }
      if ('children' in i) inl(i.children);
    }
  };
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if ('inlines' in b) inl(b.inlines);
      if (b.kind === 'table') {
        if (b.caption) inl(b.caption);
        for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks);
      } else if (b.kind === 'figure' && b.caption) inl(b.caption);
      else if (b.kind === 'list') for (const i of b.items) visit(i.blocks);
      else if (b.kind === 'aside' || b.kind === 'blockquote') visit(b.blocks);
    }
  };
  for (const d of model.divisions) visit(d.blocks);
  return { pages, links };
}

/**
 * Gives each linked page an anchor: the first main-flow block that starts on
 * that page, else the first after it. Assigns ids where the block has none.
 */
function anchorPages(model: BookModel, pages: Set<number>, newId: (p: string) => string, markers: Map<number, PageMarker>): Map<number, string> {
  const anchors = new Map<number, string>();
  for (const page of pages) {
    const m = markers.get(page);
    if (m) anchors.set(page, `${m.file}#${m.id}`);
  }
  if (anchors.size === pages.size) return anchors;
  const flat: { block: Block; file: string }[] = [];
  for (const d of model.divisions) for (const b of d.blocks) flat.push({ block: b, file: fileOf(d.id) });
  for (const page of pages) {
    if (anchors.has(page)) continue;
    const hit = flat.find((f) => f.block.pageIndex === page) ?? flat.find((f) => f.block.pageIndex !== null && f.block.pageIndex > page);
    if (!hit) continue;
    if (!hit.block.id) hit.block.id = newId(`page-${page + 1}`);
    anchors.set(page, `${hit.file}#${hit.block.id}`);
  }
  return anchors;
}

// ─── Page-break markers ──────────────────────────────────────────────────

/**
 * Every page-break marker in the book, by page: its id (from the printed
 * label, unique in the book) and file. Labels come from the PDF's page
 * labels; a page without one is numbered from 1.
 */
function pageMarkers(model: BookModel, newId: (p: string) => string): Map<number, PageMarker> {
  const markers = new Map<number, PageMarker>();
  const labels = model.source.pageLabels ?? [];
  let file = '';
  const add = (pageIndex: number) => {
    if (markers.has(pageIndex)) return;
    const label = labels[pageIndex]?.trim() || String(pageIndex + 1);
    const slug = label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || String(pageIndex + 1);
    markers.set(pageIndex, { pageIndex, label, id: newId(`page-${slug}`), file });
  };
  const inl = (inlines: Inline[]) => {
    for (const i of inlines) {
      if (i.kind === 'pagebreak') add(i.pageIndex);
      else if ('children' in i) inl(i.children);
    }
  };
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.kind === 'pagebreak') add(b.pageIndex);
      else if (b.kind === 'heading' || b.kind === 'para') inl(b.inlines);
      else if (b.kind === 'table') { if (b.caption) inl(b.caption); for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks); }
      else if (b.kind === 'figure' && b.caption) inl(b.caption);
      else if (b.kind === 'list') for (const it of b.items) visit(it.blocks);
      else if (b.kind === 'aside' || b.kind === 'blockquote') visit(b.blocks);
    }
  };
  for (const d of model.divisions) {
    file = fileOf(d.id);
    visit(d.blocks);
  }
  return markers;
}

// ─── Notes ───────────────────────────────────────────────────────────────

interface Anchor { id: string; file: string }

/** Ids for linked notes (their own, else note-N) and for the references to them (noteref-N), with their files. */
function noteAnchors(model: BookModel, newId: (p: string) => string): { notes: Map<number, Anchor & { backlinkRef: number | null }>; refs: Map<number, Anchor> } {
  const notes = new Map<number, Anchor & { backlinkRef: number | null }>();
  const refs = new Map<number, Anchor>();
  let file = '';
  const inl = (inlines: Inline[]) => {
    for (const i of inlines) {
      if (i.kind === 'noteref' && i.note !== null && !refs.has(i.ref)) refs.set(i.ref, { id: newId(`noteref-${i.ref}`), file });
      if ('children' in i) inl(i.children);
    }
  };
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.kind === 'heading' || b.kind === 'para') inl(b.inlines);
      else if (b.kind === 'table') { if (b.caption) inl(b.caption); for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks); }
      else if (b.kind === 'figure' && b.caption) inl(b.caption);
      else if (b.kind === 'list') for (const it of b.items) visit(it.blocks);
      else if (b.kind === 'blockquote') visit(b.blocks);
      else if (b.kind === 'aside') {
        if (b.placement && b.note !== undefined) {
          if (!b.id) b.id = newId(`note-${b.note}`);
          notes.set(b.note, { id: b.id, file, backlinkRef: b.backlinkRef ?? null });
        }
        visit(b.blocks);
      }
    }
  };
  for (const d of model.divisions) {
    file = fileOf(d.id);
    visit(d.blocks);
  }
  return { notes, refs };
}

// ─── Public API ──────────────────────────────────────────────────────────

/** Writes the EPUB to `outPath` (a new file) and returns what was written. */
export async function writeEpub(
  modelIn: BookModel,
  assets: Record<string, ImageAsset>,
  publication: EpubPublication,
  outPath: string,
): Promise<EpubWriteResult> {
  // Anchors get ids assigned below; never change the caller's model.
  const model: BookModel = structuredClone(modelIn);
  if (model.divisions.length === 0) throw new EpubWriterError('NO_CONTENT', 'The book has no content to write.');

  const title = (publication.title ?? model.metadata.title)?.trim();
  if (!title) {
    throw new EpubWriterError('TITLE_MISSING', 'The book has no title: the certified PDF has none and none was supplied. Set the PDF\'s title (Acrobat: File > Properties > Description), re-certify it and build again.');
  }
  let identifier: string;
  let placeholderIdentifier = false;
  if (publication.isbn) {
    if (!isValidIsbn13(publication.isbn)) throw new EpubWriterError('INVALID_IDENTIFIER', `"${publication.isbn}" is not a valid ISBN-13.`);
    identifier = `urn:isbn:${publication.isbn}`;
  } else {
    if (!UUID.test(publication.placeholderUuid)) throw new EpubWriterError('INVALID_IDENTIFIER', `"${publication.placeholderUuid}" is not a UUID.`);
    identifier = `urn:uuid:${publication.placeholderUuid.toLowerCase()}`;
    placeholderIdentifier = true;
  }
  const lang = model.metadata.language;

  const issues = new Map<string, { severity: IssueSeverity; message: string; count: number; samples: string[] }>();
  const report = (code: string, severity: IssueSeverity, message: string, sample?: string) => {
    const i = issues.get(code) ?? { severity, message, count: 0, samples: [] };
    i.count++;
    if (sample && i.samples.length < MAX_SAMPLES && !i.samples.includes(sample)) i.samples.push(sample);
    issues.set(code, i);
  };

  // Ids already in the book, so generated ones never collide.
  const used = new Set<string>();
  const collectIds = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.id) used.add(b.id);
      if (b.kind === 'list') for (const i of b.items) collectIds(i.blocks);
      else if (b.kind === 'table') for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) { if (c.id) used.add(c.id); collectIds(c.blocks); }
      else if (b.kind === 'aside' || b.kind === 'blockquote') collectIds(b.blocks);
    }
  };
  for (const d of model.divisions) collectIds(d.blocks);
  const newId = (prefix: string) => {
    let id = prefix;
    for (let n = 2; used.has(id); n++) id = `${prefix}-${n}`;
    used.add(id);
    return id;
  };

  const markers = pageMarkers(model, newId);
  const noteIds = noteAnchors(model, newId);
  const linked = linkedPages(model);
  const anchors = anchorPages(model, linked.pages, newId, markers);
  const pageBreakSource = publication.pageBreakSource?.trim() || null;
  if (markers.size > 0 && !pageBreakSource) {
    report('PAGE_SOURCE_MISSING', 'warning', 'The book has a page list but nothing names the edition its page numbers come from (pageBreakSource).');
  }

  const zip = new JSZip();
  const files: string[] = [];
  const add = (name: string, content: string | NodeJS.ReadableStream, options?: JSZip.JSZipFileOptions) => {
    zip.file(name, content, options);
    files.push(name);
  };
  add('mimetype', 'application/epub+zip', { compression: 'STORE' });
  add('META-INF/container.xml', CONTAINER);

  const manifest: ManifestItem[] = [
    { id: 'nav', href: 'nav.xhtml', mediaType: 'application/xhtml+xml', properties: 'nav' },
    { id: 'css', href: 'css/book.css', mediaType: 'text/css' },
  ];
  const spine: string[] = [];

  const cover = publication.cover ?? null;
  if (cover) {
    const englishAttrs = lang.split('-')[0].toLowerCase() === 'en' ? '' : ' lang="en" xml:lang="en"';
    const imageHref = coverImageHref(cover.mediaType);
    const body = `<div class="cover"><img src="../${imageHref}" role="doc-cover" alt="${xmlAttr(`Cover of ${title}`)}"${englishAttrs}/></div>`;
    add(`OEBPS/${COVER_DOCUMENT_HREF}`, xhtmlDocument(lang, title, body, '../css/book.css', 'cover'));
    add(`OEBPS/${imageHref}`, createReadStream(cover.filePath));
    manifest.push({ id: 'cover', href: COVER_DOCUMENT_HREF, mediaType: 'application/xhtml+xml' });
    manifest.push({ id: 'cover-image', href: imageHref, mediaType: cover.mediaType, properties: 'cover-image' });
    spine.push('cover');
  }

  for (const d of model.divisions) {
    const here = (a: Anchor) => (a.file === fileOf(d.id) ? `#${a.id}` : `${a.file}#${a.id}`);
    const ctx: XhtmlContext = {
      englishAttrs: lang.split('-')[0].toLowerCase() === 'en' ? '' : ' lang="en" xml:lang="en"',
      noteRef: (ref, note) => {
        const target = noteIds.notes.get(note);
        const own = noteIds.refs.get(ref);
        return target && own ? { href: here(target), id: own.id } : null;
      },
      noteBacklink: (note) => {
        const ref = noteIds.notes.get(note)?.backlinkRef;
        const anchor = ref != null ? noteIds.refs.get(ref) : undefined;
        return anchor ? here(anchor) : null;
      },
      assets,
      newId,
      report,
      pageBreak: (page, block) => {
        const m = markers.get(page);
        if (!m) return '';
        const tag = block ? 'div' : 'span';
        return `<${tag} epub:type="pagebreak" role="doc-pagebreak" id="${xmlAttr(m.id)}" aria-label="${xmlAttr(m.label)}"></${tag}>`;
      },
      resolvePage: (page) => {
        const target = anchors.get(page);
        if (!target) return null;
        // Same file: a fragment; another file: relative to text/.
        return target.startsWith(`${fileOf(d.id)}#`) ? target.slice(fileOf(d.id).length) : target;
      },
    };
    const first = d.blocks[0];
    const labelledBy = first && first.kind === 'heading' && first.id ? ` aria-labelledby="${xmlAttr(first.id)}"` : '';
    const sem = d.type ? DIVISION_SEMANTICS[d.type] : null;
    const semantics = sem ? ` role="${sem.role}" epub:type="${sem.epubType}"` : '';
    const body = `<section id="${d.id}"${semantics}${labelledBy}>\n${blocksToXhtml(d.blocks, ctx)}\n</section>`;
    const docTitle = d.title ? `${d.title} - ${title}` : title;
    const bodyType = d.matter ? `${d.matter}matter` : undefined;
    add(`OEBPS/text/${fileOf(d.id)}`, xhtmlDocument(lang, docTitle, body, '../css/book.css', bodyType));
    manifest.push({ id: d.id, href: `text/${fileOf(d.id)}`, mediaType: 'application/xhtml+xml' });
    spine.push(d.id);
    await yieldToEventLoop();
  }

  const toc = buildToc(model, title);
  const pageList = [...markers.values()].sort((a, b) => a.pageIndex - b.pageIndex);
  add('OEBPS/nav.xhtml', navDocument(lang, toc, model, pageList, !!cover));
  add('OEBPS/css/book.css', CSS);

  // Each image file once, however many figures use it.
  const seen = new Set<string>();
  for (const asset of Object.values(assets)) {
    if (seen.has(asset.href)) continue;
    seen.add(asset.href);
    add(`OEBPS/${asset.href}`, createReadStream(asset.filePath));
    manifest.push({ id: `img-${path.basename(asset.href).replace(/\.[^.]+$/, '')}`, href: asset.href, mediaType: asset.mediaType });
  }

  const contentFacts = factsOf(model, countEntries(toc), markers.size, pageList.length, !!cover);
  const a11y = accessibilityOf(contentFacts);
  add('OEBPS/package.opf', packageDocument({
    identifier, title, lang, creators: publication.creators ?? [], publisher: publication.publisher ?? null,
    modified: publication.modified ?? new Date(), pageBreakSource: markers.size > 0 ? pageBreakSource : null, a11y, manifest, spine,
  }));

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    zip.generateNodeStream({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } })
      .on('error', reject)
      .pipe(createWriteStream(outPath))
      .on('finish', () => resolve())
      .on('error', reject);
  });

  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(outPath).on('data', (c) => hash.update(c)).on('end', () => resolve()).on('error', reject);
  });
  const { size } = await fs.stat(outPath);

  const order: IssueSeverity[] = ['error', 'warning', 'info'];
  const unresolvedLinks = issues.get('LINK_TARGET_UNRESOLVED')?.count ?? 0;
  return {
    filePath: outPath,
    bytes: size,
    sha256: hash.digest('hex'),
    identifier,
    placeholderIdentifier,
    accessibility: a11y,
    contentFacts,
    navEntries: countEntries(toc),
    pageListEntries: pageList.length,
    pageLinks: { resolved: linked.links - unresolvedLinks, unresolved: unresolvedLinks },
    files,
    issues: [...issues.entries()].map(([code, i]) => ({ code, ...i })).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)),
  };
}
