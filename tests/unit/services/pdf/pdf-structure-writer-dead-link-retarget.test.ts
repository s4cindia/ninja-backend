/**
 * Regression coverage for fixDeadLinkRetarget -- retargets an EXISTING
 * Link annotation's own /A in place (no new annotation, no content-stream
 * splice) for LINK-ANNOTATION-NO-TARGET / LINK-ANNOTATION-EXTERNAL-FILE-
 * TARGET. See that method's own doc comment for the two resolution paths
 * (a matching Contents-page row via /PageLabels or a chapter/section
 * heading match, then the GoToR's own /D as a last resort) and the real
 * corpus measurement behind their ordering.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFString, PDFHexString, PDFNumber } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function deadLinkIssue(
  pageNumber: number,
  deadLinkRetargetData: NonNullable<AuditIssue['deadLinkRetargetData']>,
  code: 'LINK-ANNOTATION-NO-TARGET' | 'LINK-ANNOTATION-EXTERNAL-FILE-TARGET' = 'LINK-ANNOTATION-NO-TARGET',
): AuditIssue {
  return {
    id: 'dead-link-1',
    source: 'link-destination-validator',
    severity: 'moderate',
    code,
    message: 'Link annotation has no action and no destination',
    wcagCriteria: ['2.4.4'],
    category: 'links',
    pageNumber,
    deadLinkRetargetData,
  } as AuditIssue;
}

/** A /D entry [start, {S, St}] -- St is the label value for page index `start`, incrementing by 1 per page after it. */
function pageLabelsDict(doc: PDFDocument, start: number, firstNum: number): PDFDict {
  return doc.context.obj({ Nums: [start, { S: PDFName.of('D'), St: firstNum }] }) as unknown as PDFDict;
}

async function buildDoc(opts: {
  pageCount?: number;
  annotRect: [number, number, number, number];
  annotAction?: Record<string, unknown>;
  tocRowContent?: string;
  pageLabels?: { start: number; firstNum: number };
  heading?: { text: string; pageIndex: number; level?: number };
}): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const pageCount = opts.pageCount ?? 3;
  for (let i = 0; i < pageCount; i++) doc.addPage([612, 792]);

  if (opts.tocRowContent) writePageContent(doc, 1, opts.tocRowContent);

  const annotDict = doc.context.obj({
    Type: 'Annot', Subtype: 'Link', Rect: opts.annotRect,
    ...(opts.annotAction ? { A: doc.context.obj(opts.annotAction) } : {}),
  });
  const annotRef = doc.context.register(annotDict);
  doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));

  if (opts.pageLabels) {
    const pageLabelsRef = doc.context.register(pageLabelsDict(doc, opts.pageLabels.start, opts.pageLabels.firstNum));
    doc.catalog.set(PDFName.of('PageLabels'), pageLabelsRef);
  }

  if (opts.heading) {
    const headingRef = doc.context.register(doc.context.obj({
      S: PDFName.of(`H${opts.heading.level ?? 1}`),
      Pg: doc.getPage(opts.heading.pageIndex).ref,
      K: 0,
      ActualText: PDFHexString.fromText(opts.heading.text),
    }));
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [headingRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  }

  return doc;
}

/** A row whose title is "Chapter 3 ..." and whose trailing label "47" sits at (550, 700) -- same row shape toc-entry-extractor.ts's own real samples use (title span(s), then one bare-MCID label span). */
const TOC_ROW_CONTENT =
  '/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 100 700 Tm\n(Chapter 3 Some Title) Tj\nET EMC\n' +
  '/P <</MCID 1>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 550 700 Tm\n(47) Tj\nET EMC';

