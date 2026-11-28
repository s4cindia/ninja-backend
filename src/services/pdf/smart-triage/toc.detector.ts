/**
 * TOC Detector
 *
 * Detects pages that are Table of Contents (TOC) using heuristic scoring,
 * with a Haiku LLM fallback for ambiguous cases.
 *
 * TOC pages tagged as <Table> instead of <TOC>/<TOCI> generate hundreds of
 * false-positive table accessibility issues. This detector identifies them so
 * SmartTriageService can suppress those issues and emit a single TOC-TAGGING
 * issue per page instead.
 */

import { logger } from '../../../lib/logger';
import { claudeService } from '../../ai/claude.service';
import { PdfParseResult, PdfPage } from '../pdf-comprehensive-parser.service';
import { PDFOutlineItem } from '../pdf-parser.service';

// Heuristic thresholds
const HIGH_CONFIDENCE = 0.70;   // auto-accept as TOC (dot-leaders + page-refs is enough)
const LOW_CONFIDENCE  = 0.30;   // below this → not a TOC
// Between LOW and HIGH → ask Haiku (capped to MAX_LLM_CANDIDATES pages per document)
const MAX_LLM_CANDIDATES = 5;   // max pages that trigger LLM fallback per document

// Scoring weights (must sum to ≤1.0)
const W_DOT_LEADERS  = 0.35;
const W_PAGE_REFS    = 0.35;
const W_OUTLINE_MATCH = 0.20;
const W_POSITION     = 0.10;

// Regex patterns
const DOT_LEADER_RE = /[.·•]{3,}|…{2,}|\s{2,}\d+\s*$/;
// PDFs emit page numbers as standalone items ("31"), with whitespace ("  31"), or after dots ("....31")
const TRAILING_NUM_RE = /\d{1,4}\s*$/;

// A real TOC lives in the front matter (before the first real chapter/
// destination) or, more rarely, in a clearly marked back-matter "Contents"
// section -- never scattered through the body. Real incident, 2026-11-28:
// T2 (Math_Weir_PDF.pdf, 377 pages) had 81 pages scattered throughout the
// book misdetected as TOC purely from dot-leader/page-ref content signals --
// a maths/STEM book's dense numbered tables and reference lists trip the
// same two signals a real TOC row does, with position only a soft 10%-
// weighted bonus (W_POSITION) that a page could cross HIGH_CONFIDENCE
// without at all (dot-leaders + page-refs alone = 0.70). Each false page
// then fed fixTocStructure's own apply attempts, which correctly declined
// every one but at real per-attempt struct-tree-walk cost -- see
// buildTocStructIndex's own doc comment (pdf-structure-writer.service.ts)
// for that incident's full event-loop-blocking story. isPlausibleTocLocation
// below is a HARD pre-filter, checked before scoring a page at all (and
// before it can ever reach the LLM-confirmation path) -- W_POSITION's own
// soft bonus is left as-is for pages that pass the gate, since it's now
// redundant for front matter (every front-matter page already passes) and
// harmless for the rarer back-matter case.
// Used only when NEITHER page labels NOR an outline give a real boundary --
// the weakest, last-resort case. A fixed page count/ratio is deliberately
// NOT the primary signal: a long preface legitimately pushes a real TOC
// past any fixed cutoff (frontMatterEndFromPageLabels/firstOutlineDestination
// below adapt to wherever the front matter actually ends).
const FRONT_MATTER_FALLBACK_RATIO = 0.10;
const FRONT_MATTER_FALLBACK_MAX_PAGES = 20;
const BACK_MATTER_WINDOW_RATIO = 0.15; // last 15% of pages, only with an explicit "Contents" title match
const CONTENTS_TITLE_RE = /\btable of contents\b|\bcontents\b/i;
const ROMAN_NUMERAL_LABEL_RE = /^[ivxlcdm]+$/i;

