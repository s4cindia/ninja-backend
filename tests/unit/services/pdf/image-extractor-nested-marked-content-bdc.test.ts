/**
 * Regression coverage for certification finding F-22 (MATTERHORN-13-001
 * false positives on a real title's images, all genuinely tagged with real
 * alt text). Root cause, confirmed via a DB-free replay against the real
 * source PDF: pdf-modifier.service.ts's mcidForXObject only recognizes the
 * INLINE-dictionary form of the BDC operator (`<< /MCID n >> BDC`,
 * PDF32000-1 14.6.2). The same operator also has a legal NAME-referenced
 * form -- `/Tag /PropName BDC`, where PropName is looked up in the page's
 * /Properties resource subdictionary -- used by the real producer to wrap
 * an image's `Do` invocation in an INNER, non-MCID marked-content span
 * (confirmed real: `/PlacedGraphic /MC0 BDC`) nested one level inside the
 * Figure's own MCID span. That inner open is invisible to the unfixed
 * tokenizer, but its matching EMC still pops -- wrongly closing the OUTER,
 * real MCID span one EMC early, so the image's `Do` call appears to sit
 * outside any marked content at all even though the PDF is genuinely,
 * correctly tagged (consistent with PAC/Acrobat passing this file's
 * tagged-content checks while this codebase's content-stream-only
 * heuristic missed it).
 *
 * Fixed via image-extractor.service.ts's own resolveFigureViaCorrectedMcidScan
 * fallback (detection-only -- see that method's own doc comment for why
 * mcidForXObject/resolveFigureForImage themselves are deliberately left
 * unchanged under the backend-wide change freeze in effect for this PR).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFNumber } from 'pdf-lib';
import { imageExtractorService } from '../../../../src/services/pdf/image-extractor.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

// 1×1 PNG (base64 → bytes without Buffer, which isn't in the test tsconfig scope)
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

/** Builds a doc with one image XObject on page 1, returns its real assigned resource name. */
async function buildDocWithOneImage(): Promise<{ doc: PDFDocument; xobj: string }> {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  const img = await src.embedPng(PNG);
  page.drawImage(img, { x: 50, y: 400, width: 100, height: 80 });
  const doc = await PDFDocument.load(await src.save());
  const content = decodePageContent(doc, 1)!;
  const xobj = content.match(/\/([\w.#+-]+)\s+Do\b/)?.[1]!;
  expect(xobj).toBeTruthy();
  return { doc, xobj };
}

/** Hand-builds StructTreeRoot -> Document -> Figure, /K = a bare MCID, /Alt = altText (or omitted). */
function addFigureWithMcid(doc: PDFDocument, mcid: number, altText: string | undefined): void {
  const page = doc.getPages()[0];
  const figureEntries: Record<string, unknown> = { Type: 'StructElem', S: 'Figure', Pg: page.ref, K: PDFNumber.of(mcid) };
  if (altText !== undefined) figureEntries.Alt = PDFString.of(altText);
  const figureRef = doc.context.register(doc.context.obj(figureEntries));
  const docElemRef = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', K: [figureRef] }));
  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: 'StructTreeRoot', K: docElemRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
}

describe('extractImages — nested name-referenced BDC span (certification finding F-22)', () => {
  it('resolves the real Figure (and its real alt text) when an inner /Tag /PropName BDC desyncs the plain tokenizer', async () => {
    const { doc, xobj } = await buildDocWithOneImage();

    // The exact confirmed-real shape: outer MCID-bearing BDC; an inner
    // name-referenced BDC (no dict, no MCID of its own) that opens AND
    // closes immediately, before the Do call -- its own EMC is invisible
    // to the unfixed tokenizer as an open, so that EMC wrongly pops the
    // OUTER MCID instead. The Do call then appears to sit outside any
    // marked content at all, and the real closing EMC (after the Do call)
    // underflows.
    writePageContent(doc, 1, '/P <</MCID 0>> BDC /PlacedGraphic /MC0 BDC EMC\n' + `/${xobj} Do\n` + 'EMC\n');
    addFigureWithMcid(doc, 0, 'A real, correctly-tagged description');

    const bytes = await doc.save();
    const parsedPdf = await pdfParserService.parseBuffer(Buffer.from(bytes));
    try {
      const result = await imageExtractorService.extractImages(parsedPdf, { minWidth: 1, minHeight: 1 });
      const images = result.pages.flatMap(p => p.images);
      expect(images.length).toBe(1);
      expect(images[0].altText).toBe('A real, correctly-tagged description');
      // The write path (setAltText, shared with resolveFigureForImage)
      // still cannot resolve this image -- a caller must not assume it can.
      expect(images[0].writeTargetUnresolved).toBe(true);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });

  it('still correctly reports "no alt text" (and flags the write-target gap) when the fallback-resolved Figure itself has no /Alt', async () => {
    const { doc, xobj } = await buildDocWithOneImage();
    writePageContent(doc, 1, '/P <</MCID 0>> BDC /PlacedGraphic /MC0 BDC EMC\n' + `/${xobj} Do\n` + 'EMC\n');
    addFigureWithMcid(doc, 0, undefined); // genuinely no /Alt

    const bytes = await doc.save();
    const parsedPdf = await pdfParserService.parseBuffer(Buffer.from(bytes));
    try {
      const result = await imageExtractorService.extractImages(parsedPdf, { minWidth: 1, minHeight: 1 });
      const images = result.pages.flatMap(p => p.images);
      expect(images.length).toBe(1);
      expect(images[0].altText).toBeUndefined();
      expect(images[0].writeTargetUnresolved).toBe(true);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });

  it('does not touch the ordinary, already-working case (Do call directly inside a single clean MCID span)', async () => {
    const { doc, xobj } = await buildDocWithOneImage();
    // No inner name-referenced BDC here -- the plain, already-correct shape.
    writePageContent(doc, 1, '/P <</MCID 0>> BDC\n' + `/${xobj} Do\n` + 'EMC\n');
    addFigureWithMcid(doc, 0, 'Ordinary, directly-resolved alt text');

    const bytes = await doc.save();
    const parsedPdf = await pdfParserService.parseBuffer(Buffer.from(bytes));
    try {
      const result = await imageExtractorService.extractImages(parsedPdf, { minWidth: 1, minHeight: 1 });
      const images = result.pages.flatMap(p => p.images);
      expect(images.length).toBe(1);
      expect(images[0].altText).toBe('Ordinary, directly-resolved alt text');
      // Resolved by the standard path -- the fallback never had to run.
      expect(images[0].writeTargetUnresolved).toBeUndefined();
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });

  it('resolves two DIFFERENTLY-named images sharing one Figure\'s MCID span, each via its own occurrence (the real three-image-on-one-page shape)', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const imgA = await src.embedPng(PNG);
    const imgB = await src.embedPng(PNG);
    page.drawImage(imgA, { x: 50, y: 400, width: 50, height: 50 });
    page.drawImage(imgB, { x: 150, y: 400, width: 50, height: 50 });
    const doc = await PDFDocument.load(await src.save());
    const content = decodePageContent(doc, 1)!;
    const names = [...content.matchAll(/\/([\w.#+-]+)\s+Do\b/g)].map(m => m[1]);
    expect(names.length).toBe(2);
    const [xobjA, xobjB] = names;

    writePageContent(
      doc, 1,
      '/P <</MCID 0>> BDC /PlacedGraphic /MC0 BDC EMC\n' +
      `/${xobjA} Do\n/${xobjB} Do\n` +
      'EMC\n'
    );
    addFigureWithMcid(doc, 0, 'Shared Figure alt text');

    const bytes = await doc.save();
    const parsedPdf = await pdfParserService.parseBuffer(Buffer.from(bytes));
    try {
      const result = await imageExtractorService.extractImages(parsedPdf, { minWidth: 1, minHeight: 1 });
      const images = result.pages.flatMap(p => p.images);
      expect(images.length).toBe(2);
      for (const img of images) {
        expect(img.altText).toBe('Shared Figure alt text');
        expect(img.writeTargetUnresolved).toBe(true);
      }
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });
});
