/**
 * Regression coverage for fixActualTextMissingMcid -- the ACTUAL fix for
 * the defect fixArtifactActualTextSibling (PR #780) turned out not to be.
 * Confirmed live on T1 AFTER that earlier fix
 * shipped and deployed: a fresh PAC run on the remediated output still
 * reported "Text object not tagged" on the exact same running-header text,
 * because /Span <</ActualText>> with no real /MCID is just as invisible to
 * PDF/UA conformance checking as /Artifact is. See
 * pdf-artifact-tagger.ts's own findActualTextRunsMissingMcid doc comment
 * for the full story. This gives genuine struct-tree reachability: one new
 * /Span struct element per run, its own /K an array of fresh MCIDs (one
 * per fragment), anchored into the tree via the same document-flow
 * neighbor resolution fixArtifactSwallowsContentComplex already uses.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function issueForPage(pageNumber: number | undefined): AuditIssue {
  return {
    id: `issue-page-${pageNumber ?? 'none'}`,
    source: 'pdf-structure',
    severity: 'serious',
    code: 'ACTUALTEXT-MISSING-MCID',
    message: '/Span <</ActualText>> content with no real /MCID',
    wcagCriteria: ['1.3.1'],
    location: pageNumber ? `Page ${pageNumber}` : 'Document',
    category: 'structure',
    pageNumber,
    matterhornCheckpoint: '01-005',
    matterhornHow: 'M',
  } as AuditIssue;
}

function kidsOf(doc: PDFDocument, ref: PDFRef): unknown[] {
  const dict = doc.context.lookup(ref, PDFDict);
  const k = dict.get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray() : [];
}

function setFlatParentTree(doc: PDFDocument, structTreeRootRef: PDFRef, entries: PDFRef[]): void {
  const pageArr = doc.context.obj(entries);
  const parentTree = doc.context.obj({ Nums: [0, pageArr] });
  doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), parentTree);
}

/** Same one-page, two-neighbor document shape as fixArtifactSwallowsContentComplex's own test file -- a shared /Document flow parent whose /K is [leftRef, rightRef]. */
async function buildDoc(content: string): Promise<{
  doc: PDFDocument;
  flowParentRef: PDFRef;
  leftRef: PDFRef;
  rightRef: PDFRef;
}> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, content);

  const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
  const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
  const flowParentRef = doc.context.register(
    doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef, rightRef] }),
  );
  doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), flowParentRef);
  doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);

  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef]);

  return { doc, flowParentRef, leftRef, rightRef };
}

// Real shape confirmed live on page 12: "Description" split into 4
// ActualText-no-MCID fragments (D, ESCRIPTI, O, N), no /Artifact left at
// all (after findArtifactWrappedActualTextSiblings's own fix already ran).
const DESCRIPTION_RUN =
  '/Span <</ActualText (D)>> BDC \n(D)Tj\n EMC ' +
  '/Span<</ActualText<FEFF00650073006300720069007000740069>>> BDC \n(ESCRIPTI)Tj\n' +
  'EMC /Span <</ActualText (o)>> BDC   \n(O)Tj\n EMC ' +
  '/Span<</ActualText<FEFF006E>>> BDC \n(N)Tj\nEMC\n';