export class TocDetector {
  /**
   * Returns the set of physical page numbers that are TOC pages.
   */
  async detectTocPages(parsed: PdfParseResult): Promise<Set<number>> {
    const outline = parsed.parsedPdf?.structure.outline ?? [];
    const outlineTitles = this.flattenOutlineTitles(outline);
    const firstOutlineDestination = this.firstDestination(outline);
    const totalPages = parsed.pages.length;

    // frontMatterEnd takes the MORE GENEROUS of two real, length-adapting
    // signals (never a fixed page count where both are absent) -- see
    // frontMatterEndFromPageLabels' own doc comment for why page labels
    // alone can under-cover a book with unnumbered or arabic-numbered front
    // matter pages before chapter 1's own outline destination. Only when
    // NEITHER signal exists does this fall back to a small fixed window.
    // firstOutlineDestination reads parsed.parsedPdf.structure.outline
    // read-only -- detection never writes to or restructures the outline
    // itself, here or anywhere else in this file.
    const romanFrontMatterEnd = this.frontMatterEndFromPageLabels(parsed.parsedPdf?.structure.pageLabels);
    const outlineFrontMatterEnd = firstOutlineDestination > 0 ? firstOutlineDestination - 1 : null;
    const frontMatterEnd = romanFrontMatterEnd !== null || outlineFrontMatterEnd !== null
      ? Math.max(romanFrontMatterEnd ?? 0, outlineFrontMatterEnd ?? 0)
      : Math.min(FRONT_MATTER_FALLBACK_MAX_PAGES, Math.ceil(totalPages * FRONT_MATTER_FALLBACK_RATIO));
    const backMatterStart = totalPages - Math.ceil(totalPages * BACK_MATTER_WINDOW_RATIO);

    const tocPages = new Set<number>();
    let llmCandidateCount = 0;

    for (const page of parsed.pages) {
      if (!this.isPlausibleTocLocation(page, frontMatterEnd, backMatterStart)) {
        logger.debug(`[TocDetector] Page ${page.pageNumber} → not TOC (outside front-matter/marked-back-matter window, never scored)`);
        continue;
      }

      // Score every page in the plausible window — we can't rely on page.tables
      // (from the structure analyzer) because the table validator detects
      // TOC-as-Table via PDF structure tags, which may not be reflected in the
      // content-based page.tables array.
      const score = this.scorePage(page, outlineTitles, firstOutlineDestination);

      if (score >= HIGH_CONFIDENCE) {
        logger.debug(`[TocDetector] Page ${page.pageNumber} → TOC (score=${score.toFixed(2)}, heuristic)`);
        tocPages.add(page.pageNumber);
      } else if (score >= LOW_CONFIDENCE) {
        if (llmCandidateCount >= MAX_LLM_CANDIDATES) {
          // Cap reached — fall back to heuristic threshold (0.55) to avoid unbounded LLM calls
          const heuristicAccept = score >= 0.55;
          logger.debug(`[TocDetector] Page ${page.pageNumber} → LLM cap reached, heuristic fallback: ${heuristicAccept} (score=${score.toFixed(2)})`);
          if (heuristicAccept) tocPages.add(page.pageNumber);
        } else {
          llmCandidateCount++;
          const confirmed = await this.confirmWithLLM(page, score);
          if (confirmed) {
            logger.debug(`[TocDetector] Page ${page.pageNumber} → TOC (score=${score.toFixed(2)}, llm-confirmed)`);
            tocPages.add(page.pageNumber);
          } else {
            logger.debug(`[TocDetector] Page ${page.pageNumber} → not TOC (score=${score.toFixed(2)}, llm-rejected)`);
          }
        }
      }
    }

    return tocPages;
  }

  /**
   * Hard pre-filter: true only if `page` sits in the front matter (on or
   * before frontMatterEnd), or in the back-matter window AND its own text
   * contains an explicit "Contents"/"Table of Contents" title -- the
   * "clearly marked" requirement for the rarer back-matter case, since
   * position alone means nothing that close to the back of the book.
   */
  private isPlausibleTocLocation(page: PdfPage, frontMatterEnd: number, backMatterStart: number): boolean {
    if (page.pageNumber <= frontMatterEnd) return true;
    if (page.pageNumber >= backMatterStart) {
      return page.content.some(c => CONTENTS_TITLE_RE.test(c.text));
    }
    return false;
  }

  private scorePage(
    page: PdfPage,
    outlineTitles: Set<string>,
    firstOutlineDest: number
  ): number {
    let score = 0;

    const dotLeaders = this.checkDotLeaders(page);
    const pageRefs   = this.checkPageRefRatio(page);
    const outline    = outlineTitles.size > 0 && this.checkOutlineMatch(page, outlineTitles);
    const position   = firstOutlineDest > 0 && page.pageNumber < firstOutlineDest;

    if (dotLeaders) score += W_DOT_LEADERS;
    if (pageRefs)   score += W_PAGE_REFS;
    if (outline)    score += W_OUTLINE_MATCH;
    if (position)   score += W_POSITION;

    score = Math.min(1.0, score);

    logger.info(
      `[TocDetector] Page ${page.pageNumber} score=${score.toFixed(2)} ` +
      `(dotLeaders=${dotLeaders}, pageRefs=${pageRefs}, outlineMatch=${outline}, position=${position})`
    );

    return score;
  }

