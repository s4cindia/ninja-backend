/**
 * Heading-Inside-Paragraph Detection
 *
 * A /Hn (H1-H6) nested directly inside a /P -- the same class of defect
 * table-in-paragraph.ts (QC F-15) fixes for /Table: per PDF32000-1:2008
 * Table 332 a heading is a block-level structure type, a /P is itself
 * block-level, so a heading belongs beside paragraphs, under a grouping
 * element, not inside one.
 *
 * Confirmed real on T2/T3/T6: reading-order-float.ts's findAnchorRecursive
 * (used by PdfStructureWriterService.fixReadingOrderFloatInterruption)
 * relocates a misplaced struct element of ANY role into whichever sibling's
 * own page/MCID range contains it, with no check that the destination could
 * legally hold that role. When the destination happened to be this
 * document's own "big flow /P" (the functional equivalent of T1's /Story
 * container -- see that file's header -- just tagged /P by this producer),
 * a heading landed nested inside it: still correctly tagged /Hn, now
 * illegally parented. findAnchorRecursive now declines a /P (or any other
 * inline-only destination) at the source -- see its own doc comment -- so
 * this is the healing fix for damage already written before that change,
 * plus a backstop against any other future writer making the same mistake.
 *
 * Unlike table-in-paragraph.ts's shape (a /P that exists ONLY to wrap the
 * table, so deleting the empty wrapper is the whole fix), every real T2/T3/
 * T6 instance is a heading sitting as ONE of dozens of children inside an
 * otherwise-legitimate, content-ful /P -- removing the wrapper would discard
 * real paragraph content. The fix instead extracts just the heading, leaves
 * the /P and the rest of its content exactly as they were, and splices the
 * heading in as the /P's own next sibling -- the same "can't cleanly split a
 * paragraph, so place it immediately after" placement
 * reading-order-float.ts's own afterInterruptedHost already uses for an
 * analogous shape. A /P found to hold nothing else once the heading is
 * removed (no real case confirmed yet, but structurally possible) is
 * removed too, same courtesy as table-in-paragraph.ts's wrapper deletion.
 *
 * findHeadingsInParagraphs is the single source of truth, shared by
 * pdf-heading-in-paragraph.validator.ts and
 * PdfStructureWriterService.fixHeadingInParagraph (re-run fresh at apply
 * time), the same convention table-in-paragraph.ts and
 * span-illegal-nesting.ts both use.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef } from 'pdf-lib';

/** Grouping types (ISO 32000-1 Table 332) that can hold a heading directly
 *  -- same category table-in-paragraph.ts's own TABLE_PARENT_TYPES uses for
 *  /Table, since a heading and a table are both block-level. */
const HEADING_PARENT_TYPES = new Set(['Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'NonStruct', 'Private']);
const MAX_DEPTH = 200;

export interface HeadingInParagraph {
  /** The /P element the heading is nested inside. */
  paragraphRef: PDFRef;
  /** The heading, still correctly tagged /H1-/H6. */
  headingRef: PDFRef;
  headingLevel: number;
  /** The /P's real, current parent (walked from the tree, not trusted via /P). */
  grandparentRef: PDFRef;
  /** Resolved standard type of the grandparent; undefined for the StructTreeRoot. */
  grandparentType: string | undefined;
  /** True only when the grandparent can legally hold a heading directly. */
  autoFixable: boolean;
  page: number | null;
}

function nameStr(n: ReturnType<PDFDict['get']>): string | undefined {
  return n ? n.toString().replace(/^\//, '') : undefined;
}

function childEntries(doc: PDFDocument, dict: PDFDict): unknown[] {
  const kRaw = dict.get(PDFName.of('K'));
  if (kRaw === undefined) return [];
  const resolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
  if (resolved instanceof PDFArray) return resolved.asArray();
  return [kRaw];
}

/** Role-mapped tag to its standard type (following the RoleMap chain). */
function makeResolver(doc: PDFDocument, structRoot: PDFDict): (tag: string | undefined) => string | undefined {
  const roleMap = structRoot.lookup(PDFName.of('RoleMap'));
  return (tag) => {
    let cur = tag;
    const seen = new Set<string>();
    while (cur && roleMap instanceof PDFDict && !seen.has(cur)) {
      seen.add(cur);
      const next = roleMap.get(PDFName.of(cur));
      if (next === undefined) break;
      cur = nameStr(next);
    }
    return cur;
  };
}

export function findHeadingsInParagraphs(doc: PDFDocument): HeadingInParagraph[] {
  const structRootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  if (!(structRootRaw instanceof PDFRef)) return [];
  const structRoot = doc.context.lookup(structRootRaw);
  if (!(structRoot instanceof PDFDict)) return [];
  const typeOf = makeResolver(doc, structRoot);

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const pageOf = (dict: PDFDict, inherited: number | null): number | null => {
    const pg = dict.get(PDFName.of('Pg'));
    return (pg instanceof PDFRef ? pageByRef.get(pg.toString()) : undefined) ?? inherited;
  };

  const results: HeadingInParagraph[] = [];
  const visited = new Set<string>();

  const walk = (grandparentRef: PDFRef, grandparentDict: PDFDict, grandparentType: string | undefined, inheritedPage: number | null, depth: number): void => {
    if (depth > MAX_DEPTH || visited.has(grandparentRef.toString())) return;
    visited.add(grandparentRef.toString());
    const grandparentPage = pageOf(grandparentDict, inheritedPage);

    for (const entry of childEntries(doc, grandparentDict)) {
      if (!(entry instanceof PDFRef)) continue;
      const child = doc.context.lookup(entry);
      if (!(child instanceof PDFDict)) continue;
      const rawTag = nameStr(child.get(PDFName.of('S')));
      if (rawTag === undefined) continue; // an MCR or OBJR, not a struct element
      const childType = typeOf(rawTag);
      const childPage = pageOf(child, grandparentPage);

      if (childType === 'P') {
        for (const kid of childEntries(doc, child)) {
          if (!(kid instanceof PDFRef)) continue;
          const kidDict = doc.context.lookup(kid);
          if (!(kidDict instanceof PDFDict)) continue;
          const kidRawTag = nameStr(kidDict.get(PDFName.of('S')));
          if (kidRawTag === undefined) continue;
          const headingMatch = /^H([1-6])$/.exec(typeOf(kidRawTag) ?? '');
          if (!headingMatch) continue;
          const holdsHeading = grandparentType === undefined || HEADING_PARENT_TYPES.has(grandparentType);
          results.push({
            paragraphRef: entry,
            headingRef: kid,
            headingLevel: parseInt(headingMatch[1], 10),
            grandparentRef,
            grandparentType,
            autoFixable: holdsHeading,
            page: pageOf(kidDict, childPage),
          });
        }
      }
      walk(entry, child, childType, childPage, depth + 1);
    }
  };

  walk(structRootRaw, structRoot, undefined, null, 0);
  return results;
}
