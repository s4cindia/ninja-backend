/**
 * Regression coverage for retagPlacedPdfAsFigure -- fixes Adobe InDesign's
 * own non-standard `/PlacedPDF` marked-content tag for placed vector art.
 * Confirmed live on T4.pdf: 56 of 124 pages, 77
 * top-level spans, and in EVERY instance the tag's own properties
 * reference resolves to `<< /Metadata ... >>`, never an `/MCID` -- so this
 * content has no possible connection to the structure tree despite
 * looking tagged. See pdf-artifact-tagger.ts's findPlacedPdfSpans for the
 * full forensic trail.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import { countNestedMcidSequences } from '../../../../src/services/pdf/nested-marked-content';

function issueForPage(pageNumber: number | undefined): AuditIssue {
  return {
    id: `issue-page-${pageNumber ?? 'none'}`,
    source: 'pdf-structure',
    severity: 'serious',
    code: 'PLACEDPDF-NOT-TAGGED',
    message: '/PlacedPDF region(s) carry no real MCID and are unreachable from the structure tree',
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

const PLACED_ART = '/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\n10 0 l\nh\nf\nEMC\n';

/** A page whose MCIDs 0..count-1 are each owned by their own /P under one /Document. */
async function buildDocWithOwners(content: string, count: number): Promise<{ doc: PDFDocument; flowParentRef: PDFRef }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, content);
  const owners = Array.from({ length: count }, (_, mcid) =>
    doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: mcid })));
  const flowParentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: owners }));
  for (const ref of owners) doc.context.lookup(ref, PDFDict).set(PDFName.of('P'), flowParentRef);
  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  setFlatParentTree(doc, structTreeRootRef, owners);
  return { doc, flowParentRef };
}

// A boxed text panel whose text was tagged inside the placed wrapper (MCID 1).
const PLACED_TAGGED_PANEL =
  '/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\nf\n/P <</MCID 1 >>BDC\nBT (Panel text)Tj ET\nEMC\nEMC\n';

