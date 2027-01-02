/**
 * Nested alternate text: a structure element with /Alt replaces everything
 * inside it for a screen reader, so an /Alt, /ActualText or /E on any
 * element below it is never read. Acrobat's "Nested alternate text" check
 * fails on exactly this.
 *
 * findNestedAltText lists each such inner element with its nearest /Alt
 * ancestor (the audit rule, pdf-nested-alt.validator.ts). nestedAltLinkFixPlan
 * decides whether the outer /Alt can go without losing anything, for one
 * shape only: a Link whose /Alt every annotation's /Contents already
 * carries, and whose own text (each inner /ActualText read in place of its
 * content) has letters of its own. The description stays on the
 * annotations, and a reader hears the Link's real text in place of the
 * label that hid it -- a "go to page N" /Alt over a whole table-of-contents
 * entry, say. Every other case stays manual. The inner /ActualText is never
 * touched (it replaces a glyph's text; removing it would change what is
 * read).
 */
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, type PDFDocument, type PDFObject } from 'pdf-lib';
import { structTreeRootOf } from './struct-parent-tree';
import { documentRoleResolver, elementRole } from './structure-role';

export type ReplacementKey = 'Alt' | 'ActualText' | 'E';

export interface NestedAltFinding {
  /** The nearest element above `inner` with a non-blank /Alt. */
  outer: PDFRef;
  inner: PDFRef;
  outerRole: string;
  innerRole: string;
  /** The replacement entries `inner` carries, never read under outer's /Alt. */
  innerKeys: ReplacementKey[];
  /** The page inner (else outer) sits on, when its /Pg says. */
  pageNumber?: number;
}

const MAX_DEPTH = 256;
const KEYS: ReplacementKey[] = ['Alt', 'ActualText', 'E'];

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

function textOf(doc: PDFDocument, o: PDFObject | undefined): string | undefined {
  const v = look(doc, o);
  return v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : undefined;
}

/** A non-blank /Alt: the one that replaces an element's content. */
function nonBlankAlt(doc: PDFDocument, el: PDFDict): string | undefined {
  const alt = textOf(doc, el.get(PDFName.of('Alt')));
  return alt !== undefined && alt.trim().length > 0 ? alt : undefined;
}

/** The replacement entries an element carries: a non-blank /Alt or /E, any non-empty /ActualText (a single space is real text). */
function replacementKeys(doc: PDFDocument, el: PDFDict): ReplacementKey[] {
  return KEYS.filter((k) => {
    const v = textOf(doc, el.get(PDFName.of(k)));
    if (v === undefined) return false;
    return k === 'ActualText' ? v.length > 0 : v.trim().length > 0;
  });
}

const isStructElem = (d: PDFObject | undefined): d is PDFDict => d instanceof PDFDict && d.get(PDFName.of('S')) !== undefined;

/** An element's /K with an indirect array resolved; a ref to a child element stays a ref (its identity is the issue's id). */
function kidsOf(doc: PDFDocument, el: PDFDict): PDFObject | undefined {
  const k = el.get(PDFName.of('K'));
  return k instanceof PDFRef && doc.context.lookup(k) instanceof PDFArray ? doc.context.lookup(k) : k;
}

/** Every element with /Alt, /ActualText or /E below a non-blank /Alt, with that nearest /Alt ancestor, top-down from the root. */
export function findNestedAltText(doc: PDFDocument): NestedAltFinding[] {
  const root = structTreeRootOf(doc);
  if (!root) return [];
  const resolveRole = documentRoleResolver(doc.context, root);
  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const pageOf = (el: PDFDict): number | undefined => {
    const pg = el.get(PDFName.of('Pg'));
    return pg instanceof PDFRef ? pageByRef.get(pg.toString()) : undefined;
  };
  const roleOf = (el: PDFDict) => elementRole(el, resolveRole) ?? 'unknown';

  const findings: NestedAltFinding[] = [];
  const visited = new Set<string>();
  const walk = (item: PDFObject | undefined, altAncestor: { ref: PDFRef; dict: PDFDict } | null, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (item instanceof PDFArray) {
      for (const x of item.asArray()) walk(x, altAncestor, depth + 1);
      return;
    }
    if (!(item instanceof PDFRef)) return; // inline dicts are MCRs/OBJRs (or unaddressable), never listed
    const key = item.toString();
    if (visited.has(key)) return;
    const el = doc.context.lookup(item);
    if (!isStructElem(el)) return;
    visited.add(key);
    if (altAncestor) {
      const keys = replacementKeys(doc, el);
      if (keys.length > 0) {
        findings.push({
          outer: altAncestor.ref,
          inner: item,
          outerRole: roleOf(altAncestor.dict),
          innerRole: roleOf(el),
          innerKeys: keys,
          pageNumber: pageOf(el) ?? pageOf(altAncestor.dict),
        });
      }
    }
    const next = altAncestor ?? (nonBlankAlt(doc, el) !== undefined ? { ref: item, dict: el } : null);
    walk(kidsOf(doc, el), next, depth + 1);
  };
  walk(kidsOf(doc, root), null, 0);
  return findings;
}

/** The audit issue's element id for one finding: both refs, so the fix finds the same pair. */
export function nestedAltElementId(f: Pick<NestedAltFinding, 'outer' | 'inner'>): string {
  return `nested-alt_${f.outer.objectNumber}_${f.outer.generationNumber}_${f.inner.objectNumber}_${f.inner.generationNumber}`;
}

