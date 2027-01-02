/**
 * Where a disconnected /Figure belongs, read from content order.
 *
 * A Figure can be MCID-tagged and listed in /ParentTree while no parent's
 * /K lists it, so a top-down reader never reaches it (Matterhorn 01-005).
 * reattachInlineFigure's first anchor uses the numeric MCID neighbours
 * (mcid - 1 and mcid + 1). That only works when the Figure's MCID was
 * numbered in reading order, like an inline glyph inside a caption. A
 * Figure whose MCID was appended after the page's other MCIDs has
 * numeric neighbours that say nothing about where it sits.
 *
 * This reads content order instead. It takes the nearest tagged content
 * drawn before the Figure's first BDC and after its last one, owned by a
 * connected structure element. When the page has none on one side, it
 * looks at the previous page's last (or the next page's first) tagged
 * content, one page away at most. Then:
 *  - the same element owns both sides: the Figure goes into that element's
 *    /K, between the two MCIDs;
 *  - otherwise the Figure goes into the two owners' nearest shared ancestor,
 *    between the branch that holds the left side and the branch that holds
 *    the right one, the left branch listed first;
 *  - anything else declines: owners that only meet at the structure tree
 *    root, an ancestor the root doesn't reach (a stale /P), a page (this
 *    one or the neighbour used) that opens tagged content through a named
 *    property list (one with an /MCID, or one that can't be resolved), which
 *    the stream-order MCID list leaves out, branches listed in the opposite order to the content, or an
 *    ancestor whose children are fixed by the standard (tables, rows,
 *    lists, TOC, ruby, warichu), where a Figure child would break the
 *    structure.
 * Every placement made this way is flagged for review by the caller: the
 * position is read from content order, not from the tree.
 * Read-only: it returns the anchor and the caller writes it.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';
import { decodePageContent, orderedPageContentMcids, pageContentDecodeIncomplete } from './pdf-content-stream-io';
import { parentTreePageArray, structTreeRootOf } from './struct-parent-tree';
import { documentRoleResolver, elementRole } from './structure-role';

export interface ContentOrderAnchor {
  /** The element whose /K receives the Figure; it becomes the Figure's /P. */
  parentRef: PDFRef;
  /** Index in the parent's /K array to insert the Figure at. */
  insertIndex: number;
  /** same-owner: both neighbours belong to parentRef. common-ancestor: parentRef is the nearest element holding both. */
  kind: 'same-owner' | 'common-ancestor';
  leftMcid: number;
  rightMcid: number;
  /** The page each neighbour was found on (the Figure's own page, or one page away). */
  leftPage: number;
  rightPage: number;
}

export type ContentOrderAnchorResult = { anchor: ContentOrderAnchor } | { decline: string };

/** Roles whose children the standard fixes; a Figure never goes directly inside one. */
const FIXED_CHILDREN_ROLES: ReadonlySet<string> = new Set([
  'Table', 'THead', 'TBody', 'TFoot', 'TR', 'L', 'LI', 'TOC', 'Ruby', 'Warichu',
]);

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

const sameRef = (a: PDFRef, b: PDFRef): boolean => a.objectNumber === b.objectNumber && a.generationNumber === b.generationNumber;

/** Every structure element ref reachable from the root by a top-down /K walk. */
function reachableElementKeys(doc: PDFDocument, root: PDFDict): Set<string> {
  const reachable = new Set<string>();
  const stack: PDFObject[] = [];
  const k = root.get(PDFName.of('K'));
  if (k !== undefined) stack.push(k);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node instanceof PDFRef) {
      const key = node.toString();
      if (reachable.has(key)) continue;
      reachable.add(key);
    }
    const resolved = look(doc, node);
    if (resolved instanceof PDFArray) {
      for (const item of resolved.asArray()) stack.push(item);
    } else if (resolved instanceof PDFDict && resolved.get(PDFName.of('S')) !== undefined) {
      const kids = resolved.get(PDFName.of('K'));
      if (kids !== undefined) stack.push(kids);
    }
  }
  return reachable;
}

/**
 * An element's page: its own /Pg, else the nearest ancestor's via /P
 * (PDF 32000 14.7.4.2), else the only page of a one-page document, else
 * null -- never "any page". Same rule as the structure writer's effectivePage.
 */
