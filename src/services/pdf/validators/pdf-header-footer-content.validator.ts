/**
 * PDF Header/Footer Tagged-As-Content Validator (DETECT-ONLY)
 *
 * Matterhorn 01-001 ("Artifact is tagged as real content", UA1:7.1-1,
 * confirmed against src/data/matterhorn-1.1.data.ts's own description for
 * that exact condition ID). This is the OPPOSITE direction from
 * pdf-rolemap-integrity.validator.ts's ROLEMAP-*-FLATTENED codes (01-006:
 * a custom tag that DOES resolve to a structure type, just the wrong
 * generic one) -- here, page-repeating decorative text (a running
 * header/title restated every page, or a plain page number) is tagged as
 * real content (e.g. /P or /Span) at all, when it should be a bare
 * /Artifact. Confirmed real via an S4 Carlisle manual QC report: this
 * pollutes reading order and screen-reader output with page furniture a
 * sighted reader's eye naturally skips.
 *
 * DETECT-ONLY, no auto-fix. Reclassifying real content to /Artifact is
 * strictly higher-risk than this session's other RoleMap-retarget fixes --
 * a wrong guess here means assistive technology silently loses real
 * content, not just sees it mis-typed. Flagging for manual author/InDesign
 * review is the honest, safe choice.
 *
 * ── Detection approach ──────────────────────────────────────────────────
 * For every page, every text item (PdfParseResult's own already-extracted
 * PdfTextContent -- no pdfjs operator-list re-parsing needed for this part)
 * whose position falls inside artifact-marker.ts's existing header/footer
 * geometric bands is a candidate. Each candidate's text is normalized
 * (trim -> lowercase -> collapse digit runs to a single '#' placeholder) so
 * a running header with an interleaved page number, or a plain running
 * page number by itself, compares equal across pages. Candidates are then
 * grouped across the WHOLE document by (band, normalized text, position
 * within an ~8pt tolerance on both axes -- a tolerance WINDOW anchored to
 * each group's first-seen position, not a fixed rounding grid, so jitter
 * straddling a grid boundary can't split one real recurring element into
 * two groups). A group is flagged only when it recurs on BOTH >=35% of the
 * document's (audited) pages AND an absolute minimum of >=5 pages -- the
 * dual condition avoids false positives on short documents (where 35% is a
 * tiny absolute count) and avoids flagging genuinely-coincidental short
 * matches on long documents. The ratio was originally 50%, lowered after a
 * real T3/T6 QC corpus measurement: on both real multi-chapter books, the
 * single most page-covering candidate (book title or running page number)
 * tops out at ~40-46% of total pages, not >=50% -- chapter-opener pages,
 * full-page figures, and front/back matter routinely carry no running
 * head/page-number at all, so even a running head applied with total
 * consistency everywhere it's supposed to appear never reaches a literal
 * majority of a real book's pages. 35% keeps a wide margin above that
 * measured ceiling while remaining far above anything coincidental on a
 * long document (35% of a 300+ page book is 100+ pages).
 *
 * Each PdfTextContent item (not a reconstructed multi-item line) is its
 * own candidate -- the overwhelmingly common real case of a running
 * header/footer drawn as a single text-show call per logical line is
 * handled whole as a result; a producer that splits one logical header
 * across several separate text-show operators on the same line needs each
 * fragment to independently clear the recurrence threshold. This also
 * keeps a left-aligned running title and a right-aligned page number as
 * two INDEPENDENT candidates (never merged just because they share a
 * baseline), which matters because the page-number-only case below must
 * be caught on its own even when it sits beside a per-chapter-changing
 * title that, by design, will not be.
 *
 * KNOWN, ACCEPTED LIMITATION (shipped anyway, per this session's own prior
 * design investigation -- do not attempt to solve here): a per-chapter
 * running header whose TEXT changes with the chapter (same position, same
 * font, different content per chapter) will NOT be caught by this strict
 * textual match, since each distinct chapter title only recurs across that
 * chapter's own pages, which is very unlikely to reach 50% of the WHOLE
 * document. A plain running page number sitting right next to that same
 * title IS still caught on its own, since it is tracked as an independent
 * candidate (see paragraph above).
 *
 * ── Three adaptations made while implementing this (flagged per design) ─
 *
 * 1. Y-AXIS CONVENTION MISMATCH, easy to get backwards: artifact-marker.ts's
 *    ArtifactRegion/isInArtifactRegion operate in PDF-native BOTTOM-LEFT
 *    origin space (high y = near the top of the page -- see that file's own
 *    header comment). PdfTextContent.position.y (built by
 *    text-extractor.service.ts's processTextItem as
 *    `viewport.height - transform[5]`) is TOP-LEFT origin instead (low y =
 *    near the top of the page) -- the same convention AuditIssue.boundingBox
 *    documents for the image/table/link extractors. Every candidate's y is
 *    converted with `page.height - item.position.y` before calling
 *    artifactMarker.isInArtifactRegion, specifically so this validator can
 *    reuse that module's own band math/constants verbatim rather than
 *    hardcoding a second copy of HEADER_HEIGHT_RATIO/FOOTER_HEIGHT_RATIO.
 *
 * 2. NO EXISTING "already /Artifact" SIGNAL: neither PdfParseResult's
 *    PdfTextContent (pdfjs's getTextContent() extracts visible glyphs
 *    regardless of marked-content tagging -- Artifact-wrapped text comes
 *    back indistinguishable from tagged text) nor artifact-marker.ts itself
 *    (which only computes geometric bands -- it has no notion of existing
 *    tagging at all, confirmed by reading it) exposes this.
 *
 *    Resolved via pdfjs's own getTextContent({ includeMarkedContent: true })
 *    (collectArtifactAwareTextItems below), which interleaves
 *    beginMarkedContent / beginMarkedContentProps / endMarkedContent marker
 *    items directly with the real text items, in document order. Each begin
 *    marker exposes the REAL tag name (e.g. "Artifact", "Span") -- not
 *    merely a synthetic MCID -- confirmed live, and already relied on by
 *    pdf-contrast.validator.ts's own findArtifactTextItemIndices for the
 *    same purpose. Walking a stack of open tag names gives each text item's
 *    own EXACT Artifact state, with no position tolerance or width estimate
 *    needed. Each raw item's (text, x, y) is matched back against the
 *    corresponding PdfParseResult candidate (findArtifactStateForItem) --
 *    both are computed by the identical transform[4]/transform[5] formula
 *    text-extractor.service.ts's own processTextItem uses, against the same
 *    underlying pdfjs page, so an exact (small-epsilon, float-round-trip-
 *    only) match is reliable. Adaptation 1's region-bucketing and
 *    adaptation 3's line reconstruction below are untouched by this --
 *    both still read PdfParseResult's own page.content exactly as before;
 *    only the Artifact-exclusion check itself changed.
 *
 *    This REPLACES two earlier, successively-rejected approaches:
 *    - An exact-TRIMMED-STRING correlation (matching a candidate's own text
 *      against the set of text shown inside any open /Artifact span), which
 *      had a confirmed real false positive: on a real corpus title, a
 *      single-character pdfjs text item ("o", inside a larger
 *      /Artifact-wrapped running head) never matched any complete recorded
 *      string, because pdfjs's own item boundaries didn't line up with the
 *      content stream's text-show-operator boundaries at that position.
 *    - A position-based correlation (collectPositionedTextShows /
 *      findArtifactStateForPosition, since removed): tokenized the content
 *      stream directly, tracking each text-show operator's own starting
 *      position via Tm/Td/TD/T-star/'/" and a crude per-character advance-
 *      width ESTIMATE to keep the tracker moving between operators with no
 *      explicit Td/TD. This got a real T1 residual down from 3 issues to 1
 *      (22 chars, then 7 chars after a Tm-scale fix for a producer that
 *      bakes its real font size into Tm's scale rather than Tf) -- but any
 *      width ESTIMATE leaves a residual on some producer's layout
 *      (confirmed: 14 back-to-back ligature-split text-shows inside one
 *      /Artifact drifted the estimate far enough past tolerance to read as
 *      untracked). Exact marked-content state has no such residual, since
 *      it needs no width at all.
 *
 * 3. ONE LOGICAL LINE, POSSIBLY SEVERAL TEXT-SHOW CALLS: a producer can
 *    split one logical header/footer line across multiple text-show
 *    operators (observed on the same real corpus title as (2) above --
 *    ligature substitution spans interleaved with plain character runs).
 *    Treating each survivor (post-Artifact-exclusion) as its own,
 *    independent recurrence candidate -- this file's own original design,
 *    see the "Detection approach" section above -- then produced several
 *    near-duplicate issues for what a reader perceives as ONE header.
 *    reconstructHeaderFooterLines merges same-page fragments that share a
 *    tight y (same baseline) and sit at a small horizontal gap (character/
 *    kerning scale) into one candidate before the cross-page recurrence
 *    grouping runs. The gap threshold is deliberately much smaller than
 *    the gap between a left-aligned title and a right-aligned page number
 *    on the same line, which the original design (see above) requires stay
 *    independent candidates -- this merge never touches that case. Within
 *    that smaller threshold, the merge still distinguishes a true
 *    sub-character split (no real space glyph, e.g. a lone letter carved
 *    out of mid-word -- concatenated directly) from a genuine inter-word
 *    gap (a real space is inserted) -- confirmed real on the same T1
 *    running head: a ~0pt gap mid-word next to a ~2pt gap between words.
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { AuditIssue } from '../../audit/base-audit.service';
import { PdfParseResult } from '../pdf-comprehensive-parser.service';
import { artifactMarker } from '../smart-triage/artifact-marker';
import { logger } from '../../../lib/logger';
import { findVaryingHeaderFooterCandidates } from '../header-footer-varying-content';

// A recurring group must appear on at least this fraction of the
// document's (audited) pages -- see this file's own header comment for the
// real T3/T6 measurement behind lowering this from 0.5 to 0.35...
const MIN_RECURRENCE_RATIO = 0.35;
// ...AND on at least this many pages, absolute -- see this file's own
// header comment for why BOTH conditions are required.
const MIN_RECURRENCE_ABSOLUTE_PAGES = 5;

// Small jitter tolerance (points, both axes) for cross-page position
// grouping -- per-page layout can shift a running element by a point or
// two without it being a different element. Anchored to each group's
// first-seen position (a window, not a rounding grid -- see header
// comment) rather than snapped to a fixed bucket.
const POSITION_TOLERANCE_PT = 8;

// Per-chapter-varying running head thresholds (HEADER-FOOTER-VARYING-
// TAGGED-AS-CONTENT, see this file's own header comment's reference to
// header-footer-varying-content.ts for why this needs a second,
// struct-tree-native pass rather than an extension of the exact-match
// grouping above). Each variant (a distinct normalized text recurring at
// the same slot) must appear on at least this many pages...
const MIN_VARIANT_PAGES = 3;
// ...AND its own pages must be reasonably contiguous (not scattered across
// the whole document) -- verified against a real corpus title: two real
// motivating per-chapter-varying running-head variants (one spanning most
// of a chapter, one spanning a much shorter chapter) both clear this with
// room (ratios in the 0.45-0.55 range), while a short two-page coincidence
// (e.g. a front/back-matter section title recurring at the same slot) does
// not reliably clear it.
//
// Ambai's decision, 2026-12-08: these same two thresholds, re-checked on
// just the non-heading (clean) subset of a variant's pages, also decide
// whether that variant's suggestion may skip the human click
// (headerFooterVaryingData.autoFixEligible, consumed by
// ai-analysis.service.ts's HEADER_FOOTER_VARYING_CODES dispatch) -- see the
// issue-building loop below.
const MIN_VARIANT_CONTIGUITY_RATIO = 0.4;

// FIXED (single, unchanging-text) running-head auto-apply pass -- see this
// pass's own comment below for the real incident this targets (a running
// head mostly correctly tagged /Artifact, but mistagged as real content on
// a scattered MINORITY of its own pages). A candidate's own
// isHeadingOccurrence (own struct role, RoleMap-resolved, or any ancestor --
// see header-footer-varying-content.ts's own doc comment) must be false --
// a chapter title that ALSO genuinely opens that chapter as a real section
// heading must never be swept up alongside its own later margin repetitions.

const DIGIT_RUN_RE = /\d+/g;
const DIGIT_PLACEHOLDER = '#';

// Match tolerance (points, both axes) for correlating a page.content
// candidate against this file's own fresh pdfjs re-extraction of the SAME
// page for Artifact-state purposes (findArtifactStateForItem). Both are
// computed by the identical transform[4]/transform[5] formula, from the
// same underlying pdfjs page, so this only needs to absorb floating-point
// round-trip noise across two separate getTextContent() calls -- not real
// position jitter (contrast POSITION_TOLERANCE_PT below, which anchors the
// SAME element across DIFFERENT pages).
const ARTIFACT_ITEM_MATCH_TOLERANCE_PT = 0.1;

// Line-reconstruction thresholds (adaptation 3): fragments on the same
// line must be near-identical in y (tight -- same baseline) and sit at a
// small horizontal gap (character/kerning scale) to be merged into one
// candidate. See that adaptation's own header-comment paragraph for why
// this can never merge a left-aligned title with a right-aligned page
// number sharing the same baseline.
const LINE_RECONSTRUCTION_Y_TOLERANCE_PT = 1;
const LINE_RECONSTRUCTION_GAP_PT = 3;
// Below this, a gap is a sub-character/ligature-boundary split (no real
// space glyph was ever there, e.g. a lone letter carved out of the middle
// of a word) and fragments concatenate directly. Above it (still within
// LINE_RECONSTRUCTION_GAP_PT), the gap is wide enough to be a genuine
// inter-word space, which the merge preserves instead of silently
// collapsing two words together -- confirmed real on a T1 running head
// where the inter-word gap measured ~2pt against a ~0pt intra-word split.
const WORD_GAP_MIN_PT = 1;

export function normalizeForComparison(text: string): string {
  return text.trim().toLowerCase().replace(DIGIT_RUN_RE, DIGIT_PLACEHOLDER);
}

/** One real text item's own position (same top-left-origin-y convention as PdfTextContent.position -- see this file's own header comment, adaptation 1) and whether pdfjs's own includeMarkedContent output shows it nested inside an open /Artifact tag at that point. */
export interface ArtifactAwareTextItem {
  text: string;
  x: number;
  y: number;
  isArtifact: boolean;
}