describe('fixDeadLinkRetarget', () => {
  it('retargets via a matching Contents-page row resolved through /PageLabels', async () => {
    const doc = await buildDoc({
      annotRect: [545, 695, 565, 710],
      tocRowContent: TOC_ROW_CONTENT,
      pageLabels: { start: 0, firstNum: 46 }, // page index 0 -> "46", index 1 -> "47", index 2 -> "48"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0 })
    );

    expect(result.success).toBe(true);
    expect(result.after).toContain('Contents-page entry');

    const annot = doc.context.lookup(doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).get(0), PDFDict);
    const action = annot.get(PDFName.of('A'));
    expect(action).toBeInstanceOf(PDFDict);
    expect((action as PDFDict).get(PDFName.of('S'))?.toString()).toBe('/GoTo');
    const dest = (action as PDFDict).get(PDFName.of('D')) as PDFArray;
    expect(dest.get(0)).toEqual(doc.getPage(1).ref); // label "47" -> page index 1
  });

  it('falls back to a chapter heading match when /PageLabels cannot resolve the row\'s label', async () => {
    const doc = await buildDoc({
      annotRect: [545, 695, 565, 710],
      tocRowContent: TOC_ROW_CONTENT,
      heading: { text: 'Chapter 3: Some Title', pageIndex: 2 },
      // no pageLabels at all -- forces the chapter/section fallback
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0 })
    );

    expect(result.success).toBe(true);
    const annot = doc.context.lookup(doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).get(0), PDFDict);
    const dest = ((annot.get(PDFName.of('A')) as PDFDict).get(PDFName.of('D'))) as PDFArray;
    expect(dest.get(0)).toEqual(doc.getPage(2).ref);
  });

  it('retargets an existing /GoToR action to the resolved internal page, replacing the external action', async () => {
    const doc = await buildDoc({
      annotRect: [545, 695, 565, 710],
      annotAction: { Type: 'Action', S: 'GoToR', F: PDFString.of('other.pdf'), D: [PDFNumber.of(0), PDFName.of('Fit')] },
      tocRowContent: TOC_ROW_CONTENT,
      pageLabels: { start: 0, firstNum: 46 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0, externalDestPageIndex: 0 }, 'LINK-ANNOTATION-EXTERNAL-FILE-TARGET')
    );

    expect(result.success).toBe(true);
    expect(result.before).toContain('GoToR');
    const annot = doc.context.lookup(doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).get(0), PDFDict);
    const action = annot.get(PDFName.of('A')) as PDFDict;
    expect(action.get(PDFName.of('S'))?.toString()).toBe('/GoTo');
    const dest = action.get(PDFName.of('D')) as PDFArray;
    // Resolved via the Contents-row match (label "47" -> page index 1), NOT
    // the GoToR's own raw /D index (0) -- that raw index is never trusted
    // (see fixDeadLinkRetarget's own doc comment for the real-corpus evidence).
    expect(dest.get(0)).toEqual(doc.getPage(1).ref);
  });

  // The GoToR action's own /D page index is never trusted as a direct
  // same-document page reference, even in bounds -- real measurement
  // against a real corpus document showed it is authored against the
  // ORIGINAL, separate per-chapter file's own numbering, not this
  // document's. See
  // fixDeadLinkRetarget's own doc comment for the two independent checks
  // (raw bounds-check, then a per-chapter-file offset calibration) that
  // confirmed this.
  it('declines (does not fall back to the GoToR\'s own raw destination) when no Contents-page row matches', async () => {
    const doc = await buildDoc({
      annotRect: [10, 10, 30, 20], // far from any row -- no TOC content on this page at all
      annotAction: { Type: 'Action', S: 'GoToR', F: PDFString.of('other.pdf'), D: [PDFNumber.of(2), PDFName.of('Fit')] },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0, externalDestPageIndex: 2 }, 'LINK-ANNOTATION-EXTERNAL-FILE-TARGET')
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('never trusted directly');
    const annot = doc.context.lookup(doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).get(0), PDFDict);
    expect((annot.get(PDFName.of('A')) as PDFDict).get(PDFName.of('S'))?.toString()).toBe('/GoToR'); // left untouched
  });

  it('declines when neither a Contents-page row nor an in-bounds GoToR destination resolves', async () => {
    const doc = await buildDoc({ annotRect: [10, 10, 30, 20] });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0 })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('declining');
  });

  it('declines when deadLinkRetargetData.annotIndex no longer resolves to a /Link annotation', async () => {
    const doc = await buildDoc({ annotRect: [10, 10, 30, 20] });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 5 })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('annotIndex=5');
  });

  it('declines cleanly when the issue has no deadLinkRetargetData', async () => {
    const doc = await buildDoc({ annotRect: [10, 10, 30, 20] });
    const issue = deadLinkIssue(1, { annotIndex: 0 });
    delete (issue as { deadLinkRetargetData?: unknown }).deadLinkRetargetData;

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, issue);

    expect(result.success).toBe(false);
    expect(result.error).toContain('deadLinkRetargetData');
  });

  it('declines cleanly when the issue has no pageNumber', async () => {
    const doc = await buildDoc({ annotRect: [10, 10, 30, 20] });
    const issue = deadLinkIssue(1, { annotIndex: 0 });
    delete (issue as { pageNumber?: unknown }).pageNumber;

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, issue);

    expect(result.success).toBe(false);
    expect(result.error).toContain('pageNumber');
  });

  it('removes a stale /Dest when retargeting, leaving only the new /A', async () => {
    const doc = await buildDoc({
      annotRect: [545, 695, 565, 710],
      tocRowContent: TOC_ROW_CONTENT,
      pageLabels: { start: 0, firstNum: 46 },
    });
    const annotRef = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).get(0) as PDFRef;
    doc.context.lookup(annotRef, PDFDict).set(PDFName.of('Dest'), doc.context.obj([doc.getPage(2).ref, PDFName.of('Fit')]));

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(
      doc, deadLinkIssue(1, { annotIndex: 0 })
    );

    expect(result.success).toBe(true);
    const annot = doc.context.lookup(annotRef, PDFDict);
    expect(annot.get(PDFName.of('Dest'))).toBeUndefined();
  });
});