function effectivePage(doc: PDFDocument, element: PDFDict): PDFRef | null {
  let node: PDFDict | undefined = element;
  for (let depth = 0; node && depth < 64; depth++) {
    const pg = node.get(PDFName.of('Pg'));
    if (pg instanceof PDFRef) return pg;
    const next = look(doc, node.get(PDFName.of('P')));
    node = next instanceof PDFDict ? next : undefined;
  }
  return doc.getPageCount() === 1 ? doc.getPage(0).ref : null;
}

/**
 * The page-content MCID a /K entry of `owner` holds, with its page: a bare
 * number sits on the owner's page; an MCR on its own /Pg, else the owner's.
 * An MCR with /Stm names content in a Form XObject, never the page's own
 * content stream, so it is no page MCID (null), whatever its number.
 */
function pageMcidOfEntry(doc: PDFDocument, owner: PDFDict, raw: PDFObject): { mcid: number; page: PDFRef | null } | null {
  const item = look(doc, raw);
  if (item instanceof PDFNumber) return { mcid: item.asNumber(), page: effectivePage(doc, owner) };
  if (!(item instanceof PDFDict) || item.get(PDFName.of('S')) !== undefined) return null;
  if (item.get(PDFName.of('Stm')) !== undefined) return null;
  const m = look(doc, item.get(PDFName.of('MCID')));
  if (!(m instanceof PDFNumber)) return null;
  const pg = item.get(PDFName.of('Pg'));
  return { mcid: m.asNumber(), page: pg instanceof PDFRef ? pg : effectivePage(doc, owner) };
}

/** A BDC whose property list is a name (/Tag /Name BDC), capturing the tag and the name. */
const NAMED_PROPERTY_BDC_RE = /\/([^\s/<>()[\]{}%]+)\s+\/([^\s/<>()[\]{}%]+)\s+BDC\b/g;

/**
 * Why the page's content order can't be read from its inline BDCs alone, or
 * null when it can. orderedPageContentMcids reads only inline property
 * lists (<< /MCID n >> BDC); a named one (/Tag /Name BDC) is looked up in
 * the page's /Resources /Properties (inherited from the page tree when the
 * page has none). A named list with an /MCID marks tagged content that list
 * leaves out, and a name that can't be resolved might: either one means the
 * content order is not fully known. A named list with no /MCID (an
 * optional-content layer, say) marks no tagged content and is ignored.
 */
function namedPropertyListProblem(doc: PDFDocument, pageNumber: number, content: string): string | null {
  let properties: PDFDict | undefined;
  let resolved = false;
  for (const m of content.matchAll(NAMED_PROPERTY_BDC_RE)) {
    if (!resolved) {
      resolved = true;
      const resources = doc.getPage(pageNumber - 1).node.Resources();
      const p = resources ? look(doc, resources.get(PDFName.of('Properties'))) : undefined;
      properties = p instanceof PDFDict ? p : undefined;
    }
    const list = properties ? look(doc, properties.get(PDFName.of(m[2]))) : undefined;
    if (!(list instanceof PDFDict)) return 'marks content with named property lists it cannot resolve, so its content order is not fully known';
    if (list.get(PDFName.of('MCID')) !== undefined) return 'marks tagged content with named property lists, so its content order is not fully known';
  }
  return null;
}

/** The index of the /K entry of `owner` that holds page-content MCID `mcid` on `pageRef`, or -1. */
function kIndexOfMcid(doc: PDFDocument, owner: PDFDict, kids: PDFObject[], mcid: number, pageRef: PDFRef): number {
  return kids.findIndex((raw) => {
    const at = pageMcidOfEntry(doc, owner, raw);
    return at !== null && at.mcid === mcid && at.page !== null && sameRef(at.page, pageRef);
  });
}

/**
 * The content-order anchor for a disconnected Figure on `pageNumber`.
 * `figureMcids` are the Figure's own MCIDs on that page; `pageArr` is the
 * page's /ParentTree array (index = MCID).
 */
