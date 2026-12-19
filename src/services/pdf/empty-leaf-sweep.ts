/**
 * Empty Structural Leaf Sweep
 *
 * Final backstop, run after all remediation fixers finish. A struct leaf's
 * own MCID(s) can end up resolving to nothing -- not a dangling reference
 * (its BDC/EMC span is still there) but an empty one (no text, image,
 * vector, or form content inside it) -- when some earlier step rewrites or
 * strips content a leaf already pointed at without telling the struct
 * tree. Confirmed live on a real title: 458 P/LBody/H4/H5/H6/Caption/Note
 * leaves surviving into a job's output this way (2026-12-17 investigation).
 * Reuses the SAME has-content check (mcidHasDrawableContent,
 * pdf-content-stream-io.ts) struct-tree-builder.ts's own tagging-time guard
 * already uses -- this just re-applies it after every fixer has had a
 * chance to touch the content, not only once at initial tagging.
 *
 * A leaf with no own content is removed; a node with no own content but
 * real struct-element children (at least one surviving) is unwrapped
 * instead -- its children take its place in the parent's /K, never dropped
 * along with it. /ParentTree slots for every removed MCID are cleared (set
 * to the empty-dict placeholder struct-tree-builder.ts itself uses for an
 * unclaimed slot) so no MCID is left claimed by a struct element that no
 * longer exists.
 *
 * Removing a leaf can leave its own container (a List Item, a Table row,
 * ...) with nothing left in its /K. Pruned the same way, recursively up the
 * tree -- post-order recursion already means a parent is only ever decided
 * after every one of its children is -- but ONLY when the sweep itself is
 * what emptied it: a container that had real struct children before this
 * sweep and has none surviving after it. A container that was ALREADY
 * empty before the sweep ran is left exactly as it was; that emptiness
 * isn't this sweep's to fix.
 *
 * Deliberately conservative: a /K entry this module can't fully classify
 * (an inline struct dict with no ref, an unrecognized shape) makes the
 * WHOLE node "has other content" -- kept untouched, never guessed at, same
 * discipline mcid-page-mismatch.ts already uses for the same reason. An
 * OBJR entry (Link elements) is never treated as empty; it references an
 * annotation, not marked content.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import { decodePageContent, mcidHasDrawableContent } from './pdf-content-stream-io';

export interface EmptyLeafRemoval {
  role: string;
  /** 1-based page number, or null if it couldn't be resolved (never happens for a real leaf with mcids). */
  page: number | null;
  mcids: number[];
  action: 'removed' | 'unwrapped';
}

export interface EmptyLeafSweepResult {
  removals: EmptyLeafRemoval[];
}

function getStructTreeRoot(doc: PDFDocument): PDFDict | undefined {
  // Tolerates a doc stub with no catalog at all (several existing
  // applyApprovedSuggestions tests pass a minimal fake PDFDocument) exactly
  // like it already tolerates a real catalog with no StructTreeRoot key --
  // a real PDFDocument always has one, so this never happens in production.
  const root = doc.catalog?.get(PDFName.of('StructTreeRoot'));
  const resolved = root instanceof PDFRef ? doc.context.lookup(root) : root;
  return resolved instanceof PDFDict ? resolved : undefined;
}

function lookup(doc: PDFDocument, v: unknown): unknown {
  return v instanceof PDFRef ? doc.context.lookup(v) : v;
}

function roleOf(node: PDFDict): string {
  const s = node.get(PDFName.of('S'));
  return s instanceof PDFName ? s.decodeText().replace(/^\//, '') : 'Unknown';
}

function getParentTreeNums(doc: PDFDocument): PDFArray | null {
  const root = getStructTreeRoot(doc);
  if (!root) return null;
  const pt = lookup(doc, root.get(PDFName.of('ParentTree')));
  if (!(pt instanceof PDFDict)) return null;
  const nums = lookup(doc, pt.get(PDFName.of('Nums')));
  return nums instanceof PDFArray ? nums : null;
}

/** Clears a page's ParentTree slot for one MCID, matching struct-tree-builder.ts's own
 *  empty-dict placeholder convention for an unclaimed slot. No-op if the tree isn't the
 *  flat Nums-only shape Seam-C itself writes, or the slot is out of range. */
function clearParentTreeSlot(doc: PDFDocument, nums: PDFArray, pageIdx0: number, mcid: number): void {
  const entries = nums.asArray();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const key = entries[i];
    if (!(key instanceof PDFNumber) || key.asNumber() !== pageIdx0) continue;
    const val = lookup(doc, entries[i + 1]);
    if (val instanceof PDFArray && mcid >= 0 && mcid < val.size()) {
      val.set(mcid, doc.context.obj({}));
    }
    return;
  }
}

