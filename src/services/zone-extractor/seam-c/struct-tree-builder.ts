import {
  PDFDocument, PDFName, PDFNumber, PDFString, PDFRef, PDFArray, PDFDict, PDFRawStream, PDFObject, PDFStream, PDFPageLeaf, type PDFPage,
  decodePDFRawStream,
} from 'pdf-lib';
import { synthesizeReadingOrder, findColumnGutters, splitZonesAtTextGutters, splitZoneAtGutters, type OrderableZone, type PageTextBoxes, type TextBox } from './reading-order';
import { tagOrderedZones, assembleHierarchy, type StructNode, type TaggedZone } from './hierarchy';
import { canonicalToTag } from './canonical-to-tag';
import { RUNNING_HEAD_BANDS, PAGE_NUMBER_TEXT } from './pagination-text';
import { contentGeometryByMcid, type McidGeometryItem, type McidAssignment, tokenize, tagContentStream, findUnzonedTextLines, zoneTexts, zoneTextLines, textSizeHistogram, paintedPathBoxes, type PaintedPathBox, type FormBoxResolver, type ZoneBand, type UnzonedTextLine, type ZoneTextStats } from './content-stream';
import { mcidHasImageOrVectorContent, extractMcidText, looksLikeProductionStamp, retagMcidToArtifact } from '../../pdf/pdf-content-stream-io';
import { pageFontTraits, type FontTraits } from '../../pdf/pdf-font-traits';
import { logger } from '../../../lib/logger';
import { bandLineVerdicts } from '../../pdf/artifact-pagination';
import { isHeaderFooterStamp } from '../../pdf/alt-text-furniture';
import { pagePropertyMcids } from '../../pdf/table-content-tagger';
import { classifyPathOnlyFigureGeometry, countPathOnlyKinds, leadingTextByMcid, type Box, type PathOnlyFigureKind, type PathOnlyFigureText, type PathOnlyFigureVerdict } from '../../pdf/path-only-figure-rule';

// Seam C — Phase 2b/2c: build a /StructTreeRoot from detector zones.
//
// Given an untagged PDFDocument + its detected zones, this:
//   1. synthesizes reading order and assembles the container forest (Phase 1/2a),
//   2. for each page, rewrites the content stream with MCID marked content
//      (Phase 2c), assigning each zone's text a unique MCID,
//   3. writes a StructElem tree whose leaves' /K reference those MCIDs, plus
//      /MarkInfo, /ParentTree and per-page /StructParents.
//
// Coordinate reconciliation: detector bbox is top-left {x,y,w,h} from the
// CropBox's top-left corner; a page's content space is bottom-left, so a
// zone's device-space band is zoneToDevice's [cropTop-(y+h), cropTop-y].
//
// Scope: the Phase-2 spike targets simple single-column PDFs (see content-stream.ts).

export interface BuildResult {
  elements: number;
  mcids: number;
  pages: number;
  /**
   * Per-zoneType tally of zones dropped for having no bound content (see the
   * 'block' case in build()). Callers that tally raw detected zones by type
   * (e.g. SeamCTagService's elementCounts) should subtract this, or the count
   * over-reports zones that never actually made it into the struct tree.
   */
  droppedZoneCounts: Record<string, number>;
  /** Paragraph zones made for body text the detector left in no zone
   *  (paragraphZonesForUnzonedText); not part of droppedZoneCounts. */
  unzonedParagraphZones: number;
  /** Header/footer zones made for page-band text the detector left in no zone
   *  (bandZonesForUnzonedText), judged like the detector's own; also counted in headerFooterZones. */
  unzonedBandZones?: number;
  /** Section-header zones in a page band whose text recurs as a running head, tagged as Artifacts. */
  runningHeadZones: number;
  /** Text zones in a page band holding only a page number, tagged as Artifacts. */
  pageNumberZones?: number;
  /**
   * The detector's header/footer zones by outcome (headerFooterZoneVerdicts):
   * kept as Artifacts (all pagination, or no text), made paragraphs (no
   * pagination), split (a paragraph plus a zone per pagination line), and kept
   * as Artifacts because their text is in a two-byte (CID) font, or in a
   * simple font whose /Encoding /Differences gives a printable code another
   * glyph (its bytes can't be read as text).
   */
  headerFooterZones?: { artifact: number; paragraph: number; mixed: number; cidKept: number; encodingKept: number };
  /** Extra zones made by splitting text zones at a column gutter (splitZonesAtTextGutters). */
  zonesSplitAtGutters?: number;
  /** Figure zones holding body-text prose and no image, tagged P instead. */
  proseFigures: number;
  /** Figure zones that keep an image or label pieces, whose body-prose pieces (figureProsePieces) were tagged P beside the Figure. */
  figuresWithProsePieces?: number;
  /** Of those, the ones whose text lies on both sides of a column gutter, made paragraph zones before the gutter split (proseFiguresAcrossGutters). */
  proseFiguresAcrossGutters?: number;
  /** Caption zones with a heading between them and any figure or table on their page, tagged P (captionsAcrossHeadings). */
  captionsAcrossHeadings?: number;
  /** Section-header zones whose text is body prose, tagged P. */
  proseHeadings: number;
  /** Figure zones that hold a drawing (holdsDrawing), kept Figure by the body-prose retag. */
  figuresWithDrawings?: number;
  /** Figure zones whose drawing's painted paths joined their Figure (takesArt) and stayed in it. */
  figuresWithArt?: number;
  /** Figure zones holding only path art that the path-only rule called decorative, made Artifacts, by kind. */
  pathOnlyFiguresToArtifact?: Partial<Record<PathOnlyFigureKind, number>>;
  /**
   * The struct elements of those that were built as Figures, as element ids
   * (`<object>-<generation>` of the ref, as structure-tag-inventory's
   * elementId), for the text-only-figure pass to keep as real figures: a
   * drawing's art outside the zone's share (or released as Artifact) is not
   * in their MCIDs.
   */
  drawnFigureIds?: string[];
  /** Whether the document was classified as having parts (Part=H1, chapter=H2). */
  hasParts: boolean;
  /** Every heading the H6 cap affected (see inferHeadingLevels); only possible when hasParts. */
  headingCappedHeadings: Array<{ pageNumber: number; from: number; to: number }>;
}

/**
 * Per-page text density for inferHeadingLevels's part/sparse-page detection
 * -- the pipeline carries no literal per-page character count, only upright
 * glyph boxes, so each page's density is the sum of its boxes' own widths.
 * Box COUNT alone (textBoxesFromItems makes one box per pdfjs text run, not
 * per character) is a poor proxy once run segmentation varies between
 * pages: a divider page with a few short, separately-encoded runs can
 * out-COUNT a body page whose text comes back as a handful of long runs,
 * even though the divider page has far less actual text -- confirmed on a
 * real PDF (6 characters in 6 boxes on a divider page vs. 2,080 characters
 * in 20 boxes on a body page; box count alone ranked the divider page as
 * the denser of the two). Summing each box's own width tracks the run's
 * real character content much more closely than treating every run as
 * worth exactly 1, regardless of length.
 */
export function pageDensityFromTextBoxes(pageText: PageTextBoxes): Map<number, number> {
  return new Map([...pageText.entries()].map(([pageNumber, boxes]) => [
    pageNumber,
    boxes.reduce((sum, b) => sum + Math.max(0, b.x1 - b.x0), 0),
  ]));
}

type PageLike = { getCropBox(): { x: number; y: number; width: number; height: number } };

/**
 * A detector zone (top-left origin, points) to device space (bottom-left).
 * Zones are measured from the top-left of the page's CropBox -- the visible
 * page the detector sees -- not the MediaBox. On a cropped page (trim marks
 * outside a CropBox inset into the MediaBox) the MediaBox reading put every
 * zone off by the inset. QC corpus, one title with 152 cropped pages: 81% of
 * body text falls inside a zone read this way, 68% the MediaBox way.
 */
export function zoneToDevice(page: PageLike, b: { x: number; y: number; w: number; h: number }):
  { xLeft: number; xRight: number; yTop: number; yBottom: number } {
  const crop = page.getCropBox();
  const top = crop.y + crop.height;
  return { xLeft: crop.x + b.x, xRight: crop.x + b.x + b.w, yTop: top - b.y, yBottom: top - (b.y + b.h) };
}

/** Inverse of zoneToDevice. */
function deviceToZone(page: PageLike, left: number, right: number, top: number, bottom: number): { x: number; y: number; w: number; h: number } {
  const crop = page.getCropBox();
  const cropTop = crop.y + crop.height;
  return { x: left - crop.x, y: cropTop - top, w: right - left, h: top - bottom };
}

/** Top/bottom fraction of the visible page (CropBox) where text in no zone
 *  is judged as a header or footer (bandZonesForUnzonedText) rather than read
 *  as body text: running heads and page numbers stay Artifacts. Same band as
 *  the QC corpus's measure.py MARGIN_BAND. */
export const UNZONED_MARGIN_BAND = 0.10;

/** Whether a zone was made over page-band text no detected zone took (bandZonesForUnzonedText). */
const isUnzonedOnly = (z: OrderableZone): boolean => (z as { unzonedOnly?: boolean }).unzonedOnly === true;
/** Two zone boxes' overlap (top-left origin); the first box if they don't overlap. */
function intersectBox(a: OrderableZone['bbox'], b: OrderableZone['bbox']): OrderableZone['bbox'] {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : a;
}

/**
 * Groups unzoned body lines (content order) into paragraphs. A line continues
 * the current paragraph when it sits at normal line spacing below the last
 * line (same baseline also continues it), in the same column (left edges within
 * 0.6 em; a paragraph's second line may sit up to 3 em left of an indented
 * first line), at about the same size. A larger gap, an indent, another
 * column or a size change starts a new paragraph.
 *
 * With the page's column gutters (device-space x bands, from its glyph
 * boxes), two lines on one baseline but either side of a gutter are not one
 * paragraph, and -- since a page can draw two columns line by line (left
 * line, right line, next left line...) -- a line that does not continue the
 * latest paragraph is also tried against earlier ones, as long as every
 * paragraph passed over ends in another column (its last line does not
 * overlap this line horizontally): the left column's next line rejoins the
 * left paragraph. Without gutters only the latest paragraph is a candidate,
 * as before.
 */
export function groupUnzonedLines(lines: UnzonedTextLine[], gutters: ReadonlyArray<readonly [number, number]> = []): UnzonedTextLine[][] {
  const paragraphs: UnzonedTextLine[][] = [];
  const across = (a: UnzonedTextLine, b: UnzonedTextLine): boolean =>
    gutters.some(([g0, g1]) => (a.x < g0 && b.x >= g1 - 1) || (b.x < g0 && a.x >= g1 - 1));
  const continues = (para: UnzonedTextLine[], line: UnzonedTextLine): boolean => {
    const prev = para[para.length - 1];
    const em = Math.max(prev.size, line.size);
    const gap = prev.y - line.y;
    const sameSize = Math.abs(prev.size - line.size) <= 0.2 * em;
    const sameBaseline = Math.abs(gap) < 0.3 * em && !across(prev, line);
    const normalSpacing = gap > 0 && gap <= 1.6 * em;
    const dx = line.x - prev.x;
    const sameColumn =
      Math.abs(dx) <= 0.6 * em ||
      (para.length === 1 && dx < 0 && -dx <= 3 * em);   // back from an indented first line
    return sameSize && (sameBaseline || (normalSpacing && sameColumn));
  };
  const overlapsX = (a: UnzonedTextLine, b: UnzonedTextLine): boolean => a.x < b.endX && b.x < a.endX;
  for (const line of lines) {
    let target: UnzonedTextLine[] | null = null;
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      if (continues(paragraphs[i], line)) { target = paragraphs[i]; break; }
      if (gutters.length === 0 || overlapsX(paragraphs[i][paragraphs[i].length - 1], line)) break; // same column: only the latest counts
    }
    if (target) target.push(line);
    else paragraphs.push([line]);
  }
  return paragraphs;
}

/**
 * Each page's text in no zone, as lines grouped like paragraphs
 * (groupUnzonedLines), with the region `where` gives each line; lines it gives
 * none are left out.
 */
function unzonedLineGroups<R extends string>(
  doc: PDFDocument, zones: OrderableZone[], pageText: PageTextBoxes | undefined,
  where: (rel: number) => R | null,
): Array<{ page: PDFPage; pageNumber: number; region: R; lines: UnzonedTextLine[] }> {
  const byPage = new Map<number, OrderableZone[]>();
  zones.forEach((z) => {
    const arr = byPage.get(z.pageNumber); if (arr) arr.push(z); else byPage.set(z.pageNumber, [z]);
  });
  const out: Array<{ page: PDFPage; pageNumber: number; region: R; lines: UnzonedTextLine[] }> = [];
  doc.getPages().forEach((page, pageIdx) => {
    const pageNumber = pageIdx + 1;
    const content = pageContent(doc, page.node);
    if (!content) return;
    const bands: ZoneBand[] = (byPage.get(pageNumber) ?? []).map((z, i) => ({
      zoneIndex: i, tag: 'P', ...zoneToDevice(page, z.bbox), unzonedOnly: isUnzonedOnly(z),
      // As in content tagging: a split-out pagination line takes only text inside it, never the nearest.
      splitPagination: (z as { splitPagination?: boolean }).splitPagination === true,
      splitSource: (z as { splitSource?: boolean }).splitSource === true,
    }));
    const crop = page.getCropBox();
    // A line's region by its baseline's height in the CropBox (0 bottom, 1 top); a line outside the CropBox has none.
    const regionOf = (l: UnzonedTextLine): R | null =>
      l.x < crop.x || l.x > crop.x + crop.width ? null : where((l.y - crop.y) / crop.height);
    // Column gutters from the page's glyph boxes, in device space (text boxes are measured from the CropBox's left).
    const gutters = findColumnGutters(pageText?.get(pageNumber) ?? []).map((g) => [crop.x + g.x0, crop.x + g.x1] as const);
    const byRegion = new Map<R, UnzonedTextLine[]>();
    for (const l of findUnzonedTextLines(content, bands, gutters)) {
      const r = regionOf(l);
      if (r === null) continue;
      const arr = byRegion.get(r); if (arr) arr.push(l); else byRegion.set(r, [l]);
    }
    for (const [region, lines] of byRegion) {
      for (const group of groupUnzonedLines(lines, gutters)) out.push({ page, pageNumber, region, lines: group });
    }
  });
  return out;
}