/**
 * Walks a page's own text items via pdfjs's getTextContent({
 * includeMarkedContent: true }), tracking a stack of open marked-content
 * tag names, and records each real text item's own position plus whether
 * any entry on that stack at that point is /Artifact. See this file's own
 * header comment (adaptation 2) for why this replaced an earlier position/
 * width-ESTIMATE based correlation, and for the pdf-contrast.validator.ts
 * prior art (findArtifactTextItemIndices) this mirrors.
 */
export async function collectArtifactAwareTextItems(
  pdfjsDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number
): Promise<ArtifactAwareTextItem[]> {
  const page = await pdfjsDoc.getPage(pageNumber);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent({ includeMarkedContent: true });
    const out: ArtifactAwareTextItem[] = [];
    const tagStack: string[] = [];

    for (const raw of textContent.items) {
      const item = raw as { type?: string; tag?: string; str?: string; transform?: number[] };
      if (item.type === 'beginMarkedContent' || item.type === 'beginMarkedContentProps') {
        tagStack.push(item.tag ?? '');
        continue;
      }
      if (item.type === 'endMarkedContent') {
        tagStack.pop();
        continue;
      }
      if (typeof item.str !== 'string' || !item.str) continue;
      const transform = item.transform ?? [1, 0, 0, 1, 0, 0];
      out.push({
        text: item.str,
        x: transform[4],
        y: viewport.height - transform[5],
        isArtifact: tagStack.includes('Artifact'),
      });
    }

    return out;
  } finally {
    // Same per-page OOM-prevention discipline as every other pdfjs
    // getPage() call site in this codebase (see e.g.
    // text-extractor.service.ts's own comment on the real memory-pressure
    // incident this fixed) -- releases this page's decoded-content cache
    // only, not the shared document proxy itself.
    try {
      page.cleanup();
    } catch {
      // Non-fatal.
    }
  }
}

