/**
 * Reading and writing /Table-owner structure attributes (ISO 32000-1
 * 14.8.5.7, Table 349: Scope, Summary, Headers, RowSpan, ColSpan).
 *
 * A structure element's /A entry may be a single attribute dictionary, an
 * array of them (each optionally followed by a revision number), or an
 * indirect reference to either. Table attributes live in the dictionary
 * whose /O is /Table -- never as direct keys on the element itself. Two
 * real defects motivated pulling this into one place:
 *
 * - pdfModifierService.setTableSummary wrote /Summary as a direct element
 *   key, which no checker reads (Acrobat's "Table summary" rule kept failing
 *   while Ninja's own analyzer, reading the same direct key, reported it
 *   fixed -- T1, QC Theme E).
 * - writeScopeAttribute's fallback for an inline-dictionary /A replaced the
 *   whole /A, silently dropping every other owner's attributes (Layout
 *   BBox, for instance, which InDesign writes on every table).
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject, PDFRef, PDFString } from 'pdf-lib';

function resolve(doc: PDFDocument, obj: PDFObject | undefined): PDFObject | undefined {
  return obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
}

/** Every attribute dictionary on the element, in /A order. */
export function attributeDicts(doc: PDFDocument, elem: PDFDict): PDFDict[] {
  const a = resolve(doc, elem.get(PDFName.of('A')));
  if (a instanceof PDFDict) return [a];
  if (!(a instanceof PDFArray)) return [];
  const out: PDFDict[] = [];
  for (const item of a.asArray()) {
    const d = resolve(doc, item);
    if (d instanceof PDFDict) out.push(d);
  }
  return out;
}

function isTableOwner(d: PDFDict): boolean {
  return d.get(PDFName.of('O'))?.toString() === '/Table';
}

/** The raw value of a /Table-owner attribute, or undefined. */
export function getTableAttribute(doc: PDFDocument, elem: PDFDict, key: string): PDFObject | undefined {
  for (const d of attributeDicts(doc, elem)) {
    if (!isTableOwner(d)) continue;
    const v = d.get(PDFName.of(key));
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * A /Table-owner attribute the way a reader resolves it: the element's own
 * /A first (it overrides its classes, ISO 32000-1 14.7.6.2), then each class
 * its /C names (a name, or an array of names each optionally followed by a
 * revision number) through the structure tree root's /ClassMap. `unresolved`
 * when the element names a class that can't be read -- no /ClassMap, a
 * class missing from it, or a /C of the wrong type -- so a caller that must
 * not miss a value (a span) can decline instead of guessing.
 */
export function getResolvedTableAttribute(doc: PDFDocument, elem: PDFDict, key: string): { value?: PDFObject; unresolved: boolean } {
  const own = getTableAttribute(doc, elem, key);
  if (own !== undefined) return { value: own, unresolved: false };
  const c = resolve(doc, elem.get(PDFName.of('C')));
  if (c === undefined) return { unresolved: false };
  const classNames: PDFName[] = [];
  if (c instanceof PDFName) classNames.push(c);
  else if (c instanceof PDFArray) {
    for (const item of c.asArray()) {
      const v = resolve(doc, item);
      if (v instanceof PDFName) classNames.push(v);
      else if (!(v instanceof PDFNumber)) return { unresolved: true }; // revision numbers are allowed, nothing else
    }
  } else return { unresolved: true };
  if (classNames.length === 0) return { unresolved: false };
  const rootRaw = resolve(doc, doc.catalog.get(PDFName.of('StructTreeRoot')));
  const classMap = rootRaw instanceof PDFDict ? resolve(doc, rootRaw.get(PDFName.of('ClassMap'))) : undefined;
  if (!(classMap instanceof PDFDict)) return { unresolved: true };
  for (const name of classNames) {
    const entry = resolve(doc, classMap.get(name));
    const dicts = entry instanceof PDFDict ? [entry] : entry instanceof PDFArray ? entry.asArray().map((x) => resolve(doc, x)) : null;
    if (!dicts) return { unresolved: true };
    for (const d of dicts) {
      if (!(d instanceof PDFDict)) continue; // a revision number
      if (!isTableOwner(d)) continue;
      const v = d.get(PDFName.of(key));
      if (v !== undefined) return { value: v, unresolved: false };
    }
  }
  return { unresolved: false };
}

/** A /Table-owner text attribute (e.g. Summary) decoded to a trimmed string, or null when absent/empty. */
export function getTableTextAttribute(doc: PDFDocument, elem: PDFDict, key: string): string | null {
  const v = resolve(doc, getTableAttribute(doc, elem, key));
  if (v instanceof PDFString || v instanceof PDFHexString) {
    const text = v.decodeText().trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

/**
 * Sets a /Table-owner attribute on the element, preserving every other
 * attribute dictionary already present. Updates the first existing /Table
 * dictionary in place; otherwise appends a new one, promoting a single
 * (inline or referenced) /A dictionary to an array first.
 */
export function setTableAttribute(doc: PDFDocument, elem: PDFDict, key: string, value: PDFObject): void {
  const existing = attributeDicts(doc, elem).find(isTableOwner);
  if (existing) {
    existing.set(PDFName.of(key), value);
    return;
  }

  const owner = doc.context.obj({ O: PDFName.of('Table') }) as PDFDict;
  owner.set(PDFName.of(key), value);
  const ownerRef = doc.context.register(owner);

  const aRaw = elem.get(PDFName.of('A'));
  const a = resolve(doc, aRaw);
  if (a instanceof PDFArray) {
    a.push(ownerRef);
  } else if (a instanceof PDFDict && aRaw !== undefined) {
    // Keep the existing (inline or referenced) owner dictionary alongside the new one.
    elem.set(PDFName.of('A'), doc.context.obj([aRaw, ownerRef]));
  } else {
    elem.set(PDFName.of('A'), doc.context.obj([ownerRef]));
  }
}

/**
 * Writes the table's Summary into its /Table-owner attribute dictionary,
 * and removes any non-standard direct /Summary key left by older Ninja
 * versions. Returns the previous summary text (attribute first, then the
 * legacy key), or null.
 */
export function setTableSummaryAttribute(doc: PDFDocument, table: PDFDict, summary: string): string | null {
  const legacy = resolve(doc, table.get(PDFName.of('Summary')));
  const legacyText = legacy instanceof PDFString || legacy instanceof PDFHexString ? legacy.decodeText() : null;
  const before = getTableTextAttribute(doc, table, 'Summary') ?? legacyText;
  setTableAttribute(doc, table, 'Summary', PDFHexString.fromText(summary));
  if (table.has(PDFName.of('Summary'))) table.delete(PDFName.of('Summary'));
  return before;
}