/**
 * A zone box (top-left origin) over a group of unzoned lines: their extent, `below` font sizes under the lowest
 * baseline. With `clipY` (device-space [bottom, top]), never past the CropBox's sides or that range: a show past
 * the CropBox merged into a visible line stays out, and a band line's box stops at the band's edge, short of body
 * text just beyond it.
 */
function zoneOverLines(page: PDFPage, lines: UnzonedTextLine[], below: number, clipY?: readonly [number, number]): OrderableZone['bbox'] {
  const crop = page.getCropBox();
  const [minX, maxX] = clipY ? [crop.x, crop.x + crop.width] : [-Infinity, Infinity];
  const [minY, maxY] = clipY ?? [-Infinity, Infinity];
  const left = Math.max(minX, Math.min(...lines.map((l) => l.x)) - 1);
  const right = Math.min(maxX, Math.max(...lines.map((l) => l.endX)) + 1);
  const top = Math.min(maxY, Math.max(...lines.map((l) => l.y + 0.8 * l.size)));
  const bottom = Math.max(minY, Math.min(...lines.map((l) => l.y - below * l.size)));
  return deviceToZone(page, left, right, top, bottom);
}

/**
 * Paragraph zones for body text the detector left in no zone. Without them,
 * tagContentStream marks that text /Artifact, hiding it from assistive
 * technology (QC corpus: 3,317 body text runs on 129 of 159 pages of one
 * title). Text in no zone inside the header/footer bands (UNZONED_MARGIN_BAND
 * of the CropBox) is bandZonesForUnzonedText's; text outside the CropBox is
 * left alone and stays an Artifact. The zones go through reading order and
 * hierarchy like detected ones.
 */
export function paragraphZonesForUnzonedText(doc: PDFDocument, zones: OrderableZone[], pageText?: PageTextBoxes): OrderableZone[] {
  const inBody = (rel: number): 'body' | null => (rel >= UNZONED_MARGIN_BAND && rel <= 1 - UNZONED_MARGIN_BAND ? 'body' : null);
  return unzonedLineGroups(doc, zones, pageText, inBody)
    .map(({ page, pageNumber, lines }) => ({ pageNumber, zoneType: 'paragraph' as const, bbox: zoneOverLines(page, lines, 0.25) }));
}

/**
 * Header and footer zones for text the detector left in no zone inside a page
 * band (UNZONED_MARGIN_BAND of the CropBox, top or bottom). Before these, such
 * text stayed an Artifact with no look at what it says, so a credit, a table
 * note or a URL set low on the page was hidden whenever the detector drew no
 * box over it. Each group of lines (groupUnzonedLines, one band at a time)
 * becomes a zone of the band's type, which headerFooterZoneVerdicts then
 * judges like a detected one: page numbers, running heads, folios and
 * production slugs stay Artifacts, other text is read, and a group holding
 * both is split. Text outside the CropBox gets no zone and stays an Artifact,
 * and a zone whose text the verdicts can't read (a CID or remapped font)
 * stays one as well.
 *
 * Each zone is marked `unzonedOnly`: in content tagging it takes only text
 * that no detected zone would (regionFor), so no detected zone's text moves.
 */
export function bandZonesForUnzonedText(doc: PDFDocument, zones: OrderableZone[], pageText?: PageTextBoxes): OrderableZone[] {
  const inBand = (rel: number): 'header' | 'footer' | null =>
    rel < 0 || rel > 1 ? null : rel < UNZONED_MARGIN_BAND ? 'footer' : rel > 1 - UNZONED_MARGIN_BAND ? 'header' : null;
  // 0.35 em below the baseline: a show grouped into the line sits within 0.3 em of its baseline (findUnzonedTextLines).
  return unzonedLineGroups(doc, zones, pageText, inBand).map(({ page, pageNumber, region, lines }) => {
    // The band's own height range in the CropBox: the box stops at the band's edge (and at the CropBox).
    const crop = page.getCropBox();
    const edge = crop.y + crop.height * (region === 'footer' ? UNZONED_MARGIN_BAND : 1 - UNZONED_MARGIN_BAND);
    const clipY = region === 'footer' ? [crop.y, edge] as const : [edge, crop.y + crop.height] as const;
    return { pageNumber, zoneType: region, bbox: zoneOverLines(page, lines, 0.35, clipY), unzonedOnly: true } as OrderableZone;
  });
}

/**
 * Decode a page's content stream(s) into a single string. Returns null if a
 * /Contents stream exists but NONE of it could be decoded -- as opposed to a
 * page that legitimately has no /Contents at all (empty string). The caller
 * must not write back an "empty" content stream on a decode failure, or it
 * silently destroys the page's real, still-intact, still-encoded content.
 */
function pageContent(doc: PDFDocument, pageNode: { get(n: PDFName): PDFObject | undefined }): string | null {
  const raw = pageNode.get(PDFName.of('Contents'));
  const resolve = (o: PDFObject | undefined): PDFObject | undefined =>
    o instanceof PDFRef ? doc.context.lookup(o) : o;
  const streams: PDFObject[] = [];
  const c = resolve(raw);
  if (c instanceof PDFArray) for (let i = 0; i < c.size(); i++) { const s = resolve(c.get(i)); if (s) streams.push(s); }
  else if (c) streams.push(c);

  const parts: string[] = [];
  for (const s of streams) {
    let bytes: Uint8Array | null = null;
    const anyS = s as unknown as { decode?: () => Uint8Array };
    if (typeof anyS.decode === 'function') { try { bytes = anyS.decode(); } catch { /* */ } }
    if (!bytes && s instanceof PDFRawStream) { try { bytes = decodePDFRawStream(s).decode(); } catch { /* */ } }
    if (bytes) parts.push(Buffer.from(bytes).toString('latin1'));
  }
  if (streams.length > 0 && parts.length === 0) return null;
  return parts.join('\n');
}

// PDF/UA-1 identifier, injected into (or as) the XMP metadata packet (veraPDF 5-1).
const PDFUA_DESC =
  '<rdf:Description rdf:about="" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"><pdfuaid:part>1</pdfuaid:part></rdf:Description>';
const MINIMAL_XMP =
  '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  PDFUA_DESC + '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';

/** Declare the file as PDF/UA-1 in XMP — merging into existing metadata if present. */
function setPdfUaIdentifier(doc: PDFDocument): void {
  const existing = doc.catalog.get(PDFName.of('Metadata'));
  const stream = existing instanceof PDFRef ? doc.context.lookup(existing) : existing;
  let xmp: string | null = null;
  if (stream instanceof PDFRawStream) {
    try { xmp = Buffer.from(decodePDFRawStream(stream).decode()).toString('utf8'); } catch { /* */ }
  }
  if (xmp && xmp.includes('pdfuaid:part')) return;   // already declared
  const next = xmp && xmp.includes('</rdf:RDF>')
    ? xmp.replace('</rdf:RDF>', `${PDFUA_DESC}</rdf:RDF>`)
    : MINIMAL_XMP;
  const s = doc.context.flateStream(Buffer.from(next, 'utf8')) as PDFRawStream;
  s.dict.set(PDFName.of('Type'), PDFName.of('Metadata'));
  s.dict.set(PDFName.of('Subtype'), PDFName.of('XML'));
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(s));
}

/** Alt description for a link: its URI action if present, else a generic label. */
function linkDescription(doc: PDFDocument, annot: PDFDict): string {
  const a = annot.get(PDFName.of('A'));
  const action = a instanceof PDFRef ? doc.context.lookup(a) : a;
  if (action instanceof PDFDict) {
    const uri = action.get(PDFName.of('URI'));
    if (uri instanceof PDFString) return uri.decodeText();
  }
  return 'Link';
}

export { RUNNING_HEAD_BANDS };
// The header/footer-content validator's own thresholds, so a running head
// Seam-C tags as an Artifact is exactly one the validator would flag as
// content. Exact text: on >= 5 pages and >= 50% of the document's pages.
const RECUR_MIN_PAGES = 5;
const RECUR_MIN_RATIO = 0.5;
// Text that varies by chapter at one slot: each variant on >= 3 pages, its
// pages at least 40% contiguous (pages / span).
const VARIANT_MIN_PAGES = 3;
const VARIANT_MIN_CONTIGUITY = 0.4;
// Cross-page position tolerance for "the same slot", points: the baseline,
// and the left edge, right edge or centre (running heads are often set
// right-aligned or centred, so their left edge moves with their length).
const SLOT_TOLERANCE_PT = 8;

const normalizeRunningText = (bytes: string): string =>
  bytes.replace(/\s+/g, ' ').trim().toLowerCase().replace(/\d+/g, '#');

/**
 * Section-header zones that are really running heads: every baseline of the
 * zone's text inside the top or bottom band (the text, not the detector's box,
 * which often reaches past the band line), with text that recurs across the
 * document -- the real safety gate -- the way
 * the header/footer validator defines it (exact text, or per-chapter
 * variants at one slot). The detector labels no header/footer on some titles,
 * so a running head arrives as a section-header and would otherwise become a
 * heading on nearly every page. Returns each such zone and its band.
 */
export function recurringBandHeadingZones(doc: PDFDocument, zones: OrderableZone[]): Map<OrderableZone, 'header' | 'footer'> {
  type Occurrence = { zone: OrderableZone; region: 'header' | 'footer'; page: number; text: string; left: number; right: number; center: number; y: number };
  const occurrences: Occurrence[] = [];
  const pages = doc.getPages();
  const byPage = new Map<number, OrderableZone[]>();
  for (const z of zones) {
    const arr = byPage.get(z.pageNumber); if (arr) arr.push(z); else byPage.set(z.pageNumber, [z]);
  }

  for (const [pageNumber, pageZones] of byPage) {
    const page = pages[pageNumber - 1];
    if (!page) continue;
    const crop = page.getCropBox();
    const top = crop.y + crop.height;
    const headerFloor = top - RUNNING_HEAD_BANDS.header * crop.height;
    const footerCeiling = crop.y + RUNNING_HEAD_BANDS.footer * crop.height;
    // Only a section-header whose box reaches into a band can hold text there
    // (zoneTexts gives box edges 2 pt of slack); the box itself need not fit.
    const candidates: number[] = [];
    const bands: ZoneBand[] = pageZones.map((z, index) => {
      const d = zoneToDevice(page, z.bbox);
      if (z.zoneType === 'section-header' && (d.yTop + 2 >= headerFloor || d.yBottom - 2 <= footerCeiling)) candidates.push(index);
      return { zoneIndex: index, tag: 'P', ...d };
    });
    if (candidates.length === 0) continue;
    const content = pageContent(doc, page.node);
    if (content === null) continue;
    const texts = zoneTexts(content, bands);
    for (const index of candidates) {
      const t = texts.get(index);
      const text = t ? normalizeRunningText(t.bytes) : '';
      if (!t || !text) continue;
      // The zone's TEXT decides: every baseline inside one band.
      const region = t.yMin >= headerFloor ? 'header' : t.yMax <= footerCeiling ? 'footer' : null;
      if (!region) continue;
      const d = bands[index];
      occurrences.push({
        zone: pageZones[index], region, page: pageNumber, text, y: top - t.y,
        left: t.x - crop.x, right: d.xRight - crop.x, center: (d.xLeft + d.xRight) / 2 - crop.x,
      });
    }
  }

  const close = (a: number, b: number) => Math.abs(a - b) <= SLOT_TOLERANCE_PT;
  type Slot = { region: 'header' | 'footer'; at: Occurrence; variants: Map<string, Occurrence[]> };
  const sameSlot = (s: Slot, o: Occurrence) => s.region === o.region && close(s.at.y, o.y) &&
    (close(s.at.left, o.left) || close(s.at.right, o.right) || close(s.at.center, o.center));
  const slots: Slot[] = [];
  for (const o of occurrences) {
    let slot = slots.find((s) => sameSlot(s, o));
    if (!slot) { slot = { region: o.region, at: o, variants: new Map() }; slots.push(slot); }
    const list = slot.variants.get(o.text);
    if (list) list.push(o); else slot.variants.set(o.text, [o]);
  }

  const out = new Map<OrderableZone, 'header' | 'footer'>();
  const totalPages = pages.length;
  for (const slot of slots) {
    for (const list of slot.variants.values()) {
      const pageSet = [...new Set(list.map((o) => o.page))].sort((a, b) => a - b);
      const exact = pageSet.length >= RECUR_MIN_PAGES && pageSet.length >= RECUR_MIN_RATIO * totalPages;
      const span = pageSet[pageSet.length - 1] - pageSet[0] + 1;
      const varying = slot.variants.size >= 2 && pageSet.length >= VARIANT_MIN_PAGES && pageSet.length / span >= VARIANT_MIN_CONTIGUITY;
      if (exact || varying) for (const o of list) out.set(o.zone, o.region);
    }
  }
  return out;
}

/** Zone types a page number can arrive as when the detector labels no header/footer. List items are never
 *  candidates (a numbered item's number is content), nor is a zone inside a table, list item, formula or TOC
 *  zone (PAGE_NUMBER_CONTAINER_TYPES). A figure zone is no such container: the detector's figure box often
 *  reaches into the footer over the page number (see pageNumberZones). */
const PAGE_NUMBER_ZONE_TYPES: ReadonlySet<string> = new Set(['paragraph', 'section-header', 'caption', 'footnote']);
/** Zones whose content a page number zone inside them belongs to. */
const PAGE_NUMBER_CONTAINER_TYPES: ReadonlySet<string> = new Set(['table', 'list-item', 'formula', 'toci']);
/** Pages a band's numbers must run on, in step with the page index, to be pagination. */
const PAGE_NUMBER_MIN_PAGES = 3;

