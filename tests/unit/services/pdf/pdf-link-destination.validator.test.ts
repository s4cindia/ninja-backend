/**
 * Tests for PDF Link Destination Validator
 *
 * Detect-only: a Link annotation that already exists but has no /A action
 * and no /Dest destination, so activating it does nothing. See the
 * validator's own header comment for why this reads the raw annotation
 * dict (not pdfjs's interpreted .url/.dest) and why there is deliberately
 * no auto-fix/auto-removal dispatch for this code.
 *
 * Also covers the validator's second, distinct shape: a /GoToR action (an
 * internal destination in a DIFFERENT file) -- see the validator's own
 * header comment for why every GoToR found here is treated as external.
 */

import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFArray, PDFNumber } from 'pdf-lib';
import { pdfLinkDestinationValidator } from '../../../../src/services/pdf/validators/pdf-link-destination.validator';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

async function buildDoc(pageCount = 1): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([612, 792]);
  return doc;
}

function addAnnot(
  doc: PDFDocument,
  pageIndex: number,
  fields: Record<string, unknown>
): void {
  const page = doc.getPage(pageIndex);
  const annotDict = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 20, 110, 40], ...fields });
  const annotRef = doc.context.register(annotDict);
  const existingRaw = page.node.get(PDFName.of('Annots'));
  const existing = existingRaw instanceof PDFArray ? existingRaw : undefined;
  const refs = existing ? [...existing.asArray(), annotRef] : [annotRef];
  page.node.set(PDFName.of('Annots'), doc.context.obj(refs));
}

describe('PdfLinkDestinationValidator', () => {
  it('flags a Link annotation with neither /A nor /Dest', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, {});
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe('LINK-ANNOTATION-NO-TARGET');
    expect(result.issues[0].pageNumber).toBe(1);
    expect(result.issues[0].severity).toBe('moderate');
    expect(result.metadata.linkAnnotationCount).toBe(1);
    expect(result.metadata.linksWithNoDestination).toBe(1);
  });

  it('does not flag a Link annotation that has an /A action', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, { A: doc.context.obj({ Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com') }) });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(0);
    expect(result.metadata.linkAnnotationCount).toBe(1);
  });

  it('does not flag a Link annotation that has a /Dest but no /A', async () => {
    const doc = await buildDoc(2);
    addAnnot(doc, 0, { Dest: [doc.getPage(1).ref, PDFName.of('Fit')] });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(0);
  });

  it('ignores a non-Link annotation (e.g. Widget) even with neither /A nor /Dest', async () => {
    const doc = await buildDoc();
    const page = doc.getPage(0);
    const annotDict = doc.context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 10, 10] });
    const annotRef = doc.context.register(annotDict);
    page.node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(0);
    expect(result.metadata.linkAnnotationCount).toBe(0);
  });

  it('does not flag a page with no annotations at all', async () => {
    const doc = await buildDoc();
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(0);
    expect(result.metadata.linkAnnotationCount).toBe(0);
  });

  it('includes the annotation /Contents in the message and context when present', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, { Contents: PDFString.of('Broken reference link') });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].message).toContain('Broken reference link');
    expect(result.issues[0].context).toContain('Broken reference link');
  });

  it('reports a correct per-page boundingBox converted to top-left origin', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, {}); // Rect: [10, 20, 110, 40] on a 612x792 page
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues[0].boundingBox).toEqual({
      x: 10,
      y: 792 - 40,
      width: 100,
      height: 20,
      pageWidth: 612,
      pageHeight: 792,
    });
  });

  it('flags multiple dead Link annotations across multiple pages with correct page numbers', async () => {
    const doc = await buildDoc(3);
    addAnnot(doc, 0, {});
    addAnnot(doc, 2, {});
    addAnnot(doc, 2, { A: doc.context.obj({ Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com') }) });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(2);
    expect(result.issues.map((i) => i.pageNumber).sort()).toEqual([1, 3]);
    expect(result.metadata.linkAnnotationCount).toBe(3);
  });

  it('populates deadLinkRetargetData with a direct annotation handle for a dead link', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, {});
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues[0].deadLinkRetargetData?.annotIndex).toBe(0);
    expect(result.issues[0].deadLinkRetargetData?.externalDestPageIndex).toBeUndefined();
  });

  it('flags a /GoToR action as LINK-ANNOTATION-EXTERNAL-FILE-TARGET instead of skipping it', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, {
      A: doc.context.obj({
        Type: 'Action', S: 'GoToR',
        F: PDFString.of('chapter02.pdf'),
        D: [PDFNumber.of(3), PDFName.of('Fit')],
      }),
    });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe('LINK-ANNOTATION-EXTERNAL-FILE-TARGET');
    expect(result.issues[0].message).toContain('chapter02.pdf');
    expect(result.issues[0].context).toContain('chapter02.pdf');
    expect(result.metadata.linksWithExternalFileTarget).toBe(1);
    expect(result.metadata.linksWithNoDestination).toBe(0);
  });

  it('carries the GoToR destination\'s own page index in deadLinkRetargetData', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, {
      A: doc.context.obj({ Type: 'Action', S: 'GoToR', F: PDFString.of('chapter02.pdf'), D: [PDFNumber.of(3), PDFName.of('Fit')] }),
    });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues[0].deadLinkRetargetData?.externalDestPageIndex).toBe(3);
  });

  it('omits externalDestPageIndex when the GoToR has no filename and no resolvable /D page number', async () => {
    const doc = await buildDoc();
    addAnnot(doc, 0, { A: doc.context.obj({ Type: 'Action', S: 'GoToR', F: PDFString.of('other.pdf') }) });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues[0].deadLinkRetargetData?.externalDestPageIndex).toBeUndefined();
  });

  it('still does not flag a Link annotation with an internal /GoTo action', async () => {
    const doc = await buildDoc(2);
    addAnnot(doc, 0, { A: doc.context.obj({ Type: 'Action', S: 'GoTo', D: [doc.getPage(1).ref, PDFName.of('Fit')] }) });
    const parsedPdf = { pdfLibDoc: doc } as unknown as ParsedPDF;

    const result = await pdfLinkDestinationValidator.validate(parsedPdf);

    expect(result.issues).toHaveLength(0);
  });
});
