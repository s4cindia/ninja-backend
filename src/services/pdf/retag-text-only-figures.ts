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
 * actually is. A Figure the build lists as holding a drawing
 * (options.drawnFigures) is real whatever its MCIDs hold: Seam-C marks every
 * painted path an Artifact, so a labelled diagram's Figure holds only text.
 * The cases:
 *   1. A label sitting near a real (image/vector) Figure becomes part of
 *      THAT Figure's own content -- its eventual alt text should cover the
 *      label, not a nearby paragraph.
 *   2. Otherwise, it merges into a /P, /Caption or /Lbl only when it both
 *      overlaps that element's own box AND sits on one of that element's
 *      own rendered text lines (baseline match) -- not merely nearby. A
 *      label floating in the gap between two wrapped lines of a paragraph,
 *      or past its last line, must never be read as if it were part of
 *      that paragraph's own sentence.
 *   3. Otherwise it stands alone as its own /P (or /Span when it sits
 *      embedded inside some other element's area with nothing suitable to
 *      merge into).
 * A genuinely large text block never merges into anything, regardless of
 * what's nearby -- that's a mis-tagged paragraph, not a stray label.
 *
 * Runs once, directly on the struct tree buildStructTreeFromZones just
 * produced (see seam-c-tag.service.ts) -- never on a document that was
 * already tagged before this job touched it, since tagPdf itself refuses
 * to run at all in that case (SEAM_C_ALREADY_TAGGED).
 */
import { PDFDict, PDFName, PDFNumber, PDFRef, PDFArray, type PDFDocument, type PDFObject } from 'pdf-lib';
import { extractStructureTagsForPage, resolveElementRef } from './structure-tag-inventory.service';
import type { StructureTagElement, StructureTagBoundingBox } from './structure-tag-inventory.service';
import { decodePageContent, mcidHasImageOrVectorContent, extractMcidText } from './pdf-content-stream-io';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { locateMcidBoundingBoxes, locateMcidTextBaselines, tokenizeContent, type ContentTokens } from './mcid-bounding-box';

export interface RetagTextOnlyFiguresResult {
  retaggedCount: number;
  /** Merged into a nearby real (image/vector) Figure -- the label becomes that Figure's own content. */
  mergedIntoFigureCount: number;
  /** Merged into a /P, /Caption or /Lbl it overlaps and shares a text line with. */
  mergedIntoTextCount: number;
  standaloneCount: number;
  pagesAffected: number[];
}

/** A text run long enough to read like a standalone paragraph, not a
 *  label/caption fragment -- never merged into a neighbor regardless of
 *  adjacency, including a nearby real Figure. */
const LARGE_TEXT_BLOCK_CHARS = 60;

/** How close (in PDF points) a text-only Figure needs to sit to another,
 *  real (image/vector) Figure to be treated as that Figure's own label.
 *  Local to this pass, not shared with multi-panel-figure-grouping.ts's own
 *  caption-gap constant -- same order of magnitude, different meaning. */
const FIGURE_MERGE_GAP_TOLERANCE_PT = 40;

/** How close (in PDF points) two baselines need to be to count as "the same
 *  text line" -- tight enough to reject a different line of the same
 *  paragraph, generous enough to absorb float rounding from the CTM/Tm walk. */
const BASELINE_OVERLAP_TOLERANCE_PT = 3;

const MERGEABLE_TEXT_TAGS: ReadonlySet<string> = new Set(['P', 'Caption', 'Lbl']);

function overlaps(a: StructureTagBoundingBox, b: StructureTagBoundingBox): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** 0 when the boxes overlap; otherwise the larger of the horizontal/vertical gap between them. */
function gapBetween(a: StructureTagBoundingBox, b: StructureTagBoundingBox): number {
  const horizGap = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width);
  const vertGap = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height);
  return Math.max(horizGap, vertGap, 0);
}

function flatten(map: Map<number, number[]>): number[] {
  return [...map.values()].flat();
}

