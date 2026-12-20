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
 * (an unrecognized shape) makes the WHOLE node "has other content" -- kept
 * untouched, never guessed at, same discipline mcid-page-mismatch.ts
 * already uses for the same reason. An OBJR entry (Link elements) is never
 * treated as empty; it references an annotation, not marked content. A
 * struct element with its own /Alt or /ActualText is never removed or
 * pruned either, regardless of what its content stream draws -- both
 * attributes convey content directly to assistive technology, and a blank
 * placeholder glyph under real /ActualText is not empty (confirmed real on
 * a second title: 62 single-space Span leaves, all carrying /ActualText,
 * 2026-12-19).
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import {
  decodePageContent,
  findMcidContentSpan,
  extractMcidText,
  mcidHasDrawableContent,
  mcidHasAccessibilityOverrideProperty,
  pageContentDecodeIncomplete,
  pageHasNamedPropertyListBdc,
} from './pdf-content-stream-io';

export interface EmptyLeafRemoval {
  role: string;
  /** 1-based page number, or null if it couldn't be resolved (never happens for a real leaf with mcids). */
  page: number | null;
  mcids: number[];
  action: 'removed' | 'unwrapped';
}

export interface EmptyLeafSweepResult {
  removals: EmptyLeafRemoval[];
  /** True when the sweep itself pruned every one of StructTreeRoot's top-level
   *  children, leaving /K empty -- a valid but useless tag tree (claude-review,
   *  PR #1086). Never seen on a real title; surfaced so the caller can log it
   *  rather than this module silently producing a structurally-intact-but-empty
   *  result. */
  rootEmptied: boolean;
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
 *  flat Nums-only shape Seam-C itself writes, or the slot is out of range. `structParentsKey`
 *  is the real key: PDF32000-1:2008 14.7.4.4 keys a page's ParentTree entry by its OWN
 *  /StructParents integer, which this codebase's own writer (struct-tree-builder.ts) happens
 *  to set equal to the page's zero-based index when it originally tags a document, but is
 *  under no obligation to stay equal to it afterward -- a page reorder, split, or merge
 *  anywhere upstream of this sweep could leave the two diverged. Assuming they're always
 *  equal doesn't just miss the real slot: it can clear a DIFFERENT page's valid one instead,
 *  whichever page happens to own that index as ITS OWN /StructParents key. Confirmed real and
 *  destructive (Codex review, PR #1086). */
function clearParentTreeSlot(doc: PDFDocument, nums: PDFArray, structParentsKey: number, mcid: number): void {
  const entries = nums.asArray();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const key = entries[i];
    if (!(key instanceof PDFNumber) || key.asNumber() !== structParentsKey) continue;
    const val = lookup(doc, entries[i + 1]);
    if (val instanceof PDFArray && mcid >= 0 && mcid < val.size()) {
      val.set(mcid, doc.context.obj({}));
    }
    return;
  }
}

/** A struct element's own identity in its parent's /K: either an indirect
 *  reference (the common case) or the struct dict itself, stored inline
 *  (no reference at all) -- a confirmed, pervasive real-world shape (T1,
 *  2026-12-19: 180 occurrences, from the top-level Document child down
 *  through ordinary Span leaves six levels deep), not a one-off curiosity.
 *  Carried through unchanged wherever nothing under it changes: a PDFDict
 *  is a JS object, so mutating it in place (rebuildK below) is visible
 *  through whichever slot already holds it, ref or inline, with no need to
 *  ever convert one into the other. Promoting it to an indirect object
 *  would touch (and change the saved bytes of) every subtree it appears
 *  in, even ones the sweep never altered -- exactly what independent
 *  verification against the original document must NOT see for a subtree
 *  with zero removals in it. */
type NodeId = PDFRef | PDFDict;

type ClassifiedEntry =
  | { kind: 'mcid'; raw: unknown; mcid: number; page: number }
  | { kind: 'child'; raw: NodeId }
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
        // raw is already the right identity either way: the ref itself
        // when this child is indirect, or (since lookup only resolves
        // refs, returning anything else unchanged) the same inline dict
        // when it isn't.
        return { kind: 'child', raw: raw as NodeId };
      }
      const typeRaw = resolved.get(PDFName.of('Type'));
      const isObjr = typeRaw instanceof PDFName && typeRaw.decodeText().replace(/^\//, '') === 'OBJR';
      if (isObjr) return { kind: 'other', raw };
      const mcidAttr = resolved.get(PDFName.of('MCID'));
      if (mcidAttr instanceof PDFNumber) {
        // PDF32000-1:2008 14.7.4.3 (Table 324): an MCR's own /Stm, when
        // present, means this MCID's content lives in THAT stream (a Form
        // XObject's content stream, typically), not in the page's /Contents
        // -- this module only ever decodes a PAGE's content stream
        // (decodePageContent below), so an /Stm-bearing MCR can never be
        // resolved here. Confirmed real and destructive (Codex review,
        // PR #1086): without this check, a leaf whose only content lives in
        // a Form XObject stream was wrongly read as empty (the page stream
        // genuinely has no drawable content at that MCID) and removed.
        // Conservative, same as an OBJR or any other unclassifiable shape:
        // 'other', never guessed at.
        if (resolved.get(PDFName.of('Stm')) !== undefined) return { kind: 'other', raw };
        const pgRaw = resolved.get(PDFName.of('Pg'));
        const pgRef = pgRaw instanceof PDFRef ? pgRaw : null;
        const mcrPage = pgRef ? pageByRef.get(pgRef.toString()) ?? null : effectivePage;
        if (mcrPage !== null) return { kind: 'mcid', raw, mcid: mcidAttr.asNumber(), page: mcrPage };
      }
    }
    return { kind: 'other', raw };
  });
}

