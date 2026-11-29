/**
 * List-item legality: a nested /L belongs inside its /LI's /LBody, never
 * directly in the /LI (QC Theme E item 5, PR (f)).
 *
 * ISO 32000-1 14.8.4.3.3 (and Acrobat's "List items" rule): an /LI holds
 * only /Lbl and /LBody, and a sub-list goes inside the /LBody. Real
 * documents do carry `/LI [ /Lbl /LBody /L ]` (InDesign exports with
 * nested lists, e.g. 3 such items in T1's source), and measure.py counts
 * each one in li_illegal_children.
 *
 * findNestedListsInItems detects; repairNestedListsInItems moves each such
 * /L into a body:
 *   - the nearest /LBody BEFORE it in the same /LI: the /L goes at the end
 *     of that body's /K, after the body's own content;
 *   - otherwise the first /LBody AFTER it: the /L goes at the start of that
 *     body's /K;
 *   - otherwise (no /LBody at all): a new /LBody is created at the /L's
 *     position, wrapping it (consecutive /L siblings share one new body).
 * Each choice keeps the reading order exactly as it was. No marked content,
 * MCID or content-stream byte is touched -- only /K and /P entries -- so the
 * ParentTree stays correct. Each /LI is repaired as one unit and restored
 * on any failure, so one item's problem never leaves another half-moved.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObject, PDFRef } from 'pdf-lib';

export const LIST_NESTED_L_IN_LI_CODE = 'LIST-NESTED-L-IN-LI';

/** One /LI with at least one /L directly among its children. */
export interface NestedListInItem {
  liRef: PDFRef;
  /** 1-based page of the /LI (own or inherited /Pg), when known. */
  pageNumber?: number;
}

export interface NestedListRepairResult {
  success: boolean;
  /** /LI elements now legal. */
  repaired: number;
  /** New /LBody elements created for an /LI that had none. */
  bodiesCreated: number;
  description: string;
  error?: string;
}

interface Element { ref?: PDFRef; dict: PDFDict }

const K = PDFName.of('K');
const P = PDFName.of('P');
const S = PDFName.of('S');
const PG = PDFName.of('Pg');

function structRoot(doc: PDFDocument): PDFDict | undefined {
  const raw = doc.catalog.get(PDFName.of('StructTreeRoot'));
  const root = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  return root instanceof PDFDict ? root : undefined;
}

/** Resolves a raw /S through /RoleMap (cycle-safe) to the type this module cares about. */
function roleResolver(doc: PDFDocument, root: PDFDict): (dict: PDFDict) => string {
  const rmRaw = root.get(PDFName.of('RoleMap'));
  const rm = rmRaw instanceof PDFRef ? doc.context.lookup(rmRaw) : rmRaw;
  const map = new Map<string, string>();
  if (rm instanceof PDFDict) {
    for (const [k, v] of rm.entries()) {
      if (v instanceof PDFName) map.set(k.decodeText(), v.decodeText());
    }
  }
  const LIST_TYPES = new Set(['L', 'LI', 'Lbl', 'LBody']);
  return (dict) => {
    const s = dict.get(S);
    let role = s instanceof PDFName ? s.decodeText() : '';
    const seen = new Set<string>();
    while (!LIST_TYPES.has(role) && map.has(role) && !seen.has(role)) {
      seen.add(role);
      role = map.get(role) as string;
    }
    return role;
  };
}

function kEntries(dict: PDFDict): PDFObject[] {
  const k = dict.get(K);
  if (k instanceof PDFArray) return k.asArray();
  return k !== undefined ? [k] : [];
}

/** A /K entry as a structure element (a dict with /S), or null for an MCID, MCR or OBJR. */
function asElement(doc: PDFDocument, entry: PDFObject): Element | null {
  if (entry instanceof PDFRef) {
    const d = doc.context.lookup(entry);
    return d instanceof PDFDict && d.has(S) ? { ref: entry, dict: d } : null;
  }
  return entry instanceof PDFDict && entry.has(S) ? { dict: entry } : null;
}

/** Depth-first walk of every structure element, with its inherited /Pg. */
function walk(doc: PDFDocument, root: PDFDict, visit: (el: Element, pg: PDFRef | undefined) => void): void {
  const seen = new Set<string>();
  const rec = (entries: PDFObject[], inheritedPg: PDFRef | undefined) => {
    for (const entry of entries) {
      const el = asElement(doc, entry);
      if (!el) continue;
      if (el.ref) {
        const key = el.ref.toString();
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const pg = el.dict.get(PG);
      const ownPg = pg instanceof PDFRef ? pg : inheritedPg;
      visit(el, ownPg);
      rec(kEntries(el.dict), ownPg);
    }
  };
  rec(kEntries(root), undefined);
}

export function findNestedListsInItems(doc: PDFDocument): NestedListInItem[] {
  const root = structRoot(doc);
  if (!root) return [];
  const role = roleResolver(doc, root);
  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));

  const found: NestedListInItem[] = [];
  walk(doc, root, (el, pg) => {
    if (!el.ref || role(el.dict) !== 'LI') return;
    const hasNestedL = kEntries(el.dict).some((e) => {
      const kid = asElement(doc, e);
      return kid !== null && role(kid.dict) === 'L';
    });
    if (hasNestedL) found.push({ liRef: el.ref, pageNumber: pg ? pageByRef.get(pg.toString()) : undefined });
  });
  return found;
}

