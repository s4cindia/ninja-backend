/**
 * Tests for findFloatInterruptions -- see reading-order-float.ts's own
 * header comment for the real incident this was built for
 * (T1.pdf, S4 Carlisle manual QC Round 2
 * item #2, informally described as "highlight tags... grouped at the end
 * of the document"). The real shape: a two-element /Story wrapper (whose
 * own child -- an /EPI epigraph -- carries the real /Pg) is a top-level
 * sibling of the book's one big flat flow /Story, positioned AFTER it,
 * even though its own content sits on a page the flow container's own
 * direct children already span.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFNumber } from 'pdf-lib';
import { findFloatInterruptions } from '../../../../src/services/pdf/reading-order-float';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

async function buildTwoPageDoc(): Promise<{ doc: PDFDocument; page1Ref: PDFRef; page2Ref: PDFRef }> {
  const doc = await PDFDocument.create();
  const page1 = doc.addPage([400, 600]);
  const page2 = doc.addPage([400, 600]);
  writePageContent(
    doc,
    1,
    '/P <</MCID 0>> BDC (A)Tj EMC\n' +
    '/P <</MCID 1>> BDC (B)Tj EMC\n' +
    '/P <</MCID 2>> BDC (Epigraph)Tj EMC\n' +
    '/P <</MCID 3>> BDC (C)Tj EMC\n'
  );
  writePageContent(doc, 2, '/P <</MCID 4>> BDC (D)Tj EMC\n/P <</MCID 5>> BDC (E)Tj EMC\n');
  return { doc, page1Ref: page1.ref, page2Ref: page2.ref };
}

function makeLeaf(doc: PDFDocument, tag: string, pageRef: PDFRef, mcid: number): PDFRef {
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), Pg: pageRef, K: PDFNumber.of(mcid) }));
}

describe('findFloatInterruptions', () => {
  it('flags a wrapper sibling positioned after the main flow despite its content sitting inside the flow\'s own span', async () => {
    const { doc, page1Ref, page2Ref } = await buildTwoPageDoc();

    const a = makeLeaf(doc, 'P', page1Ref, 0);
    const b = makeLeaf(doc, 'P', page1Ref, 1);
    const c = makeLeaf(doc, 'P', page1Ref, 3);
    const d = makeLeaf(doc, 'P', page2Ref, 4);
    const e = makeLeaf(doc, 'P', page2Ref, 5);
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([a, b, c, d, e]) }));

    const epi = makeLeaf(doc, 'EPI', page1Ref, 2);
    const wrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: epi })); // no own /Pg

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, wrapperRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const results = findFloatInterruptions(doc);

    expect(results).toHaveLength(1);
    expect(results[0].misplacedRef.objectNumber).toBe(wrapperRef.objectNumber);
    expect(results[0].misplacedS).toBe('Story');
    expect(results[0].containerRef.objectNumber).toBe(flowRef.objectNumber);
    expect(results[0].parentRef.objectNumber).toBe(rootRef.objectNumber);
    expect(results[0].minPage).toBe(1);
    expect(results[0].maxPage).toBe(1);
    expect(results[0].minMcid).toBe(2);
    expect(results[0].maxMcid).toBe(2);
    expect(results[0].anchor).not.toBeNull();
    expect(results[0].anchor!.afterRef.objectNumber).toBe(b.objectNumber);
  });

  it('does not flag when the sibling is already correctly positioned before the flow it would otherwise be contained by', async () => {
    const { doc, page1Ref } = await buildTwoPageDoc();
    const a = makeLeaf(doc, 'P', page1Ref, 0);
    const b = makeLeaf(doc, 'P', page1Ref, 1);
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([a, b]) }));

    const epi = makeLeaf(doc, 'EPI', page1Ref, 0);
    const wrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: epi }));

    // wrapper comes FIRST in array order -- never flagged (containment check only
    // ever runs i<j, and a single-page sibling never qualifies as a "container" anyway).
    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([wrapperRef, flowRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    expect(findFloatInterruptions(doc)).toHaveLength(0);
  });

  it('does not flag a later sibling whose own range genuinely falls after the flow (e.g. a back-matter section)', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([400, 600]);
    const page2 = doc.addPage([400, 600]);
    const page3 = doc.addPage([400, 600]);
    writePageContent(doc, 1, '/P <</MCID 0>> BDC (A)Tj EMC\n');
    writePageContent(doc, 2, '/P <</MCID 1>> BDC (B)Tj EMC\n');
    writePageContent(doc, 3, '/P <</MCID 2>> BDC (Index)Tj EMC\n');

    const a = makeLeaf(doc, 'P', page1.ref, 0);
    const b = makeLeaf(doc, 'P', page2.ref, 1);
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([a, b]) }));

    const indexLeaf = makeLeaf(doc, 'IDX1', page3.ref, 2);
    const indexWrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: indexLeaf }));

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, indexWrapperRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    expect(findFloatInterruptions(doc)).toHaveLength(0);
  });

  it('does NOT flag a sibling that is merely adjacent to (not nested inside) the flow\'s own last entry -- deliberately not generalized', async () => {
    // This is the real T1.pdf Figure@page185
    // shape (a cover-page Figure whose own MCID is exactly one past the
    // flow's own final MCID, same page) -- a real instance, but a looser
    // "exactly adjacent" rule was tried and reverted (see findAnchor's own
    // doc comment): this producer's globally-increasing MCID convention
    // makes that condition trivially true for almost every correctly
    // ordered adjacent pair anywhere in the tree, not just this one real
    // misplaced case. Accepted as an undetected residual rather than
    // risking a flood of false positives.
    const { doc, page1Ref, page2Ref } = await buildTwoPageDoc();
    const a = makeLeaf(doc, 'P', page1Ref, 0);
    const b = makeLeaf(doc, 'P', page2Ref, 1);
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([a, b]) }));

    const figure = makeLeaf(doc, 'Figure', page2Ref, 2); // exactly b.mcid(1) + 1, same page as the flow's own last entry
    const figureWrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figure }));

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, figureWrapperRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    expect(findFloatInterruptions(doc)).toHaveLength(0);
  });

  it('anchors after the host run when the misplaced range was carved out of the own content of a single flow child (F-24)', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([400, 600]);
    const page2 = doc.addPage([400, 600]);
    writePageContent(
      doc,
      1,
      '/P <</MCID 0>> BDC (wide run)Tj EMC\n' +
      '/P <</MCID 1>> BDC (table content carved out of the same run)Tj EMC\n' +
      '/P <</MCID 2>> BDC (more wide run)Tj EMC\n'
    );
    writePageContent(doc, 2, '/P <</MCID 3>> BDC (D)Tj EMC\n');

    // One flow child (wide) whose own /K spans MCIDs 0 AND 2 (skipping 1,
    // which belongs to the misplaced table) -- same shape as the real
    // T1 idx283 /TX mcidRange=2195-2251 case that swallowed the
    // declined standalone-table sibling.
    const wide = doc.context.register(doc.context.obj({
      S: PDFName.of('TX'),
      Pg: page1.ref,
      K: doc.context.obj([PDFNumber.of(0), PDFNumber.of(2)]),
    }));
    const d = makeLeaf(doc, 'P', page2.ref, 3);
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([wide, d]) }));

    const tableCell = makeLeaf(doc, 'TD', page1.ref, 1);
    const tableWrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: tableCell }));

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, tableWrapperRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const results = findFloatInterruptions(doc);
    expect(results).toHaveLength(1);
    expect(results[0].misplacedRef.objectNumber).toBe(tableWrapperRef.objectNumber);
    // Previously declined (MANUAL). The table's content sits inside `wide`'s own
    // run (MCIDs 0 and 2 surround it), so it now goes right after that run.
    expect(results[0].anchor).not.toBeNull();
    expect(results[0].anchor!.mode).toBe('after-interrupted-host');
    expect(results[0].anchor!.afterRef.objectNumber).toBe(wide.objectNumber);
    expect(results[0].anchor!.spliceParent.objectNumber).toBe(flowRef.objectNumber);
  });

  it('finds an anchor one level deeper when the misplaced range is nested inside a single child of a generic multi-page container', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([400, 600]);
    const page2 = doc.addPage([400, 600]);
    writePageContent(
      doc,
      1,
      '/P <</MCID 0>> BDC (x)Tj EMC\n' +
      '/P <</MCID 1>> BDC (misplaced H4)Tj EMC\n' +
      '/P <</MCID 2>> BDC (y)Tj EMC\n'
    );
    writePageContent(doc, 2, '/P <</MCID 3>> BDC (sibling content)Tj EMC\n');

    const x = makeLeaf(doc, 'TX', page1.ref, 0);
    const y = makeLeaf(doc, 'TX', page1.ref, 2);
    // Not /LI/L -- canHoldDirectly's own list whitelist covers that real
    // shape separately (see the "escapes a list" tests below); /Sect here is
    // just a generic, unrestricted container, so this test stays about
    // recursion depth, not list legality.
    const targetSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([x, y]) }));

    const siblingContent = makeLeaf(doc, 'TX', page2.ref, 3);
    const siblingSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: siblingContent }));

    // The outer /Sect itself is the top-level container -- multi-page (page1
    // via targetSect, page2 via siblingSect) so it directly qualifies as a
    // candidate container, no extra wrapper needed; matches the real shape
    // ("container: /L obj1471 ... NESTED inside one direct child").
    const groupRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([targetSect, siblingSect]) }));

    const misplaced = makeLeaf(doc, 'H4', page1.ref, 1);

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([groupRef, misplaced]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const results = findFloatInterruptions(doc);

    expect(results).toHaveLength(1);
    expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
    expect(results[0].containerRef.objectNumber).toBe(groupRef.objectNumber);
    expect(results[0].anchor).not.toBeNull();
    // The split point is only found one level down, inside targetSect's own
    // children -- NOT among groupRef's own direct children (targetSect vs.
    // siblingSect), which is exactly the shape the old single-level findAnchor
    // could never resolve.
    expect(results[0].anchor!.afterRef.objectNumber).toBe(x.objectNumber);
    expect(results[0].anchor!.spliceParent.objectNumber).toBe(targetSect.objectNumber);
  });

  // QC finding F-34 (2026-12-11, T1): a /Sect wrapping a Figure (with its
  // own Alt and Caption) was spliced directly into an /LBody's own /K,
  // between two /Span siblings -- fragments of ONE continuous inline run,
  // never independently a paragraph-level unit a float may safely sit
  // between. isInlineOnlySplit declines the split there; afterInterruptedHost
  // one level up places the figure after the WHOLE /LBody instead.
  describe('declines a between-two-siblings split when both sides are themselves inline fragments (F-34)', () => {
    it('declines rather than placing a figure after the /LBody when doing so would land illegally inside the /LI (#1020 follow-up)', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(doc, 1, '/Span <</MCID 0>> BDC (the unbreak-)Tj EMC\n');
      writePageContent(
        doc,
        2,
        '/Figure <</MCID 1>> BDC (fig)Tj EMC\n' +
        '/Span <</MCID 2>> BDC (able widgets)Tj EMC\n' +
        '/TX <</MCID 3>> BDC (sibling LI content)Tj EMC\n'
      );

      // The two halves of one word, split by hyphenation at the page break
      // -- an /LBody's own direct children, with nothing of its OWN
      // (raw-MCID) content at all.
      const span1 = makeLeaf(doc, 'Span', page1.ref, 0);
      const span2 = makeLeaf(doc, 'Span', page2.ref, 2);
      const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([span1, span2]) }));
      const targetLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyRef }));

      const siblingLiContent = makeLeaf(doc, 'TX', page2.ref, 3);
      const siblingLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: siblingLiContent }));

      const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([targetLI, siblingLI]) }));

      // The misplaced figure -- wrapped in a /Sect, matching the real T1
      // shape (Figure + its own Alt/Caption inside a /Sect) -- sits
      // between the two Span halves, at the exact page-break MCID gap.
      const figureInner = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page2.ref, K: PDFNumber.of(1) }));
      const misplaced = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figureInner }));

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([listRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      // Declines outright now (#1020 follow-up, canHoldDirectly's /L, /LI,
      // /TR whitelist, 2026-12-11): afterInterruptedHost's own attempt to
      // land this after the /LBody, spliced into the /LI's own /K, is
      // exactly the illegal shape measure.py's li_illegal_children flags
      // (an /LI may only hold /Lbl or /LBody) -- confirmed real on T1 p85.
      // Nothing else inside the list offers a legal home either (both
      // Span1/Span2 are inline fragments of one hyphenated word, so
      // isInlineOnlySplit declines the only other candidate split too), so
      // this correctly declines rather than guessing a placement outside
      // the list -- same "bail rather than guess" discipline as every
      // other undecidable shape here.
      expect(results[0].anchor).toBeNull();
    });

    it('declines rather than placing a table after the /LBody when doing so would land illegally inside the /LI (#1020 follow-up)', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(
        doc,
        1,
        '/Span <</MCID 0>> BDC (first span)Tj EMC\n' +
        '/Table <</MCID 1>> BDC (table)Tj EMC\n' +
        '/Span <</MCID 2>> BDC (second span)Tj EMC\n'
      );
      writePageContent(doc, 2, '/TX <</MCID 3>> BDC (sibling LI content)Tj EMC\n');

      const span1 = makeLeaf(doc, 'Span', page1.ref, 0);
      const span2 = makeLeaf(doc, 'Span', page1.ref, 2);
      const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([span1, span2]) }));
      const targetLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyRef }));

      const siblingLiContent = makeLeaf(doc, 'TX', page2.ref, 3);
      const siblingLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: siblingLiContent }));

      const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([targetLI, siblingLI]) }));

      const misplaced = makeLeaf(doc, 'Table', page1.ref, 1);

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([listRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      // Same decline as the figure/hyphenation case above -- see its own
      // comment for why.
      expect(results[0].anchor).toBeNull();
    });

    it('still splices directly between two ordinary (non-inline) paragraph-level siblings -- the gate is role-aware, not a blanket ban on every container', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(
        doc,
        1,
        '/TX <</MCID 0>> BDC (paragraph one)Tj EMC\n' +
        '/TX <</MCID 2>> BDC (paragraph two)Tj EMC\n'
      );
      writePageContent(doc, 2, '/TX <</MCID 3>> BDC (D)Tj EMC\n');

      const p1 = makeLeaf(doc, 'TX', page1.ref, 0);
      const p2 = makeLeaf(doc, 'TX', page1.ref, 2);
      const d = makeLeaf(doc, 'TX', page2.ref, 3);
      // Ordinary flow container (/Sect), same shape as every other passing
      // test in this file -- neither sibling is inline-only, so
      // isInlineOnlySplit never engages and the split is accepted exactly
      // as before this fix.
      const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([p1, p2, d]) }));

      const misplaced = makeLeaf(doc, 'Figure', page1.ref, 1);

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([sectRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      expect(results[0].anchor).not.toBeNull();
      expect(results[0].anchor!.mode).toBeUndefined(); // an ordinary between-two split, not after-interrupted-host
      expect(results[0].anchor!.afterRef.objectNumber).toBe(p1.objectNumber);
      expect(results[0].anchor!.spliceParent.objectNumber).toBe(sectRef.objectNumber);
    });
  });

  // #1026 follow-up (2026-12-11): a float stuck inside a /L that offers no
  // legal anchor at any depth inside it (the shape the F-34 tests above
  // decline outright) now escapes to a new, legal position immediately
  // BEFORE the whole list, in the list's own parent, instead of declining.
  // Confirmed real on T1 (whole-book proof): the declined float was
  // landing 10 pages from its own content; it now lands right next to it.
  describe('escapes before an otherwise-undecidable list instead of declining (#1026 follow-up)', () => {
    it('places a float immediately before the list when nothing inside it offers a legal anchor', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(doc, 1, '/TX <</MCID 0>> BDC (preceding content)Tj EMC\n/Span <</MCID 1>> BDC (the unbreak-)Tj EMC\n');
      writePageContent(
        doc,
        2,
        '/Figure <</MCID 2>> BDC (fig)Tj EMC\n' +
        '/Span <</MCID 3>> BDC (able widgets)Tj EMC\n' +
        '/TX <</MCID 4>> BDC (sibling LI content)Tj EMC\n'
      );

      // Same undecidable shape as the F-34 "declines ... (#1020 follow-up)"
      // test above (hyphenated word split across the page break) -- nothing
      // legal for the float to splice between at any depth inside the list.
      const span1 = makeLeaf(doc, 'Span', page1.ref, 1);
      const span2 = makeLeaf(doc, 'Span', page2.ref, 3);
      const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([span1, span2]) }));
      const targetLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyRef }));

      const siblingLiContent = makeLeaf(doc, 'TX', page2.ref, 4);
      const siblingLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: siblingLiContent }));

      const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([targetLI, siblingLI]) }));

      // A preceding sibling of the list, under a shared, multi-page
      // container that legally holds both -- the position
      // beforeListFallback places the float immediately after.
      const preceding = makeLeaf(doc, 'TX', page1.ref, 0);
      const containerRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([preceding, listRef]) }));

      const figureInner = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page2.ref, K: PDFNumber.of(2) }));
      const misplaced = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figureInner }));

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([containerRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      expect(results[0].anchor).not.toBeNull();
      expect(results[0].anchor!.mode).toBe('before-list');
      expect(results[0].anchor!.afterRef.objectNumber).toBe(preceding.objectNumber);
      expect(results[0].anchor!.spliceParent.objectNumber).toBe(containerRef.objectNumber);
    });

    it('does not re-flag a float that already sits immediately before the list (idempotent, no oscillation)', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(doc, 1, '/TX <</MCID 0>> BDC (preceding content)Tj EMC\n/Span <</MCID 1>> BDC (the unbreak-)Tj EMC\n');
      writePageContent(
        doc,
        2,
        '/Figure <</MCID 2>> BDC (fig)Tj EMC\n' +
        '/Span <</MCID 3>> BDC (able widgets)Tj EMC\n' +
        '/TX <</MCID 4>> BDC (sibling LI content)Tj EMC\n'
      );

      const span1 = makeLeaf(doc, 'Span', page1.ref, 1);
      const span2 = makeLeaf(doc, 'Span', page2.ref, 3);
      const lbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([span1, span2]) }));
      const targetLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyRef }));
      const siblingLiContent = makeLeaf(doc, 'TX', page2.ref, 4);
      const siblingLI = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: siblingLiContent }));
      const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([targetLI, siblingLI]) }));

      const preceding = makeLeaf(doc, 'TX', page1.ref, 0);
      const figureInner = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page2.ref, K: PDFNumber.of(2) }));
      const alreadyPlaced = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figureInner }));

      // Float already sits exactly where beforeListFallback would place
      // it: containerRef's own direct child, immediately before the list
      // -- a fresh scan over this (the state right after the fix applied)
      // must not report it as still needing to move.
      const containerRef = doc.context.register(
        doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([preceding, alreadyPlaced, listRef]) }),
      );

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: containerRef }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      expect(findFloatInterruptions(doc)).toHaveLength(0);
    });

    it('places two floats escaping the same list from one scan, each with the matching content-order position (batching)', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(doc, 1, '/TX <</MCID 0>> BDC (preceding)Tj EMC\n');
      writePageContent(
        doc,
        2,
        '/Span <</MCID 1>> BDC (a1)Tj EMC\n' +
        '/Figure <</MCID 2>> BDC (figA)Tj EMC\n' +
        '/Span <</MCID 3>> BDC (a2)Tj EMC\n' +
        '/Span <</MCID 4>> BDC (b1)Tj EMC\n' +
        '/Figure <</MCID 5>> BDC (figB)Tj EMC\n' +
        '/Span <</MCID 6>> BDC (b2)Tj EMC\n'
      );

      // Each LI's own LBody wraps TWO separate /Span children, with its
      // float's MCID falling between them -- same "nothing legal at any
      // depth" hyphenation shape as the single-float test above (a single
      // /Span with its own two straddling MCIDs would instead be the F-24
      // "carved out of one host's own content" shape afterInterruptedHost
      // already resolves -- tried first while writing this test, and a
      // real reminder why that distinction matters).
      const spanA1 = makeLeaf(doc, 'Span', page2.ref, 1);
      const spanA2 = makeLeaf(doc, 'Span', page2.ref, 3);
      const lbodyA = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([spanA1, spanA2]) }));
      const liA = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyA }));

      const spanB1 = makeLeaf(doc, 'Span', page2.ref, 4);
      const spanB2 = makeLeaf(doc, 'Span', page2.ref, 6);
      const lbodyB = doc.context.register(doc.context.obj({ S: PDFName.of('LBody'), K: doc.context.obj([spanB1, spanB2]) }));
      const liB = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: lbodyB }));

      const listRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([liA, liB]) }));

      const preceding = makeLeaf(doc, 'TX', page1.ref, 0);
      const containerRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([preceding, listRef]) }));

      const figA = makeLeaf(doc, 'Figure', page2.ref, 2);
      const misplacedA = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figA }));
      const figB = makeLeaf(doc, 'Figure', page2.ref, 5);
      const misplacedB = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figB }));

      const rootRef = doc.context.register(
        doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([containerRef, misplacedA, misplacedB]) }),
      );
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(2);
      for (const r of results) {
        expect(r.anchor).not.toBeNull();
        expect(r.anchor!.mode).toBe('before-list');
        expect(r.anchor!.afterRef.objectNumber).toBe(preceding.objectNumber);
        expect(r.anchor!.spliceParent.objectNumber).toBe(containerRef.objectNumber);
      }
      // Both resolve to the SAME anchor point -- floatInsertionAnchor
      // (reading-order-float-batch.ts) is what keeps a shared batch from
      // colliding there, stepping the later-content float past the
      // earlier one by each float's own `first` position, exactly as it
      // already does for afterInterruptedHost's shared anchors.
      const byObj = new Map(results.map((r) => [r.misplacedRef.objectNumber, r]));
      expect(byObj.get(misplacedA.objectNumber)!.first).toEqual([2, 2]);
      expect(byObj.get(misplacedB.objectNumber)!.first).toEqual([2, 5]);
    });
  });

  // Confirmed real on T2/T3/T6 (QC follow-up, 2026-12-09): a heading landed
  // nested inside a /P because this exact recursion offered it as a legal
  // spliceParent with no role check at all. See heading-in-paragraph.ts's
  // own header for the full real-world shape and canHoldDirectly's own doc
  // comment in reading-order-float.ts for the fix.
  describe('declines a /P (or other inline-only container) as a destination for non-inline content', () => {
    it('does not splice a misplaced heading into a /P even though a clean between-two-siblings split exists there', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(
        doc,
        1,
        '/P <</MCID 0>> BDC (x)Tj EMC\n' +
        '/P <</MCID 1>> BDC (misplaced H1)Tj EMC\n' +
        '/P <</MCID 2>> BDC (y)Tj EMC\n'
      );
      writePageContent(doc, 2, '/P <</MCID 3>> BDC (sibling content)Tj EMC\n');

      const x = makeLeaf(doc, 'TX', page1.ref, 0);
      const y = makeLeaf(doc, 'TX', page1.ref, 2);
      // Same shape as the /LI test above, but the host one level down is a
      // /P -- the real T2/T3/T6 shape (this document's own "big flow /P").
      const targetP = doc.context.register(doc.context.obj({ S: PDFName.of('P'), K: doc.context.obj([x, y]) }));

      const siblingContent = makeLeaf(doc, 'TX', page2.ref, 3);
      const siblingSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: siblingContent }));

      const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([targetP, siblingSect]) }));

      const misplaced = makeLeaf(doc, 'H1', page1.ref, 1);

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([sectRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      expect(results[0].misplacedS).toBe('H1');
      // Declined rather than guessed at: targetP's own K would otherwise
      // bracket the heading cleanly between x and y, and the shallower
      // /Sect has no own MCIDs of its own for afterInterruptedHost to
      // anchor on either -- detect-only, same posture as every other
      // undetected-anchor case in this file.
      expect(results[0].anchor).toBeNull();
    });

    it('still splices a misplaced inline element (e.g. /Span) into a /P -- the gate is role-aware, not a blanket ban', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 600]);
      const page2 = doc.addPage([400, 600]);
      writePageContent(
        doc,
        1,
        '/P <</MCID 0>> BDC (x)Tj EMC\n' +
        '/P <</MCID 1>> BDC (misplaced Span)Tj EMC\n' +
        '/P <</MCID 2>> BDC (y)Tj EMC\n'
      );
      writePageContent(doc, 2, '/P <</MCID 3>> BDC (sibling content)Tj EMC\n');

      const x = makeLeaf(doc, 'TX', page1.ref, 0);
      const y = makeLeaf(doc, 'TX', page1.ref, 2);
      const targetP = doc.context.register(doc.context.obj({ S: PDFName.of('P'), K: doc.context.obj([x, y]) }));

      const siblingContent = makeLeaf(doc, 'TX', page2.ref, 3);
      const siblingSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: siblingContent }));

      const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([targetP, siblingSect]) }));

      const misplaced = makeLeaf(doc, 'Span', page1.ref, 1);

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([sectRef, misplaced]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);

      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(misplaced.objectNumber);
      expect(results[0].anchor).not.toBeNull();
      expect(results[0].anchor!.afterRef.objectNumber).toBe(x.objectNumber);
      expect(results[0].anchor!.spliceParent.objectNumber).toBe(targetP.objectNumber);
    });
  });

  it('returns no results for a document with no structure tree', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    expect(findFloatInterruptions(doc)).toHaveLength(0);
  });

  // tryGeometricAnchor coverage -- the real incident (T1_
  // T1.pdf, page 40, /H4 obj376 nested inside /LI > /Lbl): a
  // host's own 2 children are listed in an order that does NOT match their
  // own MCID order, so findAnchorRecursive's array-order "between two"
  // check can never bracket the target no matter how deep it recurses.
  // Fixture shape below mirrors that exactly, including the /Lbl level --
  // canHoldDirectly's /LI whitelist (Lbl/LBody only) means the geometric
  // fallback can only ever run inside the /Lbl, never directly inside the
  // /LI itself: hostLbl's own children array is [A (MCID 10), B (MCID 5)]
  // -- array-first but numerically LAST.
  describe('tryGeometricAnchor fallback (MCID-sorted bracket + geometric confirmation)', () => {
    async function buildDoc(aY: number, bY: number, targetY: number): Promise<{
      doc: PDFDocument; aRef: PDFRef; bRef: PDFRef; targetRef: PDFRef; hostLblRef: PDFRef;
    }> {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 800]);
      const page2 = doc.addPage([400, 800]);
      writePageContent(
        doc,
        1,
        `/P <</MCID 10>> BDC\nBT\n1 0 0 1 60 ${aY} Tm\n(A)Tj\nET\nEMC\n` +
        `/P <</MCID 5>> BDC\nBT\n1 0 0 1 60 ${bY} Tm\n(B)Tj\nET\nEMC\n` +
        `/P <</MCID 7>> BDC\nBT\n1 0 0 1 60 ${targetY} Tm\n(Target)Tj\nET\nEMC\n`
      );
      writePageContent(doc, 2, '/P <</MCID 20>> BDC (sibling)Tj EMC\n');

      const a = makeLeaf(doc, 'P', page1.ref, 10);
      const b = makeLeaf(doc, 'P', page1.ref, 5);
      const hostLblRef = doc.context.register(doc.context.obj({ S: PDFName.of('Lbl'), K: doc.context.obj([a, b]) }));
      const hostLIRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: hostLblRef }));
      const siblingLeaf = makeLeaf(doc, 'P', page2.ref, 20);
      const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([hostLIRef, siblingLeaf]) }));

      const targetRef = makeLeaf(doc, 'H4', page1.ref, 7);

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, targetRef]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      return { doc, aRef: a, bRef: b, targetRef, hostLblRef };
    }

    it('finds a geometrically-confirmed anchor when the MCID-sorted bracket matches real on-page position', async () => {
      // B (MCID 5, drawn HIGH at y=600) ... Target (y=550) ... A (MCID 10, drawn LOW at y=500)
      // -- MCID order (B < target < A) matches real reading-order position.
      const { doc, bRef, targetRef, hostLblRef } = await buildDoc(500, 600, 550);

      const results = findFloatInterruptions(doc);
      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(targetRef.objectNumber);
      expect(results[0].anchor).not.toBeNull();
      expect(results[0].anchor!.afterRef.objectNumber).toBe(bRef.objectNumber);
      expect(results[0].anchor!.spliceParent.objectNumber).toBe(hostLblRef.objectNumber);
    });

    it('declines when the MCID-sorted bracket exists but real geometry contradicts it (the actual T1 shape)', async () => {
      // Same MCID-sorted bracket (B=5 < target=7 < A=10), but A is drawn
      // ABOVE both B and target (y=650) instead of below -- geometry says
      // A does NOT come after target in reading order, so this must decline
      // rather than splice into a visually wrong position.
      const { doc, targetRef } = await buildDoc(650, 600, 550);

      const results = findFloatInterruptions(doc);
      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(targetRef.objectNumber);
      expect(results[0].anchor).toBeNull();
    });

    it('declines when the target spans more than one page (kept to the simple, common shape only)', async () => {
      const doc = await PDFDocument.create();
      const page1 = doc.addPage([400, 800]);
      const page2 = doc.addPage([400, 800]);
      writePageContent(
        doc,
        1,
        '/P <</MCID 10>> BDC\nBT\n1 0 0 1 60 500 Tm\n(A)Tj\nET\nEMC\n' +
        '/P <</MCID 5>> BDC\nBT\n1 0 0 1 60 600 Tm\n(B)Tj\nET\nEMC\n' +
        '/P <</MCID 7>> BDC\nBT\n1 0 0 1 60 550 Tm\n(TargetStart)Tj\nET\nEMC\n'
      );
      writePageContent(doc, 2, '/P <</MCID 8>> BDC (TargetEnd)Tj EMC\n/P <</MCID 20>> BDC (sibling)Tj EMC\n');

      const a = makeLeaf(doc, 'P', page1.ref, 10);
      const b = makeLeaf(doc, 'P', page1.ref, 5);
      const hostLIRef = doc.context.register(doc.context.obj({ S: PDFName.of('LI'), K: doc.context.obj([a, b]) }));
      const siblingLeaf = makeLeaf(doc, 'P', page2.ref, 20);
      const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('L'), K: doc.context.obj([hostLIRef, siblingLeaf]) }));

      // Target spans MCID 7 (page1) through MCID 8 (page2) -- multi-page.
      const targetStart = makeLeaf(doc, 'TX', page1.ref, 7);
      const targetEnd = makeLeaf(doc, 'TX', page2.ref, 8);
      const targetRef = doc.context.register(doc.context.obj({ S: PDFName.of('H4'), K: doc.context.obj([targetStart, targetEnd]) }));

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, targetRef]) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      const results = findFloatInterruptions(doc);
      expect(results).toHaveLength(1);
      expect(results[0].misplacedRef.objectNumber).toBe(targetRef.objectNumber);
      expect(results[0].anchor).toBeNull();
    });
  });
});