  private checkDotLeaders(page: PdfPage): boolean {
    const textItems = page.content.map(c => c.text);
    return textItems.some(t => DOT_LEADER_RE.test(t));
  }

  private checkPageRefRatio(page: PdfPage): boolean {
    const lines = page.content.map(c => c.text.trim()).filter(t => t.length > 0);
    if (lines.length === 0) return false;
    const withTrailingNum = lines.filter(t => TRAILING_NUM_RE.test(t));
    return withTrailingNum.length / lines.length >= 0.35;
  }

  private checkOutlineMatch(page: PdfPage, outlineTitles: Set<string>): boolean {
    const pageTexts = page.content.map(c => c.text.toLowerCase().trim());
    let matches = 0;
    for (const title of outlineTitles) {
      if (pageTexts.some(t => t.includes(title) || title.includes(t.substring(0, 20)))) {
        matches++;
      }
    }
    // Normalize by page text count: a TOC page shows a subset of all bookmarks,
    // so comparing matched bookmarks against total-bookmarks gives a tiny ratio for large books.
    return matches / Math.max(1, pageTexts.length) > 0.3;
  }

  private async confirmWithLLM(page: PdfPage, heuristicScore: number): Promise<boolean> {
    try {
      const text = page.content
        .map(c => c.text)
        .join(' ')
        .substring(0, 800)
        .trim();

      if (!text) return false;

      const result = await claudeService.generateJSON<{
        isToc: boolean;
        confidence: 'HIGH' | 'MEDIUM' | 'LOW';
      }>(
        `Classify this PDF page content. Is it a Table of Contents — a list of chapter or section titles paired with page numbers?

Content: "${text}"

Respond with JSON only: { "isToc": true|false, "confidence": "HIGH"|"MEDIUM"|"LOW" }`,
        { model: 'haiku', maxTokens: 64, temperature: 0 }
      );

      return result.isToc === true && result.confidence !== 'LOW';
    } catch (err) {
      logger.warn(`[TocDetector] LLM fallback failed for page ${page.pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
      // When AI is unavailable, trust the heuristic score: ≥0.55 is strong enough evidence
      const heuristicAccept = heuristicScore >= 0.55;
      logger.debug(`[TocDetector] Page ${page.pageNumber} → LLM unavailable, heuristic fallback: ${heuristicAccept} (score=${heuristicScore.toFixed(2)})`);
      return heuristicAccept;
    }
  }

  private flattenOutlineTitles(outline: PDFOutlineItem[]): Set<string> {
    const titles = new Set<string>();
    const walk = (items: PDFOutlineItem[]) => {
      for (const item of items) {
        if (item.title) titles.add(item.title.toLowerCase().trim());
        if (item.children) walk(item.children);
      }
    };
    walk(outline);
    return titles;
  }

  private firstDestination(outline: PDFOutlineItem[]): number {
    for (const item of outline) {
      if (item.destination !== undefined && item.destination > 0) return item.destination;
    }
    return 0;
  }

  /**
   * Front matter conventionally numbers in roman numerals (i, ii, iii, ...),
   * resetting to arabic "1" where the main body actually starts -- so the
   * last page of the longest LEADING run of roman-numeral page labels is a
   * real, length-adapting front-matter boundary, never a fixed page count.
   * Deliberately NOT the sole signal: a book can have unnumbered or
   * already-arabic front-matter pages (a title page, a dedication) before
   * chapter 1's own outline destination, which this alone would miss --
   * detectTocPages takes the MORE GENEROUS of this and
   * firstOutlineDestination, never just one. Returns null (no signal, not
   * 0) when there's no /PageLabels data, or the very first label isn't
   * roman, so the caller can tell "no roman front matter" apart from
   * "zero-length roman front matter" (which can't actually happen here).
   */
  private frontMatterEndFromPageLabels(pageLabels: string[] | undefined): number | null {
    if (!pageLabels || pageLabels.length === 0) return null;
    let end = 0;
    for (const label of pageLabels) {
      if (ROMAN_NUMERAL_LABEL_RE.test(label.trim())) end++;
      else break;
    }
    return end > 0 ? end : null;
  }
}

export const tocDetector = new TocDetector();