/**
 * Determines whether a header/footer candidate (from PdfParseResult's own
 * page.content) is really nested inside an open /Artifact tag, by matching
 * it against collectArtifactAwareTextItems's output for the same page on
 * (text, x, y) within ARTIFACT_ITEM_MATCH_TOLERANCE_PT. Both are computed
 * from the same underlying pdfjs page by the identical transform-based
 * formula, so this is an exact match absorbing only floating-point
 * round-trip noise -- not a real position tolerance. No match (should not
 * happen in practice) falls back to false, the same conservative default
 * this file's earlier correlation mechanisms used.
 */
export function findArtifactStateForItem(items: ArtifactAwareTextItem[], text: string, x: number, y: number): boolean {
  for (const item of items) {
    if (
      item.text === text &&
      Math.abs(item.x - x) <= ARTIFACT_ITEM_MATCH_TOLERANCE_PT &&
      Math.abs(item.y - y) <= ARTIFACT_ITEM_MATCH_TOLERANCE_PT
    ) {
      return item.isArtifact;
    }
  }
  return false;
}

interface RawCandidate {
  text: string;
  x: number;
  y: number;
  width: number;
  region: 'header' | 'footer';
}

/**
 * Merges same-page, same-region text-item fragments that sit on the same
 * line (tight y tolerance) and are horizontally adjacent (small gap) into
 * one combined candidate -- see this file's own header comment,
 * adaptation 3, for why this exists and why the gap threshold can never
 * merge a left-aligned title with a right-aligned page number.
 */
