/**
 * PDF Link Completeness Validator
 *
 * Detects URL-shaped PLAIN TEXT with no underlying Link annotation at all --
 * distinct from PdfLinkValidator, which only judges the TEXT QUALITY of
 * links that already exist. A tagged PDF can be internally consistent
 * (every EXISTING Link annotation correctly wrapped in a Link structure
 * element) while still containing citation/reference URLs that were never
 * made into real hyperlinks in the first place -- invisible to
 * PdfLinkValidator (which only iterates parsed.pages[].links, i.e. existing
 * annotations) and to the rest of this codebase, since nothing else scans
 * prose TEXT CONTENT for URL patterns.
 *
 * Real incident: X3.pdf has ZERO annotations of any kind
 * anywhere in the document (confirmed via direct pikepdf inspection --
 * page.get('/Annots') is empty on every page) despite ~200 reference-list
 * citation URLs rendered as plain, unstyled prose text (near-black,
 * non-underlined, same italic body style as the rest of each citation) --
 * PAC's "Link in text does not have a 'Link' element" / "Completeness of
 * 'Link' elements" finding.
 *
 * Mapping: these text-only codes (LINK-MISSING-ANNOTATION, CROSS-REFERENCE-
 * MISSING-LINK, CITATION-MISSING-LINK, INDEX-ENTRY-MISSING-PAGE-LINK) carry
 * NO Matterhorn checkpoint and NO WCAG criterion, at severity minor with
 * advisory: true (left out of the score). Matterhorn 28-011 ("A link
 * annotation is not nested within a Link tag") fails on an EXISTING
 * annotation; text that never became an annotation has nothing to fail,
 * and no Matterhorn checkpoint or WCAG success criterion requires printed
 * addresses, cross-references or citations to be links. Tagging them 28-011
 * also hid real 28-011 findings: pdf-audit.service.ts skips a veraPDF/
 * pdfa11y condition already reported by a Ninja issue. The real 28-011
 * check (an existing annotation not nested in a Link element) lives in
 * pdf-link-tagging.validator.ts.
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import { AuditIssue } from '../../audit/base-audit.service';
import { PdfParseResult, PdfLink } from '../pdf-comprehensive-parser.service';
import { pdfModifierService } from '../pdf-modifier.service';
import { logger } from '../../../lib/logger';
import { buildPageText, type PageText, type PdfjsContentItem } from '../links/page-lines';
import { findUriCandidates, type UriCandidate } from '../links/uri-candidates';

// Printed web addresses are found by links/uri-candidates.ts (column-aware
// lines, wrapped-address joins, per-candidate confidence); see that file.

// Prose-style internal cross-references -- "see Chapter 3", "see p. 45",
// "see Fig. 2" -- confirmed real via a live S4 Carlisle manual QC report
// ("Cross-reference links not retained") plus direct inspection of the
// exact file they reviewed: it has zero named destinations anywhere
// (/Names/Dests entirely absent), so this class of reference was never a
// real link even before this platform touched the document. Deliberately
// requires a specific numbered target (Chapter/Section/Figure/Table/page
// + a number) -- an unqualified "see above"/"see below" has no specific
// destination to link to, and guessing one would be worse than not
// flagging it at all. This validator only DETECTS and captures keyword+number
// (crossReferenceData, below) -- resolving WHICH chapter/page this means,
// and deciding whether that resolution is unambiguous enough to trust, is
// ai-analysis.service.ts's dispatch gate / pdf-structure-writer.service
// .ts's fixCrossReferenceLink's job, not this validator's. "figure"/"fig"/
// "table" keywords are captured the same way but have no resolution path
// wired up yet (matching "Figure 2" to a specific numbered Figure struct
// element wasn't investigated) -- they stay manual-review-only today.
//
// Prefix alternation widened beyond "see" (S4 QC, T1,
// 2026-11-20): the SAME document's own page 51 reads a sentence ending
// "...in Figure 5.1. ...", referencing
// the exact Figure 5.1 shown on the very next page -- a real,
// undetected cross-reference, just phrased without "see". "in"/"shown
// in"/"illustrated in" are the other common prose constructions for
// exactly this reference shape. Known, accepted trade-off from widening
// to bare "in": a phrase like "Chapter 11 bankruptcy" (the legal term,
// not a book chapter) would also match and get flagged -- no worse than
// this validator's own pre-existing "see Chapter 11" false-positive risk
// for the identical reason, and still far better than missing this
// entire, very common phrasing. "shown in"/"illustrated in" must be
// listed before the bare "in" alternative has no bearing on matching
// (the engine tries each starting position in the string independently,
// and `\b` + the longer alternatives' own extra literal text mean "in"
// alone can only ever match where "shown "/"illustrated " isn't also
// present) -- order here is for readability, not correctness.
const CROSS_REFERENCE_RE = /\b(?:see|shown in|illustrated in|in)\s+(chapter|section|figure|fig|table|page|pg|p)\.?\s+(\d+(?:\.\d+)*)\b/gi;

// In-text citations -- "(Author, Year)", "(Author and Author2, Year)",
// "(Author Year)" (no comma), optionally with a disambiguating suffix
// letter ("2025b") and/or a trailing page locator ("(Author 1999, 13)") --
// confirmed real via direct inspection of
// T1.pdf's own body text: 20 real, single-
// text-item citations found across pages 46-149, EVERY one matching
// EXACTLY ONE entry in this document's own reference list (pages 181-184,
// each a raw /REF-tagged struct element -- see pdf-structure-writer.
// service.ts's resolveCitationDestination for the matching logic this
// feeds). Deliberately requires the match to end exactly at the closing
// paren (CROSS_REFERENCE_RE's own sibling convention) so a compound,
// multi-citation parenthetical ("(Smith 2020; Jones 2021)", not seen in
// this document but a real APA/Chicago shape elsewhere) is correctly left
// unmatched rather than silently grabbing only its first half.
const CITATION_RE = /\(([A-Z][A-Za-zÀ-ÿ'-]+(?:\s+(?:and|&)\s+[A-Z][A-Za-zÀ-ÿ'-]+)?),?\s+(\d{4})([a-z]?)(?:,\s*(?:pp?\.?\s*)?\d+(?:[-–]\d+)?)?\)/g;

// Raw InDesign-exported custom tags this platform already knows (via
// pdf-rolemap-integrity.validator.ts's own classifyDegenerateRoleMapEntry /
// INDEX_PATTERN) mean "index entry" regardless of what /RoleMap currently
// resolves them to -- same real document shape pdf-structure-writer.
// service.ts's fixIndexStructure already builds real /Index/L/LI/LBody
// structure around (ROLEMAP-INDEX-FLATTENED). This validator's own concern
// is a DIFFERENT, additional defect that survives even after that fix: the
// page-number references an index entry's own text carries (e.g.
// "Advertising, 1, 2, 5, ...") are never real Link annotations pointing at
// those pages, on either side of that structural fix.
const INDEX_RAW_TAGS = new Set(['IDX1', 'IDX1F', 'IDX2', 'IDX3']);

// A trailing (or whole-line) comma-separated list of page numbers/ranges --
// the shape every real index entry's own page-reference tail takes on
// T1.pdf (e.g. "Advertising, 1, 2, 5, 9, 11,
// 15, 19, 32," wrapping onto a continuation line "41, 64, 90, 111", or a
// single-number tail like "strategy, 56"). Deliberately loose (this feeds
// ONE aggregated, detect-only issue -- see INDEX-ENTRY-MISSING-PAGE-LINK's
// own doc comment below for why no per-number auto-fix is attempted), not
// a precise per-number locator.
const INDEX_PAGEREF_TAIL_RE = /(?:,\s*\d{1,4}(?:[-–]\d{1,4})?)+,?\s*$|^\s*\d{1,4}(?:[-–]\d{1,4})?(?:\s*,\s*\d{1,4}(?:[-–]\d{1,4})?)*\s*,?\s*$/;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CrossRefSpan {
  text: string;
  keyword: string;
  number: string;
  box: Box;
}

interface CitationSpan {
  text: string;
  authorText: string;
  year: string;
  box: Box;
}

interface IndexPageRefExample {
  page: number;
  text: string;
}

class PdfLinkCompletenessValidator {
  name = 'PdfLinkCompletenessValidator';
  private issueCounter = 0;

  async validate(parsed: PdfParseResult): Promise<AuditIssue[]> {
    logger.info('[PdfLinkCompletenessValidator] Starting link completeness validation...');
    this.issueCounter = 0;
    const issues: AuditIssue[] = [];
    const pdfjsDoc = parsed.parsedPdf?.pdfjsDoc;
    if (!pdfjsDoc) {
      logger.warn('[PdfLinkCompletenessValidator] No pdfjsDoc available -- skipping');
      return issues;
    }

    // Document-wide pre-scan, gating the per-page index-pagerefs check
    // below to only the pages that genuinely carry raw IDX1(F)/IDX2/IDX3
    // content -- see findIndexPageNumbers' own doc comment for why this
    // structural gate matters (a bare per-page numeric-list regex, with no
    // such gate, would false-positive on any other comma-separated number
    // list anywhere in a 190-page document).
    const indexPageNumbers = parsed.parsedPdf?.pdfLibDoc
      ? this.findIndexPageNumbers(parsed.parsedPdf.pdfLibDoc)
      : new Set<number>();
    let indexEntriesWithPageRefs = 0;
    const indexExamples: IndexPageRefExample[] = [];

    // One page of lookahead: an address on the last line of a page is
    // complete when the next page starts a new reference entry. Each page's
    // text is still read once; the next page's is kept for its own turn.
    type PageTextItems = Awaited<ReturnType<typeof this.getTextItems>> & { pageText: PageText };
    const readPage = async (pageNumber: number): Promise<PageTextItems> => {
      const t = await this.getTextItems(pdfjsDoc, pageNumber);
      return { ...t, pageText: buildPageText(t.contentItems, t.viewport.width) };
    };
    let lookahead: { pageNumber: number; read: Promise<PageTextItems> } | null = null;

    for (const [pageIndex, page] of parsed.pages.entries()) {
      try {
        const current = lookahead?.pageNumber === page.pageNumber ? lookahead.read : readPage(page.pageNumber);
        lookahead = null;
        const { items, viewport, pageText } = await current;

        const following = parsed.pages[pageIndex + 1];
        let nextPageFirstLine = null;
        if (following && following.pageNumber === page.pageNumber + 1) {
          const read = readPage(following.pageNumber);
          read.catch(() => { /* reported on that page's own turn */ });
          lookahead = { pageNumber: following.pageNumber, read };
          // Only when the address sits on this page's last line.
          const lastLine = pageText.lines[pageText.lines.length - 1];
          if (lastLine && /(?:https?:\/\/|www\.)/i.test(lastLine.text)) {
            nextPageFirstLine = await read.then((r) => r.pageText.lines[0] ?? null, () => null);
          }
        }

        const candidates = findUriCandidates(pageText, nextPageFirstLine);
        for (const c of candidates) {
          const boxes = c.fragments.map((f) => this.rectToBox(f.rect, viewport.height));
          const covering = page.links.find((l) => boxes.some((b) => this.boxesOverlap(b, l.position)));
          if (!covering) {
            issues.push(this.createUriIssue(page.pageNumber, c, boxes, page.width, page.height));
            continue;
          }
          const differs = this.uriDiffersFromText(c, covering);
          if (differs) issues.push(differs(page.pageNumber, page.width, page.height, ++this.issueCounter));
        }

        const crossRefSpans = this.findMissingCrossReferenceSpans(items, viewport, page.links);
        for (const span of crossRefSpans) {
          issues.push(this.createCrossReferenceIssue(page.pageNumber, span, page.width, page.height));
        }

        const citationSpans = this.findMissingCitationSpans(items, viewport, page.links);
        for (const span of citationSpans) {
          issues.push(this.createCitationIssue(page.pageNumber, span, page.width, page.height));
        }

        if (indexPageNumbers.has(page.pageNumber)) {
          const found = this.findIndexPageRefLines(items, viewport, page.links);
          indexEntriesWithPageRefs += found.length;
          for (const text of found) {
            if (indexExamples.length < 5) indexExamples.push({ page: page.pageNumber, text });
          }
        }

        if (parsed.parsedPdf?.pdfLibDoc) {
          for (const { annot, annotIndex, objNum, gen } of pdfModifierService.findLinksMissingContents(parsed.parsedPdf.pdfLibDoc, page.pageNumber)) {
            const issue = this.createLinkMissingContentsIssue(annot, annotIndex, page.pageNumber, page.width, page.height, objNum, gen);
            if (issue) issues.push(issue);
          }
        }
      } catch (error) {
        logger.warn(
          `[PdfLinkCompletenessValidator] Failed on page ${page.pageNumber}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    if (indexEntriesWithPageRefs > 0) {
      issues.push(this.createIndexPageRefIssue(indexEntriesWithPageRefs, indexPageNumbers.size, indexExamples));
    }

    logger.info(`[PdfLinkCompletenessValidator] Found ${issues.length} missing-link issue(s)`);
    return issues;
  }

  private async getTextItems(
    pdfjsDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number
  ): Promise<{ items: Array<{ str: string; transform: number[]; width?: number }>; contentItems: PdfjsContentItem[]; viewport: pdfjsLib.PageViewport }> {
    const page = await pdfjsDoc.getPage(pageNumber);
    try {
      const viewport = page.getViewport({ scale: 1 });
      // Marked content kept so the URL matcher can drop Artifact text and
      // read each item's MCID; the other checks below use the text items only.
      const content = await page.getTextContent({ includeMarkedContent: true });
      const items: Array<{ str: string; transform: number[]; width?: number }> = [];
      for (const rawItem of content.items) {
        if (!('str' in rawItem)) continue;
        items.push(rawItem as { str: string; transform: number[]; width?: number });
      }
      return { items, contentItems: content.items as PdfjsContentItem[], viewport };
    } finally {
      // See text-extractor.service.ts's own fix comment -- same uncleaned-
      // pdfjs-page-cache OOM contributor, every page.
      page.cleanup();
    }
  }

  /** PDF user-space rect to the top-left-origin box PdfLink.position uses. */
  private rectToBox(rect: [number, number, number, number], viewportHeight: number): Box {
    return { x: rect[0], y: viewportHeight - rect[3], width: rect[2] - rect[0], height: rect[3] - rect[1] };
  }

  private boxesOverlap(a: Box, b: Box): boolean {
    const xo = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const yo = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return xo > 0 && yo > 0;
  }

  /**
   * LINK-URI-DIFFERS-FROM-TEXT (advisory, decision D4): an existing link sits
   * over a printed address the matcher reads as complete ('auto'), and its
   * URI is a different address. Reported only; the URI is never changed
   * (the publisher's link may be the right one -- a typo in print is as
   * likely as one in the link). Scheme, a leading www., host case, a
   * trailing slash and trailing sentence punctuation are ignored when
   * comparing; path and query case count (they can name different
   * resources), except for a DOI, whose names are case-insensitive.
   */
  private uriDiffersFromText(c: UriCandidate, link: PdfLink): ((page: number, w: number, h: number, n: number) => AuditIssue) | null {
    if (c.confidence !== 'auto' || !link.url) return null;
    const norm = (u: string): string => {
      let x = u;
      try { x = decodeURI(u); } catch { /* keep as is */ }
      x = x.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/[.,;:]+$/, '').replace(/\/$/, '');
      const cut = x.search(/[/?#]/);
      const host = (cut === -1 ? x : x.slice(0, cut)).toLowerCase();
      const rest = cut === -1 ? '' : x.slice(cut);
      return host + (/^(dx\.)?doi\.org$/.test(host) ? rest.toLowerCase() : rest);
    };
    if (norm(link.url) === norm(c.url)) return null;
    const linkUrl = link.url;
    return (pageNumber, pageWidth, pageHeight, n) => ({
      id: `link-completeness-${n}`,
      source: 'link-completeness-validator',
      severity: 'minor',
      advisory: true,
      code: 'LINK-URI-DIFFERS-FROM-TEXT',
      message: `This link's target differs from the printed web address ("${c.url.slice(0, 80)}")`,
      location: `Page ${pageNumber}`,
      category: 'links',
      suggestion: 'Check which address is right. If the printed address is right, change the link target to it in Acrobat Pro or your authoring tool; if the link is right, correct the printed text at source.',
      context: `Printed: "${c.url.slice(0, 120)}"; link target: "${linkUrl.slice(0, 120)}"`,
      pageNumber,
      boundingBox: { ...link.position, pageWidth, pageHeight },
    });
  }

  /** Unscaled PDF-point box, top-left origin (y grows downward) -- matches
   *  AuditIssue.boundingBox's documented convention and the same convention
   *  structure-analyzer.service.ts's own analyzeLinks uses for
   *  PdfLink.position (viewport.height - rect[3], the TOP edge, not the
   *  bottom). CodeRabbit finding on PR #637, confirmed real: transform[5] is
   *  the glyph's BASELINE, which sits near the BOTTOM of a normal line of
   *  text (most of a glyph's ink is ABOVE its baseline, extending up by the
   *  font's ascent). The first version returned a box with its top AT the
   *  baseline extending fontSize further DOWN -- mostly covering the blank
   *  space under the line, not the text itself, both for the reported
   *  boundingBox and for hasNearbyLinkAnnotation's overlap check against
   *  PdfLink.position (which already used the correct top-edge convention,
   *  so the two would have silently failed to line up). Subtracting fontSize
   *  moves the box's top to approximately the ascent line instead. */
  private itemBox(item: { transform: number[]; width?: number }, viewport: pdfjsLib.PageViewport): Box {
    const fontSize = Math.abs(item.transform[0]) || 12;
    const baselineY = viewport.height - item.transform[5];
    return {
      x: item.transform[4],
      y: baselineY - fontSize,
      width: item.width ?? 40,
      height: fontSize,
    };
  }

  /** True when a REAL Link annotation already sits at/near this span --
   *  this document already has a functional link here, nothing to fix. */
  private hasNearbyLinkAnnotation(box: Box, existingLinks: PdfLink[]): boolean {
    return existingLinks.some(link => {
      const xOverlap =
        Math.min(box.x + box.width, link.position.x + link.position.width) - Math.max(box.x, link.position.x);
      const yOverlap =
        Math.min(box.y + box.height, link.position.y + link.position.height) - Math.max(box.y, link.position.y);
      return xOverlap > 0 && yOverlap > 0;
    });
  }

  /** Same per-item scanning shape as findMissingLinkSpans, but for prose
   *  cross-references rather than URLs -- see CROSS_REFERENCE_RE's own doc
   *  comment for why this is detect-only and requires a specific numbered
   *  target. */
  private findMissingCrossReferenceSpans(
    items: Array<{ str: string; transform: number[]; width?: number }>,
    viewport: pdfjsLib.PageViewport,
    existingLinks: PdfLink[]
  ): CrossRefSpan[] {
    const spans: CrossRefSpan[] = [];
    for (const item of items) {
      for (const match of item.str.matchAll(CROSS_REFERENCE_RE)) {
        const text = match[0];
        const keyword = match[1].toLowerCase();
        const number = match[2];
        const box = this.itemBox(item, viewport);
        if (this.hasNearbyLinkAnnotation(box, existingLinks)) continue;
        spans.push({ text, keyword, number, box });
      }
    }
    return spans;
  }

  /** Same per-item scanning shape as findMissingLinkSpans/
   *  findMissingCrossReferenceSpans, but for in-text citations -- see
   *  CITATION_RE's own doc comment for the real document evidence behind
   *  this. */
  private findMissingCitationSpans(
    items: Array<{ str: string; transform: number[]; width?: number }>,
    viewport: pdfjsLib.PageViewport,
    existingLinks: PdfLink[]
  ): CitationSpan[] {
    const spans: CitationSpan[] = [];
    for (const item of items) {
      for (const match of item.str.matchAll(CITATION_RE)) {
        const text = match[0];
        const authorText = match[1];
        const year = match[2] + (match[3] ?? '');
        const box = this.itemBox(item, viewport);
        if (this.hasNearbyLinkAnnotation(box, existingLinks)) continue;
        spans.push({ text, authorText, year, box });
      }
    }
    return spans;
  }

  /**
   * Document-wide struct-tree pre-scan: every PDF page a raw /IDX1, /IDX1F,
   * /IDX2, or /IDX3-tagged element's own /Pg resolves to -- see
   * INDEX_RAW_TAGS' own doc comment for why raw tags (not the /RoleMap-
   * resolved generic /P) are the right thing to match on. Read-only, and
   * deliberately tolerant of a malformed/cyclic tree (depth-capped, same
   * convention as pdf-rolemap-integrity.validator.ts's own countTagUsage)
   * since this only gates WHICH pages the per-page numeric-list scan below
   * runs on -- a missed page just means fewer examples found, never a
   * crash or a wrong fix (this whole feature is detect-only).
   */
  private findIndexPageNumbers(doc: PDFDocument): Set<number> {
    const pages = new Set<number>();
    const structRootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
    const structRoot = structRootRaw instanceof PDFRef ? doc.context.lookup(structRootRaw) : structRootRaw;
    if (!(structRoot instanceof PDFDict)) return pages;

    const pageIndexByRefNumber = new Map<number, number>();
    doc.getPages().forEach((p, idx) => pageIndexByRefNumber.set(p.ref.objectNumber, idx + 1));

    const visited = new Set<string>();
    const walk = (node: unknown, depth: number): void => {
      if (depth > 200) return;
      if (node instanceof PDFRef) {
        const key = node.toString();
        if (visited.has(key)) return;
        visited.add(key);
        walk(doc.context.lookup(node), depth + 1);
        return;
      }
      if (node instanceof PDFArray) {
        for (let i = 0; i < node.size(); i++) walk(node.get(i), depth + 1);
        return;
      }
      if (node instanceof PDFDict) {
        const sRaw = node.get(PDFName.of('S'));
        const rawTag = sRaw?.toString().replace(/^\//, '');
        if (rawTag && INDEX_RAW_TAGS.has(rawTag)) {
          const pgRaw = node.get(PDFName.of('Pg'));
          if (pgRaw instanceof PDFRef) {
            const pageNumber = pageIndexByRefNumber.get(pgRaw.objectNumber);
            if (pageNumber !== undefined) pages.add(pageNumber);
          }
        }
        const kids = node.get(PDFName.of('K'));
        if (kids) walk(kids, depth + 1);
      }
    };
    walk(structRoot, 0);
    return pages;
  }

  /**
   * Per-item scan (same granularity as the other three checks above),
   * restricted by the caller to pages findIndexPageNumbers already
   * confirmed carry real index content -- returns the raw matching line
   * texts (for the aggregated issue's own examples), not individual
   * AuditIssues. See INDEX_PAGEREF_TAIL_RE's own doc comment for why this
   * stays a loose, document-wide COUNT rather than a per-number locator:
   * unlike LINK-MISSING-ANNOTATION/CROSS-REFERENCE-MISSING-LINK/CITATION-
   * MISSING-LINK above, a short bare page number (e.g. "41") is routinely
   * NOT a safe, unique substring to locate in the page's own content
   * stream -- confirmed real on this exact document: "41" appears TWICE on
   * PDF page 187 alone (once in "Advertising"'s own continuation line,
   * once in "agencies, 34, 41"), so a naive buildLinkAnnotationFix-style
   * indexOf search would, by construction, always resolve to the FIRST
   * occurrence -- silently linking the wrong entry's page reference for
   * every subsequent collision. No auto-fix is attempted for this code.
   */
  private findIndexPageRefLines(
    items: Array<{ str: string; transform: number[]; width?: number }>,
    viewport: pdfjsLib.PageViewport,
    existingLinks: PdfLink[]
  ): string[] {
    const found: string[] = [];
    for (const item of items) {
      const trimmed = item.str.trim();
      if (!trimmed || !INDEX_PAGEREF_TAIL_RE.test(item.str)) continue;
      if (!/\d/.test(trimmed)) continue;
      // Reuses the SAME itemBox/hasNearbyLinkAnnotation convention as
      // every other check above (viewport-relative, top-left-origin box) --
      // an earlier version compared raw, untransformed item.transform
      // values directly against PdfLink.position's own top-down convention,
      // a coordinate-space mismatch that silently never matched.
      const box = this.itemBox(item, viewport);
      if (this.hasNearbyLinkAnnotation(box, existingLinks)) continue;
      found.push(trimmed);
    }
    return found;
  }

  private createUriIssue(pageNumber: number, c: UriCandidate, boxes: Box[], pageWidth: number, pageHeight: number): AuditIssue {
    const first = boxes[0];
    const wrapped = c.fragments.length > 1 ? ` (printed over ${c.fragments.length} lines)` : '';
    return {
      id: `link-completeness-${++this.issueCounter}`,
      source: 'link-completeness-validator',
      severity: 'minor',
      code: 'LINK-MISSING-ANNOTATION',
      message: `Text reads as a hyperlink ("${c.url.substring(0, 80)}")${wrapped} but has no underlying Link annotation`,
      advisory: true,
      location: `Page ${pageNumber} at (${Math.round(first.x)}, ${Math.round(first.y)})`,
      category: 'links',
      suggestion: c.confidence === 'auto'
        ? 'Convert this text into a real hyperlink: add a Link annotation with a URI action pointing to the address, and wrap it in a matching Link structure element.'
        : `Check the address first (${c.reason}): the printed text${wrapped} may not be the whole address. If it is, add a Link annotation with a URI action for it, wrapped in a Link structure element.`,
      context: `URL-shaped text: "${c.url.substring(0, 120)}"`,
      linkCompletenessData: {
        url: c.url,
        key: c.key,
        confidence: c.confidence,
        reason: c.reason,
        fragments: c.fragments.map((f) => ({ text: f.text, rect: f.rect, ordinal: f.ordinal, occurrences: f.occurrences })),
      },
      pageNumber,
      boundingBox: { x: first.x, y: first.y, width: first.width, height: first.height, pageWidth, pageHeight },
    };
  }

  /**
   * MATTERHORN-28-004 ("An annotation, other than of subtype Widget, does
   * not have a Contents entry and does not have an alternative
   * description"), for an EXISTING /Link annotation -- distinct from every
   * other issue code in this file, which is about text that never became a
   * real link at all. Previously only ever surfaced by pdfa11y (an optional
   * external validator, see ai-analysis.service.ts's LINK_MISSING_
   * DESCRIPTION_CODES), which is not configured in this platform's own
   * staging environment -- confirmed via grep, no PDFA11Y_PATH anywhere
   * under infrastructure/ -- so this class of defect was never detected at
   * all on a real job, only when pdfa11y happened to be run locally.
   * Native detection closes that gap unconditionally. Reuses
   * pdfModifierService.findLinksMissingContents for the actual "/Contents
   * missing" predicate (the SAME helper the apply side already uses for its
   * own bbox-less single-candidate fallback) so detection and apply can
   * never disagree about which links qualify -- this method only adds a
   * real boundingBox (from the annotation's own /Rect) so multiple
   * undescribed links on the same page can still be told apart positionally
   * by setLinkAltText's own positional-match branch, rather than every page
   * with more than one needing the bbox-less "exactly 1 candidate" fallback
   * to decline all of them. Returns null (no /Rect, or a malformed one) --
   * same "decline rather than guess" convention as the rest of this file;
   * a Link this can't position is still reachable via the bbox-less
   * fallback at apply time regardless.
   */
  private createLinkMissingContentsIssue(
    annot: PDFDict,
    annotIndex: number,
    pageNumber: number,
    pageWidth: number,
    pageHeight: number,
    objNum?: number,
    gen?: number
  ): AuditIssue | null {
    const rect = annot.get(PDFName.of('Rect'));
    if (!(rect instanceof PDFArray) || rect.size() !== 4) return null;
    const coords = [0, 1, 2, 3].map((idx) => {
      const n = rect.get(idx);
      return n instanceof PDFNumber ? n.asNumber() : null;
    });
    if (coords.some((n) => n === null)) return null;
    const [llx, lly, urx, ury] = coords as number[];

    // PDF /Rect is bottom-left-origin; boundingBox is top-left-origin --
    // same y-flip idiom setLinkAltText's own positional-match branch
    // inverts (pdf-modifier.service.ts).
    const box: Box = { x: llx, y: pageHeight - ury, width: urx - llx, height: ury - lly };

    return {
      id: `link-completeness-${++this.issueCounter}`,
      source: 'link-completeness-validator',
      severity: 'serious',
      code: 'MATTERHORN-28-004',
      message: 'Link annotation has no accessible description (/Contents) and no alternative description',
      wcagCriteria: ['1.3.1', '4.1.2'],
      matterhornCheckpoint: '28-004',
      matterhornHow: 'M',
      location: `Page ${pageNumber} at (${Math.round(box.x)}, ${Math.round(box.y)})`,
      category: 'links',
      suggestion:
        'Set the link annotation\'s /Contents to a meaningful accessible description of its destination (e.g. "Link to https://example.com" or "Link to page 12").',
      pageNumber,
      boundingBox: { ...box, pageWidth, pageHeight },
      // Direct /Annots-index handle to this exact annotation -- see
      // AuditIssue.linkMissingContentsRef's own doc comment. Lets
      // analysis/apply skip positional re-matching entirely.
      linkMissingContentsRef: { annotIndex, objNum, gen },
    };
  }

  private createCrossReferenceIssue(pageNumber: number, span: CrossRefSpan, pageWidth: number, pageHeight: number): AuditIssue {
    return {
      id: `link-completeness-${++this.issueCounter}`,
      source: 'link-completeness-validator',
      severity: 'minor',
      code: 'CROSS-REFERENCE-MISSING-LINK',
      message: `Text reads as a cross-reference ("${span.text}") but has no underlying Link annotation to its target`,
      advisory: true,
      location: `Page ${pageNumber} at (${Math.round(span.box.x)}, ${Math.round(span.box.y)})`,
      category: 'links',
      suggestion:
        'Manual review recommended -- identify the actual chapter/section/page/figure/table this reference points to and add a real internal link (a Link annotation with a GoTo action) to it.',
      context: `Cross-reference text: "${span.text}"`,
      crossReferenceData: { keyword: span.keyword, number: span.number, fullText: span.text },
      pageNumber,
      boundingBox: {
        x: span.box.x,
        y: span.box.y,
        width: span.box.width,
        height: span.box.height,
        pageWidth,
        pageHeight,
      },
    };
  }

  private createCitationIssue(pageNumber: number, span: CitationSpan, pageWidth: number, pageHeight: number): AuditIssue {
    return {
      id: `link-completeness-${++this.issueCounter}`,
      source: 'link-completeness-validator',
      severity: 'minor',
      code: 'CITATION-MISSING-LINK',
      message: `Text reads as an in-text citation ("${span.text}") but has no underlying Link annotation to its reference-list entry`,
      advisory: true,
      location: `Page ${pageNumber} at (${Math.round(span.box.x)}, ${Math.round(span.box.y)})`,
      category: 'links',
      suggestion:
        'Convert this citation into a real internal link -- add a Link annotation with a GoTo action pointing to the matching reference-list entry, if it can be resolved unambiguously.',
      context: `Citation text: "${span.text}"`,
      citationData: { authorText: span.authorText, year: span.year, fullText: span.text },
      pageNumber,
      boundingBox: {
        x: span.box.x,
        y: span.box.y,
        width: span.box.width,
        height: span.box.height,
        pageWidth,
        pageHeight,
      },
    };
  }

  /**
   * ONE aggregated, document-level issue -- same "smell test, not a
   * per-instance flag" convention as pdf-rolemap-integrity.validator.ts's
   * own ROLEMAP-INDEX-FLATTENED/ROLEMAP-FOOTNOTE-FLATTENED and pdf-audit.
   * service.ts's HEADER-FOOTER-TAGGED-AS-CONTENT, rather than one issue per
   * matched index line (which would routinely run into the hundreds on a
   * real index-bearing document and flood the audit report with near-
   * duplicates offering no individually-actionable target -- see
   * findIndexPageRefLines' own doc comment for why no per-number auto-fix
   * exists for this code to drive anyway).
   */
  private createIndexPageRefIssue(
    entryCount: number,
    pageCount: number,
    examples: IndexPageRefExample[]
  ): AuditIssue {
    const exampleText = examples.map((e) => `p${e.page}: "${e.text}"`).join('; ');
    return {
      id: `link-completeness-${++this.issueCounter}`,
      source: 'link-completeness-validator',
      severity: 'minor',
      code: 'INDEX-ENTRY-MISSING-PAGE-LINK',
      message: `${entryCount} index entr${entryCount === 1 ? 'y' : 'ies'} across ${pageCount} page(s) list page-number references with no underlying Link annotation to the pages they refer to`,
      advisory: true,
      location: 'Document-wide (Index section)',
      category: 'links',
      suggestion:
        'Manual review recommended -- each index entry\'s own page-number reference(s) should become a real internal link to that page. Not auto-fixed: a short bare page number is routinely not a safe, unique anchor to locate in the page\'s own content stream (the same number can legitimately appear more than once per page, across different entries).',
      context: exampleText ? `Example entries: ${exampleText}` : undefined,
      element: 'Index',
    };
  }
}

export const pdfLinkCompletenessValidator = new PdfLinkCompletenessValidator();
