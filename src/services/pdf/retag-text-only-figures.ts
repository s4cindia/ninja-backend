/**
 * Retag Text-Only Figures
 *
 * QC finding (2026-12-13): on real Seam-C-tagged documents, the large
 * majority of /Figure struct elements with no alt text turn out to be
 * small text runs (a label, a number, a short caption fragment) that the
 * zone detector boxed as "figure" even though there's no image or vector
 * content under them at all -- reproduced independently on two separate
 * Seam-C-tagged samples, so this looks like a real pipeline pattern, not
 * one document's quirk.
 *
 * struct-tree-builder.ts already retags a Figure zone in place when its
 * text reads as whole-document body prose (isBodyProse, same size as the
 * rest of the book's running text) -- that path is narrow by design and
 * left untouched here. This pass is the general catch-all for everything
 * that slips past it: ANY /Figure whose content is text-only (no image
 * XObject, no vector paint, anywhere under it) gets retagged into what it
 * actually is -- merged into a nearby /P, /Caption or /Lbl when one is
 * close enough, or standing alone as its own /P (or /Span when it sits
 * embedded inside some other element's area with nothing suitable to
 * merge into). A genuinely large text block never merges, even next to a
 * mergeable neighbor -- that's a mis-tagged paragraph, not a stray label.
 *
 * Runs once, directly on the struct tree buildStructTreeFromZones just
 * produced (see seam-c-tag.service.ts) -- never on a document that was
 * already tagged before this job touched it, since tagPdf itself refuses
 * to run at all in that case (SEAM_C_ALREADY_TAGGED).
 */
import { PDFDict, PDFName, type PDFDocument } from 'pdf-lib';
import { extractStructureTagsForPage, resolveElementRef } from './structure-tag-inventory.service';
import type { StructureTagElement, StructureTagBoundingBox } from './structure-tag-inventory.service';
import { decodePageContent, mcidHasImageOrVectorContent, extractMcidText } from './pdf-content-stream-io';
import { pdfStructureWriterService } from './pdf-structure-writer.service';

export interface RetagTextOnlyFiguresResult {
  retaggedCount: number;
  mergedCount: number;
  standaloneCount: number;
  pagesAffected: number[];
}

/** A text run long enough to read like a standalone paragraph, not a
 *  label/caption fragment -- never merged into a neighbor regardless of
 *  adjacency. */
const LARGE_TEXT_BLOCK_CHARS = 60;

/** How close (in PDF points) a text-only Figure needs to sit to a /P,
 *  /Caption or /Lbl to merge into it -- a label/number genuinely
 *  belonging to that element rather than just being nearby on a busy
 *  page. Local to this pass, not shared with multi-panel-figure-grouping.ts's
 *  own caption-gap constant -- same order of magnitude, different meaning. */
const MERGE_GAP_TOLERANCE_PT = 40;

const MERGEABLE_TAGS: ReadonlySet<string> = new Set(['P', 'Caption', 'Lbl']);

function overlaps(a: StructureTagBoundingBox, b: StructureTagBoundingBox): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** 0 when the boxes overlap; otherwise the larger of the horizontal/vertical gap between them. */
function gapBetween(a: StructureTagBoundingBox, b: StructureTagBoundingBox): number {
  const horizGap = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width);
  const vertGap = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height);
  return Math.max(horizGap, vertGap, 0);
}

export function retagTextOnlyFigures(doc: PDFDocument): RetagTextOnlyFiguresResult {
  const result: RetagTextOnlyFiguresResult = { retaggedCount: 0, mergedCount: 0, standaloneCount: 0, pagesAffected: [] };
  if (!doc.catalog.get(PDFName.of('StructTreeRoot'))) return result;

  const affectedPages = new Set<number>();
  const pageCount = doc.getPageCount();

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const pageTags = extractStructureTagsForPage(doc, pageNumber);
    const figures = pageTags.filter((e) => e.tag === 'Figure');
    if (figures.length === 0) continue;

    const content = decodePageContent(doc, pageNumber);
    if (!content) continue;

    for (const fig of figures) {
      const figRef = resolveElementRef(doc, fig.elementId);
      if (!figRef) continue;
      const figDict = doc.context.lookup(figRef);
      if (!(figDict instanceof PDFDict)) continue;

      const mcids = pdfStructureWriterService.collectLeafMcids(doc, figDict);
      if (mcids.length === 0) continue;

      // Any image or vector-paint content anywhere under this Figure --
      // including a bundled second MCID alongside a text label -- keeps it
      // a Figure. It needs alt text, not a retag.
      if (mcids.some((m) => mcidHasImageOrVectorContent(content, m))) continue;

      const combinedText = mcids.map((m) => extractMcidText(content, m)).join(' ').trim();
      if (combinedText.length === 0) continue; // defensive -- struct-tree-builder's own empty-shell drop should already have caught this

      if (combinedText.length >= LARGE_TEXT_BLOCK_CHARS) {
        pdfStructureWriterService.renameElement(doc, figRef, 'P');
        result.standaloneCount++;
        result.retaggedCount++;
        affectedPages.add(pageNumber);
        continue;
      }

      const mergeTarget = nearestMergeTarget(fig, pageTags);
      if (mergeTarget) {
        const targetRef = resolveElementRef(doc, mergeTarget.elementId);
        const merged = targetRef ? pdfStructureWriterService.mergeElementInto(doc, figRef, targetRef, pageNumber) : false;
        if (merged) {
          result.mergedCount++;
          result.retaggedCount++;
          affectedPages.add(pageNumber);
          continue;
        }
        // The merge primitive declined (shouldn't normally happen) -- don't
        // leave it a Figure, fall back to standing alone instead.
        pdfStructureWriterService.renameElement(doc, figRef, 'P');
        result.standaloneCount++;
        result.retaggedCount++;
        affectedPages.add(pageNumber);
        continue;
      }

      const embedded = pageTags.some((e) => e.elementId !== fig.elementId && overlaps(fig.bbox, e.bbox));
      pdfStructureWriterService.renameElement(doc, figRef, embedded ? 'Span' : 'P');
      result.standaloneCount++;
      result.retaggedCount++;
      affectedPages.add(pageNumber);
    }
  }

  result.pagesAffected = [...affectedPages].sort((a, b) => a - b);
  return result;
}

function nearestMergeTarget(fig: StructureTagElement, pageTags: StructureTagElement[]): StructureTagElement | null {
  let best: StructureTagElement | null = null;
  let bestGap = Infinity;
  for (const candidate of pageTags) {
    if (candidate.elementId === fig.elementId || !MERGEABLE_TAGS.has(candidate.tag)) continue;
    const gap = gapBetween(fig.bbox, candidate.bbox);
    if (gap <= MERGE_GAP_TOLERANCE_PT && gap < bestGap) {
      bestGap = gap;
      best = candidate;
    }
  }
  return best;
}
