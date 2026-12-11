/**
 * Tests for PdfStructureWriterService.fixReadingOrderFloatInterruption --
 * see reading-order-float.ts's own header comment for the real incident
 * this fixes (T1.pdf, S4 Carlisle manual QC
 * Round 2 item #2).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFRef } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { createFloatInterruptionBatch } from '../../../../src/services/pdf/reading-order-float-batch';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function floatIssue(objectNumber: number): AuditIssue {
  return {
    id: 'issue-1',
    source: 'pdf-reading-order-float',
    severity: 'serious',
    code: 'READING-ORDER-FLOAT-INTERRUPTION',
    message: 'test',
    element: `float-interruption_r${objectNumber}`,
    pageNumber: 1,
  } as AuditIssue;
}

function makeLeaf(doc: PDFDocument, tag: string, pageRef: PDFRef, mcid: number): PDFRef {
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), Pg: pageRef, K: PDFNumber.of(mcid) }));
}

async function buildMisplacedDoc(): Promise<{
  doc: PDFDocument; rootRef: PDFRef; flowRef: PDFRef; wrapperRef: PDFRef; bRef: PDFRef; cRef: PDFRef;
}> {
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
  writePageContent(doc, 2, '/P <</MCID 4>> BDC (D)Tj EMC\n');

  const a = makeLeaf(doc, 'P', page1.ref, 0);
  const b = makeLeaf(doc, 'P', page1.ref, 1);
  const c = makeLeaf(doc, 'P', page1.ref, 3);
  const d = makeLeaf(doc, 'P', page2.ref, 4);
  const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([a, b, c, d]) }));

  const epi = makeLeaf(doc, 'EPI', page1.ref, 2);
  const wrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: epi }));

  const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, wrapperRef]) }));
  const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

  return { doc, rootRef, flowRef, wrapperRef, bRef: b, cRef: c };
}

describe('PdfStructureWriterService.fixReadingOrderFloatInterruption', () => {
  it('relocates the misplaced wrapper into the flow container, between its confirmed neighbors', async () => {
    const { doc, rootRef, flowRef, wrapperRef, bRef, cRef } = await buildMisplacedDoc();

    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(wrapperRef.objectNumber));

    expect(result.success).toBe(true);
    expect(result.after).toContain('Relocated');

    // Root no longer holds the wrapper directly.
    const rootDict = doc.context.lookup(rootRef) as PDFDict;
    const rootK = rootDict.get(PDFName.of('K')) as PDFArray;
    expect(rootK.size()).toBe(1);
    expect((rootK.get(0) as PDFRef).objectNumber).toBe(flowRef.objectNumber);

    // Flow container now holds [a, b, wrapper, c, d] -- wrapper spliced
    // immediately after b (its confirmed left neighbor) and before c.
    const flowDict = doc.context.lookup(flowRef) as PDFDict;
    const flowK = flowDict.get(PDFName.of('K')) as PDFArray;
    const kRefs = flowK.asArray().map(r => (r as PDFRef).objectNumber);
    const bIdx = kRefs.indexOf(bRef.objectNumber);
    const cIdx = kRefs.indexOf(cRef.objectNumber);
    const wrapperIdx = kRefs.indexOf(wrapperRef.objectNumber);
    expect(wrapperIdx).toBe(bIdx + 1);
    expect(cIdx).toBe(wrapperIdx + 1);

    // The wrapper's own subtree (the EPI leaf and its MCID) is untouched.
    const wrapperDict = doc.context.lookup(wrapperRef) as PDFDict;
    const epiRef = wrapperDict.get(PDFName.of('K')) as PDFRef;
    const epiDict = doc.context.lookup(epiRef) as PDFDict;
    expect(epiDict.get(PDFName.of('S'))?.toString()).toBe('/EPI');
    expect(epiDict.get(PDFName.of('K'))?.toString()).toBe('2');

    // Real regression (T1.pdf round 15, caught
    // by an independent PAC/veraPDF re-check): the /K move above happened
    // correctly, but the wrapper's own /P was never updated to match --
    // locking that in here.
    expect((wrapperDict.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(flowRef.objectNumber);
  });

  it('is idempotent -- re-running after a successful fix finds nothing left to fix', async () => {
    const { doc, wrapperRef } = await buildMisplacedDoc();
    const first = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(wrapperRef.objectNumber));
    expect(first.success).toBe(true);

    const second = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(wrapperRef.objectNumber));
    expect(second.success).toBe(false);
    expect(second.error).toContain('Could not re-confirm');
  });

  it('fails cleanly with no mutation when the issue element id is unrecognized', async () => {
    const { doc } = await buildMisplacedDoc();
    const badIssue: AuditIssue = { ...floatIssue(1), element: 'not-a-valid-id' };
    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, badIssue);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unrecognized element id');
  });

  it('relocates into a deeper parent when the split point is only found one level inside a single nested child (regression: the old single-level anchor search could never resolve this, declining every such instance permanently)', async () => {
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
    // shape separately (see reading-order-float.test.ts's "escapes a list"
    // coverage); /Sect here is just a generic, unrestricted container, so
    // this test stays about recursion depth, not list legality.
    const targetSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([x, y]) }));

    const siblingContent = makeLeaf(doc, 'TX', page2.ref, 3);
    const siblingSect = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: siblingContent }));

    const groupRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([targetSect, siblingSect]) }));
    const misplaced = makeLeaf(doc, 'H4', page1.ref, 1);

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([groupRef, misplaced]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(misplaced.objectNumber));

    expect(result.success).toBe(true);
    expect(result.after).toContain('/Sect');

    // Root no longer holds the misplaced element directly.
    const rootDict = doc.context.lookup(rootRef) as PDFDict;
    const rootK = rootDict.get(PDFName.of('K')) as PDFArray;
    expect(rootK.size()).toBe(1);
    expect((rootK.get(0) as PDFRef).objectNumber).toBe(groupRef.objectNumber);

    // Spliced into targetSect's own /K (the deeper parent), immediately after x --
    // NOT into groupRef's own /K (which is what the pre-fix single-level
    // search would have required, and could never find here).
    const targetSectDict = doc.context.lookup(targetSect) as PDFDict;
    const targetSectK = targetSectDict.get(PDFName.of('K')) as PDFArray;
    const kRefs = targetSectK.asArray().map(r => (r as PDFRef).objectNumber);
    expect(kRefs).toEqual([x.objectNumber, misplaced.objectNumber, y.objectNumber]);

    // groupRef's own /K is untouched aside from no longer being the splice target.
    const groupDict = doc.context.lookup(groupRef) as PDFDict;
    const groupK = (groupDict.get(PDFName.of('K')) as PDFArray).asArray().map(r => (r as PDFRef).objectNumber);
    expect(groupK).toEqual([targetSect.objectNumber, siblingSect.objectNumber]);

    // /P updated to the actual splice parent (targetSect), not groupRef.
    const misplacedDict = doc.context.lookup(misplaced) as PDFDict;
    expect((misplacedDict.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(targetSect.objectNumber);
  });

  it('escapes before an otherwise-undecidable list instead of declining (#1026 follow-up)', async () => {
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
    const containerRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: doc.context.obj([preceding, listRef]) }));

    const figureInner = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page2.ref, K: PDFNumber.of(2) }));
    const misplaced = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: figureInner }));

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([containerRef, misplaced]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(misplaced.objectNumber));

    expect(result.success).toBe(true);

    const containerDict = doc.context.lookup(containerRef) as PDFDict;
    const containerK = (containerDict.get(PDFName.of('K')) as PDFArray).asArray().map((r) => (r as PDFRef).objectNumber);
    expect(containerK).toEqual([preceding.objectNumber, misplaced.objectNumber, listRef.objectNumber]);

    const misplacedDict = doc.context.lookup(misplaced) as PDFDict;
    expect((misplacedDict.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(containerRef.objectNumber);

    // Re-running finds nothing left to fix -- the new position is
    // recognized as settled, not re-flagged (#1025's oscillation guard).
    const second = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(misplaced.objectNumber));
    expect(second.success).toBe(false);
  });

  it('applies two floats escaping the same list from one batch in content order, not colliding at the same position', async () => {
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

    const batch = createFloatInterruptionBatch(doc);
    // Apply in reverse-content order, same as a producer that appends
    // floats at the end -- floatInsertionAnchor must still land them in
    // content order regardless of apply order, same as every other shared
    // anchor in this file.
    const resultB = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(misplacedB.objectNumber), batch);
    const resultA = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(misplacedA.objectNumber), batch);

    expect(resultA.success).toBe(true);
    expect(resultB.success).toBe(true);

    const containerDict = doc.context.lookup(containerRef) as PDFDict;
    const containerK = (containerDict.get(PDFName.of('K')) as PDFArray).asArray().map((r) => (r as PDFRef).objectNumber);
    expect(containerK).toEqual([preceding.objectNumber, misplacedA.objectNumber, misplacedB.objectNumber, listRef.objectNumber]);
  });

  it('declines (no mutation) when the re-confirmed interruption has no anchor', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([400, 600]);
    const page2 = doc.addPage([400, 600]);
    writePageContent(
      doc,
      1,
      '/P <</MCID 0>> BDC (wide)Tj EMC\n/P <</MCID 1>> BDC (carved out)Tj EMC\n/P <</MCID 2>> BDC (next)Tj EMC\n' +
      '/P <</MCID 3>> BDC (carved out)Tj EMC\n/P <</MCID 4>> BDC (wide)Tj EMC\n'
    );
    writePageContent(doc, 2, '/P <</MCID 5>> BDC (next)Tj EMC\n');

    const wide = doc.context.register(doc.context.obj({
      S: PDFName.of('TX'),
      Pg: page1.ref,
      K: doc.context.obj([PDFNumber.of(0), PDFNumber.of(4)]),
    }));
    // `wide` surrounds the carved-out content (0 ... 4), but the next sibling
    // starts (MCID 2) before the carved-out content ends (MCID 3): no position
    // keeps both intact, so this still has no anchor.
    const d = doc.context.register(doc.context.obj({
      S: PDFName.of('P'),
      Pg: page1.ref,
      K: doc.context.obj([PDFNumber.of(2), doc.context.obj({ Type: PDFName.of('MCR'), Pg: page2.ref, MCID: PDFNumber.of(5) })]),
    }));
    const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([wide, d]) }));

    const tableCell = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: page1.ref, K: doc.context.obj([PDFNumber.of(1), PDFNumber.of(3)]) }));
    const tableWrapperRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: tableCell }));

    const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, tableWrapperRef]) }));
    const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(tableWrapperRef.objectNumber));
    expect(result.success).toBe(false);
    expect(result.error).toContain('No unambiguous splice point');

    // Confirm no mutation happened: root still holds both original children.
    const rootDict = doc.context.lookup(rootRef) as PDFDict;
    const rootK = rootDict.get(PDFName.of('K')) as PDFArray;
    expect(rootK.size()).toBe(2);
  });
});