export function reconstructHeaderFooterLines(candidates: RawCandidate[]): RawCandidate[] {
  const byRegion = new Map<'header' | 'footer', RawCandidate[]>();
  for (const c of candidates) {
    const arr = byRegion.get(c.region) ?? [];
    arr.push(c);
    byRegion.set(c.region, arr);
  }

  const merged: RawCandidate[] = [];

  for (const [, items] of byRegion) {
    const sorted = [...items].sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const rows: RawCandidate[][] = [];
    for (const item of sorted) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(row[0].y - item.y) <= LINE_RECONSTRUCTION_Y_TOLERANCE_PT) {
        row.push(item);
      } else {
        rows.push([item]);
      }
    }

    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      let current: RawCandidate = { ...row[0] };
      let currentEndX = row[0].x + row[0].width;
      for (let i = 1; i < row.length; i++) {
        const item = row[i];
        const gap = item.x - currentEndX;
        if (gap <= LINE_RECONSTRUCTION_GAP_PT) {
          const separator = gap > WORD_GAP_MIN_PT ? ' ' : '';
          current = { ...current, text: current.text + separator + item.text, width: (item.x + item.width) - current.x };
          currentEndX = Math.max(currentEndX, item.x + item.width);
        } else {
          merged.push(current);
          current = { ...item };
          currentEndX = item.x + item.width;
        }
      }
      merged.push(current);
    }
  }

  return merged;
}