/** The value of a page-number text (digits or a roman numeral PAGE_NUMBER_TEXT accepted). */
function pageNumberValue(text: string): number {
  const s = text.trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  const v: Record<string, number> = { i: 1, v: 5, x: 10, l: 50 };
  let n = 0;
  for (let k = 0; k < s.length; k++) {
    const cur = v[s[k]];
    const next = k + 1 < s.length ? v[s[k + 1]] : 0;
    n += cur < next ? -cur : cur;
  }
  return n;
}

/** A line of a header/footer zone, and what makes it furniture (a page number alone; a band line PR 2's rule finds on other pages; a production slug), or not. */
export interface HeaderFooterLine { y: number; kind: 'page-number' | 'folio-head' | 'running-head' | 'stamp' | 'text'; zone: OrderableZone }

// A production slug in a header or footer: isHeaderFooterStamp
// (alt-text-furniture.ts, shared with the alt-text drafter), used here only on
// header/footer lines, where such a slug would otherwise be read as text.
/** Separators between a running head's words and its folio: spaces, and the control bytes some layouts set there. */
const FOLIO_SEPARATOR = /[\s\x1e\x1f]+/;
/** Pages a header/footer line's leading or trailing number must run in step with the page index on, in one band, to be a folio. */
const FOLIO_MIN_PAGES = 3;
/** A title and a number drawn as separate text objects on one baseline are a running head and its folio only this close (in ems). */
const FOLIO_BESIDE_EMS = 3;
/** PR 2's running-head rule (artifact-pagination.ts), on the zones' own lines: the same text, digits ignored, on this many other pages. */
const RUNNING_HEAD_OTHER_PAGES = 2;
const RUNNING_HEAD_MIN_LETTERS = 2;
/**
 * A layout file's slug line (the document's file name, often with a page
 * number, date or time, that layout software prints in the margin): a
 * production stamp too. Page-band text the detector leaves in no zone is now
 * judged (bandZonesForUnzonedText), and on a page with nothing else such a
 * line recurs nowhere, so no running-head or folio rule would keep it. Only a
 * line that is the slug: the file name (after any folder path), then nothing
 * but a page number, date or time. A sentence that mentions such a file is text.
 */
const LAYOUT_FILE_SLUG = /^\s*(?:[\w.-]+\/)*[\w.-]+\.(?:indd|indt|qxd|qxp)\b[\s\d:./,-]*(?:[AP]M)?\s*$/i;

/** A detector header/footer zone's verdict: kept an Artifact, made a paragraph, or split; `lines` holds its text lines. */
export interface HeaderFooterVerdict {
  outcome: 'artifact' | 'paragraph' | 'mixed' | 'cid' | 'encoding';
  lines: HeaderFooterLine[];
}

/** The standard glyph name of each printable ASCII code (0x20-0x7E), with the alternatives some encodings use. */
const ASCII_GLYPH_NAMES: ReadonlyArray<readonly string[]> = (() => {
  const punct: Record<string, string[]> = {
    ' ': ['space'], '!': ['exclam'], '"': ['quotedbl'], '#': ['numbersign'], $: ['dollar'], '%': ['percent'],
    '&': ['ampersand'], "'": ['quotesingle', 'quoteright'], '(': ['parenleft'], ')': ['parenright'], '*': ['asterisk'],
    '+': ['plus'], ',': ['comma'], '-': ['hyphen', 'minus'], '.': ['period'], '/': ['slash'], ':': ['colon'],
    ';': ['semicolon'], '<': ['less'], '=': ['equal'], '>': ['greater'], '?': ['question'], '@': ['at'],
    '[': ['bracketleft'], '\\': ['backslash'], ']': ['bracketright'], '^': ['asciicircum'], _: ['underscore'],
    '`': ['grave', 'quoteleft'], '{': ['braceleft'], '|': ['bar'], '}': ['braceright'], '~': ['asciitilde'],
  };
  const digits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const out: string[][] = [];
  for (let code = 0x20; code <= 0x7e; code++) {
    const c = String.fromCharCode(code);
    out[code] = /[0-9]/.test(c) ? [digits[code - 0x30]] : /[A-Za-z]/.test(c) ? [c] : punct[c] ?? [];
  }
  return out;
})();

/** Every printable ASCII glyph name (ASCII_GLYPH_NAMES flattened). */
const ASCII_GLYPH_NAME_SET: ReadonlySet<string> = new Set(ASCII_GLYPH_NAMES.flat());

/**
 * Fonts on a page whose bytes can't be read as text: composite (Type0, two-byte CID) ones, and simple ones whose
 * /Differences give a printable code another glyph, or put a printable character's glyph on a code outside 0x20-0x7E.
 */
interface UnreadableFonts { composite: Set<string>; remapped: Set<string>; /** Every font resource name on the page. */ known: Set<string> }

/**
 * The page's fonts (resource names, no slash; inherited resources included)
 * whose shown bytes can't be read as text. Null when the font resources can't
 * be read, so a caller can keep its zones as they were.
 */
function unreadableFontNames(doc: PDFDocument, page: PDFPage): UnreadableFonts | null {
  const out: UnreadableFonts = { composite: new Set(), remapped: new Set(), known: new Set() };
  try {
    const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
    const fonts = look(page.node.Resources()?.get(PDFName.of('Font')));
    if (!(fonts instanceof PDFDict)) return out;
    for (const [name, ref] of fonts.entries()) {
      out.known.add(name.decodeText());
      const font = look(ref);
      if (!(font instanceof PDFDict)) continue;
      if (font.get(PDFName.of('Subtype'))?.toString() === '/Type0') { out.composite.add(name.decodeText()); continue; }
      const encoding = look(font.get(PDFName.of('Encoding')));
      const differences = encoding instanceof PDFDict ? look(encoding.get(PDFName.of('Differences'))) : undefined;
      if (!(differences instanceof PDFArray)) continue;
      let code = 0;
      for (const item of differences.asArray()) {
        const v = look(item);
        if (v instanceof PDFNumber) { code = v.asNumber(); continue; }
        if (!(v instanceof PDFName)) continue;
        const glyph = v.decodeText();
        const standard = code >= 0x20 && code <= 0x7e ? ASCII_GLYPH_NAMES[code] : undefined;
        // A printable code drawn as another glyph, or a printable character's glyph on a code outside printable
        // ASCII (128 drawn as "one"): either way the bytes don't spell what the page shows.
        const misread = standard ? standard.length > 0 && !standard.includes(glyph) : ASCII_GLYPH_NAME_SET.has(glyph);
        if (misread) { out.remapped.add(name.decodeText()); break; }
        code++;
      }
    }
  } catch {
    return null;
  }
  return out;
}

/**
 * The detector's header and footer zones, judged by their text. Each becomes
 * an Artifact only when its text is pagination, line by line (zoneTextLines,
 * the shows tagging would put in the zone):
 * - a page number alone (PAGE_NUMBER_TEXT), anywhere in the zone, even a
 *   little outside the band;
 * - a line in the top or bottom band that PR 2's rule finds in the same band
 *   on other pages (artifact-pagination.ts bandLineVerdicts): a running head;
 * - a line that starts or ends with a number set apart from its words, when
 *   that number runs in step with the page index (value minus page index the
 *   same) on FOLIO_MIN_PAGES pages in the band: a running head carrying its
 *   folio, whose words change by section;
 * - a production slug (isHeaderFooterStamp), which is never reader content.
 * A zone of pagination lines only, or with no text, stays an Artifact. One
 * with none becomes a paragraph (a photo credit, a footnote set in the
 * footer). One with both becomes a paragraph and each pagination line gets a
 * zone of its own (in the result, with `splitPagination`), which takes its text
 * from the zone it was split from in content tagging (content-stream.ts regionFor). A zone with text in a
 * two-byte (CID) font, or in a simple font whose /Differences give a printable
 * code another glyph, stays an Artifact: its page numbers can't be read from
 * the bytes.
 */
export function headerFooterZoneVerdicts(doc: PDFDocument, zones: readonly OrderableZone[]): Map<OrderableZone, HeaderFooterVerdict> {
  const out = new Map<OrderableZone, HeaderFooterVerdict>();
  const pages = doc.getPages();
  const byPage = new Map<number, OrderableZone[]>();
  for (const z of zones) {
    const arr = byPage.get(z.pageNumber); if (arr) arr.push(z); else byPage.set(z.pageNumber, [z]);
  }
  // A line that starts or ends with a number set apart from its words (a running head with its folio) is
  // pagination when that number runs in step with the page index on FOLIO_MIN_PAGES pages in its band.
  const folioCandidates: Array<{ line: HeaderFooterLine; key: string }> = [];
  const folioKey = (region: string, token: string, pageNumber: number): string =>
    `${region}:${/\d/.test(token) ? 'a' : 'r'}:${pageNumberValue(token) - pageNumber}`;
  const cidZones = new Set<OrderableZone>();
  const remappedZones = new Set<OrderableZone>();
  // The same rule on the zones' own lines, which Seam-C reads whether the text is a literal or a hex string
  // (PR 2's band lines decode literal strings only).
  const repeated: Array<{ line: HeaderFooterLine; key: string }> = [];
  for (const [pageNumber, pageZones] of byPage) {
    const page = pages[pageNumber - 1];
    if (!page || !pageZones.some((z) => z.zoneType === 'header' || z.zoneType === 'footer')) continue;
    const content = pageContent(doc, page.node);
    if (content === null) continue;
    const bands: ZoneBand[] = pageZones.map((z, index) => {
      const m = canonicalToTag(z.zoneType);
      return { zoneIndex: index, ...zoneToDevice(page, z.bbox), tag: m.tag, isArtifact: !!m.isArtifact, unzonedOnly: isUnzonedOnly(z) };
    });
    const verdicts = bandLineVerdicts(doc, pageNumber, content);
    const unreadable = unreadableFontNames(doc, page);
    pageZones.forEach((z, index) => {
      if (z.zoneType !== 'header' && z.zoneType !== 'footer') return;
      const lines: HeaderFooterLine[] = [];
      // Each text line's extent, and each page-number line's, for pairing a title with the folio beside it.
      const extents = new Map<HeaderFooterLine, { x: number; endX: number; size: number }>();
      const numbers: Array<{ y: number; x: number; endX: number; token: string }> = [];
      // This zone's evidence for other pages' lines, kept only if the zone's bytes can be read.
      const zoneFolios: Array<{ line: HeaderFooterLine; key: string }> = [];
      const zoneRepeats: Array<{ line: HeaderFooterLine; key: string }> = [];
      let cid = false;
      let remapped = false;
      for (const line of zoneTextLines(content, bands, index)) {
        // Unreadable font resources, or a font the page's resources don't name: treated as CID, so the zone
        // stays an Artifact.
        if (unreadable === null || line.fonts.some((f) => unreadable.composite.has(f) || !unreadable.known.has(f))) cid = true;
        if (unreadable && line.fonts.some((f) => unreadable.remapped.has(f))) remapped = true;
        // The band line with this line's text on its baseline (within 2 pt): another line's verdict is never borrowed.
        const text = normalizeRunningText(line.bytes);
        const band = verdicts.reduce<(typeof verdicts)[number] | undefined>((best, v) =>
          (v.text === text && Math.abs(v.y - line.y) <= 2 && (!best || Math.abs(v.y - line.y) < Math.abs(best.y - line.y)) ? v : best), undefined);
        const kind: HeaderFooterLine['kind'] = PAGE_NUMBER_TEXT.test(line.bytes) ? 'page-number'
          : band?.kind === 'running-head' ? 'running-head'
          : isHeaderFooterStamp(line.bytes.trim()) || LAYOUT_FILE_SLUG.test(line.bytes) ? 'stamp' : 'text';
        const lineBox = deviceToZone(page, line.x - 1, line.endX + 1, line.y + 0.3 * line.size, line.y - 0.3 * line.size);
        const entry: HeaderFooterLine = {
          y: line.y, kind,
          // The line's baseline only (0.3 em either side): a split-out zone wins the text it shares with other
          // zones, so its box must not reach a neighbouring line.
          // A band zone's line stops at the band zone's own edges, short of body text just beyond them.
          zone: { pageNumber, zoneType: z.zoneType, bbox: isUnzonedOnly(z) ? intersectBox(lineBox, z.bbox) : lineBox },
        };
        lines.push(entry);
        // Running heads PR 2's band lines already found count as evidence too (a hex-string copy of the
        // same head is invisible to them); only lines still classed as text are relabelled below.
        if (kind === 'text' || kind === 'running-head') {
          if ((text.match(/[a-z]/g)?.length ?? 0) >= RUNNING_HEAD_MIN_LETTERS) zoneRepeats.push({ line: entry, key: `${z.zoneType}:${text}` });
        }
        // Running heads count toward a folio's run too, so a chapter title used on fewer pages still joins it.
        if (kind === 'text' || kind === 'running-head') {
          extents.set(entry, { x: line.x, endX: line.endX, size: line.size });
          // The number at either end, set apart by a separator byte or by being a show (or a TJ piece) of
          // its own: a title and its folio positioned apart, with no space byte between them. A number
          // joined to a word ("10-year") is never one.
          const tokens = line.bytes.trim().split(FOLIO_SEPARATOR);
          const ends = tokens.length >= 2 ? [tokens[0], tokens[tokens.length - 1]] : [];
          const shows = line.shows.map((s) => s.trim()).filter((s) => s.length > 0);
          if (shows.length >= 2) ends.push(shows[0], shows[shows.length - 1]);
          for (const token of new Set(ends)) {
            if (PAGE_NUMBER_TEXT.test(token)) zoneFolios.push({ line: entry, key: folioKey(z.zoneType, token.trim(), pageNumber) });
          }
        } else if (kind === 'page-number') {
          zoneFolios.push({ line: entry, key: folioKey(z.zoneType, line.bytes.trim(), pageNumber) });
          numbers.push({ y: line.y, x: line.x, endX: line.endX, token: line.bytes.trim() });
        }
      }
      // A title and its folio drawn as separate text objects on one baseline are separate lines: the title
      // takes the number as its folio evidence when the number sits right beside it (FOLIO_BESIDE_EMS), as a
      // folio set off by spaces would. A credit at the other end of the line is not its folio's.
      for (const entry of lines) {
        const e = extents.get(entry);
        if (!e || (entry.kind !== 'text' && entry.kind !== 'running-head')) continue;
        for (const n of numbers) {
          const gap = Math.max(n.x - e.endX, e.x - n.endX);
          if (Math.abs(n.y - entry.y) <= 2 && gap <= FOLIO_BESIDE_EMS * e.size) zoneFolios.push({ line: entry, key: folioKey(z.zoneType, n.token, pageNumber) });
        }
      }
      if (cid) cidZones.add(z);
      else if (remapped) remappedZones.add(z);
      else {
        // A zone kept an Artifact because its bytes can't be read gives no evidence about other pages' lines.
        folioCandidates.push(...zoneFolios);
        repeated.push(...zoneRepeats);
      }
      out.set(z, { outcome: 'artifact', lines });
    });
  }
  const repeatPages = new Map<string, Set<number>>();
  for (const r of repeated) {
    const s = repeatPages.get(r.key); if (s) s.add(r.line.zone.pageNumber); else repeatPages.set(r.key, new Set([r.line.zone.pageNumber]));
  }
  for (const r of repeated) {
    if (r.line.kind === 'text' && (repeatPages.get(r.key)?.size ?? 0) - 1 >= RUNNING_HEAD_OTHER_PAGES) r.line.kind = 'running-head';
  }
  const folioPages = new Map<string, Set<number>>();
  for (const c of folioCandidates) {
    const s = folioPages.get(c.key); if (s) s.add(c.line.zone.pageNumber); else folioPages.set(c.key, new Set([c.line.zone.pageNumber]));
  }
  for (const c of folioCandidates) {
    if (c.line.kind === 'text' && (folioPages.get(c.key)?.size ?? 0) >= FOLIO_MIN_PAGES) c.line.kind = 'folio-head';
  }
  for (const [z, verdict] of out) {
    const { lines } = verdict;
    const pagination = lines.filter((l) => l.kind !== 'text').length;
    verdict.outcome = lines.length === 0 || pagination === lines.length ? 'artifact'
      : cidZones.has(z) ? 'cid' : remappedZones.has(z) ? 'encoding' : pagination === 0 ? 'paragraph' : 'mixed';
  }
  return out;
}

