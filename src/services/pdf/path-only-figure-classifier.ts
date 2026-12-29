/**
 * Path-only Figure classifier: reads a tagged page and applies the path-only
 * rule (path-only-figure-rule.ts) to a Figure whose content is only painted
 * vector paths, or to a span of a content stream holding only paths.
 *
 * classifyPathOnlyFigure(doc, figure) is the one entry point for a tagged
 * Figure: a verdict (decorative or not, its kind), or null when the Figure is
 * not path-only (it holds text, an image or a form with either), spans more
 * than one page, or its page can't be read. classifyPathOnlyContentRange does
 * the same for a byte range of a page's content (a /PlacedPDF block, an
 * oversized Artifact span) for the fixes that retag those.
 *
 * What the rule is given, all device space:
 *  - paths: each painted path of the Figure (fill, stroke or both; clipping
 *    paths and shadings left out), and each form XObject it paints that holds
 *    only paths, as one box (its /BBox under its /Matrix);
 *  - text: every tagged text show on the page outside the Figure (not under
 *    an Artifact), with its size, glyph count, and whether its element is a
 *    heading or a caption (a Caption tag, or opening with a caption word);
 *  - imageFigureBoxes: images in the page's other Figures.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';
import { decodePageContent, pageContentDecodeIncomplete } from './pdf-content-stream-io';
import { contentGeometryByMcid, type McidGeometryItem } from '../zone-extractor/seam-c/content-stream';
import { CAPTION_LEAD, documentBodySize, pageFormBoxes, replacementPropertyLists } from '../zone-extractor/seam-c/struct-tree-builder';
import { parentTreePageArray, structTreeRootOf } from './struct-parent-tree';
import { readRoleMap, resolveStructureRole } from './structure-role';
import { pagePropertyMcids } from './table-content-tagger';
import {
  classifyPathOnlyFigureGeometry,
  pageBackdropBoxes,
  leadingTextByMcid,
  type Box,
  type PathOnlyFigureText,
  type PathOnlyFigureVerdict,
} from './path-only-figure-rule';

export {
  DECORATIVE_PATH_KINDS,
  countPathOnlyKinds,
  addPathOnlyKindCounts,
  type Box,
  type PathOnlyFigureKind,
  type PathOnlyFigureCluster,
  type PathOnlyFigureSignal,
  type PathOnlyFigureVeto,
  type PathOnlyFigureVerdict,
} from './path-only-figure-rule';

/** One thing a page draws, with the marked content it sits in. */
export type PathOnlyPageItem = McidGeometryItem;

/** A page read once, for classifying any number of its Figures or spans. */
export interface PathOnlyPage {
  pageNumber: number;
  items: PathOnlyPageItem[];
  bodySize: number;
  /** The standard role of the element that owns an MCID ('' when none). */
  roleOf(mcid: number): string;
  /** The element that owns an MCID, or null. */
  elementOf(mcid: number): PDFDict | null;
}

const bodySizes = new WeakMap<PDFDocument, number>();

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

/** Read a page for classifying its path-only Figures; null when its content can't be decoded. Never throws. */
export function readPathOnlyPage(doc: PDFDocument, pageNumber: number): PathOnlyPage | null {
  try {
    // A page whose content didn't decode completely is never read: a rewrite from its decoded part would drop the rest.
    if (pageContentDecodeIncomplete(doc, pageNumber)) return null;
    const content = decodePageContent(doc, pageNumber);
    if (content === null) return null;
    const pageNode = doc.getPage(pageNumber - 1).node;
    const items = contentGeometryByMcid(content, pageFormBoxes(doc, pageNode), pagePropertyMcids(doc, pageNumber), replacementPropertyLists(doc, pageNode));
    if (items === null) return null;

    let bodySize = bodySizes.get(doc);
    if (bodySize === undefined) { bodySize = documentBodySize(doc); bodySizes.set(doc, bodySize); }

    const pageArray = parentTreePageArray(doc, pageNumber);
    const root = structTreeRootOf(doc);
    const roleMap = root ? readRoleMap(doc.context, root) : new Map<string, string>();
    const elementOf = (mcid: number): PDFDict | null => {
      if (!pageArray || mcid < 0 || mcid >= pageArray.size()) return null;
      const el = look(doc, pageArray.get(mcid));
      return el instanceof PDFDict ? el : null;
    };
    const roles = new Map<number, string>();
    const roleOf = (mcid: number): string => {
      const known = roles.get(mcid);
      if (known !== undefined) return known;
      const s = elementOf(mcid)?.get(PDFName.of('S'));
      const role = s instanceof PDFName ? resolveStructureRole(s.decodeText(), roleMap) : '';
      roles.set(mcid, role);
      return role;
    };
    return { pageNumber, items, bodySize, roleOf, elementOf };
  } catch {
    return null;
  }
}

