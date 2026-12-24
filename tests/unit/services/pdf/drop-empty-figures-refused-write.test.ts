/**
 * dropEmptyFigures runs as a batch outside the per-suggestion try/catch.
 * When its content write is refused (writePageContent's marked-content
 * guard), only that Figure fails: its page and structure are left as they
 * were, and the batch goes on to the next Figure.
 *
 * Retagging a Figure to /Artifact never changes the page's balance, so the
 * refusal is forced here for one page through a partial mock.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFDict } from 'pdf-lib';

const { refusedPages } = vi.hoisted(() => ({ refusedPages: new Set<number>() }));
vi.mock('../../../../src/services/pdf/pdf-content-stream-io', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/pdf-content-stream-io')>();
  const { MarkedContentImbalanceError } = await import('../../../../src/services/pdf/marked-content-balance');
  return {
    ...actual,
    writePageContent: (doc: PDFDocument, pageNumber: number, content: string) => {
      if (refusedPages.has(pageNumber)) {
        const balanced = { opens: 0, closes: 0, unclosed: 0, strayCloses: 0 };
        throw new MarkedContentImbalanceError(pageNumber, balanced, { ...balanced, unclosed: 1 });
      }
      actual.writePageContent(doc, pageNumber, content);
    },
  };
});

import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { MARKED_CONTENT_IMBALANCE_MARKER } from '../../../../src/services/pdf/marked-content-balance';

const EMPTY_FIGURE = '/Figure <</MCID 0 >>BDC\nq\n0 0 10 10 re\nW n\nQ\nEMC\n';

/** Two pages, each with one empty Figure (MCID 0) under one Document element. */
async function twoPagesWithEmptyFigures(): Promise<{ doc: PDFDocument; figureRefs: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const pages = [doc.addPage([400, 600]), doc.addPage([400, 600])];
  writePageContent(doc, 1, EMPTY_FIGURE);
  writePageContent(doc, 2, EMPTY_FIGURE);
  const figureRefs = pages.map((page) => doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: 0, Pg: page.ref })));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(figureRefs) }));
  for (const ref of figureRefs) (doc.context.lookup(ref) as PDFDict).set(PDFName.of('P'), documentRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));
  return { doc, figureRefs };
}

function stillInParentK(doc: PDFDocument, figureRef: PDFRef): boolean {
  const parentRaw = (doc.context.lookup(figureRef) as PDFDict).get(PDFName.of('P'));
  if (!(parentRaw instanceof PDFRef)) return false;
  const k = (doc.context.lookup(parentRaw) as PDFDict).get(PDFName.of('K'));
  return k instanceof PDFArray && k.asArray().some((item) => item instanceof PDFRef && item.objectNumber === figureRef.objectNumber);
}

describe('dropEmptyFigures: a refused content write', () => {
  it('fails that Figure alone, leaving its page and structure as they were, and goes on to the next', async () => {
    const { doc, figureRefs } = await twoPagesWithEmptyFigures();
    refusedPages.add(1);
    try {
      const results = pdfStructureWriterService.dropEmptyFigures(doc);

      const page1 = results.find((r) => r.elementId === 'figure_p1_mc0');
      expect(page1?.success).toBe(false);
      expect(page1?.error).toContain(MARKED_CONTENT_IMBALANCE_MARKER);
      expect(decodePageContent(doc, 1)).toBe(EMPTY_FIGURE);
      expect(stillInParentK(doc, figureRefs[0])).toBe(true);

      const page2 = results.find((r) => r.elementId === 'figure_p2_mc0');
      expect(page2?.success).toBe(true);
      expect(decodePageContent(doc, 2)).toContain('/Artifact BMC');
      expect(stillInParentK(doc, figureRefs[1])).toBe(false);
    } finally {
      refusedPages.clear();
    }
  });
});