/**
 * Text zones that hold only a page number in the page's top or bottom band
 * (RUNNING_HEAD_BANDS, judged by the zone's text as recurringBandHeadingZones
 * does): pagination, tagged as an Artifact. The detector labels no
 * header/footer on some titles, so a page number arrives as a paragraph and
 * would otherwise be read in the page's text (between two paragraphs, or in a
 * column's flow).
 *
 * A number alone in a band is not enough: a chapter opening's "1", or a lone
 * "I", is content. A candidate counts only when the same band holds such
 * numbers on at least PAGE_NUMBER_MIN_PAGES pages whose values run in step
 * with the page index (value minus page index the same on each): a running
 * page number. Arabic and roman numbering are matched separately, as their
 * offsets differ. The text is read from the shows' bytes, so a page number in
 * a two-byte (CID) font is not recognised and is left as it is.
 *
 * A figure zone that reaches into a band can hold the page number itself (the
 * detector's figure box often runs down over the footer). Its text is read
 * line by line (zoneTextLines: the shows tagging would put in the figure), and
 * each line in the band that is a page number alone is a candidate, counted
 * with the text zones' candidates under the same in-step rule. Such a number
 * gets a new zone over just its line, returned in the map though it is not one
 * of `zones`: a non-figure zone wins the text it shares with a figure box
 * (content-stream.ts regionFor), so the number is tagged as an Artifact and the
 * rest of the figure is left as it was.
 */
export function pageNumberZones(doc: PDFDocument, zones: OrderableZone[]): Map<OrderableZone, 'header' | 'footer'> {
  const out = new Map<OrderableZone, 'header' | 'footer'>();
  const found: Array<{ zone: OrderableZone; region: 'header' | 'footer'; key: string; page: number }> = [];
  const pages = doc.getPages();
  const byPage = new Map<number, OrderableZone[]>();
  for (const z of zones) {
    const arr = byPage.get(z.pageNumber); if (arr) arr.push(z); else byPage.set(z.pageNumber, [z]);
  }
  for (const [pageNumber, pageZones] of byPage) {
    const page = pages[pageNumber - 1];
    if (!page) continue;
    const crop = page.getCropBox();
    const top = crop.y + crop.height;
    const headerFloor = top - RUNNING_HEAD_BANDS.header * crop.height;
    const footerCeiling = crop.y + RUNNING_HEAD_BANDS.footer * crop.height;
    const candidates: number[] = [];
    const figures: number[] = [];
    const bands: ZoneBand[] = pageZones.map((z, index) => {
      const d = zoneToDevice(page, z.bbox);
      const cx = z.bbox.x + z.bbox.w / 2;
      const cy = z.bbox.y + z.bbox.h / 2;
      const inside = pageZones.some((o) => o !== z && PAGE_NUMBER_CONTAINER_TYPES.has(o.zoneType)
        && cx >= o.bbox.x && cx <= o.bbox.x + o.bbox.w && cy >= o.bbox.y && cy <= o.bbox.y + o.bbox.h);
      const inBand = d.yTop + 2 >= headerFloor || d.yBottom - 2 <= footerCeiling;
      if (PAGE_NUMBER_ZONE_TYPES.has(z.zoneType) && !inside && inBand) candidates.push(index);
      if (z.zoneType === 'figure' && inBand) figures.push(index);
      // Figure zones carry the Figure tag, so a show both boxes hold goes to the text zone, as in tagging.
      return { zoneIndex: index, tag: z.zoneType === 'figure' ? 'Figure' : 'P', ...d };
    });
    if (candidates.length === 0 && figures.length === 0) continue;
    const content = pageContent(doc, page.node);
    if (content === null) continue;
    for (const index of figures) {
      for (const line of zoneTextLines(content, bands, index)) {
        if (!PAGE_NUMBER_TEXT.test(line.bytes)) continue;
        const region = line.y >= headerFloor ? 'header' : line.y <= footerCeiling ? 'footer' : null;
        if (!region) continue;
        const roman = !/\d/.test(line.bytes);
        const zone: OrderableZone = {
          pageNumber, zoneType: 'paragraph',
          bbox: deviceToZone(page, line.x - 1, line.endX + 1, line.y + line.size, line.y - 0.3 * line.size),
        };
        found.push({ zone, region, page: pageNumber, key: `${region}:${roman ? 'r' : 'a'}:${pageNumberValue(line.bytes) - pageNumber}` });
      }
    }
    if (candidates.length === 0) continue;
    const texts = zoneTexts(content, bands);
    for (const index of candidates) {
      const t = texts.get(index);
      if (!t || !PAGE_NUMBER_TEXT.test(t.bytes)) continue;
      const region = t.yMin >= headerFloor ? 'header' : t.yMax <= footerCeiling ? 'footer' : null;
      if (!region) continue;
      const roman = !/\d/.test(t.bytes);
      found.push({ zone: pageZones[index], region, page: pageNumber, key: `${region}:${roman ? 'r' : 'a'}:${pageNumberValue(t.bytes) - pageNumber}` });
    }
  }
  const pagesByKey = new Map<string, Set<number>>();
  for (const f of found) {
    const s = pagesByKey.get(f.key); if (s) s.add(f.page); else pagesByKey.set(f.key, new Set([f.page]));
  }
  for (const f of found) if ((pagesByKey.get(f.key)?.size ?? 0) >= PAGE_NUMBER_MIN_PAGES) out.set(f.zone, f.region);
  return out;
}

/** The document's body font size: the size most of its text runs are set in (0.5 pt bins). */
export function documentBodySize(doc: PDFDocument): number {
  const hist = new Map<number, number>();
  for (const page of doc.getPages()) {
    const content = pageContent(doc, page.node);
    if (content !== null) textSizeHistogram(content, hist);
  }
  let best = 0;
  let bestCount = 0;
  for (const [size, count] of hist) if (count > bestCount || (count === bestCount && size < best)) { best = size; bestCount = count; }
  return best;
}

// A Figure with no image is prose, not a diagram of positioned text (#886),
// when most of its text runs are at body size and it is more than one short
// line: two or more lines, or about 12+ words (~60 glyphs).
const PROSE_MIN_LINES = 2;
const PROSE_MIN_GLYPHS = 60;

export function isBodyProse(stats: ZoneTextStats | undefined, bodySize: number): boolean {
  if (!stats || !(bodySize > 0)) return false;
  let total = 0;
  let body = 0;
  for (const [size, n] of stats.sizes) { total += n; if (Math.abs(size - bodySize) <= 0.5) body += n; }
  if (total === 0 || body * 2 <= total) return false;
  const ys = [...stats.baselines].sort((a, b) => b - a);
  let lines = ys.length ? 1 : 0;
  for (let i = 1; i < ys.length; i++) if (ys[i - 1] - ys[i] > bodySize * 0.5) lines++;
  return lines >= PROSE_MIN_LINES || stats.glyphs >= PROSE_MIN_GLYPHS;
}

/** A piece's stats with sizes counted in glyphs instead of shows (as-is when not recorded). */
const byGlyphs = (st: ZoneTextStats | undefined): ZoneTextStats | undefined => (st?.sizeGlyphs ? { ...st, sizes: st.sizeGlyphs } : st);

/** A caption's opening word: a piece that starts with one stays with its figure, whatever its size. */
// The word must end there (no letter follows): a number may follow with no space when the shows split it.
// Words that also open ordinary sentences keep such a paragraph in its Figure: the safe side.
export const CAPTION_LEAD = /^\s*(?:fig(?:ure)?s?|tables?|photo(?:graph)?s?|images?|illustrations?|plates?|charts?|maps?|exhibits?|diagrams?|sources?|credits?|courtesy)(?![a-z])/i;
/**
 * Opening bytes that read as text: a letter, and no control byte (2-byte or
 * custom codes are full of them, and their caption word can't be checked).
 * 0x80-0x9f stay allowed: WinAnsi sets quotes, dashes and bullets there.
 */
const READABLE_LEAD = /^(?=[^]*[A-Za-z\xc0-\xff])[^\x00-\x08\x0b\x0e-\x1f\x7f]*$/;

/**
 * The pieces (MCIDs) of a Figure zone that are body prose on their own: text
 * with no image or vector content in the piece, passing isBodyProse on the
 * piece's own text (mcidText) with its sizes weighed by glyphs (a heading
 * drawn as two shows is still a few glyphs), set as a paragraph (readsAsParagraph: a
 * diagram's body-size labels are not), and opening with readable bytes
 * (READABLE_LEAD) that are not a caption word (CAPTION_LEAD). A detector figure box often takes in the text beside an
 * image, or a panel's text beside its icon; those pieces are read as text. A heading-sized piece (readsAsHeadingPiece:
 * a heading set beside a photo, perhaps with a short line under it) is read as text too, with the same lead checks;
 * left in the Figure it would become part of the photo's description. A heading piece stays in the Figure, as a
 * label of it, when it lies on the Figure's own vector drawing (`onDrawing`: a label on a diagram's cell), and when
 * moving the heading pieces would leave the Figure with no image piece and no other text while it holds art
 * (`holdsArt`: a drawing's paths): a diagram's only label row, set large, whose move would send the drawing back to
 * Artifact (see the caller). A Figure holding only text -- a heading the detector boxed apart from its photo -- may
 * be emptied: nothing goes to Artifact.
 * Image pieces, short or small-type labels, and captions stay in the Figure.
 */
export function figureProsePieces(
  mcids: readonly number[],
  hasImageOrVector: (mcid: number) => boolean,
  mcidText: ReadonlyMap<number, ZoneTextStats>,
  bodySize: number,
  options: { onDrawing?: (mcid: number) => boolean; holdsArt?: boolean } = {},
): number[] {
  const { onDrawing = () => false, holdsArt = false } = options;
  const body = new Set<number>();
  const heading = new Set<number>();
  for (const m of mcids) {
    const st = mcidText.get(m);
    const lead = st?.lead ?? '';
    if (hasImageOrVector(m) || !READABLE_LEAD.test(lead) || CAPTION_LEAD.test(lead)) continue;
    if (isBodyProse(byGlyphs(st), bodySize) && readsAsParagraph(st, bodySize)) body.add(m);
    else if (readsAsHeadingPiece(st, bodySize) && !onDrawing(m)) heading.add(m);
  }
  // What stays in the Figure once the pieces move: an image piece, or text of its own. With neither, heading pieces
  // move only from a Figure with no art, so the move never releases a drawing to Artifact.
  const keeps = mcids.some((m) => !body.has(m) && !heading.has(m) && (hasImageOrVector(m) || (mcidText.get(m)?.glyphs ?? 0) > 0));
  return mcids.filter((m) => body.has(m) || ((keeps || !holdsArt) && heading.has(m)));
}

/**
 * Whether a piece's box (device space) lies on a vector path of the figure zone's own drawing: a path (or paths-only
 * form) lying mostly inside the zone that covers most of the piece. Images are not paths: a heading over a photo is
 * not on a drawing.
 */
export function pieceOnFigureDrawing(
  piece: readonly [number, number, number, number],
  zone: Pick<ZoneBand, 'xLeft' | 'xRight' | 'yBottom' | 'yTop'>,
  vectorPaths: readonly PaintedPathBox[],
): boolean {
  const inter = (a: readonly number[], b: readonly number[]): number =>
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const z = [zone.xLeft, zone.yBottom, zone.xRight, zone.yTop];
  const pieceArea = Math.max(1e-6, (piece[2] - piece[0]) * (piece[3] - piece[1]));
  return vectorPaths.some((p) => {
    const box = [p.x0, p.y0, p.x1, p.y1];
    const area = Math.max(1, p.x1 - p.x0) * Math.max(1, p.y1 - p.y0);
    return inter(box, z) >= DRAWING_MIN_INSIDE_SHARE * area && inter(box, piece) >= DRAWING_MIN_INSIDE_SHARE * pieceArea;
  });
}

