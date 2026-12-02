/**
 * Resolving a structure element's /S through the StructTreeRoot /RoleMap
 * to the standard type it stands for (ISO 32000-1 14.8.3.4; PDF/UA-1 7.1:
 * every custom tag must map to a standard type, and conformance checks
 * apply to what it maps to). A /TFN mapped to /Note IS a Note for every
 * "Note must have an /ID" purpose, so such checks read the resolved role,
 * not the raw tag.
 */
import { PDFContext, PDFDict, PDFName, PDFRef } from 'pdf-lib';

/** Standard structure types (ISO 32000-1 14.8.4, plus the PDF 2.0 additions). */
export const STANDARD_STRUCTURE_TYPES: ReadonlySet<string> = new Set([
  'Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI', 'Index',
  'NonStruct', 'Private', 'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'L', 'LI', 'Lbl', 'LBody',
  'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot', 'Span', 'Quote', 'Note', 'Reference',
  'BibEntry', 'Code', 'Link', 'Annot', 'Ruby', 'RB', 'RT', 'RP', 'Warichu', 'WT', 'WP',
  'Figure', 'Formula', 'Form',
  // PDF 2.0
  'DocumentFragment', 'Aside', 'Title', 'FENote', 'Sub', 'Em', 'Strong', 'Artifact',
]);

/** The /RoleMap of a StructTreeRoot as raw tag -> mapped tag (names without the slash). */
export function readRoleMap(context: PDFContext, structTreeRoot: PDFDict): Map<string, string> {
  const raw = structTreeRoot.get(PDFName.of('RoleMap'));
  const rm = raw instanceof PDFRef ? context.lookup(raw) : raw;
  const map = new Map<string, string>();
  if (rm instanceof PDFDict) {
    for (const [k, v] of rm.entries()) {
      if (v instanceof PDFName) map.set(k.decodeText(), v.decodeText());
    }
  }
  return map;
}

/**
 * Follows the role map from `type` until it reaches a standard type, an
 * unmapped tag, or a cycle; returns where it stopped. A standard type is
 * never remapped (PDF/UA-1 forbids remapping one).
 */
export function resolveStructureRole(type: string, roleMap: ReadonlyMap<string, string>): string {
  let role = type;
  const seen = new Set<string>();
  while (!STANDARD_STRUCTURE_TYPES.has(role) && roleMap.has(role) && !seen.has(role)) {
    seen.add(role);
    role = roleMap.get(role) as string;
  }
  return role;
}

/** A structure element's /S resolved through `resolve`, or undefined when it has no /S name. */
export function elementRole(dict: PDFDict, resolve: (rawType: string) => string): string | undefined {
  const s = dict.get(PDFName.of('S'));
  return s instanceof PDFName ? resolve(s.decodeText()) : undefined;
}

/** The role resolver for a document: reads its /RoleMap once (an empty map when it has no structure tree). */
export function documentRoleResolver(context: PDFContext, structTreeRoot: PDFDict | undefined): (rawType: string) => string {
  const roleMap = structTreeRoot ? readRoleMap(context, structTreeRoot) : new Map<string, string>();
  return (rawType) => resolveStructureRole(rawType, roleMap);
}