export function contentOrderAnchorForFigure(
  doc: PDFDocument,
  pageNumber: number,
  figureRef: PDFRef,
  figureMcids: readonly number[],
  pageArr: PDFArray,
): ContentOrderAnchorResult {
  if (figureMcids.length === 0) return { decline: 'the Figure has no MCIDs on this page' };
  const root = structTreeRootOf(doc);
  if (!root) return { decline: 'no structure tree root' };
  if (pageContentDecodeIncomplete(doc, pageNumber)) return { decline: 'the page content could not be fully decoded' };
  const content = decodePageContent(doc, pageNumber);
  if (content === null) return { decline: 'the page content could not be read' };
  // Tagged content opened through a named property list is left out of the
  // stream-order MCID list, so content order read without it could put the
  // Figure on the wrong side of that content.
  const namedProblem = namedPropertyListProblem(doc, pageNumber, content);
  if (namedProblem) return { decline: `the page ${namedProblem}` };

  const ordered = orderedPageContentMcids(content);
  const figureSet = new Set(figureMcids);
  const positions: number[] = [];
  const seenMcids = new Set<number>();
  for (let i = 0; i < ordered.length; i++) {
    const mcid = ordered[i].mcid;
    if (seenMcids.has(mcid)) return { decline: `MCID ${mcid} is opened more than once in the page content` };
    seenMcids.add(mcid);
    if (figureSet.has(mcid)) positions.push(i);
  }
  if (positions.length !== figureSet.size) {
    return { decline: 'not every MCID of the Figure is opened by an inline BDC in the page content' };
  }
  const first = positions[0];
  const last = positions[positions.length - 1];
  if (last - first + 1 !== positions.length) {
    return { decline: 'other tagged content is drawn between the Figure\'s own MCIDs' };
  }

  const reachable = reachableElementKeys(doc, root);
  const ownerIn = (arr: PDFArray | null, mcid: number): PDFRef | null => {
    const entries = arr ? arr.asArray() : [];
    const entry = mcid < entries.length ? entries[mcid] : undefined;
    if (!(entry instanceof PDFRef) || sameRef(entry, figureRef)) return null;
    if (!reachable.has(entry.toString())) return null;
    const dict = look(doc, entry);
    return dict instanceof PDFDict && dict.get(PDFName.of('S')) !== undefined ? entry : null;
  };

  // The nearest owned content on one side: on this page first, else one page away.
  type Side = { mcid: number; owner: PDFRef; page: number };
  const sideOnPage = (page: number, mcids: number[], arr: PDFArray | null): Side | null => {
    for (const mcid of mcids) {
      const owner = ownerIn(arr, mcid);
      if (owner) return { mcid, owner, page };
    }
    return null;
  };
  let adjacentNamedProblem = '';
  const sideOnAdjacentPage = (page: number, fromEnd: boolean): Side | null | 'unreadable' | 'named' => {
    if (page < 1 || page > doc.getPageCount()) return null;
    if (pageContentDecodeIncomplete(doc, page)) return 'unreadable';
    const adjacent = decodePageContent(doc, page);
    if (adjacent === null) return 'unreadable';
    const problem = namedPropertyListProblem(doc, page, adjacent);
    if (problem) { adjacentNamedProblem = problem; return 'named'; }
    const mcids = orderedPageContentMcids(adjacent).map((m) => m.mcid);
    return sideOnPage(page, fromEnd ? mcids.reverse() : mcids, parentTreePageArray(doc, page));
  };
  let left: Side | null | 'unreadable' | 'named' = sideOnPage(pageNumber, ordered.slice(0, first).map((m) => m.mcid).reverse(), pageArr);
  if (!left) left = sideOnAdjacentPage(pageNumber - 1, true);
  let right: Side | null | 'unreadable' | 'named' = sideOnPage(pageNumber, ordered.slice(last + 1).map((m) => m.mcid), pageArr);
  if (!right) right = sideOnAdjacentPage(pageNumber + 1, false);
  if (left === 'unreadable' || right === 'unreadable') {
    return { decline: 'the neighbouring page\'s content could not be fully decoded' };
  }
  if (left === 'named' || right === 'named') {
    return { decline: `the neighbouring page ${adjacentNamedProblem}` };
  }
  if (!left || !right) {
    return { decline: 'no tagged content owned by a connected element is drawn before and after the Figure, on this page or the next one over' };
  }
  const l: Side = left;
  const r: Side = right;

  const resolveRole = documentRoleResolver(doc.context, root);
  const fixedChildren = (dict: PDFDict): string | null => {
    const role = elementRole(dict, resolveRole);
    return role !== undefined && FIXED_CHILDREN_ROLES.has(role) ? role : null;
  };
  const pageRefOf = (page: number) => doc.getPage(page - 1).ref;

  // Each owner's chain up to the root: [owner, parent, ..., top element].
  const chainOf = (ref: PDFRef): PDFRef[] | null => {
    const chain: PDFRef[] = [ref];
    let current = ref;
    for (let depth = 0; depth < 64; depth++) {
      const dict = look(doc, current);
      if (!(dict instanceof PDFDict)) return null;
      const parent = dict.get(PDFName.of('P'));
      if (!(parent instanceof PDFRef)) return null;
      const parentDict = look(doc, parent);
      if (!(parentDict instanceof PDFDict)) return null;
      if (parentDict.get(PDFName.of('S')) === undefined) return chain; // the structure tree root
      if (chain.some((c) => sameRef(c, parent))) return null;
      chain.push(parent);
      current = parent;
    }
    return null;
  };
  const leftChain = chainOf(l.owner);
  const rightChain = chainOf(r.owner);
  if (!leftChain || !rightChain) return { decline: 'the /P chain of a neighbouring element does not lead to the structure tree root' };
  const ri = rightChain.findIndex((x) => leftChain.some((y) => sameRef(x, y)));
  if (ri < 0) return { decline: 'the elements that own the content before and after the Figure only meet at the structure tree root' };
  const ancestor = rightChain[ri];
  // A stale /P can name an element no /K lists: the Figure put there would
  // still be unreachable.
  if (!reachable.has(ancestor.toString())) return { decline: 'the nearest element holding the content on both sides is not reachable from the structure tree root' };
  const li = leftChain.findIndex((y) => sameRef(y, ancestor));
  const ancestorDict = look(doc, ancestor) as PDFDict;
  const fixed = fixedChildren(ancestorDict);
  if (fixed) return { decline: `the nearest element holding the content on both sides is a /${fixed}, which cannot hold a Figure directly` };
  const k = look(doc, ancestorDict.get(PDFName.of('K')));
  if (!(k instanceof PDFArray)) return { decline: 'the nearest shared element\'s /K is not an array' };
  const kids = k.asArray();
  // The left side's position in the ancestor's /K: its branch, or its own MCID when the ancestor owns it.
  const leftIndex = li === 0
    ? kIndexOfMcid(doc, ancestorDict, kids, l.mcid, pageRefOf(l.page))
    : kids.findIndex((x) => x instanceof PDFRef && sameRef(x, leftChain[li - 1]));
  const rightIndex = ri === 0
    ? kIndexOfMcid(doc, ancestorDict, kids, r.mcid, pageRefOf(r.page))
    : kids.findIndex((x) => x instanceof PDFRef && sameRef(x, rightChain[ri - 1]));
  if (leftIndex < 0 || rightIndex < 0) return { decline: 'the nearest shared element\'s /K does not list both neighbouring branches' };
  if (leftIndex >= rightIndex) return { decline: 'the nearest shared element lists the neighbouring branches in the opposite order to the content' };
  return {
    anchor: {
      parentRef: ancestor,
      insertIndex: leftIndex + 1,
      kind: li === 0 && ri === 0 ? 'same-owner' : 'common-ancestor',
      leftMcid: l.mcid,
      rightMcid: r.mcid,
      leftPage: l.page,
      rightPage: r.page,
    },
  };
}

/**
 * The Figure's own page-content MCIDs on `pageRef`: bare numbers on its
 * page, and MCRs on their own /Pg or its page. MCRs into a Form XObject
 * (/Stm) are left out.
 */
export function figureMcidsOnPage(doc: PDFDocument, figure: PDFDict, pageRef: PDFRef): number[] {
  const k = look(doc, figure.get(PDFName.of('K')));
  const items = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
  const out: number[] = [];
  for (const raw of items) {
    const at = pageMcidOfEntry(doc, figure, raw);
    if (at !== null && at.page !== null && sameRef(at.page, pageRef)) out.push(at.mcid);
  }
  return out;
}

/** Whether the element `ref` names is reachable from the structure tree root by a top-down /K walk. */
export function reachableFromStructRoot(doc: PDFDocument, ref: PDFRef): boolean {
  const root = structTreeRootOf(doc);
  return !!root && reachableElementKeys(doc, root).has(ref.toString());
}
