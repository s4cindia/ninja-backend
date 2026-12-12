/**
 * Phase 2, PR F: the accessibility features and summary, derived from what
 * the EPUB contains -- the rules, and the scan of an EPUB's own files.
 * Synthetic markup only.
 */
import { describe, it, expect } from 'vitest';
import {
  accessModesFor,
  accessibilityFeaturesFor,
  generatedAccessibilitySummary,
  scanEpubContent,
  type ContentFacts,
} from '../../../../src/services/epub-from-pdf/epub-accessibility-metadata';

const NONE: ContentFacts = {
  headings: 0, tocEntries: 0, images: 0, imagesWithoutAlt: 0, tables: 0, pageBreakMarkers: 0, pageListEntries: 0,
  indexLinks: 0, noteRefs: 0, longDescriptions: 0,
};
const ALL: ContentFacts = {
  headings: 5, tocEntries: 3, images: 2, imagesWithoutAlt: 0, tables: 1, pageBreakMarkers: 4, pageListEntries: 4,
  indexLinks: 7, noteRefs: 2, longDescriptions: 1,
};

describe('feature rules', () => {
  it('claims each feature only when the content supports it', () => {
    expect(accessibilityFeaturesFor(ALL)).toEqual([
      'structuralNavigation', 'tableOfContents', 'readingOrder', 'alternativeText', 'longDescription',
      'pageBreakMarkers', 'pageNavigation', 'index',
    ]);
    expect(accessibilityFeaturesFor(NONE)).toEqual(['readingOrder']);
  });

  it('drops each feature on its own when its content is missing', () => {
    const without = (over: Partial<ContentFacts>) => accessibilityFeaturesFor({ ...ALL, ...over });
    expect(without({ headings: 0 })).not.toContain('structuralNavigation');
    expect(without({ tocEntries: 0 })).not.toContain('tableOfContents');
    expect(without({ images: 0 })).not.toContain('alternativeText');
    // One image without an alt attribute: no alternativeText claim.
    expect(without({ imagesWithoutAlt: 1 })).not.toContain('alternativeText');
    expect(without({ pageBreakMarkers: 0 })).not.toContain('pageBreakMarkers');
    expect(without({ pageBreakMarkers: 0 })).toContain('pageNavigation');
    expect(without({ pageListEntries: 0 })).not.toContain('pageNavigation');
    expect(without({ indexLinks: 0 })).not.toContain('index');
    expect(without({ longDescriptions: 0 })).not.toContain('longDescription');
  });

  it('access modes follow the images', () => {
    expect(accessModesFor(ALL)).toEqual({ accessModes: ['textual', 'visual'], accessModeSufficient: ['textual', 'textual,visual'] });
    expect(accessModesFor(NONE)).toEqual({ accessModes: ['textual'], accessModeSufficient: ['textual'] });
  });
});

describe('generated summary', () => {
  it('mentions page navigation, the index and notes when present', () => {
    const s = generatedAccessibilitySummary(ALL, { hazardsConfirmed: false });
    expect(s).toContain('Its 2 images have alternative text.');
    expect(s).toContain('One image has a long description.');
    expect(s).toContain('Its 1 table has marked-up header cells.');
    expect(s).toContain('Page-break markers and a page list give the page numbers of the source.');
    expect(s).toContain('Its index links to the pages it lists.');
    expect(s).toContain('Note references link to their notes, and each note links back to the text.');
    expect(s.endsWith('Hazards have not yet been assessed.')).toBe(true);
  });

  it('leaves out what is absent, and the hazards sentence once hazards are confirmed', () => {
    const s = generatedAccessibilitySummary(NONE, { hazardsConfirmed: true });
    expect(s).toBe('This EPUB was converted from a PDF certified as accessible (PDF/UA). It has a table of contents, and its reading order follows the certified PDF.');
    expect(generatedAccessibilitySummary(ALL, { hazardsConfirmed: true })).not.toContain('Hazards');
  });
});

describe('scanEpubContent', () => {
  const nav = `<nav epub:type="toc" id="toc"><ol><li><a href="text/d001.xhtml">One</a></li><li><a href="text/d002.xhtml">Two</a></li></ol></nav>
<nav epub:type="landmarks"><ol><li><a href="text/d001.xhtml">Start</a></li></ol></nav>
<nav epub:type="page-list" hidden="hidden"><h2>Pages</h2><ol><li><a href="text/d001.xhtml#page-1">1</a></li></ol></nav>`;
  const chapter = `<section><h1>One</h1><div epub:type="pagebreak" role="doc-pagebreak" id="page-1" aria-label="1"></div>
<p>Text<a href="#note-1" role="doc-noteref" epub:type="noteref">1</a></p>
<figure><img src="../images/a.png" alt="A synthetic chart"/><details><summary>Description</summary><p>Long text.</p></details></figure>
<figure><img src="../images/b.png" alt=""/></figure>
<table><tr><th>H</th></tr></table></section>`;
  const index = `<section role="doc-index"><h1>Index</h1><section><h2>A</h2><p>Alpha, <a href="d001.xhtml#page-1">1</a></p></section>
<p>Beta, <a href="d001.xhtml#page-1">1</a></p></section>`;

  it('reads every fact from the nav and the content documents', () => {
    expect(scanEpubContent(nav, [chapter, index])).toEqual({
      headings: 3, tocEntries: 2, images: 2, imagesWithoutAlt: 0, tables: 1, pageBreakMarkers: 1, pageListEntries: 1,
      indexLinks: 2, noteRefs: 1, longDescriptions: 1,
    });
  });

  it('finds no page list, index or long description when there are none, and counts an image without alt', () => {
    const facts = scanEpubContent('<nav epub:type="toc"><ol><li><a href="a">A</a></li></ol></nav>', ['<p><a href="x">x</a><img src="a.png"/></p>']);
    expect(facts).toMatchObject({ tocEntries: 1, pageListEntries: 0, indexLinks: 0, longDescriptions: 0, images: 1, imagesWithoutAlt: 1 });
    expect(accessibilityFeaturesFor(facts)).toEqual(['tableOfContents', 'readingOrder']);
  });
});
