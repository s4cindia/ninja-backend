/**
 * figureLabelPieces counts each MCID once: a P and the Spans inside it are
 * not separate labels, so a parent never repeats its children's text and a
 * figure with two printed labels does not pass the three-label minimum.
 * Labels are invented compass words.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFDict, PDFName, PDFNull, type PDFObject, type PDFRef } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { extractFigureOverlaidLabels, figureLabelPieces } from '../../../../src/services/pdf/ai-analysis.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { extractStructureTagsForPage } from '../../../../src/services/pdf/structure-tag-inventory.service';
import { buildLabelLongDescription } from '../../../../src/services/pdf/alt-label-long-description';

const PAGE_HEIGHT = 800;
const FIGURE_MCID = 5;

/** A line of 10 pt text with its own MCID, starting at (x, y). */
const line = (tag: string, mcid: number, x: number, y: number, text: string) =>
  `/${tag} <</MCID ${mcid} >>BDC\nBT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${text})Tj ET\nEMC\n`;

const HEADER_MCID = 9;

/**
 * A Figure drawing a frame (its own MCID 5) and a P of one Span per label
 * inside the frame. `nested`: the P is the Figure's child; otherwise it is
 * the Figure's sibling, lying inside its region. `offPage`: the P also
 * marks MCID 9 on a second page, and this page's MCID 9 is a header line
 * well above the frame.
 */
async function labelledFigure(labels: string[], nested: boolean, offPage = false) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, PAGE_HEIGHT]);
  writePageContent(
    doc,
    1,
    `/Figure <</MCID ${FIGURE_MCID} >>BDC\n50 250 400 400 re S\nEMC\n` +
      labels.map((text, i) => line('Span', i, 100 + i * 120, 500, text)).join('') +
      (offPage ? line('P', HEADER_MCID, 100, 760, 'Page Top') : ''),
  );
  const secondPage = offPage ? doc.addPage([600, PAGE_HEIGHT]) : undefined;
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document') }));
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, P: documentRef }));
  const pRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, P: nested ? figureRef : documentRef }));
  const spanRefs = labels.map((_, i) => doc.context.register(doc.context.obj({ S: PDFName.of('Span'), Pg: page.ref, K: i, P: pRef })));
  const offPageRef = secondPage ? [doc.context.obj({ Type: PDFName.of('MCR'), Pg: secondPage.ref, MCID: HEADER_MCID })] : [];
  (doc.context.lookup(pRef) as PDFDict).set(PDFName.of('K'), doc.context.obj([...spanRefs, ...offPageRef]));
  const headerRef = offPage
    ? doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: HEADER_MCID, P: documentRef }))
    : undefined;
  (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(nested ? [FIGURE_MCID, pRef] : [FIGURE_MCID]));
  const documentKids = nested ? [figureRef] : [figureRef, pRef];
  (doc.context.lookup(documentRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(headerRef ? [headerRef, ...documentKids] : documentKids));

  const byMcid: PDFObject[] = [];
  const put = (mcid: number, ref: PDFRef) => {
    while (byMcid.length <= mcid) byMcid.push(PDFNull);
    byMcid[mcid] = ref;
  };
  spanRefs.forEach((ref, i) => put(i, ref));
  put(FIGURE_MCID, figureRef);
  if (headerRef) put(HEADER_MCID, headerRef);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef, ParentTree: doc.context.obj({ Nums: [0, doc.context.obj(byMcid)] }) });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  return doc;
}

const issue = {
  element: `figure_p1_mc${FIGURE_MCID}`,
  pageNumber: 1,
  boundingBox: { x: 50, y: PAGE_HEIGHT - 650, width: 400, height: 400 },
};

describe('figureLabelPieces reads each MCID once', () => {
  it.each([
    ['inside the Figure', true],
    ['beside the Figure, within its region', false],
  ])('a P of two Spans %s gives exactly its two labels', async (_where, nested) => {
    const doc = await labelledFigure(['North', 'South'], nested);

    const pieces = figureLabelPieces(doc, issue);

    expect(pieces.map((p) => p.text).join(', ')).toBe('North, South');
    // Two printed labels: below the three-label minimum, so no long description is built.
    expect(buildLabelLongDescription(pieces, 1000)).toBeNull();
  });

  it('an element continuing onto another page adds none of that page\'s MCIDs read here', async () => {
    const doc = await labelledFigure(['North', 'South'], false, true);

    const pieces = figureLabelPieces(doc, issue);

    // The P's off-page MCID 9 would read this page's header line as a label.
    expect(pieces.map((p) => p.text).join(', ')).toBe('North, South');
  });

  it('three Spans still give three labels and a long description', async () => {
    const doc = await labelledFigure(['North', 'South', 'East'], true);

    const pieces = figureLabelPieces(doc, issue);

    expect(pieces.map((p) => p.text)).toEqual(['North', 'South', 'East']);
    expect(buildLabelLongDescription(pieces, 1000)).toBe('Labels, top to bottom: North, South, East.');
  });
});

describe('leafMcidsOnPage keeps only references to the page', () => {
  it('drops an MCR and a nested element on another page, keeps unmarked content, and reads them on theirs', async () => {
    const doc = await PDFDocument.create();
    const page1 = doc.addPage([600, PAGE_HEIGHT]);
    const page2 = doc.addPage([600, PAGE_HEIGHT]);
    const span2 = doc.context.obj({ S: PDFName.of('Span'), Pg: page2.ref, K: 3 });
    const span1 = doc.context.obj({ S: PDFName.of('Span'), K: 4 });
    const el = doc.context.obj({
      S: PDFName.of('P'),
      Pg: page1.ref,
      K: [0, doc.context.obj({ Type: PDFName.of('MCR'), Pg: page2.ref, MCID: 9 }), span2, span1, doc.context.obj({ Type: PDFName.of('MCR'), MCID: 1 })],
    });

    expect(pdfStructureWriterService.leafMcidsOnPage(doc, el, 1)).toEqual([0, 4, 1]);
    expect(pdfStructureWriterService.leafMcidsOnPage(doc, el, 2)).toEqual([9, 3]);
    expect(pdfStructureWriterService.leafMcidsOnPage(doc, el, 3)).toEqual([]);
  });

  it('a context label read for the Figure leaves out the other page\'s MCID', async () => {
    const doc = await labelledFigure(['North', 'South'], false, true);
    const figureBox = extractStructureTagsForPage(doc, 1).find((t) => t.tag === 'Figure')!.bbox;

    const labels = extractFigureOverlaidLabels(doc, 1, figureBox, 'contained');

    expect(labels.join(' ')).toContain('North');
    expect(labels.join(' ')).not.toContain('Page Top');
  });
});
