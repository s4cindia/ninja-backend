/**
 * Regression coverage for findTocRowForAnnotation's two additional matching
 * strategies beyond an exact label-origin-in-rect match. Confirmed real: a
 * per-chapter print-production file routinely gives each physical line of
 * a wrapped multi-line Contents-row title its own separate Link annotation,
 * even though the row's own trailing label only appears once, on the
 * title's LAST line -- a continuation line's own rect can be many lines
 * away from the row's own label origin. Separately, some Contents-page
 * rows have content (a dot-leader run) between the title and the label
 * with no marked-content tagging at all, so a Link annotation covering just
 * that gap has no span under it whatsoever. Both need a real document's own
 * observed structure (another row's own `mcids`, or another row's own line
 * spacing) to resolve safely, and both must still decline rather than guess
 * when that evidence is ambiguous or absent -- see fixDeadLinkRetarget's own
 * doc comment and pdf-structure-writer-dead-link-retarget.test.ts for the
 * original single-line match this extends.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function deadLinkIssue(pageNumber: number, annotIndex: number): AuditIssue {
  return {
    id: 'dead-link-1', source: 'link-destination-validator', severity: 'moderate',
    code: 'LINK-ANNOTATION-NO-TARGET', message: 'no action, no destination',
    wcagCriteria: ['2.4.4'], category: 'links', pageNumber,
    deadLinkRetargetData: { annotIndex },
  } as AuditIssue;
}

function pageLabelsDict(doc: PDFDocument, start: number, firstNum: number): PDFDict {
  return doc.context.obj({ Nums: [start, { S: PDFName.of('D'), St: firstNum }] }) as unknown as PDFDict;
}

async function buildDoc(opts: {
  pageCount?: number;
  content: string;
  annotRect: [number, number, number, number];
  pageLabels?: { start: number; firstNum: number };
}): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const pageCount = opts.pageCount ?? 3;
  for (let i = 0; i < pageCount; i++) doc.addPage([612, 792]);
  writePageContent(doc, 1, opts.content);

  const annotDict = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: opts.annotRect });
  const annotRef = doc.context.register(annotDict);
  doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));

  if (opts.pageLabels) {
    const ref = doc.context.register(pageLabelsDict(doc, opts.pageLabels.start, opts.pageLabels.firstNum));
    doc.catalog.set(PDFName.of('PageLabels'), ref);
  }
  return doc;
}

function span(mcid: number, x: number, y: number, text: string): string {
  return `/P <</MCID ${mcid}>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 ${x} ${y} Tm\n(${text}) Tj\nET EMC\n`;
}

function destPageIndex(doc: PDFDocument): number | null {
  const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
  const annot = doc.context.lookup(annots.get(0), PDFDict);
  const action = annot.get(PDFName.of('A'));
  if (!(action instanceof PDFDict)) return null;
  const dest = action.get(PDFName.of('D'));
  if (!(dest instanceof PDFArray)) return null;
  const pageRef = dest.get(0);
  if (!(pageRef instanceof PDFRef)) return null;
  return doc.getPages().findIndex((p) => p.ref.objectNumber === pageRef.objectNumber);
}

describe('findTocRowForAnnotation -- continuation line match', () => {
  it('resolves a wrapped title\'s continuation-line annotation via the row that owns its MCID', async () => {
    // Two-line wrapped title: line 1 (y=700) is title-only, line 2 (y=690)
    // carries the rest of the title AND the row's own trailing label "47".
    const content =
      span(0, 100, 700, 'Some') +
      span(1, 100, 690, 'Title') +
      span(2, 550, 690, '47');
    const doc = await buildDoc({
      content,
      annotRect: [90, 695, 180, 708], // covers only line 1 (MCID 0) -- nowhere near the label at (550, 690)
      pageLabels: { start: 0, firstNum: 46 }, // page index 0 -> "46", index 1 -> "47"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(true);
    expect(destPageIndex(doc)).toBe(1);
  });

  it('declines when the text under the annotation belongs to no closed row at all (ordinary paragraph text, not a Contents listing)', async () => {
    const content = span(0, 100, 700, 'Some paragraph text, not a Contents entry');
    const doc = await buildDoc({ content, annotRect: [90, 695, 300, 708] });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(false);
    const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
    const annot = doc.context.lookup(annots.get(0), PDFDict);
    expect(annot.get(PDFName.of('A'))).toBeUndefined();
  });

  it('declines when some other span under the SAME rect belongs to no closed row at all, even though another span in the rect does', async () => {
    // Row 0 (mcids [0,1,2]: two-line wrapped title "Foo"/"Title" plus its
    // own label "20") owns the continuation line at y=700. A fourth span at
    // the SAME y, "Stray", sits after row 0's own label closes it, so it
    // never becomes part of any row's mcids (no further label ever closes
    // it) -- it's unowned. A rect wide enough to cover both the owned
    // continuation span and the unowned stray span -- but not row 0's own
    // label, so exact-match can't resolve this first -- must not resolve
    // via row 0 just because ONE of its spans happens to match; the unowned
    // span is itself evidence this rect's content isn't fully understood.
    const content =
      span(0, 100, 700, 'Foo') + span(1, 100, 690, 'Title') + span(2, 550, 690, '20') + span(3, 300, 700, 'Stray');
    const doc = await buildDoc({
      content,
      annotRect: [90, 695, 350, 708], // covers (100,700) and (300,700); excludes the label at (550,690)
      pageLabels: { start: 0, firstNum: 19 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(false);
    const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
    const annot = doc.context.lookup(annots.get(0), PDFDict);
    expect(annot.get(PDFName.of('A'))).toBeUndefined();
  });
});

describe('findTocRowForAnnotation -- exact match nearest-candidate tie-break', () => {
  it('picks the row closest to the rect\'s own center when more than one row\'s label origin falls inside the margin-expanded rect, not whichever comes first in row order', async () => {
    // Real corpus shape: ~11pt row spacing with a ~10pt-tall rect and a 6pt
    // margin on both edges creates an effective ~22pt matching window --
    // wider than the real row spacing -- so a rect centered on the SECOND
    // row's own label still (correctly) also catches the FIRST row's label
    // inside its margin. Picking row order (what .find() used to do) would
    // silently return the first, wrong, row every time this happens.
    const content =
      span(0, 100, 700, 'Foo') + span(1, 550, 700, '20') +
      span(2, 100, 689, 'Bar') + span(3, 550, 689, '21');
    const doc = await buildDoc({
      content,
      annotRect: [545, 684, 565, 694], // centered almost exactly on the SECOND row's own label (550, 689)
      pageLabels: { start: 0, firstNum: 19 }, // index 0 -> "19", index 1 -> "20", index 2 -> "21"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(true);
    expect(destPageIndex(doc)).toBe(2); // label "21" (the second, closer row), not "20"
  });
});

describe('findTocRowForAnnotation -- same-line proximity match', () => {
  const twoRowContent =
    span(0, 100, 700, 'Foo') + span(1, 550, 700, '10') +
    span(2, 100, 680, 'Bar') + span(3, 550, 680, '11');

  it('resolves a dot-leader-gap annotation via the one row sharing its real line position', async () => {
    const doc = await buildDoc({
      content: twoRowContent,
      annotRect: [300, 695, 400, 705], // over the gap between title and label on the row at y=700, x range has no span at all
      pageLabels: { start: 0, firstNum: 9 }, // index 0 -> "9", index 1 -> "10", index 2 -> "11"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(true);
    expect(destPageIndex(doc)).toBe(1); // label "10" -> page index 1
  });

  it('declines when the gap sits ambiguously between two rows at half the real line spacing', async () => {
    const doc = await buildDoc({
      content: twoRowContent,
      annotRect: [300, 685, 400, 695], // centered at y=690 -- exactly 10pt from both rows (tolerance = half of the 20pt gap)
      pageLabels: { start: 0, firstNum: 9 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(false);
  });

  it('declines a same-Y annotation that sits nowhere near the matched row\'s own horizontal extent (e.g. a running head or margin note at the same height)', async () => {
    // Same two rows as above, but the rect sits far to the right of BOTH
    // rows' own content (title spans at x=100, labels at x=550) -- still
    // the single closest row in Y (exactly on row 0's own line, nowhere
    // near row 1's), but nothing about this rect actually relates to that
    // row's printed line. Y-proximity alone used to be enough to match it.
    const doc = await buildDoc({
      content: twoRowContent,
      annotRect: [700, 695, 800, 705], // same y-band as row 0 (y=700), far outside its x-range [100,550]
      pageLabels: { start: 0, firstNum: 9 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(false);
  });
});