/** The page's tagged text outside `own` (not under an Artifact), with heading and caption flags. */
function contextText(page: PathOnlyPage, own: (it: PathOnlyPageItem) => boolean): PathOnlyFigureText[] {
  const firstRaw = leadingTextByMcid(page.items);
  const out: PathOnlyFigureText[] = [];
  for (const it of page.items) {
    if (it.kind !== 'text' || it.mcid === null || it.artifact || !it.box || own(it)) continue;
    const role = page.roleOf(it.mcid);
    if (!role || role === 'Artifact') continue;
    out.push({
      box: it.box,
      size: it.size ?? 0,
      glyphs: it.glyphs ?? 0,
      heading: /^H[1-6]?$/.test(role),
      caption: role === 'Caption' || CAPTION_LEAD.test(firstRaw.get(it.mcid) ?? ''),
      captionWord: CAPTION_LEAD.test(firstRaw.get(it.mcid) ?? ''),
    });
  }
  return out;
}

const backdropsByPage = new WeakMap<PathOnlyPage, Box[]>();

/**
 * The page's panel backdrops (pageBackdropBoxes) over every path it paints, tagged or Artifact, and all its tagged
 * text; read once per page.
 */
function pageBackdrops(page: PathOnlyPage): Box[] {
  let known = backdropsByPage.get(page);
  if (known) return known;
  const paths = page.items.filter((it) => it.kind === 'path' && (it.painted ?? it.box)).map((it) => (it.painted ?? it.box) as Box);
  known = pageBackdropBoxes(paths, contextText(page, () => false), page.bodySize);
  backdropsByPage.set(page, known);
  return known;
}

/** Boxes of images (and forms holding more than paths) in the page's Figures outside `own`. */
function otherFigureImages(page: PathOnlyPage, own: (it: PathOnlyPageItem) => boolean): Box[] {
  return page.items
    .filter((it) => (it.kind === 'image' || (it.kind === 'form' && !it.pathsOnly)) && it.mcid !== null && !it.artifact && it.box && !own(it) && page.roleOf(it.mcid) === 'Figure')
    .map((it) => it.box as Box);
}

/**
 * The items to judge: `own` (nested /Artifact content left out), unless they paint nothing at all (no path, form,
 * text or image), in which case everything inside, nested /Artifact content included. A block or Figure whose only
 * art sits in a nested /Artifact shows that art; judged on nothing, it would stay a Figure around what it shows.
 */
function ownOrNestedArtifacts(own: PathOnlyPageItem[], inside: PathOnlyPageItem[]): PathOnlyPageItem[] {
  const paints = own.some((it) => it.kind !== 'path' || it.box);
  return paints ? own : inside;
}

/** The rule applied to a set of own items, or null when they aren't paths only. */
function classifyOwn(page: PathOnlyPage, own: (it: PathOnlyPageItem) => boolean, ownItems: PathOnlyPageItem[]): PathOnlyFigureVerdict | null {
  // Text, an image, a form holding more than paths, a shading or a pattern paint (artwork the rule can't measure): not
  // paths only.
  if (ownItems.some((it) => it.kind === 'text' || it.kind === 'image' || it.kind === 'shading' || it.pattern || (it.kind === 'form' && !it.pathsOnly))) return null;
  // A paths-only form counts once per path it paints, so artwork packaged in a form keeps its complexity.
  // A path is measured by what it paints (a stroke reaches half its line width past its points).
  const paths = ownItems
    .filter((it) => (it.kind === 'path' || it.kind === 'form') && it.box)
    .flatMap((it) => Array.from({ length: it.kind === 'form' ? Math.max(1, it.paths ?? 1) : 1 }, () => ((it.kind === 'path' ? it.painted : null) ?? it.box) as Box));
  if (paths.length === 0) return null;
  const input = { paths, text: contextText(page, own), imageFigureBoxes: otherFigureImages(page, own), bodySize: page.bodySize };
  const verdict = classifyPathOnlyFigureGeometry(input);
  // The page's backdrops matter only to a Figure of icons only that a caption alone keeps (the Caption exception):
  // read them, and judge again, only then.
  const captionOnly = !verdict.decorative && verdict.clusters.every((c) => c.kind === 'icon')
    && [...verdict.vetoes, ...verdict.clusters.flatMap((c) => c.signals)].every((r) => r === 'caption');
  return captionOnly ? classifyPathOnlyFigureGeometry({ ...input, pageBackdrops: pageBackdrops(page) }) : verdict;
}

/**
 * A structure element's own MCIDs and the page refs of any marked-content references; an object reference (OBJR) marks it foreign.
 * `foreign`: a reference names content in another stream (/Stm, a form XObject's own MCIDs), which the page's MCIDs
 * can't stand for; a descendant element carries replacement text (/ActualText, /Alt or /E), which is content; or it
 * holds an object reference (OBJR, an annotation).
 */
