/**
 * figureLabelPieces counts each MCID once: a P and the Spans inside it are
 * not separate labels, so a parent never repeats its children's text and a
 * figure with two printed labels does not pass the three-label minimum.
 * Labels are invented compass words.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFDict, PDFName, PDFNull, type PDFObject, type PDFRef } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { figureLabelPieces } from '../../../../src/services/pdf/ai-analysis.service';
import { buildLabelLongDescription } from '../../../../src/services/pdf/alt-label-long-description';

const PAGE_HEIGHT = 800;
const FIGURE_MCID = 5;

/** A line of 10 pt text with its own MCID, starting at (x, y). */
const line = (tag: string, mcid: number, x: number, y: number, text: string) =>
  `/${tag} <</MCID ${mcid} >>BDC\nBT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${text})Tj ET\nEMC\n`;

/**
 * A Figure drawing a frame (its own MCID 5) and a P of one Span per label
 * inside the frame. `nested`: the P is the Figure's child; otherwise it is
 * the Figure's sibling, lying inside its region.
 */
async function labelledFigure(labels: string[], nested: boolean) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, PAGE_HEIGHT]);
  writePageContent(
    doc,
    1,
    `/Figure <</MCID ${FIGURE_MCID} >>BDC\n50 250 400 400 re S\nEMC\n` +
      labels.map((text, i) => line('Span', i, 100 + i * 120, 500, text)).join(''),
  );
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document') }));
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, P: documentRef }));
  const pRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, P: nested ? figureRef : documentRef }));
  const spanRefs = labels.map((_, i) => doc.context.register(doc.context.obj({ S: PDFName.of('Span'), Pg: page.ref, K: i, P: pRef })));
  (doc.context.lookup(pRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(spanRefs));
  (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(nested ? [FIGURE_MCID, pRef] : [FIGURE_MCID]));
  (doc.context.lookup(documentRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(nested ? [figureRef] : [figureRef, pRef]));

  const byMcid: PDFObject[] = [];
  const put = (mcid: number, ref: PDFRef) => {
    while (byMcid.length <= mcid) byMcid.push(PDFNull);
    byMcid[mcid] = ref;
  };
  spanRefs.forEach((ref, i) => put(i, ref));
  put(FIGURE_MCID, figureRef);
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

  it('three Spans still give three labels and a long description', async () => {
    const doc = await labelledFigure(['North', 'South', 'East'], true);

    const pieces = figureLabelPieces(doc, issue);

    expect(pieces.map((p) => p.text)).toEqual(['North', 'South', 'East']);
    expect(buildLabelLongDescription(pieces, 1000)).toBe('Labels, top to bottom: North, South, East.');
  });
});
