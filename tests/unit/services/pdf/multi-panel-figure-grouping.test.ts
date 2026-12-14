import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFDict, PDFName, PDFRef, PDFNumber, PDFString, PDFArray } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { findMultiPanelFigureClusters } from '../../../../src/services/pdf/multi-panel-figure-grouping';

// Synthetic-fixture-only: builds a minimal but real tagged PDF (a genuine
// /StructTreeRoot, content-stream BDC/EMC spans with real geometry via `re`
// and real Caption text via `Tj`) entirely from pdf-lib primitives -- no
// bytes from any real document. Mirrors the exact struct shape
// duplicate-figure-tiles.ts's own findFigureParents/extractStructureTagsForPage
// already walk in production, so these tests exercise the real code paths,
// not a mocked stand-in for them.

interface FixtureElement {
  tag: 'Figure' | 'Caption';
  mcid: number;
  /** Top-left origin, matching StructureTagBoundingBox's own convention -- converted to PDF's bottom-left `re` coordinates internally. */
  bbox: { x: number; y: number; width: number; height: number };
  altText?: string;
  /** Only meaningful for tag: 'Caption' -- the literal text a Tj call emits inside this span. */
  text?: string;
}

interface FixturePage {
  width: number;
  height: number;
  elements: FixtureElement[];
}

async function buildTaggedDocument(pages: FixturePage[]): Promise<{ doc: PDFDocument; figureRefsByPage: PDFRef[][] }> {
  const doc = await PDFDocument.create();

  const rootObj = doc.context.obj({ Type: PDFName.of('StructTreeRoot') }) as PDFDict;
  const rootRef = doc.context.register(rootObj);
  const docChildRefs: PDFRef[] = [];

  const figureRefsByPage: PDFRef[][] = [];

  for (const pageSpec of pages) {
    const page = doc.addPage([pageSpec.width, pageSpec.height]);

    const docElementObj = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document') }) as PDFDict;
    const docElementRef = doc.context.register(docElementObj);
    docElementObj.set(PDFName.of('P'), rootRef);
    docElementObj.set(PDFName.of('Pg'), page.ref);
    docChildRefs.push(docElementRef);

    const childRefs: PDFRef[] = [];
    const figureRefs: PDFRef[] = [];
    let content = '';

    for (const el of pageSpec.elements) {
      const dict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(el.tag) }) as PDFDict;
      dict.set(PDFName.of('P'), docElementRef);
      dict.set(PDFName.of('Pg'), page.ref);
      dict.set(PDFName.of('K'), PDFNumber.of(el.mcid));
      if (el.altText !== undefined) {
        dict.set(PDFName.of('Alt'), PDFString.of(el.altText));
      }
      const ref = doc.context.register(dict);
      childRefs.push(ref);
      if (el.tag === 'Figure') figureRefs.push(ref);

      // Top-left -> PDF bottom-left for the `re` operator's own (x, y) corner.
      const pdfY = pageSpec.height - el.bbox.y - el.bbox.height;
      content += `/P <</MCID ${el.mcid}>> BDC\n`;
      content += `${el.bbox.x} ${pdfY} ${el.bbox.width} ${el.bbox.height} re f\n`;
      if (el.text !== undefined) {
        content += `BT (${el.text}) Tj ET\n`;
      }
      content += 'EMC\n';
    }

    docElementObj.set(PDFName.of('K'), doc.context.obj(childRefs as unknown as (PDFRef | PDFDict | PDFArray)[]));
    writePageContent(doc, doc.getPageCount(), content);
    figureRefsByPage.push(figureRefs);
  }

  rootObj.set(PDFName.of('K'), doc.context.obj(docChildRefs as unknown as (PDFRef | PDFDict | PDFArray)[]));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);

  return { doc, figureRefsByPage };
}