interface CandidateGroup {
  region: 'header' | 'footer';
  normalizedText: string;
  anchorX: number;
  anchorY: number;
  pages: Set<number>;
}

function findOrCreateGroup(
  groups: CandidateGroup[],
  region: 'header' | 'footer',
  normalizedText: string,
  x: number,
  y: number
): CandidateGroup {
  for (const g of groups) {
    if (
      g.region === region &&
      g.normalizedText === normalizedText &&
      Math.abs(g.anchorX - x) <= POSITION_TOLERANCE_PT &&
      Math.abs(g.anchorY - y) <= POSITION_TOLERANCE_PT
    ) {
      return g;
    }
  }
  const g: CandidateGroup = { region, normalizedText, anchorX: x, anchorY: y, pages: new Set() };
  groups.push(g);
  return g;
}

/** A position-only slot (region + x/y tolerance), tracking every distinct normalized text seen there and its own page set -- see this file's own header comment on the second, struct-tree-native pass this feeds. */
interface VaryingSlot {
  region: 'header' | 'footer';
  x: number;
  y: number;
  variants: Map<string, Set<number>>;
  /**
   * `${normalizedText}|${pageNumber}` -> that occurrence's own
   * VaryingHeaderFooterCandidate.isHeadingOccurrence (own role, RoleMap-
   * resolved, OR any ancestor). Only consumed by the third (FIXED
   * running-head) pass below, to exclude a single page whose occurrence is
   * a genuine heading without excluding the slot's other, genuinely-
   * decorative pages.
   */
  isHeadingByOccurrence: Map<string, boolean>;
}

function findOrCreateVaryingSlot(slots: VaryingSlot[], region: 'header' | 'footer', x: number, y: number): VaryingSlot {
  for (const s of slots) {
    if (s.region === region && Math.abs(s.x - x) <= POSITION_TOLERANCE_PT && Math.abs(s.y - y) <= POSITION_TOLERANCE_PT) {
      return s;
    }
  }
  const s: VaryingSlot = { region, x, y, variants: new Map(), isHeadingByOccurrence: new Map() };
  slots.push(s);
  return s;
}

class PdfHeaderFooterContentValidator {
  private issueCounter = 0;