export function parseNestedAltElementId(id: string | undefined): { outer: PDFRef; inner: PDFRef } | null {
  const m = /^nested-alt_(\d+)_(\d+)_(\d+)_(\d+)$/.exec(id ?? '');
  if (!m) return null;
  return { outer: PDFRef.of(Number(m[1]), Number(m[2])), inner: PDFRef.of(Number(m[3]), Number(m[4])) };
}

/** Compared as read: compatibility forms folded, soft hyphens and zero-width spaces dropped, a hyphen at a line wrap joined, spacing collapsed, case ignored. */
export function normalizeReadText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[\u00ad\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/-\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** The decoded text one MCID shows on a page, or null when it can't be read. */
export type McidTextReader = (pageNumber: number, mcid: number) => string | null;

export type NestedAltFixPlan =
  | { ok: true; outer: PDFDict }
  | { alreadyFixed: true }
  | { decline: string };

/**
 * Whether the outer /Alt of the pair `elementId` names can be removed with
 * nothing lost: the outer element is a Link; `inner` is still below it;
 * every element below it that carries replacement text carries /ActualText
 * (read in place of its content); the Link's annotations (at least one) all
 * have /Contents equal to the /Alt; and the Link's own text, read that way,
 * has a letter in it (not only leaders, digits or punctuation, which would
 * say less than the /Alt). Read-only. alreadyFixed when the /Alt is already
 * gone.
 */
export function nestedAltLinkFixPlan(doc: PDFDocument, elementId: string | undefined, readMcidText: McidTextReader): NestedAltFixPlan {
  const ids = parseNestedAltElementId(elementId);
  if (!ids) return { decline: 'the issue does not name a nested-alt pair' };
  const root = structTreeRootOf(doc);
  const outer = doc.context.lookup(ids.outer);
  const inner = doc.context.lookup(ids.inner);
  if (!root || !isStructElem(outer) || !isStructElem(inner)) return { decline: 'the elements the issue names are no longer in the document' };
  const alt = nonBlankAlt(doc, outer);
  if (alt === undefined) return { alreadyFixed: true };
  const role = elementRole(outer, documentRoleResolver(doc.context, root));
  if (role !== 'Link') return { decline: `only a Link's /Alt is removed automatically; this one is a /${role ?? 'unknown'}` };

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));
  const pageNumberOf = (pg: PDFObject | undefined): number | undefined => (pg instanceof PDFRef ? pageByRef.get(pg.toString()) : undefined);

  let text = '';
  let innerFound = false;
  const contents: Array<string | undefined> = [];
  let failure: string | null = null;
  const visited = new Set<string>();
  const read = (item: PDFObject | undefined, pg: PDFObject | undefined, depth: number): void => {
    if (failure || depth > MAX_DEPTH) return;
    if (item instanceof PDFRef && visited.has(item.toString())) return;
    const node = look(doc, item);
    if (node instanceof PDFArray) {
      for (const x of node.asArray()) read(x, pg, depth + 1);
      return;
    }
    if (node instanceof PDFNumber) {
      const page = pageNumberOf(pg);
      const t = page === undefined ? null : readMcidText(page, node.asNumber());
      if (t === null) failure = 'the Link\'s own text could not be read';
      else text += t;
      return;
    }
    if (!(node instanceof PDFDict)) return;
    const type = node.get(PDFName.of('Type'));
    if (type instanceof PDFName && type.asString() === '/OBJR') {
      const annot = look(doc, node.get(PDFName.of('Obj')));
      contents.push(annot instanceof PDFDict ? textOf(doc, annot.get(PDFName.of('Contents'))) : undefined);
      return;
    }
    if (type instanceof PDFName && type.asString() === '/MCR') {
      const mcid = look(doc, node.get(PDFName.of('MCID')));
      if (!(mcid instanceof PDFNumber)) { failure = 'a marked-content reference in the Link has no MCID'; return; }
      read(mcid, node.get(PDFName.of('Pg')) ?? pg, depth + 1);
      return;
    }
    if (!isStructElem(node)) return;
    if (item instanceof PDFRef) {
      visited.add(item.toString());
      if (item.objectNumber === ids.inner.objectNumber && item.generationNumber === ids.inner.generationNumber) innerFound = true;
    }
    // An element below the Link: its /ActualText is read in place of its content.
    const actual = textOf(doc, node.get(PDFName.of('ActualText')));
    if (actual !== undefined && actual.length > 0) { text += actual; return; }
    if (replacementKeys(doc, node).length > 0) { failure = 'an element inside the Link has /Alt or /E and no /ActualText'; return; }
    read(kidsOf(doc, node), node.get(PDFName.of('Pg')) ?? pg, depth + 1);
  };
  // The Link itself is never substituted: only what is below it is read.
  visited.add(ids.outer.toString());
  read(kidsOf(doc, outer), outer.get(PDFName.of('Pg')), 0);

  if (failure) return { decline: failure };
  if (!innerFound) return { decline: 'the inner element is no longer inside the Link' };
  if (contents.length === 0) return { decline: 'the Link has no annotation to carry its description' };
  const want = normalizeReadText(alt);
  if (!contents.every((c) => c !== undefined && normalizeReadText(c) === want)) {
    return { decline: 'not every link annotation\'s /Contents says what the Link\'s /Alt says' };
  }
  if (!/\p{L}/u.test(text)) return { decline: 'the Link\'s own text has no letters (only leaders, digits or punctuation), so it would say less than its /Alt' };
  return { ok: true, outer };
}
