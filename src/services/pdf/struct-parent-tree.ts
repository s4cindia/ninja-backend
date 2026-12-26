/**
 * Read-only structure-tree lookups shared by the structure writer and the
 * path-only Figure classifier.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

/** The catalog's /StructTreeRoot, or null (never throws). */
export function structTreeRootOf(doc: PDFDocument): PDFDict | null {
  try {
    const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
    if (!(catalog instanceof PDFDict)) return null;
    const root = look(doc, catalog.get(PDFName.of('StructTreeRoot')));
    return root instanceof PDFDict ? root : null;
  } catch {
    return null;
  }
}

/**
 * A page's /ParentTree entry (its MCID -> structure element array), for a
 * 1-based page number. Reads both shapes: a flat /Nums array on /ParentTree,
 * and a /Kids number tree with per-node /Limits. Read-only; returns null on
 * any resolution failure (never throws).
 */
export function parentTreePageArray(doc: PDFDocument, pageNumber: number): PDFArray | null {
  try {
    const page = doc.getPage(pageNumber - 1);
    const structParents = look(doc, page.node.get(PDFName.of('StructParents')));
    if (!(structParents instanceof PDFNumber)) return null;
    const pageKey = structParents.asNumber();

    const root = structTreeRootOf(doc);
    if (!root) return null;
    const parentTree = look(doc, root.get(PDFName.of('ParentTree')));
    if (!(parentTree instanceof PDFDict)) return null;

    const findInNode = (node: PDFDict, depth: number): PDFArray | null => {
      if (depth > 32) return null;
      const nums = look(doc, node.get(PDFName.of('Nums')));
      if (node.get(PDFName.of('Nums'))) {
        if (!(nums instanceof PDFArray)) return null;
        const raw = nums.asArray();
        for (let i = 0; i < raw.length; i += 2) {
          const key = raw[i] instanceof PDFNumber ? (raw[i] as PDFNumber).asNumber() : null;
          if (key !== pageKey) continue;
          const val = look(doc, raw[i + 1]);
          return val instanceof PDFArray ? val : null;
        }
        return null;
      }
      const kids = look(doc, node.get(PDFName.of('Kids')));
      if (!(kids instanceof PDFArray)) return null;
      for (const kidRef of kids.asArray()) {
        const kid = look(doc, kidRef);
        if (!(kid instanceof PDFDict)) continue;
        const limits = look(doc, kid.get(PDFName.of('Limits')));
        if (limits instanceof PDFArray) {
          const b = limits.asArray();
          const lo = b[0] instanceof PDFNumber ? (b[0] as PDFNumber).asNumber() : null;
          const hi = b[1] instanceof PDFNumber ? (b[1] as PDFNumber).asNumber() : null;
          if (lo !== null && hi !== null && (pageKey < lo || pageKey > hi)) continue;
        }
        const found = findInNode(kid, depth + 1);
        if (found) return found;
      }
      return null;
    };
    return findInNode(parentTree, 0);
  } catch {
    return null;
  }
}