  async validate(parsed: PdfParseResult): Promise<AuditIssue[]> {
    this.issueCounter = 0;
    const issues: AuditIssue[] = [];

    const totalPages = parsed.pages.length;
    if (totalPages === 0) return issues;

    // Reuses artifact-marker.ts's own band math/constants verbatim -- see
    // this file's own header comment (adaptation 1) for the Y-axis
    // conversion this requires.
    const regions = artifactMarker.detectArtifactRegions(parsed);

    const pdfjsDoc = parsed.parsedPdf?.pdfjsDoc;
    const artifactItemsCache = new Map<number, ArtifactAwareTextItem[]>();
    const getArtifactAwareTextItems = async (pageNumber: number): Promise<ArtifactAwareTextItem[]> => {
      const cached = artifactItemsCache.get(pageNumber);
      if (cached) return cached;

      let items: ArtifactAwareTextItem[] = [];
      if (pdfjsDoc) {
        try {
          items = await collectArtifactAwareTextItems(pdfjsDoc, pageNumber);
        } catch (error) {
          logger.warn(
            `[PdfHeaderFooterContentValidator] Failed to scan page ${pageNumber} for existing Artifact tags:`,
            error
          );
        }
      }
      artifactItemsCache.set(pageNumber, items);
      return items;
    };

    const groups: CandidateGroup[] = [];
    // Same (region, normalizedText, position-slot) grouping as `groups`
    // above, but WITHOUT the artifact-exclusion check -- every occurrence
    // regardless of tagged/Artifact state. Needed by the FIXED running-head
    // pass below to tell "this text genuinely recurs across most of the
    // book" (this count) apart from "this text is tagged as real content"
    // (`groups`, which the artifact-exclusion already narrows to exactly
    // that) -- see that pass's own comment for why conflating the two
    // silently hides a running head that's mostly correct but wrong on a
    // scattered few pages. Built from raw per-item candidates (unchanged
    // granularity), not the line-reconstruction below -- this count only
    // needs "did SOMETHING recur here", not a merged display string.
    const totalOccurrenceGroups: CandidateGroup[] = [];

    for (const page of parsed.pages) {
      const artifactItems = await getArtifactAwareTextItems(page.pageNumber);
      const pageCandidates: RawCandidate[] = [];

      for (const item of page.content) {
        const trimmed = item.text.trim();
        if (!trimmed) continue;

        // Adaptation 1: convert PdfTextContent's top-left-origin y to the
        // bottom-left-origin y artifact-marker.ts expects.
        const yBottomOrigin = page.height - item.position.y;
        const region = artifactMarker.isInArtifactRegion(yBottomOrigin, page.pageNumber, regions);
        if (!region) continue;

        const normalized = normalizeForComparison(trimmed);
        if (!normalized) continue;

        const totalGroup = findOrCreateGroup(totalOccurrenceGroups, region.type, normalized, item.position.x, item.position.y);
        totalGroup.pages.add(page.pageNumber);

        // Adaptation 2: exact marked-content-state correlation -- not
        // exact-string matching, not position/width estimation. Matched on
        // item.position.y (top-left origin, same convention
        // collectArtifactAwareTextItems uses), not yBottomOrigin above
        // (that conversion is only for artifactMarker.isInArtifactRegion).
        if (findArtifactStateForItem(artifactItems, item.text, item.position.x, item.position.y)) continue;

        pageCandidates.push({ text: trimmed, x: item.position.x, y: item.position.y, width: item.position.width, region: region.type });
      }

      // Adaptation 3: merge same-line, horizontally-adjacent survivors into
      // one candidate per logical header/footer text before the cross-page
      // recurrence grouping below.
      for (const merged of reconstructHeaderFooterLines(pageCandidates)) {
        const normalized = normalizeForComparison(merged.text.trim());
        if (!normalized) continue;
        const group = findOrCreateGroup(groups, merged.region, normalized, merged.x, merged.y);
        group.pages.add(page.pageNumber);
      }
    }

    for (const group of groups) {
      const pageCount = group.pages.size;
      const ratio = pageCount / totalPages;
      if (pageCount < MIN_RECURRENCE_ABSOLUTE_PAGES || ratio < MIN_RECURRENCE_RATIO) continue;

      const isPageNumberPattern = group.normalizedText === DIGIT_PLACEHOLDER;
      const textDescription = isPageNumberPattern ? '[page-number pattern]' : `"${group.normalizedText}"`;
      const percent = Math.round(ratio * 100);
      const sortedPages = [...group.pages].sort((a, b) => a - b);

      issues.push({
        id: `header-footer-content-${++this.issueCounter}`,
        source: 'pdf-header-footer-content',
        severity: 'minor',
        code: 'HEADER-FOOTER-TAGGED-AS-CONTENT',
        message:
          `Recurring ${group.region} text ${textDescription} is tagged as real content on ${pageCount} of ` +
          `${totalPages} pages (${percent}%) instead of being marked as a PDF Artifact -- this pollutes reading ` +
          'order and screen-reader output with page furniture.',
        wcagCriteria: ['1.3.1'],
        location: `Document-wide (${group.region} region, recurs on ${pageCount}/${totalPages} pages)`,
        suggestion:
          `Ask the author or InDesign operator to mark this recurring ${group.region} text as a background/` +
          'decorative Artifact (not real content) in the authoring tool\'s export settings, so assistive ' +
          'technology skips it.',
        category: 'structure',
        element: group.normalizedText,
        context: `Pages: ${sortedPages.join(', ')}`,
        matterhornCheckpoint: '01-001',
        matterhornHow: 'H',
      });
    }

    // Second pass: per-chapter-varying running heads (see
    // header-footer-varying-content.ts's own header comment for why this
    // needs a struct-tree-native data source rather than an extension of
    // the pdfjs-item-based grouping above). Independent of the exact-match
    // groups/loop above -- nothing here is read or written by it.
    if (parsed.parsedPdf?.pdfLibDoc) {
      const candidates = await findVaryingHeaderFooterCandidates(parsed.parsedPdf.pdfLibDoc);
      const slots: VaryingSlot[] = [];
      for (const c of candidates) {
        // c.y is device-space, bottom-left origin (see header-footer-varying-
        // content.ts). Converted to top-left origin here so this pass's own
        // slot anchors are directly comparable to CandidateGroup's anchorY
        // (built from PdfTextContent.position.y, which is already top-left --
        // see this file's own header comment, adaptation 1) for the dedup
        // check below, without a second, inconsistent coordinate convention
        // living in this same validate() method.
        const pageHeight = parsed.pages[c.page - 1]?.height ?? 0;
        const topLeftY = pageHeight - c.y;
        const slot = findOrCreateVaryingSlot(slots, c.region, c.x, topLeftY);
        const normalized = normalizeForComparison(c.text);
        if (!normalized) continue;
        const pages = slot.variants.get(normalized) ?? new Set<number>();
        pages.add(c.page);
        slot.variants.set(normalized, pages);
        slot.isHeadingByOccurrence.set(`${normalized}|${c.page}`, c.isHeadingOccurrence);
      }

      for (const slot of slots) {
        // Third pass, same slots: a single-variant slot (this exact text,
        // never a different one, at this position) is the FIXED running-
        // head case -- NOT "already fully covered by the exact-match loop
        // above" (a prior, now-disproven assumption). Real incident, T3/T6
        // QC corpus: T3's running head recurs on ~380 of 408 pages, correctly
        // /Artifact on nearly every page, but mistagged as real content on a
        // scattered 19 -- the
        // exact-match loop's own artifact-exclusion correctly narrows its
        // candidate group down to just those 19 pages, but then its OWN
        // 50%-of-whole-document recurrence threshold can never be cleared
        // by a 19-of-408 subset, so the defect was silently invisible to
        // both existing passes. This pass instead confirms "is this really
        // a running head" from TOTAL recurrence (tagged + Artifact
        // combined, totalOccurrenceGroups below) -- independent of how
        // rare the tagged-as-content defect itself is -- then flags
        // whichever of its own occurrences are genuinely mistagged,
        // however few. Exact single-text match + whole-book recurrence
        // (not the varying pass's own fuzzier position+approximate-variant
        // heuristic) is confident enough to auto-apply -- see this issue's
        // own dispatch in ai-analysis.service.ts.
        if (slot.variants.size === 1) {
          const [[normalizedText, taggedPages]] = slot.variants;

          // Per-occurrence, not per-slot: a chapter title that ALSO opens
          // that chapter as a real section heading must never be excluded
          // wholesale just because the SAME text also appears, correctly
          // flagged, as decorative margin furniture elsewhere.
          const survivingPages = [...taggedPages].filter((p) => {
            return !slot.isHeadingByOccurrence.get(`${normalizedText}|${p}`);
          });
          if (survivingPages.length === 0) continue;

          const totalGroup = totalOccurrenceGroups.find((g) =>
            g.region === slot.region &&
            g.normalizedText === normalizedText &&
            Math.abs(g.anchorX - slot.x) <= POSITION_TOLERANCE_PT &&
            Math.abs(g.anchorY - slot.y) <= POSITION_TOLERANCE_PT
          );
          const totalCount = totalGroup?.pages.size ?? 0;
          const ratio = totalCount / totalPages;
          if (totalCount < MIN_RECURRENCE_ABSOLUTE_PAGES || ratio < MIN_RECURRENCE_RATIO) continue;

          const sortedPages = [...survivingPages].sort((a, b) => a - b);
          const isPageNumberPattern = normalizedText === DIGIT_PLACEHOLDER;
          const textDescription = isPageNumberPattern ? '[page-number pattern]' : `"${normalizedText}"`;

          issues.push({
            id: `header-footer-content-${++this.issueCounter}`,
            source: 'pdf-header-footer-content',
            severity: 'minor',
            code: 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT',
            message:
              `Recurring ${slot.region} text ${textDescription} is tagged as real content on ${survivingPages.length} ` +
              `page(s), out of ${totalCount} total occurrences across the document (the rest correctly marked ` +
              '/Artifact) -- this pollutes reading order and screen-reader output with page furniture.',
            wcagCriteria: ['1.3.1'],
            location: `Document-wide (${slot.region} region, recurs on ${totalCount}/${totalPages} pages, wrongly tagged on ${survivingPages.length})`,
            suggestion:
              `This recurring ${slot.region} text will be retagged as a PDF Artifact on every confirmed ` +
              'occurrence and removed from the structure tree.',
            category: 'structure',
            element: normalizedText,
            context: `Region: ${slot.region}; Pages: ${sortedPages.join(', ')}`,
            matterhornCheckpoint: '01-001',
            matterhornHow: 'H',
          });
          continue;
        }

        for (const [normalizedText, pages] of slot.variants) {
          const pageCount = pages.size;
          if (pageCount < MIN_VARIANT_PAGES) continue;
          const sortedPages = [...pages].sort((a, b) => a - b);
          const span = sortedPages[sortedPages.length - 1] - sortedPages[0] + 1;
          const contiguityRatio = pageCount / span;
          if (contiguityRatio < MIN_VARIANT_CONTIGUITY_RATIO) continue;

          // Dedup: this exact (region, text, position) may have ALSO
          // independently cleared the exact-match loop's own whole-document
          // thresholds above -- never double-flag the same text under both
          // codes. Must re-check the SAME threshold the loop above used to
          // decide whether to actually push an issue (not just whether a
          // matching entry exists in `groups`) -- `groups` holds every
          // candidate position/text pairing ever observed regardless of
          // whether it cleared that threshold, so a merely-observed-but-
          // never-qualifying group (e.g. recurring on only 3 of 9 pages,
          // below the sibling's own 50%-of-document floor) would otherwise
          // be wrongly treated as "already flagged" and silently dropped
          // here too, even though the sibling loop never actually emitted
          // an issue for it.
          const alreadyExactMatched = groups.some((g) => {
            if (
              g.region !== slot.region ||
              g.normalizedText !== normalizedText ||
              Math.abs(g.anchorX - slot.x) > POSITION_TOLERANCE_PT ||
              Math.abs(g.anchorY - slot.y) > POSITION_TOLERANCE_PT
            ) {
              return false;
            }
            const ratio = g.pages.size / totalPages;
            return g.pages.size >= MIN_RECURRENCE_ABSOLUTE_PAGES && ratio >= MIN_RECURRENCE_RATIO;
          });
          if (alreadyExactMatched) continue;

          // Per-occurrence, not per-slot (same reasoning as the FIXED pass
          // above): a heading occurrence of this same wording is never
          // itself a defect, so it's excluded from the fixable page list
          // unconditionally -- regardless of whether the surviving pages
          // go on to qualify for auto-apply just below. Band membership is
          // already enforced per-mcid at candidate-creation time
          // (findVaryingHeaderFooterCandidates), so it isn't re-checked
          // here.
          const cleanPages = sortedPages.filter((p) => !slot.isHeadingByOccurrence.get(`${normalizedText}|${p}`));
          if (cleanPages.length === 0) continue;

          // Ambai's decision, 2026-12-08: auto-apply (skip the human
          // click) only when the SURVIVING (non-heading) pages alone still
          // clear the same >=3-pages/>=0.4-contiguity recurrence floor
          // used to decide this is a real variant at all -- a variant
          // whose recurrence evidence depended heavily on heading pages
          // stays manual-review on its own (now smaller) clean set rather
          // than being silently dropped.
          const cleanSpan = cleanPages[cleanPages.length - 1] - cleanPages[0] + 1;
          const cleanContiguity = cleanPages.length / cleanSpan;
          const autoFixEligible = cleanPages.length >= MIN_VARIANT_PAGES && cleanContiguity >= MIN_VARIANT_CONTIGUITY_RATIO;

          issues.push({
            id: `header-footer-content-${++this.issueCounter}`,
            source: 'pdf-header-footer-content',
            severity: 'minor',
            code: 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT',
            message:
              `A recurring, per-chapter-varying ${slot.region} text ("${normalizedText}") is tagged as real ` +
              `content on ${cleanPages.length} pages instead of being marked as a PDF Artifact -- this pollutes ` +
              'reading order and screen-reader output with page furniture that changes per chapter/section.',
            wcagCriteria: ['1.3.1'],
            location: `Document-wide (${slot.region} region, varies per chapter/section, recurs on ${cleanPages.length} pages)`,
            suggestion:
              `Ask the author or InDesign operator to mark this recurring ${slot.region} text as a background/` +
              'decorative Artifact (not real content) in the authoring tool\'s export settings, so assistive ' +
              'technology skips it.',
            category: 'structure',
            element: normalizedText,
            context: `Region: ${slot.region}; Pages: ${cleanPages.join(', ')}`,
            matterhornCheckpoint: '01-001',
            matterhornHow: 'H',
            headerFooterVaryingData: { autoFixEligible, cleanPageCount: cleanPages.length },
          });
        }
      }
    }

    logger.info(`[PdfHeaderFooterContentValidator] Found ${issues.length} recurring header/footer issue(s)`);
    return issues;
  }
}

export const pdfHeaderFooterContentValidator = new PdfHeaderFooterContentValidator();