type ClassifiedEntry =
  | { kind: 'mcid'; raw: unknown; mcid: number; page: number }
  | { kind: 'child'; raw: PDFRef }
  | { kind: 'other'; raw: unknown };

function classifyEntries(
  doc: PDFDocument,
  kEntries: unknown[],
  effectivePage: number | null,
  pageByRef: Map<string, number>,
): ClassifiedEntry[] {
  return kEntries.map((raw): ClassifiedEntry => {
    if (raw instanceof PDFNumber) {
      if (effectivePage !== null) return { kind: 'mcid', raw, mcid: raw.asNumber(), page: effectivePage };
      return { kind: 'other', raw };
    }
    const resolved = lookup(doc, raw);
    if (resolved instanceof PDFDict) {
      if (resolved.get(PDFName.of('S')) !== undefined) {
        return raw instanceof PDFRef ? { kind: 'child', raw } : { kind: 'other', raw };
      }
      const typeRaw = resolved.get(PDFName.of('Type'));
      const isObjr = typeRaw instanceof PDFName && typeRaw.decodeText().replace(/^\//, '') === 'OBJR';
      if (isObjr) return { kind: 'other', raw };
      const mcidAttr = resolved.get(PDFName.of('MCID'));
      if (mcidAttr instanceof PDFNumber) {
        const pgRaw = resolved.get(PDFName.of('Pg'));
        const pgRef = pgRaw instanceof PDFRef ? pgRaw : null;
        const mcrPage = pgRef ? pageByRef.get(pgRef.toString()) ?? null : effectivePage;
        if (mcrPage !== null) return { kind: 'mcid', raw, mcid: mcidAttr.asNumber(), page: mcrPage };
      }
    }
    return { kind: 'other', raw };
  });
}

/** Post-order: recurses into children first, then decides this node's own fate.
 *  Returns the ref(s) that should occupy this node's slot in its PARENT's /K. */
function processNode(
  doc: PDFDocument,
  nodeRef: PDFRef,
  inheritedPage: number | null,
  pageByRef: Map<string, number>,
  contentCache: Map<number, string | null>,
  parentTreeNums: PDFArray | null,
  removals: EmptyLeafRemoval[],
): PDFRef[] {
  const node = lookup(doc, nodeRef);
  if (!(node instanceof PDFDict)) return [nodeRef];

  const ownPgRaw = node.get(PDFName.of('Pg'));
  const ownPage = ownPgRaw instanceof PDFRef ? pageByRef.get(ownPgRaw.toString()) ?? null : null;
  const effectivePage = ownPage ?? inheritedPage;

  const kRaw = node.get(PDFName.of('K'));
  const kResolved = lookup(doc, kRaw);
  const kEntries = kResolved instanceof PDFArray ? kResolved.asArray() : kResolved !== undefined ? [kResolved] : [];
  const classified = classifyEntries(doc, kEntries, effectivePage, pageByRef);

  // Recurse into struct children first (post-order), tracking each entry's replacement.
  const replacementByIndex = new Map<number, PDFRef[]>();
  let anyOther = false;
  for (let i = 0; i < classified.length; i++) {
    const entry = classified[i];
    if (entry.kind === 'child') {
      const replacement = processNode(doc, entry.raw, effectivePage, pageByRef, contentCache, parentTreeNums, removals);
      replacementByIndex.set(i, replacement);
    } else if (entry.kind === 'other') {
      anyOther = true;
    }
  }

  let childrenChanged = false;
  for (const [idx, replacement] of replacementByIndex) {
    if (replacement.length !== 1 || replacement[0] !== classified[idx].raw) {
      childrenChanged = true;
      break;
    }
  }
  const maybeRebuildK = (): void => {
    if (childrenChanged) rebuildK(doc, node, classified, replacementByIndex);
  };

  if (anyOther) {
    // Can't fully classify this node's own /K shape -- never decide its fate,
    // but still apply whatever child substitutions were resolved above.
    maybeRebuildK();
    return [nodeRef];
  }

  const ownMcidEntries = classified.filter((e) => e.kind === 'mcid') as Extract<ClassifiedEntry, { kind: 'mcid' }>[];

  const survivingChildRefs: PDFRef[] = [];
  for (let i = 0; i < classified.length; i++) {
    if (classified[i].kind === 'child') survivingChildRefs.push(...(replacementByIndex.get(i) ?? []));
  }

  // A node with no own MCID entries at all is a plain container by shape (its
  // /K is only ever struct-element children, e.g. a List or Table wrapper).
  // It's never a candidate for removal/unwrap on its OWN content (it never
  // had any to begin with) -- but if it HAD real struct children before this
  // sweep and every one of them is now gone (removed or, recursively, pruned
  // right here), the sweep itself just emptied it: prune it too, the same
  // way, so it doesn't survive as a dangling empty wrapper. A container that
  // was ALREADY empty (no struct-child entries at all) is left exactly as it
  // was -- that's not something this sweep did. A container with an
  // unrecognized /K shape (OBJR, an inline struct dict, etc.) never reaches
  // here at all -- the anyOther branch above already returned for it.
  if (ownMcidEntries.length === 0) {
    const hadChildrenBefore = replacementByIndex.size > 0;
    if (hadChildrenBefore && survivingChildRefs.length === 0) {
      removals.push({ role: roleOf(node), page: effectivePage, mcids: [], action: 'removed' });
      return [];
    }
    maybeRebuildK();
    return [nodeRef];
  }

  const hasOwnContent = ownMcidEntries.some((e) => {
    if (!contentCache.has(e.page)) contentCache.set(e.page, decodePageContent(doc, e.page));
    const content = contentCache.get(e.page) ?? null;
    return content !== null && mcidHasDrawableContent(content, e.mcid);
  });

  if (hasOwnContent) {
    maybeRebuildK();
    return [nodeRef];
  }

  const clearOwnSlots = (): void => {
    if (!parentTreeNums) return;
    for (const e of ownMcidEntries) clearParentTreeSlot(doc, parentTreeNums, e.page - 1, e.mcid);
  };

  if (survivingChildRefs.length > 0) {
    clearOwnSlots();
    removals.push({ role: roleOf(node), page: effectivePage, mcids: ownMcidEntries.map((e) => e.mcid), action: 'unwrapped' });
    return survivingChildRefs;
  }

  clearOwnSlots();
  removals.push({ role: roleOf(node), page: effectivePage, mcids: ownMcidEntries.map((e) => e.mcid), action: 'removed' });
  return [];
}

/** Rebuilds a node's /K in place, substituting each classified entry's resolved
 *  replacement at its original position (mcid/other entries pass through unchanged). */
function rebuildK(
  doc: PDFDocument,
  node: PDFDict,
  classified: ClassifiedEntry[],
  replacementByIndex: Map<number, PDFRef[]>,
): void {
  const newEntries: unknown[] = [];
  for (let i = 0; i < classified.length; i++) {
    const entry = classified[i];
    if (entry.kind === 'child') newEntries.push(...(replacementByIndex.get(i) ?? []));
    else newEntries.push(entry.raw);
  }
  if (newEntries.length === 1) node.set(PDFName.of('K'), newEntries[0] as never);
  else node.set(PDFName.of('K'), doc.context.obj(newEntries as never[]));
}

/**
 * Sweeps the whole struct tree for leaves whose own marked content no longer
 * resolves to anything drawable, removing or unwrapping them. Call once,
 * after every remediation fixer for a job has run.
 */
export function sweepEmptyStructuralLeaves(doc: PDFDocument): EmptyLeafSweepResult {
  const removals: EmptyLeafRemoval[] = [];
  const structRoot = getStructTreeRoot(doc);
  if (!structRoot) return { removals };

  const pageByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1));

  const contentCache = new Map<number, string | null>();
  const parentTreeNums = getParentTreeNums(doc);

  const rootKRaw = structRoot.get(PDFName.of('K'));
  const rootKResolved = lookup(doc, rootKRaw);
  const rootEntries = rootKResolved instanceof PDFArray ? rootKResolved.asArray() : rootKResolved !== undefined ? [rootKResolved] : [];

  const newRootEntries: unknown[] = [];
  for (const entry of rootEntries) {
    if (entry instanceof PDFRef) {
      newRootEntries.push(...processNode(doc, entry, null, pageByRef, contentCache, parentTreeNums, removals));
    } else {
      newRootEntries.push(entry);
    }
  }
  if (newRootEntries.length !== rootEntries.length || newRootEntries.some((e, i) => e !== rootEntries[i])) {
    structRoot.set(PDFName.of('K'), doc.context.obj(newRootEntries as never[]));
  }

  return { removals };
}