/** PDF32000-1:2008 7.9.1/Table 323: /ActualText can appear directly on a
 *  structure element (not only on a marked-content properties dict), and
 *  /Alt is the structure element's own alternate-description attribute.
 *  Both convey content to assistive technology independent of whatever the
 *  content stream actually draws -- confirmed real and load-bearing, not
 *  theoretical: a real title's single-space-glyph Span leaves (T1,
 *  2026-12-19, all 62 of them) carry their own /ActualText; the drawn
 *  glyph is a blank placeholder, but the attribute is the real content.
 *  Removing a node like this because its glyph stream looks empty would
 *  delete the only thing actually conveying that content to AT -- the
 *  opposite of this sweep's job. /E (abbreviation expansion, PDF32000-1:2008
 *  14.9.5) carries the same kind of AT-facing replacement content and is
 *  checked alongside /Alt and /ActualText for the same reason. */
function conveysContentToAT(node: PDFDict): boolean {
  return (
    node.get(PDFName.of('Alt')) !== undefined ||
    node.get(PDFName.of('ActualText')) !== undefined ||
    node.get(PDFName.of('E')) !== undefined
  );
}

/** Post-order: recurses into children first, then decides this node's own fate.
 *  Returns the identity/identities that should occupy this node's slot in
 *  its PARENT's /K -- the same NodeId it was given when kept unchanged, so
 *  a node (and everything under it) that the sweep doesn't touch stays
 *  byte-for-byte as it was, inline or ref alike. */