function leafMcids(doc: PDFDocument, el: PDFDict, out: { mcids: number[]; pages: Set<string>; foreign?: boolean }, depth = 0): void {
  if (depth > 16) return;
  const visit = (k: PDFObject | undefined): void => {
    const v = look(doc, k);
    if (v instanceof PDFNumber) { out.mcids.push(v.asNumber()); return; }
    if (v instanceof PDFArray) { for (const x of v.asArray()) visit(x); return; }
    if (!(v instanceof PDFDict)) return;
    const type = v.get(PDFName.of('Type'));
    // An object reference (an annotation such as a link) is accessible structure the retag would drop with the Figure.
    if (type instanceof PDFName && type.decodeText() === 'OBJR') { out.foreign = true; return; }
    if (v.get(PDFName.of('Obj')) !== undefined && v.get(PDFName.of('MCID')) === undefined) { out.foreign = true; return; }
    const mcid = look(doc, v.get(PDFName.of('MCID')));
    if (mcid instanceof PDFNumber) {
      if (v.get(PDFName.of('Stm')) !== undefined) out.foreign = true;
      out.mcids.push(mcid.asNumber());
      const pg = v.get(PDFName.of('Pg'));
      if (pg instanceof PDFRef) out.pages.add(pg.toString());
      return;
    }
    if (v.get(PDFName.of('S'))) {
      if (['ActualText', 'Alt', 'E'].some((key) => v.get(PDFName.of(key)) !== undefined)) out.foreign = true;
      leafMcids(doc, v, out, depth + 1);
    }
  };
  visit(el.get(PDFName.of('K')));
}

/** A Figure's page number from its /Pg, or null. */
function figurePageNumber(doc: PDFDocument, el: PDFDict): number | null {
  const pg = el.get(PDFName.of('Pg'));
  if (!(pg instanceof PDFRef)) return null;
  const i = doc.getPages().findIndex((p) => p.ref === pg || p.ref.toString() === pg.toString());
  return i < 0 ? null : i + 1;
}

/**
 * Classify a tagged Figure whose content is only painted paths.
 * Returns null when the element isn't a Figure, isn't path-only, spans more than one page, or can't be read.
 * Pass `page` (from readPathOnlyPage) to classify several Figures of one page without reading it again.
 */
export function classifyPathOnlyFigure(doc: PDFDocument, figure: PDFDict | PDFRef, options?: { page?: PathOnlyPage }): PathOnlyFigureVerdict | null {
  try {
    const el = look(doc, figure);
    if (!(el instanceof PDFDict)) return null;
    const pageNumber = figurePageNumber(doc, el);
    if (pageNumber === null) return null;
    const leaves: { mcids: number[]; pages: Set<string>; foreign?: boolean } = { mcids: [], pages: new Set<string>() };
    leafMcids(doc, el, leaves);
    const pageRef = doc.getPage(pageNumber - 1).ref.toString();
    if (leaves.foreign || leaves.mcids.length === 0 || [...leaves.pages].some((p) => p !== pageRef)) return null;
    const page = options?.page && options.page.pageNumber === pageNumber ? options.page : readPathOnlyPage(doc, pageNumber);
    if (!page) return null;
    const role = page.roleOf(leaves.mcids[0]);
    if (role && role !== 'Figure') return null;
    const set = new Set(leaves.mcids);
    const inside = (it: PathOnlyPageItem): boolean => it.mcid !== null && set.has(it.mcid);
    const own = (it: PathOnlyPageItem): boolean => inside(it) && !it.artifact;
    // Replacement text on it, or on anything inside it, is content: never call that decoration.
    if (page.items.some((it) => inside(it) && it.replacement)) return null;
    return classifyOwn(page, inside, ownOrNestedArtifacts(page.items.filter(own), page.items.filter(inside)));
  } catch {
    return null;
  }
}

/**
 * Classify the content between two offsets of a page's content stream (a /PlacedPDF block's or an Artifact span's
 * own content). `skipArtifacts`: leave out what is under an /Artifact (a /PlacedPDF block's nested artifacts are
 * artifacts either way), unless that leaves nothing painted (ownOrNestedArtifacts); false for a span that is itself
 * an Artifact. Null when the range isn't paths only.
 */
export function classifyPathOnlyContentRange(
  doc: PDFDocument,
  pageNumber: number,
  range: { start: number; end: number },
  options?: { page?: PathOnlyPage; skipArtifacts?: boolean },
): PathOnlyFigureVerdict | null {
  try {
    const page = options?.page && options.page.pageNumber === pageNumber ? options.page : readPathOnlyPage(doc, pageNumber);
    if (!page) return null;
    const skip = options?.skipArtifacts ?? true;
    const inRange = (it: PathOnlyPageItem): boolean => it.at >= range.start && it.at < range.end;
    const own = (it: PathOnlyPageItem): boolean => inRange(it) && !(skip && it.artifact);
    if (page.items.some((it) => inRange(it) && it.replacement)) return null;
    return classifyOwn(page, inRange, ownOrNestedArtifacts(page.items.filter(own), page.items.filter(inRange)));
  } catch {
    return null;
  }
}
