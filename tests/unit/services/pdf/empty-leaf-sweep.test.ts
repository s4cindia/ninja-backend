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
});