describe('PdfStructureWriterService.fixActualTextMissingMcid', () => {
  it('gives the real T1 "Description" run a genuine struct element with 4 real MCIDs, anchored between its tagged neighbors', async () => {
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef, leftRef, rightRef } = await buildDoc(content);

    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(true);
    expect(result.after).toContain('4 fragment(s)');

    // One new /Span struct element spliced in between the left and right neighbor.
    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    expect(kids[0].objectNumber).toBe(leftRef.objectNumber);
    expect(kids[2].objectNumber).toBe(rightRef.objectNumber);

    const newSpanRef = kids[1];
    const newSpanDict = doc.context.lookup(newSpanRef, PDFDict);
    expect(newSpanDict.get(PDFName.of('S'))?.toString()).toBe('/Span');
    expect(newSpanDict.get(PDFName.of('P'))?.toString()).toBe(flowParentRef.toString());

    // Its own /K is an array of 4 fresh MCIDs (starting at 2, since 0/1 are taken).
    const kArr = newSpanDict.get(PDFName.of('K'));
    expect(kArr).toBeInstanceOf(PDFArray);
    const mcids = (kArr as PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    expect(mcids).toEqual([2, 3, 4, 5]);

    // The content stream itself now carries a real /MCID per fragment,
    // and every original byte (the ActualText values, the Tj text) is untouched.
    const fixedContent = decodePageContent(doc, 1)!;
    expect(fixedContent).toContain('/Span <</MCID 2 /ActualText (D)>> BDC');
    expect(fixedContent).toContain('/Span<</MCID 3 /ActualText<FEFF00650073006300720069007000740069>>> BDC');
    expect(fixedContent).toContain('/Span <</MCID 4 /ActualText (o)>> BDC');
    expect(fixedContent).toContain('/Span<</MCID 5 /ActualText<FEFF006E>>> BDC');
  });

  it('uses the real ParentTree array length as the next MCID, not a content-stream scan, when the array is padded beyond the content stream\'s own MCIDs', async () => {
    // The page's own /ParentTree array is 5 entries long (padded beyond
    // what the content stream's own MCIDs 0/1 use) -- mirrors a real
    // Form-XObject-shared-MCID-space page. The fix must use the array's
    // real length (5) as the floor for the run's 4 fresh MCIDs, not a
    // content-stream scan (which would wrongly compute 2).
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef, leftRef, rightRef } = await buildDoc(content);

    const structTreeRootRef = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
    setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef, leftRef, leftRef, leftRef]); // length 5, not 2

    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(true);

    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    const newSpanRef = kids[1];
    const newSpanDict = doc.context.lookup(newSpanRef, PDFDict);
    const kArr = newSpanDict.get(PDFName.of('K'));
    const mcids = (kArr as PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    // [5, 6, 7, 8] (the padded array's real length and up), not [2, 3, 4, 5]
    // (what a content-stream scan of MCIDs 0/1 would have wrongly computed).
    expect(mcids).toEqual([5, 6, 7, 8]);

    const fixedContent = decodePageContent(doc, 1)!;
    expect(fixedContent).toContain('/Span <</MCID 5 /ActualText (D)>> BDC');
    expect(fixedContent).toContain('/Span<</MCID 8 /ActualText<FEFF006E>>> BDC');

    const structRoot = doc.context.lookup(structTreeRootRef, PDFDict);
    const parentTree = doc.context.lookup(structRoot.get(PDFName.of('ParentTree')), PDFDict);
    const nums = doc.context.lookup(parentTree.get(PDFName.of('Nums')), PDFArray);
    const pageArr = doc.context.lookup(nums.get(1), PDFArray);
    // 5 original + one new slot per fresh MCID (4), all pointing at the
    // same new /Span struct element (which owns all 4 MCIDs via its /K).
    expect(pageArr.size()).toBe(9);
    expect((pageArr.get(5) as PDFRef).toString()).toBe(newSpanRef.toString());
    expect((pageArr.get(8) as PDFRef).toString()).toBe(newSpanRef.toString());
  });

  it('fails cleanly when the issue has no pageNumber', async () => {
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc } = await buildDoc(content);
    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(undefined));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no pageNumber');
  });

  it('fails cleanly when the page has no ActualText-missing-MCID run at all', async () => {
    const { doc } = await buildDoc('/P <</MCID 0 >>BDC\n(Just a normal page)Tj\nEMC\n');
    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('No ActualText-tagged content missing a real /MCID found');
  });

  it('is idempotent -- running it again on the already-fixed page finds nothing left to do', async () => {
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc } = await buildDoc(content);
    pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));

    const second = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(second.success).toBe(false);
  });

  it('rolls back the content stream entirely when the later /ParentTree commit fails, leaving no partial /MCID insertion behind', async () => {
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef } = await buildDoc(content);

    // A stale /ParentTree page array (3 entries) that doesn't match the
    // real content's own next-available MCID (2) -- forces extendParentTree's
    // own contiguity check to reject the commit, same construction as
    // fixArtifactSwallowsContentComplex's own analogous rollback test.
    const structRootRef = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
    const structRoot = doc.context.lookup(structRootRef, PDFDict);
    const staleArr = doc.context.obj([
      doc.context.register(doc.context.obj({ S: PDFName.of('Span') })),
      doc.context.register(doc.context.obj({ S: PDFName.of('Span') })),
      doc.context.register(doc.context.obj({ S: PDFName.of('Span') })),
    ]);
    structRoot.set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, staleArr] }));

    const before = decodePageContent(doc, 1)!;
    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(false);

    // Content stream byte-for-byte unchanged, and no orphaned new /Span
    // struct element left dangling in the flow parent's /K.
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(kidsOf(doc, flowParentRef)).toHaveLength(2);
  });

  it('declines (does not guess) when the run has no usable tagged neighbor on the page to anchor to', async () => {
    const { doc } = await buildDoc(DESCRIPTION_RUN); // no left/right tagged neighbor at all
    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no usable tagged neighbor');
  });

  /**
   * Real, confirmed-live gap on T1: the
   * running header's own nearest tagged neighbor is page 12's own first
   * real body paragraph, whose own parent (an InDesign /Story element)
   * has EXACTLY that one paragraph as its sole child -- a legitimate
   * scalar /K, not an array (no earlier content on the page at all).
   * insertIntoKidsBefore used to decline this outright; 6 of 156 real
   * runs hit exactly this shape. Now promotes the scalar to a real array
   * instead.
   */
  it('promotes the right-hand anchor\'s own parent\'s scalar (non-array) /K to a real array, matching the real T1 page-12 shape (no content precedes the running header at all)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    // No content precedes DESCRIPTION_RUN at all -- only a real paragraph after it.
    const content = `${DESCRIPTION_RUN}/P <</MCID 0 >>BDC\n(After)Tj\nEMC\n`;
    writePageContent(doc, 1, content);

    const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
    // flowParentRef's /K is a BARE SCALAR equal to rightRef -- rightRef is
    // its one and only child, no array wrapping it at all.
    const flowParentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Story'), K: rightRef }));
    doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, [rightRef]);

    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(true);

    const flowParentDict = doc.context.lookup(flowParentRef, PDFDict);
    const kAfter = flowParentDict.get(PDFName.of('K'));
    expect(kAfter).toBeInstanceOf(PDFArray);
    const kidsAfter = (kAfter as PDFArray).asArray();
    expect(kidsAfter).toHaveLength(2);
    // New /Span spliced in BEFORE the right-hand neighbor -- reading order preserved.
    const newSpanDict = doc.context.lookup(kidsAfter[0] as PDFRef, PDFDict);
    expect(newSpanDict.get(PDFName.of('S'))?.toString()).toBe('/Span');
    expect((kidsAfter[1] as PDFRef).objectNumber).toBe(rightRef.objectNumber);
  });

  /**
   * Real, confirmed-live incident (X5.pdf, 2026-11-21): all 121
   * ACTUALTEXT-MISSING-MCID declines on this document were this exact
   * shape -- the run's left and right tagged neighbors are sibling /LI
   * elements under the SAME /L, not unrelated content. The old check only
   * compared the neighbors' own immediate /P (the two different /LI
   * refs), so it declined every one of these as "ambiguous" even though
   * walking up one more level finds a real, single, unambiguous shared
   * ancestor (the /L both /LI are children of). findSharedAncestorAnchor
   * fixes this: 0/121 declines after the fix, verified against the real
   * document.
   */
  it('anchors under the shared /L grandparent when left/right neighbors are sibling /LI elements, instead of declining as ambiguous', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    writePageContent(doc, 1, content);

    const leftLBodyRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LBody'), Pg: page.ref, K: 0 }));
    const rightLBodyRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LBody'), Pg: page.ref, K: 1 }));
    const leftLiRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), K: [leftLBodyRef] }));
    const rightLiRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), K: [rightLBodyRef] }));
    const listRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('L'), K: [leftLiRef, rightLiRef] }));
    doc.context.lookup(leftLBodyRef, PDFDict).set(PDFName.of('P'), leftLiRef);
    doc.context.lookup(rightLBodyRef, PDFDict).set(PDFName.of('P'), rightLiRef);
    doc.context.lookup(leftLiRef, PDFDict).set(PDFName.of('P'), listRef);
    doc.context.lookup(rightLiRef, PDFDict).set(PDFName.of('P'), listRef);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [listRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, [leftLBodyRef, rightLBodyRef]);

    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(true);

    // New /Span spliced into the shared /L's own /K, between the two /LI siblings.
    const listKids = kidsOf(doc, listRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(listKids).toHaveLength(3);
    expect(listKids[0].objectNumber).toBe(leftLiRef.objectNumber);
    expect(listKids[2].objectNumber).toBe(rightLiRef.objectNumber);

    const newSpanDict = doc.context.lookup(listKids[1], PDFDict);
    expect(newSpanDict.get(PDFName.of('S'))?.toString()).toBe('/Span');
    expect(newSpanDict.get(PDFName.of('P'))?.toString()).toBe(listRef.toString());
  });

  it('still declines when left/right neighbors share no ancestor at all within the search depth', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${DESCRIPTION_RUN}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    writePageContent(doc, 1, content);

    // Two completely separate top-level trees, each its own direct child of
    // /StructTreeRoot -- no shared ancestor anywhere.
    const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
    const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
    const leftTreeRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Sect'), K: [leftRef] }));
    const rightTreeRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Sect'), K: [rightRef] }));
    doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), leftTreeRef);
    doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), rightTreeRef);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [leftTreeRef, rightTreeRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef]);

    const result = pdfStructureWriterService.fixActualTextMissingMcid(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no shared ancestor nearby');
  });
});