function processNode(
  doc: PDFDocument,
  nodeId: NodeId,
  inheritedPage: number | null,
  pageByRef: Map<string, number>,
  contentCache: Map<number, string | null>,
  parentTreeNums: PDFArray | null,
  structParentsByPage: Map<number, number>,
  removals: EmptyLeafRemoval[],
  namedPropsBdcByPage: Map<number, boolean>,
  decodeIncompleteByPage: Map<number, boolean>,
  visited: Set<PDFDict>,
): NodeId[] {
  const node = nodeId instanceof PDFRef ? lookup(doc, nodeId) : nodeId;
  if (!(node instanceof PDFDict)) return [nodeId];

  // A struct tree's /K should never form a cycle (or share one node between
  // two parents -- /P is required to be a single real parent) -- but if a
  // malformed or crafted one ever does, recursing into an already-visited
  // node unconditionally would blow the stack (RangeError), which
  // applyApprovedSuggestions's own try/catch then silently swallows,
  // leaving behind whatever partial /K/`/P`/ParentTree mutations had
  // already happened. Confirmed as a real risk (claude-review, PR #1086).
  // Same "can't classify, don't touch" discipline as every other
  // unresolvable shape in this module: never recurse into a node already
  // being processed higher up, and never guess at its own fate either.
  if (visited.has(node)) return [nodeId];
  visited.add(node);

  // This node's own identity, as returned to whichever caller places it (or
  // whatever survives it) into a /K array. Stays nodeId unless a splice
  // below needs an indirect reference to this node as a surviving child's
  // new /P and nodeId was itself inline (no ref) -- promoted lazily, only
  // then, same "only touch what actually changed" discipline as NodeId's
  // own header comment: a node with no splice under it is never promoted
  // just because it happens to be addressable.
  let selfId: NodeId = nodeId;
  const ensureSelfRef = (): NodeId => {
    if (!(selfId instanceof PDFRef)) selfId = doc.context.register(node);
    return selfId;
  };

  const ownPgRaw = node.get(PDFName.of('Pg'));
  const ownPage = ownPgRaw instanceof PDFRef ? pageByRef.get(ownPgRaw.toString()) ?? null : null;
  const effectivePage = ownPage ?? inheritedPage;

  const kRaw = node.get(PDFName.of('K'));
  const kResolved = lookup(doc, kRaw);
  // Falls back to `[kRaw]`, not `[kResolved]`, when /K isn't an array:
  // kResolved is only needed here to tell whether /K IS an array (which
  // might itself be reached through a ref) -- for a single INDIRECT
  // reference /K (not wrapped in an array), kResolved is already the
  // resolved TARGET dict, and wrapping that instead of the original ref
  // silently drops its ref-ness. classifyEntries's own 'child' case
  // below trusts whatever identity it's handed as already correct ("the
  // ref itself when this child is indirect") -- true for an array's own
  // elements (.asArray() returns them unresolved), but was false here.
  // Downstream, an unwrap can then call ensureSelfRef on a child whose
  // nodeId is now a bare dict instead of its real ref, registering a
  // SECOND, different ref for the same object while the ParentTree's own
  // Nums slot still holds the first -- confirmed real (Codex review, PR
  // #1086): reproduced a surviving element's ref changing after save,
  // while its ParentTree leaf still pointed at the original one.
  const kEntries = kResolved instanceof PDFArray ? kResolved.asArray() : kRaw !== undefined ? [kRaw] : [];
  const classified = classifyEntries(doc, kEntries, effectivePage, pageByRef);

  // Recurse into struct children first (post-order), tracking each entry's replacement.
  const replacementByIndex = new Map<number, NodeId[]>();
  let anyOther = false;
  for (let i = 0; i < classified.length; i++) {
    const entry = classified[i];
    if (entry.kind === 'child') {
      const replacement = processNode(doc, entry.raw, effectivePage, pageByRef, contentCache, parentTreeNums, structParentsByPage, removals, namedPropsBdcByPage, decodeIncompleteByPage, visited);
      replacementByIndex.set(i, replacement);
    } else if (entry.kind === 'other') {
      anyOther = true;
    }
  }

  let childrenChanged = false;
  for (const [idx, replacement] of replacementByIndex) {
    if (replacement.length !== 1 || replacement[0] !== kEntries[idx]) {
      childrenChanged = true;
      break;
    }
  }
  const maybeRebuildK = (): void => {
    if (childrenChanged) rebuildK(doc, node, classified, kEntries, replacementByIndex, ensureSelfRef);
  };

  if (anyOther) {
    // Can't fully classify this node's own /K shape -- never decide its fate,
    // but still apply whatever child substitutions were resolved above.
    maybeRebuildK();
    return [selfId];
  }

  const ownMcidEntries = classified.filter((e) => e.kind === 'mcid') as Extract<ClassifiedEntry, { kind: 'mcid' }>[];

  const survivingChildRefs: NodeId[] = [];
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
  // unrecognized /K shape (OBJR, etc.) never reaches here at all -- the
  // anyOther branch above already returned for it. A container that itself
  // conveys content to AT (/Alt or /ActualText, unusual on a pure container
  // but not impossible) is never pruned either, even with zero surviving
  // children -- the same rule leaves leaves alone below.
  if (ownMcidEntries.length === 0) {
    const hadChildrenBefore = replacementByIndex.size > 0;
    if (hadChildrenBefore && survivingChildRefs.length === 0 && !conveysContentToAT(node)) {
      removals.push({ role: roleOf(node), page: effectivePage, mcids: [], action: 'removed' });
      return [];
    }
    maybeRebuildK();
    return [selfId];
  }

  const hasOwnContent =
    conveysContentToAT(node) ||
    ownMcidEntries.some((e) => {
      if (!contentCache.has(e.page)) contentCache.set(e.page, decodePageContent(doc, e.page));
      const content = contentCache.get(e.page) ?? null;
      // A page whose content stream couldn't be decoded at all is exactly
      // the kind of shape this module can't classify -- treating that as
      // proof of emptiness (a prior version of this check did) is the
      // reverse of the conservative default used everywhere else here
      // (/Stm, named-property BDC, an unrecognized /K shape): "unknown"
      // must keep, never remove. Confirmed real (claude-review, PR #1086).
      if (content === null) return true;
      // decodePageContent's own null return only covers the OUTER exception
      // path -- a /Contents stream segment that fails to decode internally
      // (unsupported filter, corrupted data, a dangling reference inside a
      // /Contents array) is swallowed there and silently narrows `content`
      // toward empty, reading exactly like a genuinely empty page. The
      // `=== null` check above does nothing for that far more common real
      // failure shape; this is the one that actually protects against it
      // (Codex review, PR #1086).
      if (!decodeIncompleteByPage.has(e.page)) decodeIncompleteByPage.set(e.page, pageContentDecodeIncomplete(doc, e.page));
      if (decodeIncompleteByPage.get(e.page)) return true;
      // Strict whitelist, not a blacklist of known-ambiguous shapes: an MCID
      // is only ever confirmed empty when its own BDC...EMC span was
      // actually located in the page's content stream. A regex gap in the
      // reader (a `%` comment between the properties dict and BDC, a
      // property dict the reader otherwise can't parse) makes the span
      // unfindable, not confirmed-empty -- those are two different things
      // this used to conflate: mcidHasDrawableContent/extractMcidText both
      // return their "nothing here" value for either case, so a span the
      // reader simply failed to find read exactly like a genuinely empty
      // one and got removed. Confirmed real and destructive (Codex review,
      // PR #1086, reproduced with a comment between a real BDC properties
      // dict and its BDC keyword). "Confirmed present" per the user's own
      // round-7 directive: find the span itself, not just the MCID number
      // (already known from this node's own /K, structurally, regardless
      // of whether the content stream ever actually opens it).
      const span = findMcidContentSpan(content, e.mcid);
      if (!span) return true;
      if (mcidHasDrawableContent(content, e.mcid)) return true;
      // mcidHasDrawableContent's own text half trims the extracted string
      // before checking length, i.e. whitespace-only text reads as empty --
      // correct for every OTHER caller, but not safe here: the extractor
      // decodes raw bytes with no knowledge of the active font's own
      // /Encoding. A font whose /Differences remaps a normally-whitespace
      // code (e.g. 0x20) to a visible glyph makes `( ) Tj` real, visible
      // text that trims away to nothing under this module's font-blind
      // decoding. Confirmed real and destructive (Codex review, PR #1086,
      // reproduced with a Differences-remapped space). Any non-empty
      // decoded string, regardless of which characters it contains, is
      // content under some possible encoding -- only a literally
      // zero-length operand is content-free no matter how the font remaps
      // codepoints. Scoped here, not inside the shared mcidHasDrawableContent
      // itself, for the same reason the named-property-list check below is:
      // that would change the (already-correct, trim-based) answer for
      // every other caller of that function too.
      if (extractMcidText(content, e.mcid).length > 0) return true;
      // PDF32000-1:2008 14.9.4/14.9.5: /ActualText, /Alt or /E MAY be
      // attached directly to an MCID's own BDC properties dict instead of
      // the structure element -- conveysContentToAT above only checks the
      // latter. Confirmed real and destructive (Codex review, PR #1086): a
      // leaf whose only MCID carries its own inline ActualText this way,
      // with otherwise-blank drawn content, read as empty and got removed
      // along with its ParentTree slot.
      if (mcidHasAccessibilityOverrideProperty(content, e.mcid)) return true;
      // Can't tell a genuinely empty MCID from one whose real content lives
      // behind a named-property-list BDC this reader can't resolve at all
      // (pdf-content-stream-io.ts's own pageHasNamedPropertyListBdc doc
      // comment). Deliberately scoped HERE, per page, not inside the shared
      // mcidHasDrawableContent itself -- that would change the answer for
      // every OTHER caller of that function too (claude-review, PR #1086).
      if (!namedPropsBdcByPage.has(e.page)) namedPropsBdcByPage.set(e.page, pageHasNamedPropertyListBdc(content));
      return namedPropsBdcByPage.get(e.page) ?? false;
    });

  if (hasOwnContent) {
    maybeRebuildK();
    return [selfId];
  }

  const clearOwnSlots = (): void => {
    if (!parentTreeNums) return;
    for (const e of ownMcidEntries) {
      // No /StructParents on this page at all -- can't resolve the real
      // slot, so don't guess at one (same conservative default as every
      // other unclassifiable shape in this module).
      const key = structParentsByPage.get(e.page);
      if (key !== undefined) clearParentTreeSlot(doc, parentTreeNums, key, e.mcid);
    }
  };

  if (survivingChildRefs.length > 0) {
    clearOwnSlots();
    // PDF32000-1:2008 14.7.2 (Table 323, /Pg): optional on a struct element --
    // when absent, a reader resolves a bare-integer /K entry's page by walking
    // UP the struct tree to the nearest ancestor that DOES have one. Unwrapping
    // `node` splices a surviving child straight into the grandparent's /K; if
    // that child has no /Pg of its own and was relying on `node`'s own explicit
    // /Pg (not merely inherited further up, same as `ownPgRaw` below), the
    // nearest ancestor-with-/Pg after the splice is the grandparent instead --
    // a different page, or none. Confirmed as a real risk (claude-review,
    // PR #1086); never exercised by any real title seen so far (every real
    // removal/unwrap seen to date was already page-unambiguous), so fixed
    // defensively. Propagating `node`'s own OWN /Pg (not its inherited
    // `effectivePage`) preserves exactly what the child was already resolving
    // to, no more and no less.
    if (ownPgRaw !== undefined) {
      for (const child of survivingChildRefs) {
        const childDict = child instanceof PDFRef ? lookup(doc, child) : child;
        if (childDict instanceof PDFDict && childDict.get(PDFName.of('Pg')) === undefined) {
          childDict.set(PDFName.of('Pg'), ownPgRaw as never);
        }
      }
    }
    removals.push({ role: roleOf(node), page: effectivePage, mcids: ownMcidEntries.map((e) => e.mcid), action: 'unwrapped' });
    return survivingChildRefs;
  }

  clearOwnSlots();
  removals.push({ role: roleOf(node), page: effectivePage, mcids: ownMcidEntries.map((e) => e.mcid), action: 'removed' });
  return [];
}