/** Repairs one /LI; restores every touched /K and /P on failure. */
function repairItem(
  doc: PDFDocument,
  liRef: PDFRef,
  role: (dict: PDFDict) => string,
): { ok: true; bodyCreated: boolean } | { ok: false; reason: string } {
  const li = doc.context.lookup(liRef);
  if (!(li instanceof PDFDict)) return { ok: false, reason: `${liRef} is not a dictionary` };

  // Plan first (no mutation): the /LI's new /K, which bodies gain which
  // /L refs, and the /L refs that need a new body.
  const out: PDFObject[] = [];
  const edits = new Map<string, { body: Element & { ref: PDFRef }; prepend: Element[]; append: Element[] }>();
  const editFor = (body: Element & { ref: PDFRef }) => {
    const key = body.ref.toString();
    if (!edits.has(key)) edits.set(key, { body, prepend: [], append: [] });
    return edits.get(key)!;
  };
  let currentBody: (Element & { ref: PDFRef }) | null = null;
  let pending: Element[] = [];
  let pendingIndex = -1;

  for (const entry of kEntries(li)) {
    const el = asElement(doc, entry);
    const r = el ? role(el.dict) : '';
    if (el && r === 'L') {
      if (!el.ref) return { ok: false, reason: `nested /L in ${liRef} is a direct object, so it cannot be re-referenced -- declined` };
      if (currentBody) editFor(currentBody).append.push(el);
      else {
        if (pendingIndex < 0) pendingIndex = out.length;
        pending.push(el);
      }
      continue;
    }
    if (el && el.ref && r === 'LBody') {
      if (pending.length > 0) {
        editFor(el as Element & { ref: PDFRef }).prepend.push(...pending);
        pending = [];
        pendingIndex = -1;
      }
      currentBody = el as Element & { ref: PDFRef };
    }
    out.push(entry);
  }

  // Snapshots for rollback: arrays are copied, since a /K array may be
  // edited in place elsewhere.
  const snapshot = (d: PDFDict) => {
    const k = d.get(K);
    return { d, k: k instanceof PDFArray ? k.asArray().slice() : k };
  };
  const kSnapshots = [snapshot(li), ...[...edits.values()].map((e) => snapshot(e.body.dict))];
  const moved = [...[...edits.values()].flatMap((e) => [...e.prepend, ...e.append]), ...pending];
  const pSnapshots = moved.map((m) => ({ d: m.dict, p: m.dict.get(P) }));
  let createdBody: PDFRef | undefined;

  try {
    for (const { body, prepend, append } of edits.values()) {
      body.dict.set(K, doc.context.obj([...prepend.map((m) => m.ref!), ...kEntries(body.dict), ...append.map((m) => m.ref!)]));
      for (const m of [...prepend, ...append]) m.dict.set(P, body.ref);
    }
    if (pending.length > 0) {
      const pg = pending[0].dict.get(PG) ?? li.get(PG);
      createdBody = doc.context.register(doc.context.obj({
        Type: PDFName.of('StructElem'),
        S: PDFName.of('LBody'),
        P: liRef,
        ...(pg instanceof PDFRef ? { Pg: pg } : {}),
        K: pending.map((m) => m.ref!),
      }));
      for (const m of pending) m.dict.set(P, createdBody);
      out.splice(pendingIndex, 0, createdBody);
    }
    li.set(K, doc.context.obj(out));
    return { ok: true, bodyCreated: createdBody !== undefined };
  } catch (err) {
    for (const { d, k } of kSnapshots) {
      if (k === undefined) d.delete(K);
      else d.set(K, Array.isArray(k) ? doc.context.obj(k) : k);
    }
    for (const { d, p } of pSnapshots) {
      if (p === undefined) d.delete(P);
      else d.set(P, p);
    }
    if (createdBody) doc.context.delete(createdBody);
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Moves every nested /L found by findNestedListsInItems into a body. Idempotent. */
export function repairNestedListsInItems(doc: PDFDocument): NestedListRepairResult {
  const root = structRoot(doc);
  if (!root) {
    return { success: false, repaired: 0, bodiesCreated: 0, description: 'No structure tree', error: 'No structure tree root found' };
  }
  const items = findNestedListsInItems(doc);
  if (items.length === 0) {
    return { success: false, repaired: 0, bodiesCreated: 0, description: 'No list item holds a nested list directly', error: 'Nothing to repair -- already fixed, or the issue is stale' };
  }
  const role = roleResolver(doc, root);
  let repaired = 0;
  let bodiesCreated = 0;
  const declines: string[] = [];
  for (const { liRef } of items) {
    const r = repairItem(doc, liRef, role);
    if (r.ok) {
      repaired++;
      if (r.bodyCreated) bodiesCreated++;
    } else {
      declines.push(r.reason);
    }
  }
  const description = `Moved the nested /L into its /LBody in ${repaired}/${items.length} list item(s)` +
    (bodiesCreated > 0 ? ` (${bodiesCreated} new /LBody created)` : '');
  return {
    success: repaired > 0 && declines.length === 0,
    repaired,
    bodiesCreated,
    description,
    error: declines.length > 0 ? `${declines.length} declined: ${declines[0]}${declines.length > 1 ? ` (+${declines.length - 1} more)` : ''}` : undefined,
  };
}
