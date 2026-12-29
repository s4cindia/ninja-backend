/**
 * Multi-Panel Figure Grouping Detection
 *
 * QC finding (2026-12-13): a single numbered figure made of several
 * photos/drawings, each with its own small printed label underneath, gets
 * auto-tagged as several separate /Figure struct elements -- each one its
 * own MATTERHORN-13-001 (missing alt text) issue, with no way to draft one
 * alt text that covers the whole thing. This detects the real struct-tree
 * shape (several sibling Figures, same immediate parent, same page, none
 * with alt text yet, roughly the same size, geometrically close to each
 * other) AND requires a shared /Caption naming the group -- the real
 * safety gate against false-merging two genuinely unrelated adjacent
 * figures. A same-parent/same-page/no-alt/nearby/similar-size match alone
 * is not enough; a candidate cluster with no findable shared caption is
 * left out rather than guessed at.
 *
 * Deliberately NOT built on duplicate-figure-tiles.ts's own matching
 * signal (byte-identical /Alt text) -- these panels have no alt text yet
 * at all, so there's nothing to compare for equality. The struct-tree walk
 * (findFigureParents/childRefsOf) and per-page Figure bbox extraction are
 * reused from there; only the match predicate is new. Kept free of any
 * dependency on ai-analysis.service.ts (which is what actually computes a
 * caption's real text, via findNearbyCaptionText) so image-extractor.service.ts
 * -- a much lower-level module -- can call this without a circular import;
 * the caller resolves each candidate cluster's real caption text itself.
 */
import { PDFDict, type PDFDocument, PDFRef } from 'pdf-lib';
import { extractStructureTagsForPage, resolveElementRef } from './structure-tag-inventory.service';
import type { StructureTagBoundingBox } from './structure-tag-inventory.service';
import { findFigureParents, childRefsOf, readAltText } from './duplicate-figure-tiles';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { decodePageContent } from './pdf-content-stream-io';

export interface MultiPanelFigureCluster {
  pageNumber: number;
  parentRef: PDFRef;
  /** Every panel's own /Figure ref, in the parent's real /K order. */
  figureRefs: PDFRef[];
  /** Each panel's own bbox, same order as figureRefs. */
  figureBboxes: StructureTagBoundingBox[];
  /** The whole cluster's own bounding box. */
  unionBbox: StructureTagBoundingBox;
  /** The shared /Caption naming the whole numbered figure (e.g. "FIGURE N-M") -- the group-forming gate. Never empty; a cluster with none found is dropped before this type is ever constructed. */
  groupCaptionText: string;
  /** Each panel's own nearby label text (e.g. "A", "Top left"), same order as figureRefs -- '' when a panel has no findable label of its own, distinct from groupCaptionText. */
  panelLabels: string[];
}

// A near-duplicate of ai-analysis.service.ts's own findNearbyCaptionText,
// kept local rather than imported: image-extractor.service.ts (the real
// consumer of this module, via figureGroupKey) and ai-analysis.service.ts
// already import FROM each other in the other direction, so importing
// ai-analysis.service.ts here would create a cycle. Same adjacency rule
// (horizontal overlap, small vertical gap) and the same single-point-bbox
// allowance -- see that function's own doc comment for why the `< 0` check
// matters.
const MAX_CAPTION_VERTICAL_GAP_PT = 40;

interface CaptionCandidate {
  elementId: string;
  bbox: StructureTagBoundingBox;
}

function nearestCaption(
  bbox: StructureTagBoundingBox,
  candidates: CaptionCandidate[]
): CaptionCandidate | null {
  const inRange = candidates.filter((c) => {
    const horizontalOverlap = Math.min(bbox.x + bbox.width, c.bbox.x + c.bbox.width) - Math.max(bbox.x, c.bbox.x);
    if (horizontalOverlap < 0) return false;
    const verticalGap = Math.max(bbox.y, c.bbox.y) - Math.min(bbox.y + bbox.height, c.bbox.y + c.bbox.height);
    return verticalGap <= MAX_CAPTION_VERTICAL_GAP_PT;
  });
  if (inRange.length === 0) return null;
  // Closest by vertical gap -- several captions can be "in range" on a
  // page packed with panels; the nearest one is overwhelmingly more likely
  // to be the one that actually belongs to this bbox.
  inRange.sort((a, b) => {
    const gapA = Math.max(bbox.y, a.bbox.y) - Math.min(bbox.y + bbox.height, a.bbox.y + a.bbox.height);
    const gapB = Math.max(bbox.y, b.bbox.y) - Math.min(bbox.y + bbox.height, b.bbox.y + b.bbox.height);
    return gapA - gapB;
  });
  return inRange[0];
}