/** A heading-sized piece's text is at least this many points above body size, for most of its glyphs. */
const HEADING_PIECE_MIN_STEP_PT = 2;
/** ...and has at least this many glyphs (a diagram's big letter or number callouts do not). */
const HEADING_PIECE_MIN_GLYPHS = 12;

/**
 * Whether a piece of a Figure zone is a heading set beside the figure: most of its glyphs at least
 * HEADING_PIECE_MIN_STEP_PT above body size, none smaller than body type (a photo's small labels and badges are
 * not), and at least HEADING_PIECE_MIN_GLYPHS glyphs. A short body-size line under the heading may share the piece.
 */
export function readsAsHeadingPiece(stats: ZoneTextStats | undefined, bodySize: number): boolean {
  if (!stats || !(bodySize > 0) || stats.glyphs < HEADING_PIECE_MIN_GLYPHS) return false;
  const sizes = stats.sizeGlyphs ?? stats.sizes;
  let total = 0;
  let large = 0;
  for (const [size, n] of sizes) {
    if (size < bodySize - 0.5) return false;
    total += n;
    if (size >= bodySize + HEADING_PIECE_MIN_STEP_PT) large += n;
  }
  return total > 0 && large * 2 > total;
}

/** A figure's text reads as a paragraph when its lines are this close (times the body size) or closer. */
const PARAGRAPH_MAX_LEADING = 1.6;
/** ...and its lines average this many glyphs or more (axis labels and short callouts do not). */
const PARAGRAPH_MIN_GLYPHS_PER_LINE = 20;

/**
 * Whether a piece's text is set as a paragraph: two or more lines, each next
 * line within PARAGRAPH_MAX_LEADING body sizes, averaging
 * PARAGRAPH_MIN_GLYPHS_PER_LINE glyphs a line. A diagram's labels sit apart
 * (beside the parts they name) or are short; prose runs at its normal leading.
 */
export function readsAsParagraph(stats: ZoneTextStats | undefined, bodySize: number): boolean {
  if (!stats || !(bodySize > 0)) return false;
  const ys = [...stats.baselines].sort((a, b) => b - a);
  const lines: number[] = [];
  for (const y of ys) if (!lines.length || lines[lines.length - 1] - y > bodySize * 0.5) lines.push(y);
  if (lines.length < 2 || stats.glyphs / lines.length < PARAGRAPH_MIN_GLYPHS_PER_LINE) return false;
  for (let i = 1; i < lines.length; i++) if (lines[i - 1] - lines[i] > bodySize * PARAGRAPH_MAX_LEADING) return false;
  return true;
}

// A section-header zone is body prose, not a heading, when its text is set no
// larger than body type, mostly not bold, and reads like running text: three
// or more lines, about 12+ words (~60 glyphs), or a sentence ending. A real
// heading is short, or larger, or bold (QC: one title had 24 of 41 headings
// of this prose shape; another's 157 deepest headings had 1).
const PROSE_HEADING_MIN_LINES = 3;
const SENTENCE_END = new Set(['.', '?', '!']);
const HEADING_TAG = /^H[1-6]$/;


export function isProseHeading(stats: ZoneTextStats | undefined, bodySize: number, fontTraits: (name: string) => FontTraits): boolean {
  if (!stats || !(bodySize > 0)) return false;
  let total = 0;
  let larger = 0;
  for (const [size, n] of stats.sizes) { total += n; if (size > bodySize + 0.5) larger += n; }
  if (total === 0 || larger * 2 >= total) return false;
  let runs = 0;
  let bold = 0;
  let simple = true;
  for (const [name, n] of stats.fonts ?? []) {
    const t = fontTraits(name);
    runs += n;
    if (t.bold) bold += n;
    if (!t.simple) simple = false;
  }
  if (runs > 0 && bold * 2 >= runs) return false;
  const ys = [...stats.baselines].sort((a, b) => b - a);
  let lines = ys.length ? 1 : 0;
  for (let i = 1; i < ys.length; i++) if (ys[i - 1] - ys[i] > bodySize * 0.5) lines++;
  // A sentence ending is read from the raw byte only for a one-byte font.
  const endsSentence = simple && SENTENCE_END.has(stats.lastChar ?? '');
  return lines >= PROSE_HEADING_MIN_LINES || stats.glyphs >= PROSE_MIN_GLYPHS || endsSentence;
}

/**
 * A text-only figure with at least this many characters is a block of text,
 * not a label: retag-text-only-figures.ts (the pass after the build) never
 * merges one into a neighbour and tags it P on its own. Same threshold.
 */
const TEXT_BLOCK_MIN_CHARS = 60;

/** Column lines: each part of a split figure holds at least this many lines... */
const COLUMN_MIN_LINES = 2;
/** ...whose median width is at least this share of the part's text width (short labels spread over a diagram are not). */
const COLUMN_MIN_LINE_SHARE = 0.5;

/** A drawing lies mostly inside its figure box: at least this share of its own box (a background running past the box is not the figure's). */
const DRAWING_MIN_INSIDE_SHARE = 0.5;

/**
 * Whether a drawing (a non-rectilinear path) covers at least
 * DRAWING_MIN_INSIDE_SHARE of the zone's area: text set inside a larger
 * drawing, which holdsDrawing (the drawing mostly inside the zone) misses.
 */
function drawingCovers(zone: OrderableZone, paths: readonly PaintedPathBox[]): boolean {
  const b = zone.bbox;
  const area = Math.max(1, b.w) * Math.max(1, b.h);
  return paths.some((p) => {
    if (p.rectilinear) return false;
    const iw = Math.min(p.x1, b.x + b.w) - Math.max(p.x0, b.x);
    const ih = Math.min(p.y1, b.y + b.h) - Math.max(p.y0, b.y);
    return iw > 0 && ih > 0 && (iw * ih) / area >= DRAWING_MIN_INSIDE_SHARE;
  });
}

/**
 * Whether a figure zone holds a drawing: a painted path or form (top-left
 * page space) whose centre is inside the zone, that lies mostly inside it
 * (DRAWING_MIN_INSIDE_SHARE), and that is not upright. An upright path --
 * rectangles and lines straight across or down only: frames, backgrounds,
 * cell fills, rules -- is layout. A curve, a diagonal or a rotated shape is
 * a drawing, and so is a form XObject, which may hold anything. Diagrams
 * drawn only in upright boxes and lines (a bar chart) are not found.
 * A zone found here is marked takesArt, so tagContentStream puts the paths
 * mostly inside it into its Figure (its art); other zones take no path.
 */
function holdsDrawing(zone: OrderableZone, paths: readonly PaintedPathBox[]): boolean {
  const b = zone.bbox;
  return paths.some((p) => {
    if (p.rectilinear) return false;
    const cx = (p.x0 + p.x1) / 2;
    const cy = (p.y0 + p.y1) / 2;
    if (!(cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h)) return false;
    // Extents of at least 1 pt, so a straight line is measured by its length.
    const iw = Math.max(1, Math.min(p.x1, b.x + b.w) - Math.max(p.x0, b.x));
    const ih = Math.max(1, Math.min(p.y1, b.y + b.h) - Math.max(p.y0, b.y));
    return (iw * ih) / (Math.max(1, p.x1 - p.x0) * Math.max(1, p.y1 - p.y0)) >= DRAWING_MIN_INSIDE_SHARE;
  });
}

/** A page's form XObjects' /BBox and /Matrix by resource name, for paintedPathBoxes and tagContentStream; null for an
 *  image or a name it can't read. `pathsOnly` when the form has no XObjects of its own and its content shows no text. */
/** Marked-content property keys that carry replacement text (ISO 32000 14.9). */
const FORM_REPLACEMENT_KEYS = ['ActualText', 'Alt', 'E'];

/** The page's named property lists (/Resources /Properties, inherited too) that carry replacement text (/ActualText, /Alt, /E). */
export function replacementPropertyLists(doc: PDFDocument, pageNode: PDFPageLeaf): Set<string> {
  const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const out = new Set<string>();
  const resources = pageNode.Resources();
  const props = resources instanceof PDFDict ? look(resources.get(PDFName.of('Properties'))) : undefined;
  if (!(props instanceof PDFDict)) return out;
  for (const [key, raw] of props.entries()) {
    const d = look(raw);
    if (d instanceof PDFDict && FORM_REPLACEMENT_KEYS.some((k) => d.get(PDFName.of(k)) !== undefined)) out.add(key.decodeText());
  }
  return out;
}

