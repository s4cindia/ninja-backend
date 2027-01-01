/**
 * Figure alt-text review.
 *
 * Once Auto Mode applies alt text to a Figure and a re-audit confirms the
 * fix held, its AiAnalysis suggestion row is pruned (see
 * pdf-ai-analysis.controller.ts's getAnalysis doc comment) -- a
 * certification reviewer otherwise has no way to see, let alone correct,
 * an already-applied alt text. This module lists every Figure struct
 * element in a job's current output and writes an operator-edited /Alt
 * directly onto one, by its own stable struct-tree ref -- the pure
 * PDF-struct-tree half; prisma lookups (AiAnalysis cross-reference, edit
 * history) live in pdf-figures.controller.ts, not here.
 */

import { PDFDocument, PDFDict, PDFName, PDFString, PDFHexString, PDFArray, PDFNumber, PDFRef, type PDFObject } from 'pdf-lib';
import {
  extractStructureTagsForPage,
  resolveElementRef,
  type StructureTagBoundingBox,
} from './structure-tag-inventory.service';
import { findNearbyCaptionText } from './ai-analysis.service';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { pdfModifierService } from './pdf-modifier.service';

export interface FigureReviewItem {
  /** "{objNum}-{gen}" -- same convention as structure-tag-inventory.service.ts's
   * elementId. Stable across any edit that doesn't itself rewrite this
   * exact element (re-resolved fresh per request, no in-memory identity). */
  ref: string;
  pageNumber: number;
  bbox: StructureTagBoundingBox;
  /** null when the element has no /Alt key at all; '' is a deliberate
   * decorative marker (PDF/UA-compliant), not "missing". */
  alt: string | null;
  caption: string | null;
  /** This Figure's own leaf MCIDs -- lets the controller cross-reference
   * AiAnalysis rows (whose issue.element encodes a page+mcid, e.g.
   * "figure_p12_mc34") for the onManualReviewList flag and extendedAlt,
   * without a second struct-tree walk. */
  mcids: number[];
  /** The MCIDs this Figure owns directly: its leaf MCIDs, leaving out any
   * nested Figure's (whose content is that Figure's, not this one's). */
  ownMcids: number[];
}

/**
 * The leaf MCIDs (bare integers and MCR dicts) of `el`'s subtree, not
 * descending into a nested Figure: a nested Figure's MCIDs are its own.
 * Depth-bounded like collectLeafMcids.
 */
export function ownFigureMcids(doc: PDFDocument, el: PDFDict, isFigure: (d: PDFDict) => boolean, maxDepth = 8, out: number[] = []): number[] {
  if (maxDepth <= 0) return out;
  const k = el.get(PDFName.of('K'));
  const items: PDFObject[] = k instanceof PDFArray ? k.asArray() : k ? [k] : [];
  for (const item of items) {
    const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
    if (resolved instanceof PDFNumber) out.push(resolved.asNumber());
    else if (resolved instanceof PDFDict) {
      const mcid = resolved.get(PDFName.of('MCID'));
      if (mcid instanceof PDFNumber) out.push(mcid.asNumber());
      else if (!isFigure(resolved)) ownFigureMcids(doc, resolved, isFigure, maxDepth - 1, out);
    }
  }
  return out;
}

function readAlt(dict: PDFDict): string | null {
  const entry = dict.get(PDFName.of('Alt'));
  if (entry instanceof PDFString) return entry.decodeText();
  if (entry instanceof PDFHexString) return entry.decodeText();
  return null;
}

/**
 * Every /Figure struct element across the whole document: stable ref,
 * page, bbox (reusing extractStructureTagsForPage's own per-page walk --
 * the same geometry QC's "Review structure tags" page already relies on),
 * current /Alt, nearest caption text (findNearbyCaptionText), and its own
 * leaf MCID set. A Figure with no MCID content at all is omitted rather
 * than fabricated -- same convention extractStructureTagsForPage itself
 * documents.
 */
export function listFiguresInDoc(doc: PDFDocument): FigureReviewItem[] {
  const found: Array<{ el: ReturnType<typeof extractStructureTagsForPage>[number]; dict: PDFDict }> = [];
  const pageCount = doc.getPageCount();
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const elements = extractStructureTagsForPage(doc, pageNumber).filter((el) => el.tag === 'Figure');
    for (const el of elements) {
      const ref = resolveElementRef(doc, el.elementId);
      const dict = ref ? doc.context.lookup(ref) : null;
      if (dict instanceof PDFDict) found.push({ el, dict });
    }
  }
  // A nested Figure is any listed Figure, or any element tagged /Figure.
  const figureDicts = new Set<PDFDict>(found.map((f) => f.dict));
  const isFigure = (d: PDFDict): boolean => {
    if (figureDicts.has(d)) return true;
    const s = d.get(PDFName.of('S'));
    return s instanceof PDFName && s.decodeText() === 'Figure';
  };
  return found.map(({ el, dict }) => ({
    ref: el.elementId,
    pageNumber: el.pageNumber,
    bbox: el.bbox,
    alt: readAlt(dict),
    caption: findNearbyCaptionText(doc, el.pageNumber, el.bbox),
    mcids: pdfStructureWriterService.collectLeafMcids(doc, dict),
    ownMcids: ownFigureMcids(doc, dict, isFigure),
  }));
}

export interface FigureAltWriteResult {
  success: boolean;
  error?: string;
  before: string | null;
}

/**
 * Writes /Alt directly on the struct element `ref` resolves to -- no
 * imageId/page+index search (unlike pdfModifierService.setAltText): the
 * caller already has the exact element from listFiguresInDoc, so there is
 * nothing to look for. Always overwrites any existing value -- see
 * pdfModifierService.setAltTextOnElement's own doc comment for why no
 * allowReplaceExisting guard applies to an explicit human reviewer edit.
 */
export function writeFigureAlt(doc: PDFDocument, ref: string, altText: string): FigureAltWriteResult {
  const elementRef = resolveElementRef(doc, ref);
  if (!elementRef) return { success: false, error: `"${ref}" is not a valid struct element ref`, before: null };

  const dict = doc.context.lookup(elementRef);
  if (!(dict instanceof PDFDict)) return { success: false, error: `"${ref}" does not resolve to a struct element`, before: null };

  const sVal = dict.get(PDFName.of('S'));
  const tag = sVal?.toString().replace(/^\//, '');
  if (tag !== 'Figure') {
    return { success: false, error: `"${ref}" is a /${tag ?? 'unknown'} element, not a Figure`, before: null };
  }

  const before = readAlt(dict);
  pdfModifierService.setAltTextOnElement(dict, altText);
  return { success: true, before };
}
