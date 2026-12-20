/**
 * Tests for sweepEmptyStructuralLeaves -- see empty-leaf-sweep.ts's own
 * header comment for the real incident this backstop was built for
 * (458 present-but-empty P/LBody/H4/H5/H6/Caption/Note leaves surviving
 * into a job's output, 2026-12-17 investigation).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFNumber, PDFDict, PDFArray } from 'pdf-lib';
import { sweepEmptyStructuralLeaves } from '../../../../src/services/pdf/empty-leaf-sweep';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

async function buildDoc(): Promise<{ doc: PDFDocument; page1Ref: PDFRef }> {
  const doc = await PDFDocument.create();
  const page1 = doc.addPage([400, 600]);
  // Matches struct-tree-builder.ts's own convention (page's /StructParents ==
  // its zero-based index) so every existing test's ParentTree Nums key (0)
  // lines up with the page's real /StructParents -- exercised directly,
  // not assumed, by the dedicated /StructParents-divergence test below.
  page1.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  return { doc, page1Ref: page1.ref };
}

/** Registers a flat-Nums ParentTree over the given per-page MCID-count slots, StructTreeRoot
 *  with /K = the given top-level child refs, matching struct-tree-builder.ts's own shape. */
function registerStructTree(doc: PDFDocument, topKRefs: PDFRef[], parentTreeSlotsByPageIdx0: Map<number, PDFRef[]>): PDFDict {
  const nums: unknown[] = [];
  for (const [pageIdx, slots] of [...parentTreeSlotsByPageIdx0.entries()].sort((a, b) => a[0] - b[0])) {
    nums.push(PDFNumber.of(pageIdx), doc.context.obj(slots.map((r) => (r ?? doc.context.obj({})) as never)));
  }
  const parentTreeRef = doc.context.register(doc.context.obj({ Nums: doc.context.obj(nums as never[]) }));
  const rootDict = doc.context.obj({
    Type: PDFName.of('StructTreeRoot'),
    K: doc.context.obj(topKRefs as never[]),
    ParentTree: parentTreeRef,
  });
  const rootRef = doc.context.register(rootDict);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  return rootDict;
}

function getK(doc: PDFDocument, ref: PDFRef): unknown {
  const node = doc.context.lookup(ref);
  if (!(node instanceof PDFDict)) throw new Error('not a dict');
  const k = node.get(PDFName.of('K'));
  const resolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  return resolved instanceof PDFArray ? resolved.asArray() : resolved;
}

/** For container /K checks specifically: the raw child reference(s), without
 *  following a ref to its target -- a single surviving child is legitimately
 *  stored bare (not wrapped in a 1-element array), same convention the rest
 *  of this codebase's own struct-tree writers use. */
function childRefs(doc: PDFDocument, ref: PDFRef): unknown[] {
  const node = doc.context.lookup(ref);
  if (!(node instanceof PDFDict)) throw new Error('not a dict');
  const k = node.get(PDFName.of('K'));
  if (k instanceof PDFArray) return k.asArray();
  return k === undefined ? [] : [k];
}

function parentTreeSlot(doc: PDFDocument, root: PDFDict, pageIdx0: number, mcid: number): unknown {
  const pt = doc.context.lookup(root.get(PDFName.of('ParentTree')));
  if (!(pt instanceof PDFDict)) throw new Error('no parent tree');
  const nums = doc.context.lookup(pt.get(PDFName.of('Nums'))) as PDFArray;
  const entries = nums.asArray();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const key = entries[i];
    if (key instanceof PDFNumber && key.asNumber() === pageIdx0) {
      const arr = doc.context.lookup(entries[i + 1]) as PDFArray;
      return arr.get(mcid);
    }
  }
  throw new Error('page not found in ParentTree');
}