describe('retagPlacedPdfAsFigure', () => {
  it('retags a /PlacedPDF span as a /Figure with a real MCID, wired into the document flow', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      PLACED_ART +
      `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef, leftRef, rightRef } = await buildDoc(content);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.after).toContain('1 span(s) retagged as /Figure');

    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    expect(kids[0].objectNumber).toBe(leftRef.objectNumber);
    expect(kids[2].objectNumber).toBe(rightRef.objectNumber);
    const figureRef = kids[1];
    const figureDict = doc.context.lookup(figureRef, PDFDict);
    expect(figureDict.get(PDFName.of('S'))?.toString()).toBe('/Figure');
    expect(figureDict.get(PDFName.of('P'))?.toString()).toBe(flowParentRef.toString());
    expect(figureDict.get(PDFName.of('Alt'))).toBeUndefined();

    const fixedContent = decodePageContent(doc, 1)!;
    expect(fixedContent).toContain('/Figure <</MCID 2>> BDC');
    expect(fixedContent).not.toContain('/PlacedPDF');
    // The real drawing bytes are untouched, still present verbatim, and
    // the pre-existing closing EMC now correctly closes the new /Figure.
    expect(fixedContent).toContain('0 0 m\n10 10 l\n10 0 l\nh\nf\nEMC');
  });

  it('retags multiple /PlacedPDF spans on the same page with sequential MCIDs', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      PLACED_ART +
      `/P <</MCID 1 >>BDC\n(Middle)Tj\nEMC\n` +
      PLACED_ART +
      `/P <</MCID 2 >>BDC\n(After)Tj\nEMC\n`;
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    writePageContent(doc, 1, content);

    const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
    const midRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
    const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 2 }));
    const flowParentRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef, midRef, rightRef] }),
    );
    doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), flowParentRef);
    doc.context.lookup(midRef, PDFDict).set(PDFName.of('P'), flowParentRef);
    doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, [leftRef, midRef, rightRef]);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));
    expect(result.success).toBe(true);
    expect(result.after).toContain('2 span(s) retagged');

    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(5);
    const sTypes = kids.map((k) => doc.context.lookup(k, PDFDict).get(PDFName.of('S'))?.toString());
    expect(sTypes).toEqual(['/P', '/Figure', '/P', '/Figure', '/P']);
  });

  it('leaves a placed block with tagged text inside unchanged: no Figure, no nesting', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      PLACED_TAGGED_PANEL +
      `/P <</MCID 2 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef } = await buildDocWithOwners(content, 3);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/already contains MCID-tagged content \(1 sequence/);
    expect(decodePageContent(doc, 1)).toBe(content);
    const sTypes = kidsOf(doc, flowParentRef).map((k) => doc.context.lookup(k as PDFRef, PDFDict).get(PDFName.of('S'))?.toString());
    expect(sTypes).toEqual(['/P', '/P', '/P']);
  });

  it('retags a placed block holding only an image, as before', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      '/PlacedPDF /MC0 BDC\nq 100 0 0 50 0 0 cm /Im0 Do Q\nEMC\n' +
      `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc } = await buildDoc(content);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.after).toContain('1 span(s) retagged as /Figure');
    expect(result.after).not.toContain('left unchanged');
    expect(decodePageContent(doc, 1)).toContain('/Figure <</MCID 2>> BDC \nq 100 0 0 50 0 0 cm /Im0 Do Q');
  });

  it('on a page with both kinds, retags only the untagged block and records the one left', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      PLACED_TAGGED_PANEL +
      `/P <</MCID 2 >>BDC\n(After)Tj\nEMC\n` +
      PLACED_ART;
    const { doc } = await buildDocWithOwners(content, 3);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.after).toContain('1 span(s) retagged as /Figure');
    expect(result.after).toContain('1 block(s) left unchanged because they already contain MCID-tagged content');
    const fixed = decodePageContent(doc, 1)!;
    expect(fixed.match(/\/Figure/g)).toHaveLength(1);
    expect(fixed).toContain('/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\nf\n/P <</MCID 1 >>BDC');
    expect(countNestedMcidSequences(fixed).nestedCount).toBe(0);
  });

  it('declines the page, unchanged, when its /Properties cannot be read', async () => {
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      PLACED_ART +
      `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef } = await buildDoc(content);
    // A /Resources entry that isn't a dictionary: reading /Properties throws.
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj([1, 2]));

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Could not read page 1's \/Properties/);
    expect(decodePageContent(doc, 1)).toBe(content);
    expect(kidsOf(doc, flowParentRef)).toHaveLength(2);
  });

  it('declines cleanly when the issue has no pageNumber', async () => {
    const { doc } = await buildDoc(PLACED_ART);
    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(undefined));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no pageNumber');
  });

  it('declines cleanly when the page has no /PlacedPDF span left (already fixed or moved)', async () => {
    const { doc } = await buildDoc('/P <</MCID 0 >>BDC\n(Just a normal page)Tj\nEMC\n');
    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('No top-level /PlacedPDF spans found');
  });

  it('declines when neither MCID neighbor resolves to a usable document-flow parent', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    writePageContent(doc, 1, PLACED_ART);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, []); // matches the live whole-page-is-one-span case

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no usable tagged neighbor');
  });

  it('declines when left and right neighbors resolve to different document-flow parents, rather than guessing', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${PLACED_ART}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    writePageContent(doc, 1, content);

    const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
    const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
    const parentA = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef] }));
    const parentB = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [rightRef] }));
    doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), parentA);
    doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), parentB);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [parentA, parentB] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef]);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));
    expect(result.success).toBe(false);
    expect(result.error).toContain('different document-flow parents');
  });

  // Geometry-based disambiguator: when left/right neighbors genuinely
  // resolve to different flow parents, real on-page distance to the span's
  // own drawn geometry can still resolve the tie instead of declining
  // outright -- see disambiguatePlacedPdfSpanByGeometry's own doc comment.
  // PLACED_ART draws a path from (0,0) to (10,10) (device space, no CTM) --
  // its own centroid sits around (5,5).
  describe('geometry-based disambiguation of an otherwise-ambiguous parent tie', () => {
    async function buildAmbiguousParentsDoc(leftTm: string, rightTm: string): Promise<{
      doc: PDFDocument;
      parentA: PDFRef; // owns leftRef
      parentB: PDFRef; // owns rightRef
    }> {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
      const content = `/P <</MCID 0 >>BDC\n${leftTm}(Before)Tj\nEMC\n${PLACED_ART}/P <</MCID 1 >>BDC\n${rightTm}(After)Tj\nEMC\n`;
      writePageContent(doc, 1, content);

      const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
      const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
      const parentA = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef] }));
      const parentB = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [rightRef] }));
      doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), parentA);
      doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), parentB);

      const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [parentA, parentB] }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef]);

      return { doc, parentA, parentB };
    }

    it('picks the RIGHT parent when the right neighbor sits decisively closer to the span than the left one', async () => {
      const { doc, parentA, parentB } = await buildAmbiguousParentsDoc(
        '1 0 0 1 500 500 Tm\n', // far from the span's ~(5,5) centroid
        '1 0 0 1 12 12 Tm\n',   // close to it
      );

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(true);
      const kidsB = kidsOf(doc, parentB).filter((k): k is PDFRef => k instanceof PDFRef);
      expect(kidsB.map((k) => doc.context.lookup(k, PDFDict).get(PDFName.of('S'))?.toString())).toEqual(['/Figure', '/P']);
      // parentA (the far side) is untouched.
      expect(kidsOf(doc, parentA)).toHaveLength(1);
    });

    it('picks the LEFT parent when the left neighbor sits decisively closer to the span than the right one', async () => {
      const { doc, parentA, parentB } = await buildAmbiguousParentsDoc(
        '1 0 0 1 12 12 Tm\n',   // close to the span's ~(5,5) centroid
        '1 0 0 1 500 500 Tm\n', // far from it
      );

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(true);
      const kidsA = kidsOf(doc, parentA).filter((k): k is PDFRef => k instanceof PDFRef);
      expect(kidsA.map((k) => doc.context.lookup(k, PDFDict).get(PDFName.of('S'))?.toString())).toEqual(['/P', '/Figure']);
      // parentB (the far side) is untouched.
      expect(kidsOf(doc, parentB)).toHaveLength(1);
    });

    it('still declines when both neighbors are roughly equidistant from the span, rather than flipping a coin', async () => {
      // Both ~14pt from the span's (5,5) centroid -- clearly too close a
      // call to trust (fails the decisive-margin check), unlike the
      // existing "declines when ambiguous" test above (which has no Tm at
      // all, so both anchors coincidentally sit at the same (0,0) point).
      const { doc } = await buildAmbiguousParentsDoc(
        '1 0 0 1 15 15 Tm\n',
        '1 0 0 1 -5 -5 Tm\n',
      );

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(false);
      expect(result.error).toContain('different document-flow parents');
    });
  });

  it('declines cleanly, with no mutation at all, when the page has no /ParentTree entry', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${PLACED_ART}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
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
    // No /ParentTree set at all.

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(false);
    expect(result.error).toContain('No /ParentTree entry found');
    expect(decodePageContent(doc, 1)).toBe(content);
    expect(kidsOf(doc, flowParentRef)).toHaveLength(2);
  });

  it('uses the real ParentTree array length as the next MCID, not a content-stream scan, when the array is padded beyond the content stream\'s own MCIDs', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${PLACED_ART}/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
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
    // Length 5, not 2 -- mirrors a real Form-XObject-shared-MCID-space page.
    setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef, leftRef, leftRef, leftRef]);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    expect(kids[0].objectNumber).toBe(leftRef.objectNumber);
    expect(kids[2].objectNumber).toBe(rightRef.objectNumber);
    const figureRef = kids[1];
    const figureDict = doc.context.lookup(figureRef, PDFDict);
    expect(figureDict.get(PDFName.of('S'))?.toString()).toBe('/Figure');

    // MCID 5 (the padded array's real length), not 2 (what a content-stream
    // scan of MCIDs 0/1 would have wrongly computed).
    const fixedContent = decodePageContent(doc, 1)!;
    expect(fixedContent).toContain('/Figure <</MCID 5>> BDC');

    const structRoot = doc.context.lookup(structTreeRootRef, PDFDict);
    const parentTree = doc.context.lookup(structRoot.get(PDFName.of('ParentTree')), PDFDict);
    const nums = doc.context.lookup(parentTree.get(PDFName.of('Nums')), PDFArray);
    const pageArr = doc.context.lookup(nums.get(1), PDFArray);
    expect(pageArr.size()).toBe(6);
    expect((pageArr.get(5) as PDFRef).toString()).toBe(figureRef.toString());
  });

  // allocateNextMcidForPage's own cross-check: getPageParentTreeArraySize
  // alone can UNDERcount too, not just overcount -- the converse risk to
  // the padded-array test above.
  describe('allocateNextMcidForPage cross-check (via retagPlacedPdfAsFigure)', () => {
    it('declines when the content stream already has a real MCID at or above the ParentTree array\'s current size (orphaned marked content)', async () => {
      // Array is only 2 entries long ([leftRef, rightRef]), but the content
      // stream already has a real, literal "/MCID 5" span the array never
      // registered -- allocating MCID 2 (the array's own count) here would
      // silently collide with nothing yet, but would leave MCID 5's own
      // span still orphaned AND risk a future allocation landing on 5
      // itself. Must decline rather than guess.
      const content =
        `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
        PLACED_ART +
        `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n` +
        `/P <</MCID 5 >>BDC\n(Orphaned)Tj\nEMC\n`;
      const { doc } = await buildDoc(content);

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Orphaned marked content on page 1/);
      // Nothing mutated -- the throw happens before any content/struct edit.
      expect(decodePageContent(doc, 1)).toBe(content);
    });

    it('allocates at the real ParentTree array size when it is longer than the content-stream scan implies (no orphan, just unwritten slots)', async () => {
      const content =
        `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
        PLACED_ART +
        `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
      const { doc, leftRef, rightRef } = await buildDoc(content);
      const structTreeRootRef = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
      // Length 4, not 2 -- mirrors a real Form-XObject-shared-MCID-space
      // page: slots 2/3 are claimed by content the array knows about but
      // this page's own content stream never writes a literal MCID token
      // for.
      setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef, leftRef, leftRef]);

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(true);
      const fixedContent = decodePageContent(doc, 1)!;
      // MCID 4 (the array's real length), not 2 (what a content-stream
      // scan of MCIDs 0/1 would have computed).
      expect(fixedContent).toContain('/Figure <</MCID 4>> BDC');
    });

    it('allocates normally when the array size and content-scan-max agree exactly (no false decline)', async () => {
      // The ordinary, non-padded shape every other happy-path test in this
      // file already uses: array length 2, content's own real MCIDs {0, 1}
      // -- contentMax (2) equals arraySize (2) exactly. Must NOT be treated
      // as a conflict.
      const content =
        `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
        PLACED_ART +
        `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
      const { doc } = await buildDoc(content);

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(true);
      const fixedContent = decodePageContent(doc, 1)!;
      expect(fixedContent).toContain('/Figure <</MCID 2>> BDC');
    });

    it('declines when the content stream already contains a real MCID exactly equal to the array size (an orphan sitting exactly in the next slot)', async () => {
      // Array length 2 (the default/ordinary shape), but the content
      // stream already has a real, literal "/MCID 2" span -- MCID 2 is
      // exactly the value allocateNextMcidForPage would otherwise hand out
      // as "the next slot" (arraySize). Allocating it would duplicate an
      // MCID the content stream already uses. contentNextMcid here is 3
      // (one past the real max of 2), which is > arraySize (2), so this
      // must decline -- the sharpest version of the orphan case, where the
      // collision would land exactly on the boundary rather than a few
      // slots past it.
      const content =
        `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
        PLACED_ART +
        `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n` +
        `/P <</MCID 2 >>BDC\n(Orphaned)Tj\nEMC\n`;
      const { doc } = await buildDoc(content);

      const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Orphaned marked content on page 1/);
      // Nothing mutated -- the throw happens before any content/struct edit.
      expect(decodePageContent(doc, 1)).toBe(content);
    });
  });
  it('marks a placed block the path-only classifier calls decorative as /Artifact, not a Figure', async () => {
    // A heading (MCID 0) beside a small filled shape: an icon. Body text (MCID 1) sets the body size.
    const body = [0, 1, 2, 3].map((k) => `BT /F1 10 Tf 50 ${400 - k * 14} Td (${'a'.repeat(40)}) Tj ET`).join('\n');
    const content =
      '/H1 <</MCID 0 >>BDC\nBT /F1 16 Tf 80 704 Td (Heading) Tj ET\nEMC\n' +
      '/PlacedPDF BMC\n50 700 20 20 re\nf\nEMC\n' +
      `/P <</MCID 1 >>BDC\n${body}\nEMC\n`;
    const { doc, flowParentRef } = await buildDocWithOwners(content, 2);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.pathOnlyArtifacts).toEqual({ icon: 1 });
    expect(kidsOf(doc, flowParentRef)).toHaveLength(2);
    const fixed = decodePageContent(doc, 1)!;
    expect(fixed).toMatch(/\/Artifact BMC\s+50 700 20 20 re/);
    expect(fixed).not.toContain('/PlacedPDF');
    expect(fixed).not.toContain('/Figure');
  });
  it('marks a placed block whose only art is a nested /Artifact icon as /Artifact, not a Figure', async () => {
    const body = [0, 1, 2, 3].map((k) => `BT /F1 10 Tf 50 ${400 - k * 14} Td (${'a'.repeat(40)}) Tj ET`).join('\n');
    const content =
      '/H1 <</MCID 0 >>BDC\nBT /F1 16 Tf 80 704 Td (Heading) Tj ET\nEMC\n' +
      '/PlacedPDF BMC\n/Artifact BMC\n50 700 20 20 re\nf\nEMC\n0 0 m\nn\nEMC\n' +
      `/P <</MCID 1 >>BDC\n${body}\nEMC\n`;
    const { doc, flowParentRef } = await buildDocWithOwners(content, 2);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.pathOnlyArtifacts).toEqual({ icon: 1 });
    expect(kidsOf(doc, flowParentRef)).toHaveLength(2);
    expect(decodePageContent(doc, 1)!).not.toContain('/Figure');
  });
  it('retags a decorative-looking placed block with replacement text inside as a Figure, keeping the text', async () => {
    const body = [0, 1, 2, 3].map((k) => `BT /F1 10 Tf 50 ${400 - k * 14} Td (${'a'.repeat(40)}) Tj ET`).join('\n');
    const content =
      '/H1 <</MCID 0 >>BDC\nBT /F1 16 Tf 80 704 Td (Heading) Tj ET\nEMC\n' +
      '/PlacedPDF BMC\n/Span <</ActualText (Z)>> BDC\n50 700 20 20 re\nf\nEMC\nEMC\n' +
      `/P <</MCID 1 >>BDC\n${body}\nEMC\n`;
    const { doc } = await buildDocWithOwners(content, 2);

    const result = pdfStructureWriterService.retagPlacedPdfAsFigure(doc, issueForPage(1));

    expect(result.success).toBe(true);
    expect(result.pathOnlyArtifacts).toBeUndefined();
    const fixed = decodePageContent(doc, 1)!;
    expect(fixed).toContain('/Figure <</MCID 2>> BDC');
    expect(fixed).toContain('/ActualText (Z)');
  });
});