describe('findMultiPanelFigureClusters', () => {
  it('groups two similar-size nearby panels under a shared caption', async () => {
    const { doc } = await buildTaggedDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 40 } },
          { tag: 'Figure', mcid: 1, bbox: { x: 60, y: 50, width: 40, height: 40 } },
          { tag: 'Caption', mcid: 2, bbox: { x: 10, y: 20, width: 90, height: 15 }, text: 'FIGURE 1' },
        ],
      },
    ]);

    const clusters = await findMultiPanelFigureClusters(doc);

    expect(clusters).toHaveLength(1);
    expect(clusters[0].figureRefs).toHaveLength(2);
    expect(clusters[0].groupCaptionText).toBe('FIGURE 1');
    expect(clusters[0].panelLabels).toEqual(['', '']);
  });

  it('does not group two adjacent similar-size panels with no findable caption', async () => {
    const { doc } = await buildTaggedDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 40 } },
          { tag: 'Figure', mcid: 1, bbox: { x: 60, y: 50, width: 40, height: 40 } },
        ],
      },
    ]);

    const clusters = await findMultiPanelFigureClusters(doc);

    expect(clusters).toHaveLength(0);
  });

  it('excludes a panel that already has alt text from the candidate set', async () => {
    const { doc } = await buildTaggedDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 40 }, altText: 'Already described' },
          { tag: 'Figure', mcid: 1, bbox: { x: 60, y: 50, width: 40, height: 40 } },
          { tag: 'Caption', mcid: 2, bbox: { x: 10, y: 20, width: 90, height: 15 }, text: 'FIGURE 1' },
        ],
      },
    ]);

    const clusters = await findMultiPanelFigureClusters(doc);

    // Only one candidate remains once the already-described panel is
    // excluded -- never enough on its own to form a group.
    expect(clusters).toHaveLength(0);
  });

  it('excludes a same-parent size outlier via the area-ratio filter', async () => {
    const { doc } = await buildTaggedDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 20, height: 20 } },
          { tag: 'Figure', mcid: 1, bbox: { x: 35, y: 50, width: 20, height: 20 } },
          // A full-page-sized sibling under the SAME parent -- a large
          // background Figure and a cluster of small icon Figures can
          // genuinely share one struct parent.
          { tag: 'Figure', mcid: 2, bbox: { x: 10, y: 100, width: 150, height: 150 } },
          { tag: 'Caption', mcid: 3, bbox: { x: 10, y: 20, width: 45, height: 15 }, text: 'FIGURE 2' },
        ],
      },
    ]);

    const clusters = await findMultiPanelFigureClusters(doc);

    expect(clusters).toHaveLength(1);
    expect(clusters[0].figureRefs).toHaveLength(2);
    expect(clusters[0].groupCaptionText).toBe('FIGURE 2');
  });

  it('gives each panel its own nearby label, distinct from the shared group caption', async () => {
    const { doc } = await buildTaggedDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 40 } },
          { tag: 'Figure', mcid: 1, bbox: { x: 60, y: 50, width: 40, height: 40 } },
          { tag: 'Caption', mcid: 2, bbox: { x: 10, y: 20, width: 90, height: 15 }, text: 'FIGURE 3' },
          { tag: 'Caption', mcid: 3, bbox: { x: 10, y: 110, width: 40, height: 10 }, text: 'A' },
          { tag: 'Caption', mcid: 4, bbox: { x: 60, y: 110, width: 40, height: 10 }, text: 'B' },
        ],
      },
    ]);

    const clusters = await findMultiPanelFigureClusters(doc);

    expect(clusters).toHaveLength(1);
    expect(clusters[0].groupCaptionText).toBe('FIGURE 3');
    expect(clusters[0].panelLabels).toEqual(['A', 'B']);
  });

  it('respects the page range and does not scan pages outside it', async () => {
    const { doc } = await buildTaggedDocument([
      { width: 200, height: 300, elements: [] },
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 40 } },
          { tag: 'Figure', mcid: 1, bbox: { x: 60, y: 50, width: 40, height: 40 } },
          { tag: 'Caption', mcid: 2, bbox: { x: 10, y: 20, width: 90, height: 15 }, text: 'FIGURE 1' },
        ],
      },
    ]);

    const restricted = await findMultiPanelFigureClusters(doc, { start: 1, end: 1 });
    expect(restricted).toHaveLength(0);

    const full = await findMultiPanelFigureClusters(doc, { start: 1, end: 2 });
    expect(full).toHaveLength(1);
    expect(full[0].pageNumber).toBe(2);
  });
});