describe('sweepEmptyStructuralLeaves', () => {
  it('keeps a leaf whose MCID still resolves to real text', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC (Hello)Tj EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('removes a leaf whose BDC/EMC span is present but empty (no drawable content)', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const root = registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'P', page: 1, mcids: [0], action: 'removed' }]);
    // The removed leaf's own slot in the struct root's /K is gone entirely.
    const rootK = doc.context.lookup(root.get(PDFName.of('K'))) as PDFArray;
    expect(rootK.asArray()).toHaveLength(0);
    // Its ParentTree slot is cleared to the empty-dict placeholder, not left pointing at a gone element.
    const slot = parentTreeSlot(doc, root, 0, 0);
    expect(doc.context.lookup(slot as PDFRef)).toBeInstanceOf(PDFDict);
    expect((doc.context.lookup(slot as PDFRef) as PDFDict).keys()).toHaveLength(0);
  });

  /**
   * Real near-miss caught by this sweep's own validation (T1-cert-4-final-b.pdf,
   * 2026-12-19): all 62 of a real title's single-space-glyph Span leaves
   * carry their own /ActualText -- the drawn glyph is a blank placeholder,
   * but the attribute is what actually conveys the content to assistive
   * technology. PDF32000-1:2008 7.9.1/Table 323: /Alt and /ActualText can
   * both appear directly on a structure element, independent of whatever
   * the content stream draws.
   */
  it('never removes a leaf whose content stream is empty if the struct element itself carries /ActualText', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Span'), Pg: page1Ref, K: PDFNumber.of(0), ActualText: 'Real AT text' }),
    );
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  /**
   * Codex finding on PR #1086: PDF32000-1:2008 14.9.4 (Table 349) lets
   * /ActualText live directly on an MCID's own BDC properties dict
   * instead of (or as well as) the structure element's own attributes --
   * conveysContentToAT above only ever checks the latter.
   */
  it('never removes a leaf whose only MCID carries its own inline ActualText in the BDC properties dict', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0 /ActualText (Replacement)>> BDC\n( ) Tj\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose text-show operand decodes to whitespace, since a remapped font encoding could render it visibly', async () => {
    // Round-7 strict mode (Codex review, PR #1086): a font whose /Differences
    // remaps a normally-whitespace code to a visible glyph makes `( ) Tj`
    // real, visible text that this module's font-blind decoding cannot
    // distinguish from a genuinely blank placeholder. Any non-empty decoded
    // string is kept, regardless of which characters it contains.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\n( ) Tj\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose only text is an odd-length hex string, which decodes to a real byte per spec rather than nothing', async () => {
    // Round-7 strict mode (Codex review, PR #1086): PDF32000-1:2008 7.3.4.3
    // defines a missing final hex digit as an implicit trailing 0 -- "<4>"
    // is the single byte 0x40, not an empty/malformed operand. The shared
    // decoder used to drop the unpaired trailing digit, reading as empty.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\n<4> Tj\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose only text operand is separated from Tj by a NUL byte rather than ordinary whitespace', async () => {
    // Round-8 fix (Codex review, PR #1086): PDF32000-1:2008 Table 1 defines
    // NUL (0x00) as legal whitespace, but JavaScript's \s doesn't include
    // it, so a NUL-separated operand/operator pair failed TEXT_SHOW_RE
    // entirely -- a confirmed span with empty extracted text.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\n(Real text)\x00Tj\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose real text follows a font resource literally named /EMC', async () => {
    // Round-9 fix (Codex review, PR #1086): "/EMC" (e.g. a font resource
    // "/EMC 12 Tf") is a word-boundary match for the bare BDC/BMC/EMC
    // closer-scan regardless of what precedes it -- "/" qualifies as a
    // non-word character just as well as whitespace does. The span closed
    // before the real text the font-selection operand was invoked to draw.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\nBT /EMC 12 Tf (Real text) Tj ET\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose only text is a TJ array with a "]" inside a comment in its own body', async () => {
    // Round-10 fix (Codex review, PR #1086): a `%` comment inside a TJ
    // array's own body is consumed one byte at a time by the array's
    // generic fallback, which excludes `]` to protect the array's real
    // closing bracket -- so the fallback can never get past a `]` embedded
    // in the comment's own text, and the whole match fails at the array's
    // real close.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\n[(Real text) % ] producer comment\n] TJ\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose MCID span cannot be located, such as a comment separating the properties dict from BDC', async () => {
    // Round-7 strict mode (Codex review, PR #1086): a `%` comment between a
    // BDC properties dict's `>>` and the BDC keyword makes the reader's span
    // finder miss the MCID entirely, which used to read identically to a
    // confirmed-empty MCID. "Confirmed present" is now required before
    // "drawing nothing" is ever even asked -- an MCID the reader can't
    // locate at all is unresolved, not confirmed empty.
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> % producer comment\nBDC\n(Real text) Tj\nEMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose content stream is empty if the struct element itself carries /Alt', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Figure <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Figure'), Pg: page1Ref, K: PDFNumber.of(0), Alt: 'A description' }),
    );
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never removes a leaf whose content stream is empty if the struct element itself carries /E (abbreviation expansion)', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Span'), Pg: page1Ref, K: PDFNumber.of(0), E: 'et cetera' }),
    );
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('never prunes a container whose own content is empty and whose only child was removed, if the container itself carries /ActualText', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const wrapperRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Span'), K: doc.context.obj([leafRef]), ActualText: 'Container-level AT text' }),
    );
    registerStructTree(doc, [wrapperRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    // The leaf is removed (empty, no AT attributes of its own); the wrapper
    // survives despite losing its only child, because its own /ActualText
    // still conveys content.
    expect(result.removals).toEqual([{ role: 'P', page: 1, mcids: [0], action: 'removed' }]);
    expect(getK(doc, wrapperRef)).toEqual([]);
  });

  it('leaves a true leaf with multiple MCIDs alone when at least one still has content', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real text)Tj EMC\n');
    const leafRef = doc.context.register(doc.context.obj({
      S: PDFName.of('P'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), PDFNumber.of(1)]),
    }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef, leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
  });

  it('never touches a plain container with no own MCID, even though its own /K holds only struct children', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/LBody <</MCID 0>> BDC (Item one)Tj EMC\n');
    const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const liRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: doc.context.obj([lbodyRef]) }));
    const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([liRef]) }));
    registerStructTree(doc, [listRef], new Map([[0, [lbodyRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, listRef)).toEqual([liRef]);
    expect(getK(doc, liRef)).toEqual([lbodyRef]);
  });

  it('unwraps a wrapper whose own content is empty but which has a struct child with real content', async () => {
    const { doc, page1Ref } = await buildDoc();
    // The wrapper's OWN mcid (0) is empty; its child leaf's mcid (1) has real content.
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real)Tj EMC\n');
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), childRef]),
    }));
    const root = registerStructTree(doc, [wrapperRef], new Map([[0, [wrapperRef, childRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    // The wrapper's slot in the struct root's /K is now the child directly, not the wrapper.
    const rootK = doc.context.lookup(root.get(PDFName.of('K'))) as PDFArray;
    expect(rootK.asArray()).toEqual([childRef]);
    // The wrapper's own (empty) mcid slot is cleared.
    const slot0 = parentTreeSlot(doc, root, 0, 0);
    expect((doc.context.lookup(slot0 as PDFRef) as PDFDict).keys()).toHaveLength(0);
    // The child's slot is untouched -- it still points at the same child element.
    const slot1 = parentTreeSlot(doc, root, 0, 1);
    expect(slot1).toEqual(childRef);
    // PDF32000-1:2008 14.7.2: /P is required on every structure element, an
    // indirect reference to its immediate parent. The child used to point at
    // the now-removed wrapper; spliced directly under the struct root, its
    // own /P must now point at the struct root itself, not dangle.
    const childDict = doc.context.lookup(childRef) as PDFDict;
    const structRootRef = doc.catalog.get(PDFName.of('StructTreeRoot'));
    expect(childDict.get(PDFName.of('P'))).toEqual(structRootRef);
  });

  /**
   * Real, destructive bug found live via this sweep's own validation
   * (T1-cert-4-final-b.pdf, 2026-12-19): a real struct element stored
   * INLINE directly in its parent's /K (not via an indirect reference) is
   * a confirmed, pervasive real-world shape -- 180 occurrences in one real
   * document, from the top-level Document child down through ordinary
   * Span leaves six levels deep -- not a one-off curiosity. Before this
   * fix, StructTreeRoot's own loop only recursed into a /K entry that was
   * already a PDFRef; an inline entry was passed through untouched,
   * silently skipping the WHOLE SUBTREE under it with zero errors or
   * removals to show for it -- indistinguishable from "this document has
   * no empty leaves" without independently re-deriving the expected count
   * another way. The same gap existed one level deeper too: classifyEntries
   * treated a non-ref struct-dict child as kind 'other', making the whole
   * PARENT "unclassifiable" (never touched) rather than recursing into it.
   */
  it('reaches and removes an empty leaf even when the struct element wrapping it is stored INLINE directly under the struct root (no indirect reference)', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    // Deliberately NOT registered -- an inline dict, not a ref, standing in
    // for the struct root's own single top-level child.
    const inlineDocumentDict = doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([leafRef]) });
    const root = registerStructTree(doc, [], new Map([[0, [leafRef]]]));
    root.set(PDFName.of('K'), inlineDocumentDict);

    const result = sweepEmptyStructuralLeaves(doc);

    // The leaf is reached (proving the inline Document was recursed into at
    // all) and removed for being empty; Document is then itself pruned, same
    // as any other container left with no surviving children.
    expect(result.removals).toEqual([
      { role: 'P', page: 1, mcids: [0], action: 'removed' },
      { role: 'Document', page: null, mcids: [], action: 'removed' },
    ]);
    const rootK = doc.context.lookup(root.get(PDFName.of('K'))) as PDFArray;
    expect(rootK.asArray()).toHaveLength(0); // nothing left under the struct root at all
  });

  it('reaches and removes an empty leaf even when the struct element wrapping it is stored INLINE one level below the struct root (not just at the root itself)', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real text)Tj EMC\n');
    const emptyLeafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const siblingLeafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    // The /Article is a real ref (so the root's own loop is unaffected by
    // this test), but ITS own child /Story is inline -- not a ref -- one
    // level further down, exercising classifyEntries's own promotion path.
    // siblingLeafRef sits directly under Article (not Story), so Article
    // keeps a surviving child once Story is pruned, letting this test
    // inspect Article's own rebuilt /K instead of a full cascade to the root.
    const inlineStoryDict = doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([emptyLeafRef]) });
    const articleRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Article'), K: doc.context.obj([inlineStoryDict, siblingLeafRef]) }),
    );
    registerStructTree(doc, [articleRef], new Map([[0, [emptyLeafRef, siblingLeafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    // The empty leaf is reached (proving the inline Story was recursed
    // into) and removed; Story is then pruned for having no surviving
    // children left. Article itself survives -- siblingLeafRef keeps it alive.
    expect(result.removals).toEqual([
      { role: 'P', page: 1, mcids: [0], action: 'removed' },
      { role: 'Story', page: null, mcids: [], action: 'removed' },
    ]);
    // Article's own /K now holds just the surviving sibling -- Story's
    // slot (which held a stale inline dict) is gone entirely, not replaced
    // by a dangling promoted ref.
    expect(childRefs(doc, articleRef)).toEqual([siblingLeafRef]);
  });

  /**
   * Requirement added after the inline-promotion fix above went live
   * (2026-12-19): an inline struct dict must be promoted to an indirect
   * object ONLY when the sweep actually changes that subtree -- never
   * just to recurse into it. Promoting on mere reachability would touch
   * (and change the saved bytes of) every inline subtree in a document,
   * even ones with zero removals, which independent verification against
   * the original document must never see.
   */
  it('leaves an inline struct dict completely untouched -- same object identity, no promotion -- when nothing inside it changes', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC (Real content, nothing to remove)Tj EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const inlineDocumentDict = doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([leafRef]) });
    const root = registerStructTree(doc, [], new Map([[0, [leafRef]]]));
    root.set(PDFName.of('K'), inlineDocumentDict);
    const objectCountBefore = doc.context.largestObjectNumber;

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    // Not just equal in content -- the SAME JS object reference, proving no
    // registration/replacement ever touched it.
    expect(doc.context.lookup(root.get(PDFName.of('K')))).toBe(inlineDocumentDict);
    expect(doc.context.largestObjectNumber).toBe(objectCountBefore);
  });

  it('promotes only the subtree with an actual removal in it -- an unaffected inline sibling subtree stays untouched', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(
      doc,
      1,
      '/P <</MCID 0>> BDC EMC\n' + // empty leaf, under the first inline Section
        '/P <</MCID 1>> BDC (Untouched sibling content)Tj EMC\n', // real content, under the second inline Section
    );
    const emptyLeafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const realLeafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    const inlineSectionWithRemoval = doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([emptyLeafRef]) });
    const inlineSectionUntouched = doc.context.obj({ S: PDFName.of('Sect'), K: realLeafRef });
    const root = registerStructTree(doc, [], new Map([[0, [emptyLeafRef, realLeafRef]]]));
    root.set(PDFName.of('K'), doc.context.obj([inlineSectionWithRemoval, inlineSectionUntouched]));

    const result = sweepEmptyStructuralLeaves(doc);

    // The empty leaf is removed; its Section is pruned (no surviving children, no AT attrs).
    expect(result.removals).toEqual([
      { role: 'P', page: 1, mcids: [0], action: 'removed' },
      { role: 'Sect', page: null, mcids: [], action: 'removed' },
    ]);
    // The untouched sibling Section is still the SAME inline dict object,
    // never promoted or rebuilt, and its own /K is still the bare leaf ref
    // it always was -- nothing about this subtree changed.
    const rootK = doc.context.lookup(root.get(PDFName.of('K'))) as PDFArray;
    expect(rootK.asArray()).toEqual([inlineSectionUntouched]);
    expect(inlineSectionUntouched.get(PDFName.of('K'))).toBe(realLeafRef);
  });

  it('prunes an empty leaf\'s container recursively, up to the struct root: list -> list item -> empty leaf, all three go', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/LBody <</MCID 0>> BDC EMC\n');
    const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const liRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: doc.context.obj([lbodyRef]) }));
    const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([liRef]) }));
    const root = registerStructTree(doc, [listRef], new Map([[0, [lbodyRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    // The leaf is removed for being empty; LI and L are each pruned in turn
    // for having had a real child before the sweep and none surviving after it.
    expect(result.removals).toEqual([
      { role: 'LBody', page: 1, mcids: [0], action: 'removed' },
      { role: 'LI', page: null, mcids: [], action: 'removed' },
      { role: 'L', page: null, mcids: [], action: 'removed' },
    ]);
    const rootK = doc.context.lookup(root.get(PDFName.of('K'))) as PDFArray;
    expect(rootK.asArray()).toHaveLength(0); // nothing left under the struct root at all
  });

  it('keeps a list when only one of its two list items is emptied by the sweep -- its content-bearing sibling survives', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/LBody <</MCID 0>> BDC EMC\n/LBody <</MCID 1>> BDC (Real item)Tj EMC\n');
    const emptyLbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const realLbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), Pg: page1Ref, K: PDFNumber.of(1) }));
    const emptyLiRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: doc.context.obj([emptyLbodyRef]) }));
    const realLiRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: doc.context.obj([realLbodyRef]) }));
    const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([emptyLiRef, realLiRef]) }));
    registerStructTree(doc, [listRef], new Map([[0, [emptyLbodyRef, realLbodyRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    // The empty LBody and its now-childless LI are both pruned; the list
    // itself survives (it still has realLi), left holding just that one child.
    expect(result.removals).toEqual([
      { role: 'LBody', page: 1, mcids: [0], action: 'removed' },
      { role: 'LI', page: null, mcids: [], action: 'removed' },
    ]);
    expect(childRefs(doc, listRef)).toEqual([realLiRef]);
    expect(getK(doc, realLiRef)).toEqual([realLbodyRef]);
  });

  it('never prunes a container that was already empty before the sweep ran', async () => {
    const { doc } = await buildDoc();
    writePageContent(doc, 1, '');
    // L has no children at all, even before the sweep -- not this sweep's doing.
    const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([]) }));
    registerStructTree(doc, [listRef], new Map());

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, listRef)).toEqual([]);
  });

  /**
   * claude-review finding on PR #1086: an unwrap splices surviving
   * children directly into the GRANDparent's /K, but their own /P still
   * pointed at the now-removed wrapper -- a dangling parent pointer.
   * Exercises the deeper case specifically (inside rebuildK, one level
   * below the struct root, not the struct-root loop's own /P fix-up).
   */
  it('updates a spliced child\'s own /P to its real new parent after an unwrap one level below the struct root', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real)Tj EMC\n');
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), childRef]),
    }));
    const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([wrapperRef]) }));
    registerStructTree(doc, [sectRef], new Map([[0, [wrapperRef, childRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    // The wrapper's slot in Sect's own /K is now the child directly.
    expect(childRefs(doc, sectRef)).toEqual([childRef]);
    // The child's /P used to point at the removed wrapper; it must now
    // point at Sect, its real new immediate parent.
    const childDict = doc.context.lookup(childRef) as PDFDict;
    expect(childDict.get(PDFName.of('P'))).toEqual(sectRef);
  });

  /**
   * Same promotion-avoidance discipline as the inline-struct-dict tests
   * above, applied to this /P fix-up specifically: when the grandparent
   * receiving a spliced child has no ref of its own (stored inline), the
   * fix-up promotes it ONLY because the splice genuinely needs a ref to
   * use as the child's new /P -- never for a subtree the sweep doesn't
   * touch at all.
   */
  it('promotes an inline grandparent to give a spliced child\'s /P a real reference to point at, only because an unwrap actually happened under it', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real)Tj EMC\n');
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), childRef]),
    }));
    // Inline under the struct root -- no ref of its own until the /P fix-up needs one.
    const inlineSectDict = doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([wrapperRef]) });
    const root = registerStructTree(doc, [], new Map([[0, [wrapperRef, childRef]]]));
    root.set(PDFName.of('K'), inlineSectDict);

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    expect(inlineSectDict.get(PDFName.of('K'))).toBe(childRef);
    const childDict = doc.context.lookup(childRef) as PDFDict;
    const sectP = childDict.get(PDFName.of('P'));
    expect(sectP).toBeInstanceOf(PDFRef);
    expect(doc.context.lookup(sectP as PDFRef)).toBe(inlineSectDict);
    // Sect's own slot under the struct root is now that same freshly-minted
    // ref too -- the struct root's /K is rebuilt to match, since Sect's
    // bare-dict identity is no longer what's actually there.
    const rootK = doc.context.lookup(root.get(PDFName.of('K')));
    expect(rootK).toBeInstanceOf(PDFArray);
    expect((rootK as PDFArray).asArray()).toEqual([sectP]);
  });

  /**
   * claude-review finding on PR #1086: a struct element with no own /Pg
   * relies on walking up the tree to the nearest ancestor that has one
   * (PDF32000-1:2008 14.7.2, Table 323). Splicing it into a grandparent on
   * an unwrap changes which ancestor that is -- if the grandparent sits on a
   * different page than the node being unwrapped did, a child that was
   * correctly resolving to the unwrapped node's page would silently start
   * resolving to the grandparent's page instead, unless the unwrapped
   * node's own /Pg is propagated onto it first.
   */
  it('propagates the unwrapped node\'s own /Pg onto a spliced child with none, instead of letting it inherit the grandparent\'s page', async () => {
    const { doc, page1Ref } = await buildDoc();
    const page2 = doc.addPage([400, 600]);
    page2.node.set(PDFName.of('StructParents'), PDFNumber.of(1));
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real)Tj EMC\n');
    // No own /Pg -- relies on inheriting one from an ancestor.
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), K: PDFNumber.of(1) }));
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), childRef]),
    }));
    // Grandparent sits on a DIFFERENT page than the wrapper -- the bug this
    // guards against would have the child end up resolving to this page.
    const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), Pg: page2.ref, K: doc.context.obj([wrapperRef]) }));
    registerStructTree(doc, [sectRef], new Map([[0, [wrapperRef, childRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    expect(childRefs(doc, sectRef)).toEqual([childRef]);
    const childDict = doc.context.lookup(childRef) as PDFDict;
    expect(childDict.get(PDFName.of('Pg'))).toEqual(page1Ref);
  });

  it('leaves a spliced child\'s own /Pg untouched when it already has one', async () => {
    const { doc, page1Ref } = await buildDoc();
    const page2 = doc.addPage([400, 600]);
    page2.node.set(PDFName.of('StructParents'), PDFNumber.of(1));
    // Wrapper's own (empty) span on page 1; the child's own real content is
    // on page 2, matching the child's own explicit /Pg below.
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n');
    writePageContent(doc, 2, '/P <</MCID 1>> BDC (Real)Tj EMC\n');
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page2.ref, K: PDFNumber.of(1) }));
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), childRef]),
    }));
    const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([wrapperRef]) }));
    registerStructTree(doc, [sectRef], new Map([[0, [wrapperRef]], [1, [childRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    const childDict = doc.context.lookup(childRef) as PDFDict;
    expect(childDict.get(PDFName.of('Pg'))).toEqual(page2.ref);
  });

  /**
   * Codex finding on PR #1086: an MCR dict's own /Stm (PDF32000-1:2008
   * 14.7.4.3, Table 324) means this MCID's content lives in THAT stream (a
   * Form XObject's, typically), not the page's /Contents -- this module
   * only ever decodes a page's own content stream, so it can never tell
   * whether an /Stm-bearing MCR has real content. Without this check, a
   * leaf whose only content lives in a Form XObject stream reads as empty
   * (the page stream genuinely has nothing at that MCID) and gets wrongly
   * removed.
   */
  it('never treats an MCR with its own /Stm (content in a Form XObject stream, not the page) as empty content', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, ''); // the PAGE's own content stream has nothing at all
    const formStreamRef = doc.context.register(doc.context.obj({ Type: PDFName.of('XObject'), Subtype: PDFName.of('Form') }));
    const mcrRef = doc.context.register(doc.context.obj({ Type: PDFName.of('MCR'), Pg: page1Ref, Stm: formStreamRef, MCID: PDFNumber.of(0) }));
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: mcrRef }));
    registerStructTree(doc, [leafRef], new Map());

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(doc.context.lookup(mcrRef));
  });

  /**
   * Codex finding on PR #1086: a page's ParentTree key is its OWN
   * /StructParents integer (PDF32000-1:2008 14.7.4.4), which need not equal
   * its zero-based position -- struct-tree-builder.ts happens to keep them
   * equal when it originally tags a document, but nothing guarantees they
   * stay that way afterward (a page reorder/split/merge upstream of this
   * sweep). Assuming they're equal doesn't just miss the real slot: it can
   * clear a DIFFERENT page's valid one -- whichever page happens to own
   * that index as ITS OWN /StructParents key. This page is at index 0 but
   * carries /StructParents 7; the ParentTree's own Nums key is 7 to match.
   */
  it('clears a ParentTree slot by the page\'s real /StructParents key, not its zero-based page index', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([400, 600]);
    page1.node.set(PDFName.of('StructParents'), PDFNumber.of(7));
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1.ref, K: PDFNumber.of(0) }));
    const root = registerStructTree(doc, [leafRef], new Map([[7, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'P', page: 1, mcids: [0], action: 'removed' }]);
    const slot = parentTreeSlot(doc, root, 7, 0);
    expect((doc.context.lookup(slot as PDFRef) as PDFDict).keys()).toHaveLength(0);
  });

  it('never treats a Link element\'s OBJR annotation reference as empty content', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, ''); // no marked content on the page at all
    const annotRef = doc.context.register(doc.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link') }));
    const objrRef = doc.context.register(doc.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef, Pg: page1Ref }));
    const linkRef = doc.context.register(doc.context.obj({ S: PDFName.of('Link'), Pg: page1Ref, K: objrRef }));
    registerStructTree(doc, [linkRef], new Map());

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, linkRef)).toEqual(doc.context.lookup(objrRef));
  });

  it('leaves an unrecognized /K shape (unclassifiable entry) completely untouched', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '');
    // A dict with neither /S nor /MCID -- not classifiable as struct child, MCR, or OBJR.
    const mysteryRef = doc.context.register(doc.context.obj({ Weird: PDFNumber.of(1) }));
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: mysteryRef }));
    registerStructTree(doc, [leafRef], new Map());

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(doc.context.lookup(mysteryRef));
  });

  /**
   * claude-review finding on PR #1086: a struct tree's /K should never form
   * a cycle (or share one node between two parents -- /P is required to be
   * a single real parent), but a malformed or crafted one could. Recursing
   * into an already-visited node unconditionally would blow the stack
   * (RangeError), which applyApprovedSuggestions's own try/catch then
   * silently swallows, leaving behind whatever partial mutations had
   * already happened. This node's own /K points back at itself.
   */
  it('does not recurse forever on a cyclic struct tree', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC (Real)Tj EMC\n');
    const cyclicRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const cyclicDict = doc.context.lookup(cyclicRef) as PDFDict;
    cyclicDict.set(PDFName.of('K'), doc.context.obj([PDFNumber.of(0), cyclicRef]));
    registerStructTree(doc, [cyclicRef], new Map([[0, [cyclicRef]]]));

    expect(() => sweepEmptyStructuralLeaves(doc)).not.toThrow();
  });

  /**
   * claude-review finding on PR #1086: the sweep pruning every one of
   * StructTreeRoot's top-level children leaves /K empty -- a valid but
   * useless tag tree. Surfaced as a flag instead of staying silent.
   */
  it('surfaces rootEmptied when the sweep prunes every top-level struct element', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'P', page: 1, mcids: [0], action: 'removed' }]);
    expect(result.rootEmptied).toBe(true);
  });

  /**
   * Codex finding on PR #1086: getParentTreeNums returns null for a
   * ParentTree split into /Kids (PDF32000-1:2008 7.9.7) -- a real,
   * spec-legal shape, just not one this module's own clearOwnSlots knows
   * how to clear a slot in. A prior version of this sweep proceeded with
   * removals anyway, silently skipping the reverse-mapping clear -- a
   * struct element gone from /K while its ParentTree leaf still points at
   * it, a real forward/reverse structural inconsistency. The whole sweep
   * must decline instead, the same way it declines for every other
   * unresolvable shape.
   */
  it('declines every removal when the ParentTree is split into /Kids instead of a flat Nums', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    const kidRef = doc.context.register(doc.context.obj({ Nums: doc.context.obj([PDFNumber.of(0), doc.context.obj([doc.context.obj({})])]) }));
    const parentTreeRef = doc.context.register(doc.context.obj({ Kids: doc.context.obj([kidRef]) }));
    const rootRef = doc.context.register(doc.context.obj({
      Type: PDFName.of('StructTreeRoot'),
      K: doc.context.obj([leafRef]),
      ParentTree: parentTreeRef,
    }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
    expect(getK(doc, rootRef)).toEqual([leafRef]);
  });

  /**
   * Codex finding on PR #1086: when a node's own /K is a SINGLE indirect
   * reference rather than an array, kEntries used to resolve it first and
   * wrap the resolved DICT, not the original ref -- silently dropping its
   * ref-ness. classifyEntries's own 'child' case trusts whatever identity
   * it's handed as already correct, true for an array's own elements but
   * not here. A descendant being unwrapped later then triggers this
   * node's own ensureSelfRef, which (seeing a bare dict, not a ref)
   * registers a SECOND, different ref for the same object -- while
   * whatever ELSE still points at the ORIGINAL ref (here, the grandparent's
   * own /K entry) keeps pointing at it, now orphaned from the live tree.
   */
  it('preserves a child\'s own ref identity when its parent\'s /K is a single indirect reference, not an array', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/Span <</MCID 0>> BDC EMC\n/P <</MCID 1>> BDC (Real)Tj EMC\n');
    const itemRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(1) }));
    // wrapperRef carries BOTH its own (empty) MCID 0 AND a real struct
    // child (itemRef) -- the shape that gets unwrapped, splicing itemRef
    // into list's own /K and triggering list's own rebuildK/ensureSelfRef.
    const wrapperRef = doc.context.register(doc.context.obj({
      S: PDFName.of('Span'),
      Pg: page1Ref,
      K: doc.context.obj([PDFNumber.of(0), itemRef]),
    }));
    const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([wrapperRef]) }));
    // sectRef's own /K is a BARE ref to listRef, not wrapped in an array --
    // the exact shape this fix is for.
    const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: listRef }));
    registerStructTree(doc, [sectRef], new Map([[0, [wrapperRef]], [1, [itemRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toEqual([{ role: 'Span', page: 1, mcids: [0], action: 'unwrapped' }]);
    // sectRef's own /K is untouched -- still the SAME listRef, never
    // replaced by a bare dict or a second, newly-registered ref.
    const sectDict = doc.context.lookup(sectRef) as PDFDict;
    expect(sectDict.get(PDFName.of('K'))).toEqual(listRef);
    // itemRef's own /P points at listRef's REAL identity (set when list's
    // own /K was rebuilt to splice itemRef in place of the unwrapped
    // wrapper), not some other ref registered for the same dict.
    const itemDict = doc.context.lookup(itemRef) as PDFDict;
    expect(itemDict.get(PDFName.of('P'))).toEqual(listRef);
  });

  /**
   * Codex finding on PR #1086: decodePageContent's own null return only
   * covers the outer exception path (e.g. an out-of-range page) -- a
   * /Contents reference pdf-lib can't resolve to anything (far more
   * common in practice than an outright throw) makes decodePageContent
   * return an empty string instead, which the plain `=== null` check
   * can't tell apart from a genuinely empty page.
   */
  it('never removes a leaf on a page whose /Contents reference fails to resolve, not just when decoding throws outright', async () => {
    const { doc, page1Ref } = await buildDoc();
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));
    const page1 = doc.getPage(0);
    page1.node.set(PDFName.of('Contents'), PDFRef.of(99999, 0));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(getK(doc, leafRef)).toEqual(PDFNumber.of(0));
  });

  it('does not surface rootEmptied when at least one top-level struct element survives', async () => {
    const { doc, page1Ref } = await buildDoc();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC (Real)Tj EMC\n');
    const leafRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page1Ref, K: PDFNumber.of(0) }));
    registerStructTree(doc, [leafRef], new Map([[0, [leafRef]]]));

    const result = sweepEmptyStructuralLeaves(doc);

    expect(result.removals).toHaveLength(0);
    expect(result.rootEmptied).toBe(false);
  });
});