function readCaptionText(doc: PDFDocument, pageNumber: number, elementId: string): string {
  const ref = resolveElementRef(doc, elementId);
  const dict = ref ? doc.context.lookup(ref) : null;
  if (!(dict instanceof PDFDict)) return '';

  // Only this page's references: MCIDs are numbered per page.
  const mcids = pdfStructureWriterService.leafMcidsOnPage(doc, dict, pageNumber);
  if (mcids.length === 0) return '';
  const content = decodePageContent(doc, pageNumber);
  if (!content) return '';

  return mcids.map((mcid) => pdfStructureWriterService.extractReadableTextInSpan(content, mcid)).join(' ').trim();
}

// Panels of one numbered figure are roughly the same size -- a same-parent,
// same-page sibling many times larger or smaller is some other, unrelated
// Figure that merely happens to share a struct parent (QC finding
// (2026-12-13): a large background Figure and a cluster of small icon
// Figures can genuinely share one struct parent). Candidates outside this
// ratio of the group's own median area never cluster together.
const MIN_AREA_RATIO_TO_MEDIAN = 0.2;
const MAX_AREA_RATIO_TO_MEDIAN = 5;

// How far apart (in PDF points) two candidate panels' boxes can be and
// still cluster as one group -- generous enough to bridge a multi-row grid
// of panels without reaching all the way to an unrelated figure elsewhere
// on the page. This is a heuristic, not derived from a labeled dataset --
// the real safety net is the caller's own shared-caption check, not this
// number.
const ADJACENCY_TOLERANCE_PT = 100;

function area(b: StructureTagBoundingBox): number {
  return Math.max(b.width, 0.01) * Math.max(b.height, 0.01);
}

function median(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function boxesWithinTolerance(a: StructureTagBoundingBox, b: StructureTagBoundingBox, tolerance: number): boolean {
  const aMinX = a.x - tolerance, aMaxX = a.x + a.width + tolerance;
  const aMinY = a.y - tolerance, aMaxY = a.y + a.height + tolerance;
  const bMinX = b.x, bMaxX = b.x + b.width;
  const bMinY = b.y, bMaxY = b.y + b.height;
  return aMinX < bMaxX && aMaxX > bMinX && aMinY < bMaxY && aMaxY > bMinY;
}

function unionOf(boxes: StructureTagBoundingBox[]): StructureTagBoundingBox {
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.width));
  const maxY = Math.max(...boxes.map((b) => b.y + b.height));
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
    // Every box in a cluster is on the same page (see the per-page loop
    // this is only ever called from), so they share one real pageWidth/
    // pageHeight -- any member's own value is the document's own real one.
    pageWidth: boxes[0].pageWidth,
    pageHeight: boxes[0].pageHeight,
  };
}

/**
 * Only clusters with a findable shared caption -- same parent/page, no alt
 * text yet, similar size, geometrically close, AND a /Caption naming the
 * whole group. A candidate cluster with no findable caption is dropped
 * entirely rather than returned as a lower-confidence result -- see this
 * module's own doc comment for why that's the real safety net, not the
 * adjacency/size heuristics above it.
 *
 * Same per-page yield idiom as findDuplicateFigureTiles (duplicate-figure-tiles.ts):
 * a document-wide loop that can run long on a large page count yields after
 * every page rather than blocking the event loop for one uninterrupted
 * stretch.
 */
