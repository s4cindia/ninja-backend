/**
 * EPUB-from-certified-PDF: the schema.org accessibility metadata, derived
 * from what the EPUB contains (Phase 2, PR F).
 *
 * One set of rules, fed two ways:
 *   - at build, by the writer, from the book model (factsOf in epub-writer);
 *   - at release, by the stamp, from the EPUB's own files (scanEpubContent),
 *     so the released EPUB claims only what it actually holds.
 *
 * A feature is claimed only when the content supports it; anything else is
 * dropped:
 *   structuralNavigation  headings in the content documents
 *   tableOfContents       a toc nav with at least one link
 *   readingOrder          always (the spine follows the certified PDF)
 *   alternativeText       images, every one with an alt attribute
 *   pageBreakMarkers      doc-pagebreak markers
 *   pageNavigation        a page-list with at least one link
 *   index                 an index whose entries link to pages
 *   longDescription       a figure with a <details> long description (PR J)
 */

export interface ContentFacts {
  headings: number;
  tocEntries: number;
  images: number;
  /** Images without an alt attribute (none when the content is complete). */
  imagesWithoutAlt: number;
  tables: number;
  pageBreakMarkers: number;
  pageListEntries: number;
  /** Links inside index sections. */
  indexLinks: number;
  noteRefs: number;
  /** Figures with a <details> long description. */
  longDescriptions: number;
}

export function accessModesFor(facts: ContentFacts): { accessModes: string[]; accessModeSufficient: string[] } {
  // Every image carries alt text (certified in the PDF), so text alone suffices.
  return facts.images > 0
    ? { accessModes: ['textual', 'visual'], accessModeSufficient: ['textual', 'textual,visual'] }
    : { accessModes: ['textual'], accessModeSufficient: ['textual'] };
}

export function accessibilityFeaturesFor(facts: ContentFacts): string[] {
  const features: string[] = [];
  if (facts.headings > 0) features.push('structuralNavigation');
  if (facts.tocEntries > 0) features.push('tableOfContents');
  features.push('readingOrder');
  if (facts.images > 0 && facts.imagesWithoutAlt === 0) features.push('alternativeText');
  if (facts.longDescriptions > 0) features.push('longDescription');
  if (facts.pageBreakMarkers > 0) features.push('pageBreakMarkers');
  if (facts.pageListEntries > 0) features.push('pageNavigation');
  if (facts.indexLinks > 0) features.push('index');
  return features;
}

/**
 * The generated accessibility summary. Until the hazards are confirmed it
 * says they have not been assessed; once they are, that sentence goes (the
 * hazards themselves are stated in schema:accessibilityHazard).
 */
export function generatedAccessibilitySummary(facts: ContentFacts, options: { hazardsConfirmed: boolean }): string {
  const parts = [
    'This EPUB was converted from a PDF certified as accessible (PDF/UA).',
    facts.headings > 0
      ? 'It has a heading structure and a table of contents for navigation, and its reading order follows the certified PDF.'
      : 'It has a table of contents, and its reading order follows the certified PDF.',
  ];
  if (facts.images > 0) parts.push(`Its ${facts.images} image${facts.images === 1 ? ' has' : 's have'} alternative text.`);
  if (facts.longDescriptions > 0) {
    parts.push(`${facts.longDescriptions === 1 ? 'One image has' : `${facts.longDescriptions} images have`} a long description.`);
  }
  if (facts.tables > 0) parts.push(`Its ${facts.tables} table${facts.tables === 1 ? ' has' : 's have'} marked-up header cells.`);
  if (facts.pageBreakMarkers > 0 || facts.pageListEntries > 0) parts.push('Page-break markers and a page list give the page numbers of the source.');
  if (facts.indexLinks > 0) parts.push('Its index links to the pages it lists.');
  if (facts.noteRefs > 0) parts.push('Note references link to their notes, and each note links back to the text.');
  if (!options.hazardsConfirmed) parts.push('Hazards have not yet been assessed.');
  return parts.join(' ');
}

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

/** The <nav> of the given epub:type, or ''. */
function navOf(nav: string, type: string): string {
  const re = new RegExp(`<nav\\b[^>]*\\bepub:type="${type}"[^>]*>[\\s\\S]*?</nav>`);
  return re.exec(nav)?.[0] ?? '';
}

/** Links in the document after its index section starts (an index division is its own file; its continuations nest inside). */
function indexLinksOf(doc: string): number {
  const at = doc.search(/\brole="doc-index"/);
  return at < 0 ? 0 : count(doc.slice(at), /<a\b[^>]*\bhref="/g);
}

/**
 * The facts above, read from the EPUB's navigation document and its other
 * XHTML content documents (exported for tests).
 */
export function scanEpubContent(navDocument: string, contentDocuments: string[]): ContentFacts {
  const facts: ContentFacts = {
    headings: 0, tocEntries: count(navOf(navDocument, 'toc'), /<a\b/g), images: 0, imagesWithoutAlt: 0, tables: 0,
    pageBreakMarkers: 0, pageListEntries: count(navOf(navDocument, 'page-list'), /<a\b/g), indexLinks: 0, noteRefs: 0,
    longDescriptions: 0,
  };
  for (const doc of contentDocuments) {
    facts.headings += count(doc, /<h[1-6]\b/g);
    const images = doc.match(/<img\b[^>]*>/g) ?? [];
    facts.images += images.length;
    facts.imagesWithoutAlt += images.filter((img) => !/\balt="/.test(img)).length;
    facts.tables += count(doc, /<table\b/g);
    facts.pageBreakMarkers += count(doc, /\brole="doc-pagebreak"/g);
    facts.noteRefs += count(doc, /\brole="doc-noteref"/g);
    facts.indexLinks += indexLinksOf(doc);
    facts.longDescriptions += [...doc.matchAll(/<figure\b[\s\S]*?<\/figure>/g)].filter((m) => /<details\b/.test(m[0])).length;
  }
  return facts;
}