export function pageFormBoxes(doc: PDFDocument, pageNode: PDFPageLeaf): FormBoxResolver {
  const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const numbers = (o: PDFObject | undefined, n: number): number[] | null => {
    const a = look(o);
    if (!(a instanceof PDFArray) || a.size() !== n) return null;
    const v = Array.from({ length: n }, (_, i) => look(a.get(i)));
    return v.every((x) => x instanceof PDFNumber) ? v.map((x) => (x as PDFNumber).asNumber()) : null;
  };
  let xobjects: PDFDict | undefined;
  try {
    const res = pageNode.Resources();   // inherited from a parent Pages node too
    const x = res instanceof PDFDict ? look(res.get(PDFName.of('XObject'))) : undefined;
    if (x instanceof PDFDict) xobjects = x;
  } catch { xobjects = undefined; }
  // What a form's own content paints, read by tokens (so a comment or a string never hides or fakes an operator):
  // 'paths' when it paints paths and nothing else, 'none' when it paints nothing (empty or clipping only), else
  // 'mixed' (text, an image, an inline image, a shading or a nested form; or content that can't be read). `paints`: how
  // many path-painting operators a 'paths' form has, so a form's artwork keeps its complexity.
  const formPaint = (s: PDFStream): { kind: 'paths' | 'none' | 'mixed'; paints: number; curves: boolean } => {
    const mixed = { kind: 'mixed' as const, paints: 0, curves: false };
    try {
      const res = look(s.dict.get(PDFName.of('Resources')));
      const xo = res instanceof PDFDict ? look(res.get(PDFName.of('XObject'))) : undefined;
      if (xo instanceof PDFDict && xo.keys().length > 0) return mixed;
      const anyS = s as unknown as { decode?: () => Uint8Array };
      const bytes = typeof anyS.decode === 'function' ? anyS.decode() : s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : null;
      if (!bytes) return mixed;
      // Marked content inside the form that carries replacement text (inline, or through the form's own named property
      // list) is content, not drawing art; a named list that can't be found is treated the same way.
      const formProps = res instanceof PDFDict ? look(res.get(PDFName.of('Properties'))) : undefined;
      const listHasReplacement = (name: string): boolean => {
        const d = formProps instanceof PDFDict ? look(formProps.get(PDFName.of(name))) : undefined;
        return !(d instanceof PDFDict) || FORM_REPLACEMENT_KEYS.some((k) => d.get(PDFName.of(k)) !== undefined);
      };
      let paints = 0;
      let curves = false;
      let operands: Array<{ t: string; v: string }> = [];
      let dictDepth = 0;
      for (const tk of tokenize(Buffer.from(bytes).toString('latin1'))) {
        if (tk.t === '<<') dictDepth++;
        else if (tk.t === '>>') dictDepth = Math.max(0, dictDepth - 1);
        if (tk.t !== 'op' || dictDepth > 0) { operands.push(tk); continue; }
        if (FORM_NON_PATH_OPS.has(tk.v)) return mixed;
        if (FORM_PAINT_OPS.has(tk.v)) paints++;
        if (tk.v === 'c' || tk.v === 'v' || tk.v === 'y') curves = true;
        // A pattern colour paints the pattern's own content (text or an image, maybe), which isn't read here.
        if ((tk.v === 'scn' || tk.v === 'SCN') && operands.some((o) => o.t === 'name')) return mixed;
        if ((tk.v === 'cs' || tk.v === 'CS') && operands.some((o) => o.v === '/Pattern')) return mixed;
        if (tk.v === 'BDC') {
          if (operands.some((o) => o.t === 'name' && FORM_REPLACEMENT_KEYS.includes(o.v.replace(/^\//, '')))) return mixed;
          const names = operands.filter((o) => o.t === 'name');
          if (!operands.some((o) => o.t === '<<') && names.length >= 2 && listHasReplacement(names[1].v.replace(/^\//, ''))) return mixed;
        }
        operands = [];
      }
      return { kind: paints > 0 ? 'paths' : 'none', paints, curves };
    } catch { return mixed; }
  };
  const cache = new Map<string, ReturnType<FormBoxResolver>>();
  return (name) => {
    if (cache.has(name)) return cache.get(name) ?? null;
    const s = look(xobjects?.get(PDFName.of(name)));
    let out: ReturnType<FormBoxResolver> = null;
    if (s instanceof PDFStream && s.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') {
      const bbox = numbers(s.dict.get(PDFName.of('BBox')), 4);
      const matrix = numbers(s.dict.get(PDFName.of('Matrix')), 6) ?? [1, 0, 0, 1, 0, 0];
      // A form that paints nothing is left unresolved, so it is placed as before (the unit square at the transform):
      // its box alone is no drawing, and must not make one.
      const paint = bbox ? formPaint(s) : { kind: 'none' as const, paints: 0, curves: false };
      if (bbox && paint.kind !== 'none') out = { bbox: bbox as [number, number, number, number], matrix: matrix as [number, number, number, number, number, number], pathsOnly: paint.kind === 'paths', paints: paint.paints, curves: paint.curves };
    }
    cache.set(name, out);
    return out;
  };
}

/**
 * The path-only rule on a figure zone that holds only art (`art`, its MCIDs), from the page's drawn items by MCID:
 * its paths and path-only forms; the page's other tagged text (not Artifact), a heading by its zone's H tag, a caption
 * by its Caption tag or caption lead word; and images in the page's other Figure zones.
 */
function pathOnlyZoneVerdict(
  items: McidGeometryItem[],
  zoneIndex: number,
  art: ReadonlySet<number>,
  assignments: McidAssignment[],
  zoneIndexToTag: ReadonlyMap<number, string>,
  bodySize: number,
): PathOnlyFigureVerdict | null {
  const zoneOf = new Map(assignments.map((a) => [a.mcid, a.zoneIndex]));
  const tagOf = (mcid: number): string => zoneIndexToTag.get(zoneOf.get(mcid) ?? -1) ?? '';
  const paths: Box[] = [];
  for (const it of items) {
    if (it.mcid === null || !art.has(it.mcid)) continue;
    if (it.replacement || it.pattern) return null; // replacement text is content; a pattern paint's content isn't read
    if (it.kind === 'path' && it.box) paths.push(it.painted ?? it.box); // what it paints, stroke width included
    else if (it.kind === 'form' && it.pathsOnly && it.box) for (let k = 0; k < Math.max(1, it.paths ?? 1); k++) paths.push(it.box);
    else if (it.kind !== 'path') return null; // text, an image, a form holding more than paths, or a shading
  }
  if (paths.length === 0) return null;
  const firstRaw = leadingTextByMcid(items);
  const text: PathOnlyFigureText[] = [];
  const imageFigureBoxes: Box[] = [];
  for (const it of items) {
    if (it.mcid === null || it.artifact || !it.box || zoneOf.get(it.mcid) === zoneIndex) continue;
    const tag = tagOf(it.mcid);
    if (!tag || tag === 'Artifact') continue;
    if (it.kind === 'text') {
      const captionWord = CAPTION_LEAD.test(firstRaw.get(it.mcid) ?? '');
      text.push({ box: it.box, size: it.size ?? 0, glyphs: it.glyphs ?? 0, heading: HEADING_TAG.test(tag), caption: tag === 'Caption' || captionWord, captionWord });
    } else if (tag === 'Figure' && (it.kind === 'image' || (it.kind === 'form' && !it.pathsOnly))) {
      imageFigureBoxes.push(it.box);
    }
  }
  return classifyPathOnlyFigureGeometry({ paths, text, imageFigureBoxes, bodySize });
}

/** Operators that put something other than a path on the page: text, images (inline too), shadings, nested XObjects. */
const FORM_NON_PATH_OPS = new Set(['BT', 'Tj', 'TJ', "'", '"', 'BI', 'ID', 'EI', 'Do', 'sh', 'd0', 'd1']);
/** Path-painting operators (a clipping-only path ends with n). */
const FORM_PAINT_OPS = new Set(['f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*']);

/** A page's painted paths and forms (paintedPathBoxes) in zone space (top-left origin, points). */
function pagePathsInZoneSpace(doc: PDFDocument, page: PDFPage, content: string): PaintedPathBox[] {
  return paintedPathBoxes(content, pageFormBoxes(doc, page.node)).map((p) => {
    const r = deviceToZone(page, p.x0, p.x1, p.y1, p.y0);
    return { ...p, x0: r.x, x1: r.x + r.w, y0: r.y, y1: r.y + r.h };
  });
}

/**
 * The figure zones on a page that hold a drawing (holdsDrawing), by zone index.
 * Their drawings are Artifacts, outside their MCIDs, so a check of the MCIDs
 * alone takes a labelled vector diagram for text.
 */
function figureZonesWithDrawings(doc: PDFDocument, page: PDFPage, figures: ReadonlyArray<{ zone: OrderableZone; index: number }>, content: string): Set<number> {
  const out = new Set<number>();
  if (figures.length === 0) return out;
  const paths = pagePathsInZoneSpace(doc, page, content);
  for (const f of figures) {
    if (holdsDrawing(f.zone, paths)) out.add(f.index);
  }
  return out;
}

/**
 * Whether the glyph boxes inside `part` read as column lines: COLUMN_MIN_LINES
 * or more lines (boxes grouped by baseline), and the median line as wide as
 * COLUMN_MIN_LINE_SHARE of all the part's text. A diagram's scattered short
 * labels fail it; a column of running text passes.
 */
function looksLikeColumnLines(part: OrderableZone, text: readonly TextBox[]): boolean {
  const b = part.bbox;
  const own = text
    .filter((t) => {
      const cx = (t.x0 + t.x1) / 2;
      const cy = (t.y0 + t.y1) / 2;
      return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h && t.y1 > t.y0;
    })
    .sort((p, q) => (p.y0 + p.y1) - (q.y0 + q.y1));
  if (own.length === 0) return false;
  const heights = own.map((t) => t.y1 - t.y0).sort((p, q) => p - q);
  const tol = heights[heights.length >> 1] / 2;
  const lines: Array<{ cy: number; x0: number; x1: number }> = [];
  for (const t of own) {
    const cy = (t.y0 + t.y1) / 2;
    const last = lines[lines.length - 1];
    if (last && Math.abs(cy - last.cy) <= tol) { last.x0 = Math.min(last.x0, t.x0); last.x1 = Math.max(last.x1, t.x1); }
    else lines.push({ cy, x0: t.x0, x1: t.x1 });
  }
  if (lines.length < COLUMN_MIN_LINES) return false;
  const width = Math.max(...lines.map((l) => l.x1)) - Math.min(...lines.map((l) => l.x0));
  const widths = lines.map((l) => l.x1 - l.x0).sort((p, q) => p - q);
  return width > 0 && widths[widths.length >> 1] >= COLUMN_MIN_LINE_SHARE * width;
}

/**
 * Figure zones to make paragraph zones before splitZonesAtTextGutters, so
 * each column's text is read in its own column instead of across the gutter
 * line by line. A zone qualifies when:
 * - its text lies on both sides of one of the page's column gutters
 *   (findColumnGutters), and each part the split would make holds column
 *   lines (looksLikeColumnLines), so a diagram's scattered labels stay
 *   together;
 * - it holds no drawing (holdsDrawing, from the page's painted paths) and,
 *   on a trial tagging of the page, no image;
 * - its text is body prose (isBodyProse, the test the build applies after
 *   tagging) or a block of TEXT_BLOCK_MIN_CHARS or more in any size. Such a
 *   zone ends up P anyway, here or in the text-only figure pass after the
 *   build.
 * Figure zones that do not cross a gutter are left to the usual path.
 */
export function proseFiguresAcrossGutters(doc: PDFDocument, zones: readonly OrderableZone[], pageText: PageTextBoxes | undefined, bodySize: number): Set<OrderableZone> {
  const out = new Set<OrderableZone>();
  if (!pageText || !(bodySize > 0)) return out;
  const pages = doc.getPages();
  const byPage = new Map<number, OrderableZone[]>();
  for (const z of zones) {
    const arr = byPage.get(z.pageNumber); if (arr) arr.push(z); else byPage.set(z.pageNumber, [z]);
  }
  for (const [pageNumber, pageZones] of byPage) {
    const page = pages[pageNumber - 1];
    const text = pageText.get(pageNumber) ?? [];
    if (!page || text.length === 0 || !pageZones.some((z) => z.zoneType === 'figure')) continue;
    const gutters = findColumnGutters(text);
    if (gutters.length === 0) continue;
    const candidates = pageZones
      .filter((z) => z.zoneType === 'figure')
      .map((z) => ({ z, parts: splitZoneAtGutters(z, text, gutters) }))
      .filter(({ parts }) => parts.length > 1 && parts.every((part) => looksLikeColumnLines(part, text)));
    if (candidates.length === 0) continue;
    const content = pageContent(doc, page.node);
    if (content === null) continue;
    const paths = pagePathsInZoneSpace(doc, page, content);
    const crossing = candidates.filter(({ z }) => !holdsDrawing(z, paths)).map(({ z }) => z);
    if (crossing.length === 0) continue;
    const bands: ZoneBand[] = pageZones.map((z, i) => {
      const m = canonicalToTag(z.zoneType);
      return { zoneIndex: i, ...zoneToDevice(page, z.bbox), tag: m.tag, isArtifact: !!m.isArtifact, unzonedOnly: isUnzonedOnly(z) };
    });
    const { content: tagged, assignments, zoneText } = tagContentStream(content, bands, 0);
    for (const z of crossing) {
      const i = pageZones.indexOf(z);
      const mcids = assignments.filter((a) => a.zoneIndex === i).map((a) => a.mcid);
      if (mcids.length === 0 || mcids.some((m) => mcidHasImageOrVectorContent(tagged, m))) continue;
      const combined = mcids.map((m) => extractMcidText(tagged, m)).join(' ').trim();
      if (combined.length === 0 || looksLikeProductionStamp(combined)) continue;
      if (combined.length >= TEXT_BLOCK_MIN_CHARS || isBodyProse(zoneText.get(i), bodySize)) out.add(z);
    }
  }
  return out;
}

/**
 * One page's elements for captionsAcrossHeadings, in reading order: each
 * tagged zone that is not an Artifact and that `keep` keeps (it has content
 * left), with its final tag (`tagOf`) and the middle of its box. A zone with
 * no entry in `meta` is skipped, not trusted to exist.
 */
export function captionCheckElements(
  page: ReadonlyArray<{ zone: OrderableZone }>,
  meta: ReadonlyMap<OrderableZone, { tag: string; isArtifact: boolean; index: number }>,
  keep: (index: number) => boolean,
  tagOf: (index: number, tag: string) => string,
): Array<{ index: number; tag: string; y: number }> {
  return page.flatMap(({ zone }) => {
    const m = meta.get(zone);
    if (!m || m.isArtifact || !keep(m.index)) return [];
    return [{ index: m.index, tag: tagOf(m.index, m.tag), y: zone.bbox.y + zone.bbox.h / 2 }];
  });
}

/**
 * Captions cut off from their figure, to tag P: given one page's elements in
 * reading order (their final tags, only those with content, and the middle
 * of each one's box from the top of the page), the indexes of the Captions
 * with a heading between them and the nearest Figure or Table on one side,
 * both in reading order and on the page (the heading's middle lies between
 * theirs), and on the other side no Figure or Table that is not cut off the
 * same way. A detector caption label on a sidebar's text, under a heading
 * below the sidebar's picture, is one. A caption with no Figure or Table on
 * its page is left as it is, and so is one that reading order alone puts a
 * heading next to (the other column's first heading).
 */
export function captionsAcrossHeadings(page: ReadonlyArray<{ tag: string; y: number }>): Set<number> {
  const isTarget = (tag: string): boolean => tag === 'Figure' || tag === 'Table';
  // What a caption meets going one way: a Figure/Table first, one with a heading between them on the page, or neither.
  const side = (i: number, step: 1 | -1): 'target' | 'heading-then-target' | 'no-target' => {
    const headingYs: number[] = [];
    for (let j = i + step; j >= 0 && j < page.length; j += step) {
      if (HEADING_TAG.test(page[j].tag)) headingYs.push(page[j].y);
      else if (isTarget(page[j].tag)) {
        const lo = Math.min(page[i].y, page[j].y);
        const hi = Math.max(page[i].y, page[j].y);
        return headingYs.some((y) => y > lo && y < hi) ? 'heading-then-target' : 'target';
      }
    }
    return 'no-target';
  };
  const out = new Set<number>();
  page.forEach((t, i) => {
    if (t.tag !== 'Caption') return;
    const sides = [side(i, -1), side(i, 1)];
    if (!sides.includes('target') && sides.includes('heading-then-target')) out.add(i);
  });
  return out;
}

export function buildStructTreeFromZones(
  doc: PDFDocument,
  detectedZones: OrderableZone[],
  lang = 'en-US',
  /** The pages' upright glyph boxes (collectPageTextBoxes), for column gutters in reading order. */
  pageText?: PageTextBoxes,
): BuildResult {
  if (detectedZones.length === 0) return { elements: 0, mcids: 0, pages: 0, droppedZoneCounts: {}, unzonedParagraphZones: 0, runningHeadZones: 0, proseFigures: 0, proseHeadings: 0, hasParts: false, headingCappedHeadings: [] };

  // Seam C only tags GENUINELY untagged PDFs. Running on a doc that already has a
  // /StructTreeRoot (and existing MCID marked content) would create duplicate /
  // nested MCIDs and two coexisting structure trees. The worker gates on
  // `!isTagged`; this is the defensive backstop.
  if (doc.catalog.get(PDFName.of('StructTreeRoot'))) {
    throw new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot');
  }

  // A section-header that is really a running head becomes a header/footer
  // zone, so it is tagged as an Artifact rather than a heading.
  const runningHeads = recurringBandHeadingZones(doc, detectedZones);
  // A page number the detector labelled as text is pagination too, and so is
  // one inside a figure box (a new zone over its line).
  const pageNumbers = pageNumberZones(doc, detectedZones.filter((z) => !runningHeads.has(z)));
  const detectedSet = new Set(detectedZones);
  const figurePageNumbers = [...pageNumbers].filter(([z]) => !detectedSet.has(z)).map(([z, region]) => ({ ...z, zoneType: region }));
  // Text in no zone in a page band gets a header/footer zone of its own, judged with the detector's below.
  const bandZones = bandZonesForUnzonedText(doc, detectedZones, pageText);
  const judgedZones = [...detectedZones, ...bandZones];
  // The header/footer zones stay Artifacts only when their text is pagination.
  const headerFooter = headerFooterZoneVerdicts(doc, judgedZones);
  const headerFooterCounts = { artifact: 0, paragraph: 0, mixed: 0, cidKept: 0, encodingKept: 0 };
  const splitPaginationZones: OrderableZone[] = [];
  for (const v of headerFooter.values()) {
    headerFooterCounts[v.outcome === 'cid' ? 'cidKept' : v.outcome === 'encoding' ? 'encodingKept' : v.outcome]++;
    if (v.outcome === 'mixed') for (const l of v.lines) if (l.kind !== 'text') splitPaginationZones.push({ ...l.zone, splitPagination: true } as OrderableZone);
  }
  const relabelled = [...judgedZones.map((z) => {
    const region = runningHeads.get(z) ?? pageNumbers.get(z);
    if (region) return { ...z, zoneType: region };
    const outcome = headerFooter.get(z)?.outcome;
    // splitSource: the only zone its split-out pagination lines take text from in content tagging (regionFor).
    if (outcome === 'mixed') return { ...z, zoneType: 'paragraph' as const, splitSource: true };
    return outcome === 'paragraph' ? { ...z, zoneType: 'paragraph' as const } : z;
  }), ...figurePageNumbers, ...splitPaginationZones];
  // A figure box over body prose that crosses a column gutter is a paragraph, so it splits too.
  const bodySize = documentBodySize(doc);
  const proseAcross = proseFiguresAcrossGutters(doc, relabelled, pageText, bodySize);
  // yieldsToText: the parts keep the figure's place behind other text zones in content tagging (regionFor).
  const retyped = relabelled.map((z) => (proseAcross.has(z) ? { ...z, zoneType: 'paragraph' as const, yieldsToText: true } : z));
  // Then a text zone holding a line from each column is split at the gutter.
  const zones = splitZonesAtTextGutters(retyped, pageText);

  const unzoned = paragraphZonesForUnzonedText(doc, zones, pageText);
  const unzonedSet = new Set<OrderableZone>(unzoned);
  const allZones = [...zones, ...unzoned];
  const ordered = synthesizeReadingOrder(allZones, undefined, pageText);
  const pageDensity = pageText ? pageDensityFromTextBoxes(pageText) : undefined;
  const { tagged, hasParts, cappedHeadings: headingCappedHeadings } = tagOrderedZones(ordered, pageDensity);
  if (headingCappedHeadings.length > 0) {
    logger.warn(
      `[struct-tree-builder] H6 cap affected ${headingCappedHeadings.length} heading(s) after the parts shift: ` +
      headingCappedHeadings.map((c) => `p.${c.pageNumber} (H${c.from}->H${c.to})`).join(', '),
    );
  }
  const forest = assembleHierarchy(tagged);

  // zone → its resolved tag/mapping and a stable index
  const zoneMeta = new Map<OrderableZone, { tag: string; isArtifact: boolean; index: number }>();
  tagged.forEach((t, i) => zoneMeta.set(t.zone, { tag: t.tag, isArtifact: !!t.mapping.isArtifact, index: i }));

  const pages = doc.getPages();
  const pageByNumber = new Map<number, number>();     // 1-based zone pageNumber → 0-based doc index
  // detector page numbers are 1-based and align with doc page order
  pages.forEach((_, i) => pageByNumber.set(i + 1, i));

  // ── 2c: tag each page's content stream, collect zone → { pageIdx, mcids }
  const zoneMcids = new Map<number, { pageIdx: number; mcids: number[] }>(); // key = zone index
  // Figure zones whose content is body-text prose with no image, tagged P instead (key = zone index).
  const proseFigureZones = new Set<number>();
  // Section-header zones whose text is body prose, tagged P instead (key = zone index).
  const proseHeadingZones = new Set<number>();
  // Caption zones with a heading between them and any figure or table on their page, tagged P instead (key = zone index).
  const captionZonesAsP = new Set<number>();
  // Figure zones that hold a drawing (figureZonesWithDrawings), never tagged P for their text as a whole (key = zone index).
  const drawnFigureZones = new Set<number>();
  // Figure zones whose drawing's art joined their Figure and stayed there (key = zone index).
  const artFigureZones = new Set<number>();
  const pathOnlyKinds: PathOnlyFigureKind[] = [];
  // Figure zones that stay Figures but whose body-prose pieces are tagged P beside them (key = zone index → those MCIDs).
  const prosePiecesByZone = new Map<number, Set<number>>();
  const drawnFigureIds: string[] = [];
  const taggedByPage = new Map<number, TaggedZone[]>();
  for (const t of tagged) {
    const arr = taggedByPage.get(t.zone.pageNumber); if (arr) arr.push(t); else taggedByPage.set(t.zone.pageNumber, [t]);
  }
  const parentTree = new Map<number, PDFRef[]>();     // pageIdx → [elemRef by mcid]

  const zonesByPage = new Map<number, OrderableZone[]>();
  for (const z of allZones) {
    const arr = zonesByPage.get(z.pageNumber); if (arr) arr.push(z); else zonesByPage.set(z.pageNumber, [z]);
  }

  // Process EVERY page, not just ones the detector found a zone on. A page
  // with zero zones (a blank interstitial, or one with only print-shop
  // registration marks / slug text) still has raw, un-marked content in its
  // stream -- skipping it left that content completely untagged (not even
  // /Artifact), a real PDF/UA violation confirmed live by an external PAC
  // tool report on a document with several such pages. tagContentStream's
  // own Artifact fallback (any text/image with no matching band) correctly
  // handles an empty bands array, so this just needs to actually be called.
  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const pageNum = pageIdx + 1;
    const pageZones = zonesByPage.get(pageNum) ?? [];
    const page = pages[pageIdx];

    const bands: ZoneBand[] = pageZones.map((z) => {
      const m = zoneMeta.get(z)!;
      return {
        zoneIndex: m.index,
        ...zoneToDevice(page, z.bbox),
        tag: m.tag,
        isArtifact: m.isArtifact,
        yieldsToText: (z as { yieldsToText?: boolean }).yieldsToText === true,
        splitPagination: (z as { splitPagination?: boolean }).splitPagination === true,
        splitSource: (z as { splitSource?: boolean }).splitSource === true,
        unzonedOnly: isUnzonedOnly(z),
        discovered: unzonedSet.has(z),
      };
    });

    const content = pageContent(doc, page.node);
    if (content === null) {
      // This page's /Contents exists but couldn't be decoded (a real risk
      // now that EVERY page is processed, not just zoned ones -- flagged in
      // review). Leave it untouched rather than write back an empty stream
      // and silently destroy its real, still-intact content: it just won't
      // be accessibility-tagged, which is the same outcome the old
      // zones-only loop already had for any page with no detected zones.
      continue;
    }
    const pageFigures = pageZones.flatMap((z) => {
      const m = zoneMeta.get(z);
      return m && m.tag === 'Figure' ? [{ zone: z, index: m.index }] : [];
    });
    // A figure zone that holds a drawing takes the painted paths mostly inside it (its art), so the drawing and its
    // labels are one Figure; forms are placed by /BBox under /Matrix, not as the unit square at the CTM.
    const pageDrawn = figureZonesWithDrawings(doc, page, pageFigures, content);
    for (const i of pageDrawn) drawnFigureZones.add(i);
    for (const b of bands) if (pageDrawn.has(b.zoneIndex)) b.takesArt = true;
    const { content: initiallyTagged, assignments, zoneText, mcidText, artMcids } = tagContentStream(content, bands, 0, pageFormBoxes(doc, page.node));
    let pagePaths: PaintedPathBox[] | null = null;
    // The page's vector paths in device space (paths, and forms that paint only paths; no images), for heading pieces.
    let pageVectorPaths: PaintedPathBox[] | null = null;
    const formBoxes = pageFormBoxes(doc, page.node);
    const fontTraits = pageFontTraits(page);
    // Art MCIDs a figure zone gave back to Artifact (its text all went to P), left out of the zone's element.
    const artReleased = new Set<number>();
    // The page's drawn items by MCID, read once and only when a zone holds nothing but art (pathOnlyZoneVerdict).
    let pageItems: McidGeometryItem[] | null | undefined;

    // Real bug, 2026-11-25 (see git log): tagContentStream assigns an MCID
    // to a zone whenever ANY marked content falls inside its bbox -- but
    // "some marked content" can itself be content-free from a reader's
    // point of view (a clip-rect no-op with nothing drawn, or a lone
    // internal production stamp like "X1234/Smith/A01.01/123456/ab-R2"
    // with no image/vector at all). Confirmed live on a real title: a
    // "figure" zone over blank page space got an MCID (so the OLD
    // mcids.length > 0 check in build() below kept it) but wrapped no
    // drawable content whatsoever, surviving into the struct tree as an
    // empty Figure that Auto Mode's own alt-text drafting then
    // hallucinated page-irrelevant alt text for. Group this page's
    // assignments by zone and re-tag any zone whose MCID(s) don't survive
    // real-content scrutiny to /Artifact right here, before the content
    // stream is ever compressed/committed below -- droppedZoneIndexes
    // tells build() (further down) not to create a struct element for it
    // either, so no MCID is ever left dangling, claimed by neither a
    // struct element nor a tagged BDC.
    const zoneIndexToTag = new Map(bands.map((b) => [b.zoneIndex, b.tag]));
    const mcidsByZoneIndex = new Map<number, number[]>();
    for (const a of assignments) {
      const list = mcidsByZoneIndex.get(a.zoneIndex);
      if (list) list.push(a.mcid); else mcidsByZoneIndex.set(a.zoneIndex, [a.mcid]);
    }
    let tagged2 = initiallyTagged;
    const droppedZoneIndexes = new Set<number>();
    for (const [zoneIndex, mcids] of mcidsByZoneIndex) {
      // A drawing's art (the paths a takesArt zone took) is judged apart: the checks below read the other pieces, as
      // before art joined figures, and a zone holding only art is a drawing with no labels, kept.
      const art = mcids.filter((m) => artMcids.has(m));
      const pieces = mcids.filter((m) => !artMcids.has(m));
      const hasImageOrVector = pieces.some((m) => mcidHasImageOrVectorContent(tagged2, m));
      const combinedText = pieces.map((m) => extractMcidText(tagged2, m)).join(' ').trim();
      const isFigureZone = zoneIndexToTag.get(zoneIndex) === 'Figure';
      const shouldDemote =
        (!hasImageOrVector && combinedText.length === 0 && art.length === 0) ||
        (isFigureZone && !hasImageOrVector && looksLikeProductionStamp(combinedText));
      if (!shouldDemote) {
        if (isFigureZone && !hasImageOrVector && !drawnFigureZones.has(zoneIndex) && combinedText.length > 0 && isBodyProse(zoneText.get(zoneIndex), bodySize)) {
          for (const m of mcids) tagged2 = tagged2.replace(`/Figure <</MCID ${m}>> BDC`, `/P <</MCID ${m}>> BDC`);
          proseFigureZones.add(zoneIndex);
        }
        if (isFigureZone && pieces.length === 0 && art.length > 0) {
          // Nothing but path art: the path-only rule decides whether it is a drawing (kept) or decoration (an icon,
          // a frame, a backdrop, a rule or a banner), which goes back to Artifact with no element built for it.
          if (pageItems === undefined) pageItems = contentGeometryByMcid(initiallyTagged, pageFormBoxes(doc, page.node), pagePropertyMcids(doc, pageNum), replacementPropertyLists(doc, page.node));
          const verdict = pageItems ? pathOnlyZoneVerdict(pageItems, zoneIndex, new Set(art), assignments, zoneIndexToTag, bodySize) : null;
          if (verdict?.decorative) {
            for (const m of art) {
              const retag = retagMcidToArtifact(tagged2, m);
              if (retag.retagged) { tagged2 = retag.content; artReleased.add(m); }
            }
            droppedZoneIndexes.add(zoneIndex);
            pathOnlyKinds.push(verdict.kind);
            continue;
          }
        }
        if (isFigureZone && !proseFigureZones.has(zoneIndex)) {
          // Piece by piece: body prose the figure box took in, set as a paragraph, is read as text (figureProsePieces).
          const drawnOnly = !hasImageOrVector && drawnFigureZones.has(zoneIndex);
          const band = bands.find((b) => b.zoneIndex === zoneIndex);
          const onDrawing = (m: number): boolean => {
            const box = mcidText.get(m)?.box;
            if (!box || !band) return false;
            pageVectorPaths ??= paintedPathBoxes(content, (name) => { const f = formBoxes(name); return f?.pathsOnly ? f : null; });
            return pieceOnFigureDrawing(box, band, pageVectorPaths);
          };
          const prose = figureProsePieces(pieces, (m) => mcidHasImageOrVectorContent(tagged2, m), mcidText, bodySize, { onDrawing, holdsArt: art.length > 0 });
          // With no image piece, the zone's drawing is its figure: it stays whole when the drawing lies under that text
          // (prose set inside a diagram); a drawing beside it (a panel's icon) does not keep it.
          const drawingUnderText = (): boolean => {
            if (!drawnOnly) return false;
            const box = prose.map((m) => mcidText.get(m)?.box).reduce<[number, number, number, number] | undefined>(
              (a, b) => (!b ? a : !a ? b : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]), undefined);
            if (!box) return true;
            pagePaths ??= pagePathsInZoneSpace(doc, page, content);
            const textZone = { bbox: deviceToZone(page, box[0], box[2], box[3], box[1]) } as OrderableZone;
            return holdsDrawing(textZone, pagePaths) || drawingCovers(textZone, pagePaths);
          };
          if (prose.length > 0 && !drawingUnderText()) {
            for (const m of prose) tagged2 = tagged2.replace(`/Figure <</MCID ${m}>> BDC`, `/P <</MCID ${m}>> BDC`);
            if (prose.length === pieces.length) {
              // All its text is prose: the art beside it (a panel's icon or frame) goes back to Artifact, as before.
              for (const m of art) {
                const retag = retagMcidToArtifact(tagged2, m);
                if (retag.retagged) { tagged2 = retag.content; artReleased.add(m); }
              }
              proseFigureZones.add(zoneIndex);
            } else prosePiecesByZone.set(zoneIndex, new Set(prose));
          }
          if (art.some((m) => !artReleased.has(m))) artFigureZones.add(zoneIndex);
        }
        const headingTag = zoneIndexToTag.get(zoneIndex) ?? '';
        if (HEADING_TAG.test(headingTag) && isProseHeading(zoneText.get(zoneIndex), bodySize, fontTraits)) {
          for (const m of mcids) tagged2 = tagged2.replace(`/${headingTag} <</MCID ${m}>> BDC`, `/P <</MCID ${m}>> BDC`);
          proseHeadingZones.add(zoneIndex);
        }
        continue;
      }
      droppedZoneIndexes.add(zoneIndex);
      for (const m of mcids) {
        const retag = retagMcidToArtifact(tagged2, m);
        if (retag.retagged) tagged2 = retag.content;
      }
    }

    // The page's elements in reading order, as they will be tagged: a Caption
    // that captions nothing on it is tagged P, in the content too.
    const pageElements = captionCheckElements(
      taggedByPage.get(pageNum) ?? [],
      zoneMeta,
      (index) => mcidsByZoneIndex.has(index) && !droppedZoneIndexes.has(index),
      (index, tag) => (proseFigureZones.has(index) || proseHeadingZones.has(index) ? 'P' : tag),
    );
    for (const k of captionsAcrossHeadings(pageElements)) {
      const zoneIndex = pageElements[k].index;
      for (const m of mcidsByZoneIndex.get(zoneIndex) ?? []) tagged2 = tagged2.replace(`/Caption <</MCID ${m}>> BDC`, `/P <</MCID ${m}>> BDC`);
      captionZonesAsP.add(zoneIndex);
    }

    // swap the page's content stream
    const newStream = doc.context.flateStream(Buffer.from(tagged2, 'latin1'));
    const newRef = doc.context.register(newStream);
    page.node.set(PDFName.of('Contents'), newRef);
    page.node.set(PDFName.of('StructParents'), PDFNumber.of(pageIdx));

    for (const a of assignments) {
      if (droppedZoneIndexes.has(a.zoneIndex) || artReleased.has(a.mcid)) continue;
      const rec = zoneMcids.get(a.zoneIndex);
      if (rec) rec.mcids.push(a.mcid);
      else zoneMcids.set(a.zoneIndex, { pageIdx, mcids: [a.mcid] });
    }
    parentTree.set(pageIdx, []);
  }

  // ── 2b: build the StructElem tree
  const rootObj = doc.context.obj({ Type: PDFName.of('StructTreeRoot') }) as PDFDict;
  const rootRef = doc.context.register(rootObj);
  const docObj = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), P: rootRef }) as PDFDict;
  const docRef = doc.context.register(docObj);
  rootObj.set(PDFName.of('K'), doc.context.obj([docRef]));

  let elemCount = 1; // Document
  let mcidCount = 0;
  const droppedZoneCounts: Record<string, number> = {};

  const makeElem = (S: string, parentRef: PDFRef): { ref: PDFRef; dict: PDFDict } => {
    const dict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(S), P: parentRef }) as PDFDict;
    const ref = doc.context.register(dict);
    elemCount++;
    return { ref, dict };
  };

  // Attach MCID(s) on one page as an element's /K and register them in the ParentTree.
  const bindMcids = (leafRef: PDFRef, leafDict: PDFDict, pageIdx: number, mcids: readonly number[]): void => {
    if (mcids.length === 0) return;
    leafDict.set(PDFName.of('Pg'), pages[pageIdx].ref);
    leafDict.set(PDFName.of('K'), mcids.length === 1 ? PDFNumber.of(mcids[0]) : doc.context.obj(mcids.map((m) => PDFNumber.of(m))));
    const slots = parentTree.get(pageIdx)!;
    for (const m of mcids) { slots[m] = leafRef; mcidCount++; }
  };

  // Attach a leaf's MCID(s) as /K and register it in the ParentTree.
  const bindLeaf = (leafRef: PDFRef, leafDict: PDFDict, zone: OrderableZone): void => {
    const meta = zoneMeta.get(zone)!;
    const rec = zoneMcids.get(meta.index);
    if (!rec || rec.mcids.length === 0) return;
    bindMcids(leafRef, leafDict, rec.pageIdx, rec.mcids);
  };

  const setKids = (dict: PDFDict, childRefs: PDFRef[]): void => {
    dict.set(PDFName.of('K'), doc.context.obj(childRefs as PDFObject[]));
  };

  // Record the element's region as an /A /Layout /BBox (device space, bottom-left)
  // so a downstream step can crop it — e.g. render a Formula to send to math-OCR.
  const setLayoutBBox = (dict: PDFDict, zone: OrderableZone): void => {
    const pageIdx = pageByNumber.get(zone.pageNumber);
    if (pageIdx === undefined) return;
    const b = zone.bbox;
    const a = doc.context.obj({ O: PDFName.of('Layout') });
    const d = zoneToDevice(pages[pageIdx], b);
    a.set(PDFName.of('BBox'), doc.context.obj([d.xLeft, d.yBottom, d.xRight, d.yTop].map((n) => PDFNumber.of(n))));
    dict.set(PDFName.of('A'), a);
  };

  // Recursively realize a forest node under `parentRef`; returns the created refs (none for artifacts).
  const build = (node: StructNode, parentRef: PDFRef): PDFRef[] => {
    switch (node.kind) {
      case 'artifact':
        return []; // content already marked /Artifact; not in the /K flow
      case 'block': {
        const meta = zoneMeta.get(node.zone)!;
        const hasContent = (zoneMcids.get(meta.index)?.mcids.length ?? 0) > 0;
        if (!hasContent) {
          // Zones made here over unzoned text are no detector zone's: not counted as dropped detector zones.
          if (!unzonedSet.has(node.zone) && !isUnzonedOnly(node.zone)) droppedZoneCounts[node.zone.zoneType] = (droppedZoneCounts[node.zone.zoneType] ?? 0) + 1;
          // No marked content (a text run, image Do, or inline image -- see
          // content-stream.ts) actually falls inside this zone's bbox on the
          // page. Creating a StructElem here would leave an orphan with no
          // /K, which fails PDF/UA (an empty structure element) and, for a
          // Figure specifically, produces an unfixable "missing alt text"
          // issue for content that doesn't exist. Confirmed live: the
          // detector flagged a "figure" region on a document's title page
          // that overlapped no visual content at all (a real false
          // positive, first surfaced once Seam-C tagging actually ran
          // end-to-end in production). Drop the zone instead.
          return [];
        }
        const tag = (node.tag === 'Figure' && proseFigureZones.has(meta.index)) || proseHeadingZones.has(meta.index) || captionZonesAsP.has(meta.index) ? 'P' : node.tag;
        const prosePieces = tag === 'Figure' ? prosePiecesByZone.get(meta.index) : undefined;
        if (prosePieces) {
          // The Figure keeps its image and label pieces; each run of body-prose pieces (in content order) is a P beside it.
          const rec = zoneMcids.get(meta.index)!;
          const groups: Array<{ prose: boolean; mcids: number[] }> = [];
          for (const m of rec.mcids) {
            const prose = prosePieces.has(m);
            const last = groups[groups.length - 1];
            if (last && last.prose === prose) last.mcids.push(m); else groups.push({ prose, mcids: [m] });
          }
          const figureMcids = groups.filter((g) => !g.prose).flatMap((g) => g.mcids);
          const refs: PDFRef[] = [];
          let figureDone = false;
          for (const g of groups) {
            if (g.prose) {
              const p = makeElem('P', parentRef);
              bindMcids(p.ref, p.dict, rec.pageIdx, g.mcids);
              refs.push(p.ref);
            } else if (!figureDone) {
              figureDone = true;
              const f = makeElem('Figure', parentRef);
              bindMcids(f.ref, f.dict, rec.pageIdx, figureMcids);
              setLayoutBBox(f.dict, node.zone);
              if (drawnFigureZones.has(meta.index)) drawnFigureIds.push(`${f.ref.objectNumber}-${f.ref.generationNumber}`);
              refs.push(f.ref);
            }
          }
          return refs;
        }
        const { ref, dict } = makeElem(tag, parentRef);
        bindLeaf(ref, dict, node.zone);
        if (tag === 'Figure' || tag === 'Formula') setLayoutBBox(dict, node.zone);
        if (tag === 'Figure' && drawnFigureZones.has(meta.index)) drawnFigureIds.push(`${ref.objectNumber}-${ref.generationNumber}`);
        return [ref];
      }
      case 'table': {
        // coarse but valid: Table > TR > TD wrapping the region's content
        const table = makeElem('Table', parentRef);
        const tr = makeElem('TR', table.ref);
        const td = makeElem('TD', tr.ref);
        setLayoutBBox(table.dict, node.zone);
        bindLeaf(td.ref, td.dict, node.zone);
        setKids(tr.dict, [td.ref]);
        setKids(table.dict, [tr.ref]);
        return [table.ref];
      }
      case 'tocItem': {
        const { ref, dict } = makeElem('TOCI', parentRef);
        bindLeaf(ref, dict, node.zone);
        return [ref];
      }
      case 'listItem': {
        const li = makeElem('LI', parentRef);
        const lbody = makeElem('LBody', li.ref);
        bindLeaf(lbody.ref, lbody.dict, node.zone);
        setKids(li.dict, [lbody.ref]);
        return [li.ref];
      }
      case 'list': case 'toc': {
        const container = makeElem(node.kind === 'list' ? 'L' : 'TOC', parentRef);
        const kids: PDFRef[] = [];
        for (const child of node.children) kids.push(...build(child, container.ref));
        setKids(container.dict, kids);
        return [container.ref];
      }
    }
  };

  const docKids: PDFRef[] = [];
  for (const node of forest) docKids.push(...build(node, docRef));

  // ── Link annotations → a Link StructElem with an OBJR + a /Contents alt, wired
  // into the ParentTree. Clears veraPDF 7.18.5-1 (annotation tagged as Link),
  // 7.18.5-2 / 7.18.1-2 (link has an alternate description via /Contents).
  let nextKey = pages.length;   // annotation /StructParent keys follow the page keys
  const annotEntries: Array<{ key: number; ref: PDFRef }> = [];
  pages.forEach((page) => {
    const annotsRaw = page.node.get(PDFName.of('Annots'));
    const annots = annotsRaw instanceof PDFRef ? doc.context.lookup(annotsRaw) : annotsRaw;
    if (!(annots instanceof PDFArray)) return;
    for (let i = 0; i < annots.size(); i++) {
      const annotRef = annots.get(i);
      if (!(annotRef instanceof PDFRef)) continue;
      const annot = doc.context.lookup(annotRef);
      if (!(annot instanceof PDFDict)) continue;
      const subtype = annot.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Link') continue;

      if (!annot.get(PDFName.of('Contents'))) {
        annot.set(PDFName.of('Contents'), PDFString.of(linkDescription(doc, annot)));
      }
      const link = makeElem('Link', docRef);
      const objr = doc.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef, Pg: page.ref });
      setKids(link.dict, [doc.context.register(objr)]);
      docKids.push(link.ref);

      const key = nextKey++;
      annot.set(PDFName.of('StructParent'), PDFNumber.of(key));
      annotEntries.push({ key, ref: link.ref });
    }
  });

  setKids(docObj, docKids);

  // ── /ParentTree number tree (flat Nums: [key, [refs...], ...])
  const nums: PDFObject[] = [];
  for (const [pageIdx, slots] of [...parentTree.entries()].sort((a, b) => a[0] - b[0])) {
    const arr = slots.map((r) => (r ?? doc.context.obj({})) as PDFObject); // dense over MCIDs
    nums.push(PDFNumber.of(pageIdx), doc.context.obj(arr));
  }
  // Annotation keys follow the page keys (ascending), each mapping to its Link elem.
  for (const { key, ref } of annotEntries) nums.push(PDFNumber.of(key), ref);
  const parentTreeObj = doc.context.obj({ Nums: doc.context.obj(nums) });
  const parentTreeRef = doc.context.register(parentTreeObj);
  rootObj.set(PDFName.of('ParentTree'), parentTreeRef);
  rootObj.set(PDFName.of('ParentTreeNextKey'), PDFNumber.of(nextKey));

  // ── catalog: /StructTreeRoot + /MarkInfo + /Lang; /Tabs=S on every page.
  // /Lang alone clears veraPDF 7.2-34 ("natural language cannot be determined")
  // for all page text — the single biggest metadata win. /Tabs=S makes tab order
  // follow structure (required on pages carrying annotations, 7.18.3).
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));
  doc.catalog.set(PDFName.of('Lang'), PDFString.of(lang));
  for (const page of pages) page.node.set(PDFName.of('Tabs'), PDFName.of('S'));

  // /ViewerPreferences /DisplayDocTitle=true (7.1-10) — show the title, not the filename.
  const vpRaw = doc.catalog.get(PDFName.of('ViewerPreferences'));
  const vp = vpRaw instanceof PDFRef ? doc.context.lookup(vpRaw) : vpRaw;
  if (vp instanceof PDFDict) vp.set(PDFName.of('DisplayDocTitle'), doc.context.obj(true));
  else doc.catalog.set(PDFName.of('ViewerPreferences'), doc.context.obj({ DisplayDocTitle: true }));

  // Declare PDF/UA-1 conformance in XMP (5-1).
  setPdfUaIdentifier(doc);

  return { elements: elemCount, mcids: mcidCount, pages: zonesByPage.size, droppedZoneCounts, unzonedParagraphZones: unzoned.length, unzonedBandZones: bandZones.length, runningHeadZones: runningHeads.size, pageNumberZones: pageNumbers.size, zonesSplitAtGutters: zones.length - retyped.length, proseFigures: proseFigureZones.size + proseAcross.size, figuresWithProsePieces: prosePiecesByZone.size, proseHeadings: proseHeadingZones.size, proseFiguresAcrossGutters: proseAcross.size, captionsAcrossHeadings: captionZonesAsP.size, figuresWithDrawings: drawnFigureZones.size, figuresWithArt: artFigureZones.size, ...(pathOnlyKinds.length > 0 ? { pathOnlyFiguresToArtifact: countPathOnlyKinds(pathOnlyKinds) } : {}), drawnFigureIds, hasParts, headingCappedHeadings, headerFooterZones: headerFooterCounts };
}