/** Sets a struct element's own /P (PDF32000-1:2008 14.7.2, Table 323: required on
 *  every structure element, an indirect reference to its immediate parent) to
 *  `parentId`. Resolves a PDFRef child to its target dict first -- /P lives on
 *  the struct element itself, never on the reference pointing at it. */
function setParent(doc: PDFDocument, child: NodeId, parentId: NodeId): void {
  const target = child instanceof PDFRef ? lookup(doc, child) : child;
  if (target instanceof PDFDict) target.set(PDFName.of('P'), parentId as never);
}

/** Rebuilds a node's /K in place, substituting each classified entry's resolved
 *  replacement at its original position (mcid/other entries pass through
 *  unchanged). Whenever a 'child' slot's replacement isn't simply the same
 *  single entry it already was (an unwrap spliced a grandchild -- or several
 *  -- directly into this /K, in place of the child that used to hold them),
 *  each spliced-in struct element's own /P no longer points at its real
 *  parent (it used to point at the now-gone child, not at `node`) -- fixed
 *  up here to `node`'s own identity via `ensureSelfRef`, promoting `node` to
 *  an indirect reference only in that case, lazily, never for a slot that's
 *  unchanged or simply emptied. */
function rebuildK(
  doc: PDFDocument,
  node: PDFDict,
  classified: ClassifiedEntry[],
  kEntries: unknown[],
  replacementByIndex: Map<number, NodeId[]>,
  ensureSelfRef: () => NodeId,
): void {
  const newEntries: unknown[] = [];
  for (let i = 0; i < classified.length; i++) {
    const entry = classified[i];
    if (entry.kind === 'child') {
      const replacement = replacementByIndex.get(i) ?? [];
      const unchanged = replacement.length === 1 && replacement[0] === kEntries[i];
      if (!unchanged && replacement.length > 0) {
        const parentId = ensureSelfRef();
        for (const child of replacement) setParent(doc, child, parentId);
      }
      newEntries.push(...replacement);
    } else {
      newEntries.push(entry.raw);
    }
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
  if (!structRoot) return { removals, rootEmptied: false };

  const pageByRef = new Map<string, number>();
  const structParentsByPage = new Map<number, number>();
  doc.getPages().forEach((p, i) => {
    pageByRef.set(p.ref.toString(), i + 1);
    const sp = p.node.get(PDFName.of('StructParents'));
    if (sp instanceof PDFNumber) structParentsByPage.set(i + 1, sp.asNumber());
  });

  const contentCache = new Map<number, string | null>();
  const namedPropsBdcByPage = new Map<number, boolean>();
  const decodeIncompleteByPage = new Map<number, boolean>();
  const visited = new Set<PDFDict>();
  const parentTreeNums = getParentTreeNums(doc);
  // getParentTreeNums returns null for anything other than the flat
  // Nums-on-the-root shape this module knows how to clear a slot in --
  // including a real, spec-legal ParentTree split into /Kids (PDF32000-1:2008
  // 7.9.7), used by pdf-structure-writer.service.ts's own
  // findParentTreeLeafNums for exactly this shape, just not ported here.
  // Every removal/unwrap below needs clearOwnSlots to actually clear the
  // struct element's own reverse-mapping entry -- proceeding anyway when it
  // silently can't leaves the ParentTree pointing at a struct element that
  // no longer exists in /K, a real forward/reverse structural inconsistency,
  // not merely a missed cleanup. Declining the whole sweep (not just the
  // slot-clearing) is the same conservative default this module already
  // uses for every other unresolvable shape. Confirmed real (Codex review,
  // PR #1086); never exercised by any real title seen so far (every one
  // validated against to date already has a flat Nums ParentTree).
  if (!parentTreeNums) return { removals, rootEmptied: false };

  // A top-level struct element's own /P (PDF32000-1:2008 14.7.2) points at
  // the struct tree root itself, not at another struct element -- same
  // lazy-promotion discipline as a struct element's own ensureSelfRef: the
  // catalog's StructTreeRoot entry is, in practice, always already an
  // indirect reference (every real PDF writer registers it, including this
  // codebase's own struct-tree-builder.ts), so this never actually promotes
  // anything in production; it only guards the theoretical gap.
  const structRootRaw = doc.catalog?.get(PDFName.of('StructTreeRoot'));
  let structRootId: NodeId = structRootRaw instanceof PDFRef ? structRootRaw : structRoot;
  const ensureStructRootRef = (): NodeId => {
    if (!(structRootId instanceof PDFRef)) structRootId = doc.context.register(structRoot);
    return structRootId;
  };

  const rootKRaw = structRoot.get(PDFName.of('K'));
  const rootKResolved = lookup(doc, rootKRaw);
  // Falls back to `[rootKRaw]`, not `[rootKResolved]`, for the same reason
  // kEntries does inside processNode above: a single INDIRECT top-level
  // child (not wrapped in an array) must stay a ref here, not get
  // silently replaced by its resolved dict (Codex review, PR #1086).
  const rootEntries = rootKResolved instanceof PDFArray ? rootKResolved.asArray() : rootKRaw !== undefined ? [rootKRaw] : [];

  const newRootEntries: unknown[] = [];
  for (const entry of rootEntries) {
    if (entry instanceof PDFRef || (entry instanceof PDFDict && entry.get(PDFName.of('S')) !== undefined)) {
      // The second case: a real struct element stored INLINE directly
      // under StructTreeRoot's own /K, not via an indirect reference --
      // confirmed real (T1, 2026-12-19): its single top-level child (role
      // Document) is an inline dict, not a ref. processNode (see NodeId
      // above) handles either identity the same way, recursing into it and
      // returning it UNCHANGED when nothing under it changes -- no need to
      // promote it to an indirect object just to reach it.
      const replacement = processNode(doc, entry, null, pageByRef, contentCache, parentTreeNums, structParentsByPage, removals, namedPropsBdcByPage, decodeIncompleteByPage, visited);
      // Same /P fix-up as rebuildK's own 'child' case: an unwrap directly
      // under the struct root splices a grandchild (or several) in here,
      // in place of the top-level child that used to hold them -- their
      // own /P still points at that now-gone child, not at the struct root.
      const unchanged = replacement.length === 1 && replacement[0] === entry;
      if (!unchanged && replacement.length > 0) {
        const parentId = ensureStructRootRef();
        for (const child of replacement) setParent(doc, child, parentId);
      }
      newRootEntries.push(...replacement);
    } else {
      newRootEntries.push(entry);
    }
  }
  if (newRootEntries.length !== rootEntries.length || newRootEntries.some((e, i) => e !== rootEntries[i])) {
    structRoot.set(PDFName.of('K'), doc.context.obj(newRootEntries as never[]));
  }

  // claude-review, PR #1086: a valid-but-useless tag tree (StructTreeRoot's own
  // /K pruned down to nothing) is surfaced, never silently returned as if
  // nothing were wrong -- the caller decides whether/how loudly to log it.
  const rootEmptied = rootEntries.length > 0 && newRootEntries.length === 0;

  return { removals, rootEmptied };
}