export async function findMultiPanelFigureClusters(
  doc: PDFDocument,
  pageRange?: { start: number; end: number }
): Promise<MultiPanelFigureCluster[]> {
  const figureParents = findFigureParents(doc);
  if (figureParents.size === 0) return [];

  const results: MultiPanelFigureCluster[] = [];
  // Scoped to the caller's own page range (image-extractor.service.ts's
  // extractImages passes its own startPage/endPage) rather than always the
  // whole document -- extractImages is called from many places, several
  // per audit run, and a full per-page struct-tag scan on every call would
  // multiply real cost on a large document for no benefit when only a
  // handful of pages were actually requested. findFigureParents above
  // still walks the whole struct tree regardless -- that part is
  // unavoidable (a real parent can only be found from the root), and the
  // same cost extractImages' own precomputedFigures already always pays.
  const startPage = pageRange?.start ?? 1;
  const endPage = pageRange?.end ?? doc.getPageCount();

  for (let pageNumber = startPage; pageNumber <= endPage; pageNumber++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pageTags = extractStructureTagsForPage(doc, pageNumber);
    const figuresOnPage = pageTags.filter((e) => e.tag === 'Figure');
    if (figuresOnPage.length < 2) continue;
    const captionsOnPage: CaptionCandidate[] = pageTags
      .filter((e) => e.tag === 'Caption')
      .map((e) => ({ elementId: e.elementId, bbox: e.bbox }));

    interface Entry {
      ref: PDFRef;
      bbox: StructureTagBoundingBox;
      parentKey: string;
      parentRef: PDFRef;
      parentDict: PDFDict;
    }
    const entries: Entry[] = [];
    for (const f of figuresOnPage) {
      const ref = resolveElementRef(doc, f.elementId);
      if (!ref) continue;
      const parentInfo = figureParents.get(ref.toString());
      if (!parentInfo) continue;
      const dict = doc.context.lookup(ref);
      if (!(dict instanceof PDFDict)) continue;
      // Only candidates with no alt text yet -- an already-described panel
      // is never folded into a group: nothing to gain, and a real risk of
      // disturbing a correct existing description.
      if (readAltText(dict) !== null) continue;
      entries.push({
        ref,
        bbox: f.bbox,
        parentKey: parentInfo.parentRef.toString(),
        parentRef: parentInfo.parentRef,
        parentDict: parentInfo.parentDict,
      });
    }
    if (entries.length < 2) continue;

    // Group by parent first -- panels of one numbered figure always share
    // an immediate struct-tree parent.
    const byParent = new Map<string, Entry[]>();
    for (const e of entries) {
      const list = byParent.get(e.parentKey) ?? [];
      list.push(e);
      byParent.set(e.parentKey, list);
    }

    for (const parentEntries of byParent.values()) {
      if (parentEntries.length < 2) continue;

      const areas = parentEntries.map((e) => area(e.bbox));
      const medianArea = median(areas);
      const sizeFiltered = parentEntries.filter((_, i) => {
        const ratio = areas[i] / medianArea;
        return ratio >= MIN_AREA_RATIO_TO_MEDIAN && ratio <= MAX_AREA_RATIO_TO_MEDIAN;
      });
      if (sizeFiltered.length < 2) continue;

      const parentIdx = sizeFiltered.map((_, i) => i);
      const find = (i: number): number => (parentIdx[i] === i ? i : (parentIdx[i] = find(parentIdx[i])));
      const union = (i: number, j: number): void => {
        const a = find(i);
        const b = find(j);
        if (a !== b) parentIdx[a] = b;
      };
      for (let i = 0; i < sizeFiltered.length; i++) {
        for (let j = i + 1; j < sizeFiltered.length; j++) {
          if (boxesWithinTolerance(sizeFiltered[i].bbox, sizeFiltered[j].bbox, ADJACENCY_TOLERANCE_PT)) {
            union(i, j);
          }
        }
      }
      const clusters = new Map<number, number[]>();
      for (let i = 0; i < sizeFiltered.length; i++) {
        const root = find(i);
        const list = clusters.get(root) ?? [];
        list.push(i);
        clusters.set(root, list);
      }

      for (const indices of clusters.values()) {
        if (indices.length < 2) continue;
        const clusterEntries = indices.map((i) => sizeFiltered[i]);
        const orderedChildKeys = childRefsOf(doc, clusterEntries[0].parentDict).map((r) => r.toString());
        clusterEntries.sort(
          (x, y) => orderedChildKeys.indexOf(x.ref.toString()) - orderedChildKeys.indexOf(y.ref.toString())
        );

        const unionBbox = unionOf(clusterEntries.map((e) => e.bbox));
        const groupCaption = nearestCaption(unionBbox, captionsOnPage);
        const groupCaptionText = groupCaption ? readCaptionText(doc, pageNumber, groupCaption.elementId) : '';
        // The real safety gate: no findable shared caption naming the
        // whole group means this is NOT confidently one logical figure --
        // leave it out (today's existing per-panel issues apply) rather
        // than guess.
        if (!groupCaptionText) continue;

        // Each panel's own label, if any -- excludes the group caption
        // element itself so a panel sitting right next to it doesn't just
        // repeat the whole group's own name as its "individual" label.
        const captionsExcludingGroup = captionsOnPage.filter((c) => c.elementId !== groupCaption!.elementId);
        const panelLabels = clusterEntries.map((e) => {
          const candidate = nearestCaption(e.bbox, captionsExcludingGroup);
          return candidate ? readCaptionText(doc, pageNumber, candidate.elementId) : '';
        });

        results.push({
          pageNumber,
          parentRef: clusterEntries[0].parentRef,
          figureRefs: clusterEntries.map((e) => e.ref),
          figureBboxes: clusterEntries.map((e) => e.bbox),
          unionBbox,
          groupCaptionText,
          panelLabels,
        });
      }
    }
  }

  return results;
}
