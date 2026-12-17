/**
 * Nested MCID marked content (QC D-24).
 *
 * Counts, per page, the marked-content sequences that carry an MCID and are
 * opened while another MCID-bearing sequence is still open. Each such inner
 * sequence's content belongs to two structure elements at once: the owner of
 * the outer MCID and the owner of the inner one. In PDF 2.0 (ISO 32000-2)
 * content items are the leaf nodes of the structure tree, so one content item
 * can't contain another.
 *
 * The real source of this shape was buildTableFromLayout (MATTERHORN-15-001)
 * wrapping cell text that already sat inside the replaced one-cell table's
 * MCID; that writer now refuses to (see planEnclosedCellRanges in
 * pdf-structure-writer.service.ts), and insertMarkedContentSpans guards every
 * caller. This detects documents that already have it.
 *
 * Same definition as the QC measurement tool's nested_mcid count
 * (scripts/qc-regression/measure.py, PageScan._scan): page content streams
 * only (Form XObject contents are not descended into); an MCID read from an
 * inline property dictionary or, for the named form `/Tag /Name BDC`, from the
 * page's /Resources /Properties entry. Non-MCID sequences (artifacts, ActualText
 * spans) may nest and are not counted.
 */

import type { PDFDocument } from 'pdf-lib';
import { decodePageContent } from './pdf-content-stream-io';
import { walkMarkedContent, effectiveMcid } from './figure-content-tagger';
import { pagePropertyMcids } from './table-content-tagger';

export interface NestedMcidPage {
  pageNumber: number;
  /** MCID-bearing sequences opened inside another MCID-bearing sequence on this page. */
  nestedCount: number;
  /** A few (outer MCID, inner MCID) pairs, in content order, for the report. */
  examples: Array<{ outer: number; inner: number }>;
}

const MAX_EXAMPLES = 5;

/** The nested MCID sequences on one page's content stream. */
export function countNestedMcidSequences(
  content: string,
  propertyMcid: (name: string) => number | null = () => null,
): { nestedCount: number; examples: Array<{ outer: number; inner: number }> } {
  let nestedCount = 0;
  const examples: Array<{ outer: number; inner: number }> = [];
  // Innermost MCID open at each level (or null): O(1) per operator, and
  // nothing kept per opening, however deep or long the page's nesting is.
  const innermost: Array<number | null> = [];
  walkMarkedContent(content, opened => {
    const outer = innermost.length > 0 ? innermost[innermost.length - 1] : null;
    const inner = effectiveMcid(opened, propertyMcid);
    if (inner !== null && outer !== null) {
      nestedCount++;
      if (examples.length < MAX_EXAMPLES) examples.push({ outer, inner });
    }
    innermost.push(inner ?? outer);
  }, () => { innermost.pop(); });
  return { nestedCount, examples };
}

/** Every page with at least one nested MCID sequence. Pages whose content can't be read are skipped. */
export function findNestedMcidPages(doc: PDFDocument): NestedMcidPage[] {
  const out: NestedMcidPage[] = [];
  const pageCount = doc.getPageCount();
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    let content: string | null;
    try {
      content = decodePageContent(doc, pageNumber);
    } catch {
      continue;
    }
    if (!content) continue;
    const props = pagePropertyMcids(doc, pageNumber);
    const { nestedCount, examples } = countNestedMcidSequences(content, name => props.get(name) ?? null);
    if (nestedCount > 0) out.push({ pageNumber, nestedCount, examples });
  }
  return out;
}
