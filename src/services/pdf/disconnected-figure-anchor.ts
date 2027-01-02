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
 *    root, branches listed in the opposite order to the content, or an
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
 * The index of the /K entry that holds `mcid` on `pageRef`: a bare number
 * (which sits on the element's own /Pg, so only when that is this page or
 * unset), or an MCR dict with no other /Pg.
 */
function kIndexOfMcid(doc: PDFDocument, owner: PDFDict, kids: PDFObject[], mcid: number, pageRef: PDFRef): number {
  const ownPg = owner.get(PDFName.of('Pg'));
  const bareOnPage = !(ownPg instanceof PDFRef) || sameRef(ownPg, pageRef);
  return kids.findIndex(raw => {
    const item = look(doc, raw);
    if (item instanceof PDFNumber) return bareOnPage && item.asNumber() === mcid;
    if (!(item instanceof PDFDict) || item.get(PDFName.of('S')) !== undefined) return false;
    const m = item.get(PDFName.of('MCID'));
    if (!(m instanceof PDFNumber) || m.asNumber() !== mcid) return false;
    const pg = item.get(PDFName.of('Pg'));
    return !(pg instanceof PDFRef) || sameRef(pg, pageRef);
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
  const sideOnAdjacentPage = (page: number, fromEnd: boolean): Side | null | 'unreadable' => {
    if (page < 1 || page > doc.getPageCount()) return null;
    if (pageContentDecodeIncomplete(doc, page)) return 'unreadable';
    const adjacent = decodePageContent(doc, page);
    if (adjacent === null) return 'unreadable';
    const mcids = orderedPageContentMcids(adjacent).map((m) => m.mcid);
    return sideOnPage(page, fromEnd ? mcids.reverse() : mcids, parentTreePageArray(doc, page));
  };
  let left: Side | null | 'unreadable' = sideOnPage(pageNumber, ordered.slice(0, first).map((m) => m.mcid).reverse(), pageArr);
  if (!left) left = sideOnAdjacentPage(pageNumber - 1, true);
  let right: Side | null | 'unreadable' = sideOnPage(pageNumber, ordered.slice(last + 1).map((m) => m.mcid), pageArr);
  if (!right) right = sideOnAdjacentPage(pageNumber + 1, false);
  if (left === 'unreadable' || right === 'unreadable') {
    return { decline: 'the neighbouring page\'s content could not be fully decoded' };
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

/** The Figure's own MCIDs on `pageRef`: bare numbers in /K, and MCR dicts with no other /Pg. */
export function figureMcidsOnPage(doc: PDFDocument, figure: PDFDict, pageRef: PDFRef): number[] {
  const k = look(doc, figure.get(PDFName.of('K')));
  const items = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
  const out: number[] = [];
  for (const raw of items) {
    const item = look(doc, raw);
    if (item instanceof PDFNumber) { out.push(item.asNumber()); continue; }
    if (item instanceof PDFDict && item.get(PDFName.of('S')) === undefined) {
      const m = item.get(PDFName.of('MCID'));
      const pg = item.get(PDFName.of('Pg'));
      if (m instanceof PDFNumber && (!(pg instanceof PDFRef) || sameRef(pg, pageRef))) out.push(m.asNumber());
    }
  }
  return out;
}
