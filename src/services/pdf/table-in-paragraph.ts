/**
 * Table-Inside-Paragraph Detection (QC F-15)
 *
 * PAC flags "Possibly inappropriate use of a Table structure element" on
 * remediated output whose tables sit inside a /P. A /P is a block-level
 * paragraph; a /Table is itself block-level, so per ISO 32000-1 Table 332
 * it belongs beside paragraphs, under a grouping element (Sect, Div, Art,
 * Part, Document, ...), not inside one. The shape comes from the publisher's
 * own tagging (it is in the source too): a /P wrapper whose only child is
 * the /Table.
 *
 * Scope (the same "auto-fix the clean case, flag the rest" posture as
 * span-illegal-nesting.ts):
 *   - autoFixable only when EVERY child of the /P is a /Table struct
 *     element (no text or other content of the paragraph's own), the /P
 *     carries nothing that would be lost by removing it (/ID, /Lang, /Alt,
 *     /ActualText, /E, /T), and the /P's own parent is a grouping element
 *     or the StructTreeRoot, which can hold a /Table directly.
 *   - Attributes on the wrapper (/A, or classes via /C and the ClassMap)
 *     may only be Layout-owner ones: visual presentation such as LineHeight
 *     or TextAlign, which is all the corpus wrappers carry. Any other owner,
 *     or a class that doesn't resolve, makes the case manual.
 *   - Because /ID blocks the auto-fix, a removed wrapper is never named in
 *     /IDTree. A wrapper holding only tables has no marked content of its
 *     own, so it has no ParentTree entry either.
 *   - A /P that mixes a /Table with its own text, or sits under a parent
 *     that cannot hold a /Table, is flagged for manual review, never
 *     auto-fixed: splitting a paragraph's content is a judgment call.
 *
 * Out of scope: a /Table reached through another element inside the /P
 * (P > Span > Table, P > Sect > Table). Only a direct child is detected.
 *
 * findTablesInParagraphs is the single source of truth, shared by
 * pdf-table-in-paragraph.validator.ts and
 * PdfStructureWriterService.fixTableInParagraph (re-run fresh at apply
 * time), the same convention as span-illegal-nesting.ts.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';

/** Grouping types (ISO 32000-1 Table 332) that can hold a /Table directly. */
const TABLE_PARENT_TYPES = new Set(['Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'NonStruct', 'Private']);
/** Keys on the /P wrapper whose meaning would be lost by removing it. */
const WRAPPER_KEYS_THAT_MATTER = ['ID', 'Lang', 'Alt', 'ActualText', 'E', 'T'];
const MAX_DEPTH = 200;

export interface TableInParagraph {
  /** The /P wrapper. */
  paragraphRef: PDFRef;
  /** The /P's real, current parent (walked from the tree, not trusted via /P). */
  parentRef: PDFRef;
  /** Resolved standard type of the parent; undefined for the StructTreeRoot. */
  parentType: string | undefined;
  /** The /Table children of the /P, in order. */
  tableRefs: PDFRef[];
  /** True only for the clean shape described in this file's header. */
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

/** Attribute dicts from a value that is one dict, a ref, or an array of
 *  them (attribute arrays may interleave revision numbers, which are skipped). */
function attributeDicts(doc: PDFDocument, value: unknown): PDFDict[] | null {
  const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const items = resolved instanceof PDFArray ? resolved.asArray() : [resolved];
  const dicts: PDFDict[] = [];
  for (const item of items) {
    const d = item instanceof PDFRef ? doc.context.lookup(item) : item;
    if (d instanceof PDFDict) dicts.push(d);
    else if (!(d instanceof PDFNumber)) return null;
  }
  return dicts;
}

/** True when the wrapper's /A and /C attributes are all Layout-owner ones. */
function onlyLayoutAttributes(doc: PDFDocument, wrapper: PDFDict, classMap: PDFDict | undefined): boolean {
  const isLayout = (dicts: PDFDict[] | null) => dicts !== null && dicts.every((d) => nameStr(d.get(PDFName.of('O'))) === 'Layout');
  const a = wrapper.get(PDFName.of('A'));
  if (a !== undefined && !isLayout(attributeDicts(doc, a))) return false;
  const c = wrapper.get(PDFName.of('C'));
  if (c === undefined) return true;
  const cResolved = c instanceof PDFRef ? doc.context.lookup(c) : c;
  const classes = cResolved instanceof PDFArray ? cResolved.asArray() : [cResolved];
  for (const cls of classes) {
    if (cls instanceof PDFNumber) continue;
    if (!(cls instanceof PDFName) || !classMap) return false;
    const entry = classMap.get(cls);
    if (entry === undefined || !isLayout(attributeDicts(doc, entry))) return false;
  }
  return true;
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

export function findTablesInParagraphs(doc: PDFDocument): TableInParagraph[] {
  const structRootRaw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  if (!(structRootRaw instanceof PDFRef)) return [];
  const structRoot = doc.context.lookup(structRootRaw);
  if (!(structRoot instanceof PDFDict)) return [];
  const typeOf = makeResolver(doc, structRoot);
  const classMapRaw = structRoot.lookup(PDFName.of('ClassMap'));
  const classMap = classMapRaw instanceof PDFDict ? classMapRaw : undefined;

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const pageOf = (dict: PDFDict, inherited: number | null): number | null => {
    const pg = dict.get(PDFName.of('Pg'));
    return (pg instanceof PDFRef ? pageByRef.get(pg.toString()) : undefined) ?? inherited;
  };

  const results: TableInParagraph[] = [];
  const visited = new Set<string>();

  const walk = (parentRef: PDFRef, parentDict: PDFDict, parentType: string | undefined, inheritedPage: number | null, depth: number): void => {
    if (depth > MAX_DEPTH || visited.has(parentRef.toString())) return;
    visited.add(parentRef.toString());
    const parentPage = pageOf(parentDict, inheritedPage);

    for (const entry of childEntries(doc, parentDict)) {
      if (!(entry instanceof PDFRef)) continue;
      const child = doc.context.lookup(entry);
      if (!(child instanceof PDFDict)) continue;
      const rawTag = nameStr(child.get(PDFName.of('S')));
      if (rawTag === undefined) continue; // an MCR or OBJR, not a struct element
      const childType = typeOf(rawTag);
      const childPage = pageOf(child, parentPage);

      if (childType === 'P') {
        const kids = childEntries(doc, child);
        const tableRefs: PDFRef[] = [];
        let other = 0;
        for (const kid of kids) {
          const kidDict = kid instanceof PDFRef ? doc.context.lookup(kid) : undefined;
          const kidTag = kidDict instanceof PDFDict ? nameStr(kidDict.get(PDFName.of('S'))) : undefined;
          if (kid instanceof PDFRef && kidTag !== undefined && typeOf(kidTag) === 'Table') tableRefs.push(kid);
          else other++;
        }
        if (tableRefs.length > 0) {
          const holdsTable = parentType === undefined || TABLE_PARENT_TYPES.has(parentType);
          const wrapperMatters =
            WRAPPER_KEYS_THAT_MATTER.some((k) => child.get(PDFName.of(k)) !== undefined) ||
            !onlyLayoutAttributes(doc, child, classMap);
          results.push({
            paragraphRef: entry,
            parentRef,
            parentType,
            tableRefs,
            autoFixable: other === 0 && holdsTable && !wrapperMatters,
            page: childPage,
          });
        }
      }
      walk(entry, child, childType, childPage, depth + 1);
    }
  };

  walk(structRootRaw, structRoot, undefined, null, 0);
  return results;
}
