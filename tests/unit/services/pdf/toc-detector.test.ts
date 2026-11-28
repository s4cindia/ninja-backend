/**
 * Tests for TocDetector's position gate -- added after a real incident,
 * 2026-11-28: T2 (Math_Weir_PDF.pdf, 377 pages) had 81 pages scattered
 * throughout the book misdetected as TOC purely from dot-leader/page-ref
 * content signals (a maths/STEM book's dense numbered tables and reference
 * lists trip the same two signals a real TOC row does). Each false page then
 * fed fixTocStructure's own apply attempts, which correctly declined every
 * one but at real per-attempt cost -- see toc.detector.ts's own header
 * comment and buildTocStructIndex's doc comment (pdf-structure-writer.
 * service.ts) for the full blocking story this was part of.
 *
 * All fixture pages use the same dot-leader + trailing-page-number shape
 * (score 0.70, clears HIGH_CONFIDENCE on content alone) so every scenario
 * here is decided by isPlausibleTocLocation's position gate, never the
 * Haiku LLM fallback.
 */
import { describe, it, expect } from 'vitest';
import { tocDetector } from '../../../../src/services/pdf/smart-triage/toc.detector';
import type { PdfParseResult, PdfPage } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

function tocLikeContent(label: string): PdfPage['content'] {
  return [
    { text: `${label} .......... 12`, position: { x: 84, y: 513, width: 300, height: 10.5 } },
    { text: `${label} .......... 13`, position: { x: 84, y: 498, width: 300, height: 10.5 } },
  ];
}

function contentsTitleContent(): PdfPage['content'] {
  return [{ text: 'Table of Contents', position: { x: 84, y: 700, width: 200, height: 14 } }];
}

function page(pageNumber: number, content: PdfPage['content']): PdfPage {
  return {
    pageNumber,
    width: 612,
    height: 792,
    rotation: 0,
    content,
    images: [],
    links: [],
    formFields: [],
    headings: [],
    tables: [],
    lists: [],
  };
}

function buildParsed(pages: PdfPage[], firstOutlineDestination?: number): PdfParseResult {
  const outline = firstOutlineDestination
    ? [{ title: 'Chapter One', destination: firstOutlineDestination }]
    : undefined;
  return {
    metadata: {} as PdfParseResult['metadata'],
    pages,
    isTagged: true,
    parsedPdf: outline ? ({ structure: { outline } } as unknown as PdfParseResult['parsedPdf']) : undefined,
  };
}

describe('TocDetector position gate', () => {
  it('detects a front-matter page (before the first outline destination), even with a gap to another front-matter TOC page', async () => {
    // Mirrors T1 (Karsaklian): two real TOC pages (7, 9) that are NOT
    // literally adjacent -- both must still be detected since both sit in
    // the front matter (destination page 10).
    const parsed = buildParsed(
      [page(7, tocLikeContent('Chapter One')), page(8, []), page(9, tocLikeContent('Chapter Two'))],
      10
    );
    const result = await tocDetector.detectTocPages(parsed);
    expect(result).toEqual(new Set([7, 9]));
  });

  it('rejects a scattered mid-book page with the exact same TOC-like score (the T2 regression)', async () => {
    // firstOutlineDestination=5 -> frontMatterEnd=4; 20 total pages ->
    // backMatterStart=17. Page 10 is neither front nor back matter.
    const pages = Array.from({ length: 20 }, (_, i) => page(i + 1, []));
    pages[9] = page(10, tocLikeContent('Some Table'));
    const parsed = buildParsed(pages, 5);
    const result = await tocDetector.detectTocPages(parsed);
    expect(result.has(10)).toBe(false);
  });

  it('detects a clearly marked back-matter Contents page', async () => {
    const pages = Array.from({ length: 20 }, (_, i) => page(i + 1, []));
    pages[17] = page(18, [...contentsTitleContent(), ...tocLikeContent('Appendix A')]);
    const parsed = buildParsed(pages, 5);
    const result = await tocDetector.detectTocPages(parsed);
    expect(result.has(18)).toBe(true);
  });

  it('rejects a back-matter-window page with TOC-like score but no explicit Contents title', async () => {
    const pages = Array.from({ length: 20 }, (_, i) => page(i + 1, []));
    pages[18] = page(19, tocLikeContent('Index Entry'));
    const parsed = buildParsed(pages, 5);
    const result = await tocDetector.detectTocPages(parsed);
    expect(result.has(19)).toBe(false);
  });

  it('falls back to a small leading-pages window when there is no outline at all', async () => {
    // 100 pages, no outline -> frontMatterEnd = min(20, ceil(100*0.1)) = 10.
    const pages = Array.from({ length: 100 }, (_, i) => page(i + 1, []));
    pages[4] = page(5, tocLikeContent('Chapter One')); // inside fallback window
    pages[49] = page(50, tocLikeContent('Some Table')); // scattered, same score
    const parsed = buildParsed(pages);
    const result = await tocDetector.detectTocPages(parsed);
    expect(result.has(5)).toBe(true);
    expect(result.has(50)).toBe(false);
  });
});