export interface RetagTextOnlyFiguresOptions {
  /**
   * Figures (elementId) that hold a drawing their MCIDs don't show: Seam-C
   * marks every painted path an Artifact, so a labelled vector diagram's
   * Figure holds only its labels. struct-tree-builder lists them
   * (BuildResult.drawnFigureIds); they are real figures here.
   */
  drawnFigures?: ReadonlySet<string>;
}

export function retagTextOnlyFigures(doc: PDFDocument, options: RetagTextOnlyFiguresOptions = {}): RetagTextOnlyFiguresResult {
  const result: RetagTextOnlyFiguresResult = {
    retaggedCount: 0,
    mergedIntoFigureCount: 0,
    mergedIntoTextCount: 0,
    standaloneCount: 0,
    pagesAffected: [],
  };
  if (!doc.catalog.get(PDFName.of('StructTreeRoot'))) return result;

  const affectedPages = new Set<number>();
  const pageCount = doc.getPageCount();

  const mcidsOfElement = (elementId: string): number[] => {
    const ref = resolveElementRef(doc, elementId);
    const dict = ref ? doc.context.lookup(ref) : null;
    return dict instanceof PDFDict ? pdfStructureWriterService.collectLeafMcids(doc, dict) : [];
  };

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const pageTags = extractStructureTagsForPage(doc, pageNumber);
    const figures = pageTags.filter((e) => e.tag === 'Figure');
    if (figures.length === 0) continue;

    const content = decodePageContent(doc, pageNumber);
    if (!content) continue;
    const tokens = tokenizeContent(content);

    // Classify every Figure on this page up front: a "real" Figure (image or
    // vector-paint content anywhere under it) is a possible merge target for
    // a nearby label; everything else is this pass's own retag candidate.
    const realFigures: StructureTagElement[] = [];
    const candidates: Array<{ fig: StructureTagElement; mcids: number[]; combinedText: string }> = [];
    for (const fig of figures) {
      const mcids = mcidsOfElement(fig.elementId);
      if (mcids.length === 0) continue;
      if (options.drawnFigures?.has(fig.elementId) || mcids.some((m) => mcidHasImageOrVectorContent(content, m))) {
        realFigures.push(fig);
        continue;
      }
      const combinedText = mcids.map((m) => extractMcidText(content, m)).join(' ').trim();
      if (combinedText.length === 0) continue; // defensive -- struct-tree-builder's own empty-shell drop should already have caught this
      candidates.push({ fig, mcids, combinedText });
    }
    if (candidates.length === 0) continue;

    const textTargets = pageTags.filter((e) => MERGEABLE_TEXT_TAGS.has(e.tag));

    for (const { fig, mcids, combinedText } of candidates) {
      const figRef = resolveElementRef(doc, fig.elementId);
      if (!figRef) continue;

      if (combinedText.length >= LARGE_TEXT_BLOCK_CHARS) {
        pdfStructureWriterService.renameElement(doc, figRef, 'P');
        result.standaloneCount++;
        result.retaggedCount++;
        affectedPages.add(pageNumber);
        continue;
      }

      // 1 -- a real Figure nearby: this label is really part of ITS content.
      const figureTarget = nearestWithinGap(fig, realFigures, FIGURE_MERGE_GAP_TOLERANCE_PT);
      if (figureTarget) {
        const targetRef = resolveElementRef(doc, figureTarget.elementId);
        if (targetRef && pdfStructureWriterService.mergeElementInto(doc, figRef, targetRef, pageNumber)) {
          reorderKidsByReadingOrder(doc, targetRef, content, tokens);
          result.mergedIntoFigureCount++;
          result.retaggedCount++;
          affectedPages.add(pageNumber);
          continue;
        }
      }

      // 2 -- a /P, /Caption or /Lbl, but only when this fragment overlaps it
      // AND sits on one of its own actual rendered text lines.
      const fragmentBaselines = flatten(locateMcidTextBaselines(content, new Set(mcids), { tokens }));
      const textTarget = textTargets.find((t) => {
        if (!overlaps(fig.bbox, t.bbox)) return false;
        const targetMcids = mcidsOfElement(t.elementId);
        if (targetMcids.length === 0) return false;
        const targetBaselines = flatten(locateMcidTextBaselines(content, new Set(targetMcids), { tokens }));
        return fragmentBaselines.some((fy) => targetBaselines.some((ty) => Math.abs(fy - ty) <= BASELINE_OVERLAP_TOLERANCE_PT));
      });
      if (textTarget) {
        const targetRef = resolveElementRef(doc, textTarget.elementId);
        if (targetRef && pdfStructureWriterService.mergeElementInto(doc, figRef, targetRef, pageNumber)) {
          reorderKidsByReadingOrder(doc, targetRef, content, tokens);
          result.mergedIntoTextCount++;
          result.retaggedCount++;
          affectedPages.add(pageNumber);
          continue;
        }
      }

      // 3 -- stand alone.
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

function nearestWithinGap(fig: StructureTagElement, pool: StructureTagElement[], tolerancePt: number): StructureTagElement | null {
  let best: StructureTagElement | null = null;
  let bestGap = Infinity;
  for (const candidate of pool) {
    if (candidate.elementId === fig.elementId) continue;
    const gap = gapBetween(fig.bbox, candidate.bbox);
    if (gap <= tolerancePt && gap < bestGap) {
      bestGap = gap;
      best = candidate;
    }
  }
  return best;
}

/**
 * Puts a just-merged-into target's own /K back in real reading order
 * (device-space top-to-bottom, then left-to-right) -- mergeElementInto
 * always prepends the moved content to the front, which is wrong the moment
 * a label can land anywhere relative to a multi-line target's existing
 * kids (e.g. a figure's own label merging in after a page's real Figures,
 * or a mid-paragraph fragment that belongs between two existing lines, not
 * before the first one). Reorders only the target's own direct kids --
 * never touches anything else in the tree.
 */
function reorderKidsByReadingOrder(doc: PDFDocument, targetRef: PDFRef, content: string, tokens: ContentTokens): void {
  const target = doc.context.lookup(targetRef);
  if (!(target instanceof PDFDict)) return;
  const kArray = target.get(PDFName.of('K'));
  if (!(kArray instanceof PDFArray) || kArray.size() < 2) return;

  const mcidsOfKid = (item: PDFObject): number[] => {
    const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
    if (resolved instanceof PDFNumber) return [resolved.asNumber()];
    if (resolved instanceof PDFDict) {
      const mcr = resolved.get(PDFName.of('MCID'));
      if (mcr instanceof PDFNumber) return [mcr.asNumber()];
      return pdfStructureWriterService.collectLeafMcids(doc, resolved);
    }
    return [];
  };

  const keyOf = (item: PDFObject): { y: number; x: number } => {
    const mcids = mcidsOfKid(item);
    if (mcids.length === 0) return { y: -Infinity, x: Infinity };
    const mcidSet = new Set(mcids);
    const baselines = flatten(locateMcidTextBaselines(content, mcidSet, { tokens }));
    const boxes = locateMcidBoundingBoxes(content, mcidSet, { tokens, allowSinglePointBoxes: true });
    const boxValues = [...boxes.values()];
    const topY = baselines.length > 0 ? Math.max(...baselines) : (boxValues.length > 0 ? Math.max(...boxValues.map((b) => b.maxY)) : -Infinity);
    const leftX = boxValues.length > 0 ? Math.min(...boxValues.map((b) => b.minX)) : Infinity;
    return { y: topY, x: leftX };
  };

  const keyed = kArray.asArray().map((item) => ({ item, key: keyOf(item) }));
  // Descending Y (higher device-space Y reads first, top of page), then
  // ascending X (left reads before right) as a tiebreak on the same line.
  keyed.sort((a, b) => (b.key.y - a.key.y) || (a.key.x - b.key.x));
  target.set(PDFName.of('K'), doc.context.obj(keyed.map((k) => k.item) as PDFObject[]));
}
