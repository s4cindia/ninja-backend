/**
 * Coverage for figure-review.service.ts -- the pure struct-tree half of
 * the certification reviewer's Figures panel (GET/PUT
 * /pdf/:jobId/figures). Fixture style (register a bare struct element
 * directly in a real StructTreeRoot, write raw content-stream ops via
 * writePageContent) mirrors structure-tag-inventory.service.test.ts's own
 * suite, which exercises the same underlying walk.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFDict } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { listFiguresInDoc, writeFigureAlt, ownFigureMcids } from '../../../../src/services/pdf/figure-review.service';

async function makeDoc(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return doc;
}

describe('listFiguresInDoc', () => {
  it('returns a Figure with its ref, page, bbox, and current /Alt', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3, Alt: PDFString.of('A synthetic test chart') })
    );
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC');

    const figures = listFiguresInDoc(doc);

    expect(figures).toHaveLength(1);
    expect(figures[0]).toMatchObject({
      ref: `${figRef.objectNumber}-${figRef.generationNumber}`,
      pageNumber: 1,
      alt: 'A synthetic test chart',
      mcids: [3],
    });
    expect(figures[0].bbox).toEqual({ x: 100, y: 242, width: 200, height: 150, pageWidth: 612, pageHeight: 792 });
  });

  it('reports alt as null when the Figure has no /Alt key at all', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC');

    expect(listFiguresInDoc(doc)[0].alt).toBeNull();
  });

  it('reports alt as the empty string (a deliberate decorative marker), distinct from missing', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3, Alt: PDFString.of('') })
    );
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC');

    expect(listFiguresInDoc(doc)[0].alt).toBe('');
  });

  it('includes the nearest Caption\'s text, reusing findNearbyCaptionText', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));
    const captionRef = doc.context.register(doc.context.obj({ S: PDFName.of('Caption'), Pg: page.ref, K: 7 }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef, captionRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(
      doc, 1,
      '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC ' +
      '<</MCID 7>>BDC BT 11 0 0 11 110 385 Tm (A synthetic caption) Tj ET EMC',
    );

    expect(listFiguresInDoc(doc)[0].caption).toBe('A synthetic caption');
  });

  it('omits a non-Figure element (e.g. P) from the results', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const pRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 3 }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [pRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC BT 11 0 0 11 100 400 Tm (Some paragraph text) Tj ET EMC');

    expect(listFiguresInDoc(doc)).toEqual([]);
  });

  it('returns one entry per Figure across multiple pages', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.addPage([612, 792]);
    const fig1Ref = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: doc.getPage(0).ref, K: 1 }));
    const fig2Ref = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: doc.getPage(1).ref, K: 1 }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [fig1Ref, fig2Ref] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 1>>BDC q 1 0 0 1 10 10 cm 0 0 50 50 re f Q EMC');
    writePageContent(doc, 2, '<</MCID 1>>BDC q 1 0 0 1 10 10 cm 0 0 50 50 re f Q EMC');

    const figures = listFiguresInDoc(doc);
    expect(figures.map((f) => f.pageNumber).sort()).toEqual([1, 2]);
  });
});

describe('ownFigureMcids', () => {
  it('leaves out a nested Figure\'s MCIDs, and keeps those under a non-Figure child', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const child = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Figure', K: 43 }));
    const span = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Span', K: 44 }));
    const parent = ctx.obj({ Type: 'StructElem', S: 'Figure', K: [42, child, span, { Type: 'MCR', MCID: 45 }] });
    const isFigure = (d: PDFDict): boolean => (d.get(PDFName.of('S')) as PDFName | undefined)?.decodeText() === 'Figure';

    expect(ownFigureMcids(doc, parent, isFigure)).toEqual([42, 44, 45]);
    expect(ownFigureMcids(doc, ctx.lookup(child) as PDFDict, isFigure)).toEqual([43]);
  });
});

describe('writeFigureAlt', () => {
  it('writes /Alt and returns the prior value as `before`', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3, Alt: PDFString.of('old alt') })
    );
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC');

    const ref = `${figRef.objectNumber}-${figRef.generationNumber}`;
    const result = writeFigureAlt(doc, ref, 'A corrected description');

    expect(result).toEqual({ success: true, before: 'old alt' });
    const dict = doc.context.lookup(figRef) as PDFDict;
    expect((dict.get(PDFName.of('Alt')) as PDFString).decodeText()).toBe('A corrected description');
  });

  it('always overwrites, even when the existing alt is real (non-generic) text -- an explicit reviewer edit, unlike setAltText\'s auto-apply guard', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const figRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3, Alt: PDFString.of('A genuinely descriptive existing alt') })
    );
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
    writePageContent(doc, 1, '<</MCID 3>>BDC q 1 0 0 1 100 400 cm 0 0 200 150 re f Q EMC');

    const ref = `${figRef.objectNumber}-${figRef.generationNumber}`;
    const result = writeFigureAlt(doc, ref, 'A different corrected description');

    expect(result.success).toBe(true);
    const dict = doc.context.lookup(figRef) as PDFDict;
    expect((dict.get(PDFName.of('Alt')) as PDFString).decodeText()).toBe('A different corrected description');
  });

  it('fails with a clear error for a malformed ref', async () => {
    const doc = await makeDoc();
    expect(writeFigureAlt(doc, 'not-a-ref', 'text')).toEqual({
      success: false,
      before: null,
      error: '"not-a-ref" is not a valid struct element ref',
    });
  });

  it('fails when the ref resolves to a non-Figure element', async () => {
    const doc = await makeDoc();
    const page = doc.getPage(0);
    const pRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 3 }));
    const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [pRef] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));

    const ref = `${pRef.objectNumber}-${pRef.generationNumber}`;
    const result = writeFigureAlt(doc, ref, 'text');

    expect(result.success).toBe(false);
    expect(result.error).toContain('not a Figure');
  });

  it('fails when the ref does not resolve to any struct element', async () => {
    const doc = await makeDoc();
    expect(writeFigureAlt(doc, '9999-0', 'text').success).toBe(false);
  });
});
