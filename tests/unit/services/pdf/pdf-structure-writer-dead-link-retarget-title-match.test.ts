/**
 * Regression coverage for resolveTocRowDestination's title-text/heading
 * matching and its decision rule (retarget only when the /PageLabels match
 * and the heading-text match agree, or one is unambiguous and the other
 * doesn't contradict it). See fixDeadLinkRetarget's own doc comment for why
 * this exists alongside the plain /PageLabels path: a Contents entry's own
 * numbering format genuinely can differ from the heading it names, and a
 * short generic heading ("Overview", "Summary") genuinely can repeat across
 * unrelated sections, so both need real coverage here.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, StandardFonts } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function deadLinkIssue(pageNumber: number, annotIndex: number): AuditIssue {
  return {
    id: 'dead-link-1', source: 'link-destination-validator', severity: 'moderate',
    code: 'LINK-ANNOTATION-NO-TARGET', message: 'no action, no destination',
    wcagCriteria: ['2.4.4'], category: 'links', pageNumber,
    deadLinkRetargetData: { annotIndex },
  } as AuditIssue;
}

/** A Contents row (title span, then one bare-MCID label span) on page 1 --
 *  raw content, no pdfjs needed for the row side. */
function writeTocRow(doc: PDFDocument, title: string, label: string, labelX: number, labelY: number): void {
  const content =
    `/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 100 ${labelY} Tm\n(${title}) Tj\nET EMC\n` +
    `/P <</MCID 1>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 ${labelX} ${labelY} Tm\n(${label}) Tj\nET EMC`;
  writePageContent(doc, 1, content);
}

function annotAt(doc: PDFDocument, x: number, y: number): void {
  const annotDict = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [x - 10, y - 3, x + 20, y + 10] });
  const annotRef = doc.context.register(annotDict);
  doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
}

function pageLabelsDict(doc: PDFDocument, start: number, firstNum: number) {
  return doc.context.obj({ Nums: [start, { S: PDFName.of('D'), St: firstNum }] });
}

/**
 * Builds a doc with a Contents row + dead Link annotation on page 1, draws
 * real text (no ActualText -- forces resolveRealHeadingInfo's pdfjs path,
 * same proven approach pdf-structure-writer-bookmark-real-text.test.ts
 * already uses) on each given heading page, then reloads once so every
 * drawn BT..ET block can be wrapped in real BDC/MCID marked content and
 * bound to an H1 struct element -- the doc returned is the one to pass to
 * fixDeadLinkRetarget AND to build the ParsedPDF from (same object
 * identity, so page /ref object numbers line up for both).
 */
async function buildDoc(opts: {
  pageCount: number;
  row: { title: string; label: string; x: number; y: number };
  pageLabels?: { start: number; firstNum: number };
  headingPages: Array<{ pageIndex: number; text: string }>;
}): Promise<PDFDocument> {
  const draft = await PDFDocument.create();
  for (let i = 0; i < opts.pageCount; i++) draft.addPage([400, 800]);
  writeTocRow(draft, opts.row.title, opts.row.label, opts.row.x, opts.row.y);
  annotAt(draft, opts.row.x, opts.row.y);
  if (opts.pageLabels) {
    const ref = draft.context.register(pageLabelsDict(draft, opts.pageLabels.start, opts.pageLabels.firstNum));
    draft.catalog.set(PDFName.of('PageLabels'), ref);
  }
  const font = await draft.embedFont(StandardFonts.Helvetica);
  for (const h of opts.headingPages) {
    draft.getPage(h.pageIndex).drawText(h.text, { x: 50, y: 700, size: 14, font });
  }

  const doc = await PDFDocument.load(await draft.save());
  const headingRefs: PDFRef[] = [];
  for (const h of opts.headingPages) {
    let content = decodePageContent(doc, h.pageIndex + 1) ?? '';
    content = content.replace(/BT[\s\S]*?ET/, (block) => `/P <</MCID 99>> BDC\n${block}\nEMC`);
    writePageContent(doc, h.pageIndex + 1, content);
    headingRefs.push(doc.context.register(doc.context.obj({ S: PDFName.of('H1'), Pg: doc.getPage(h.pageIndex).ref, K: 99 })));
  }
  if (headingRefs.length > 0) {
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: headingRefs }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  }
  return doc;
}

async function toParsedPdf(doc: PDFDocument): Promise<ParsedPDF> {
  return pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'fixture.pdf');
}

function resolvedDestPageIndex(doc: PDFDocument): number | null {
  const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
  const annot = doc.context.lookup(annots.get(0), PDFDict);
  const action = annot.get(PDFName.of('A'));
  if (!(action instanceof PDFDict)) return null;
  const dest = action.get(PDFName.of('D'));
  if (!(dest instanceof PDFArray)) return null;
  const pageRef = dest.get(0) as PDFRef;
  return doc.getPages().findIndex((p) => p.ref.objectNumber === pageRef.objectNumber);
}

describe('resolveTocRowDestination -- title/heading matching', () => {
  it('resolves via a normalized heading match when the row\'s own numbering prefix differs from the heading\'s format', async () => {
    const doc = await buildDoc({
      pageCount: 4,
      row: { title: '3.2 Overview', label: '99', x: 300, y: 700 }, // no /PageLabels at all -- byLabel inconclusive
      headingPages: [{ pageIndex: 2, text: 'Overview' }], // the real heading carries no numbering prefix at all
    });

    const parsedPdf = await toParsedPdf(doc);
    try {
      const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0), parsedPdf);
      expect(result.success).toBe(true);
      expect(resolvedDestPageIndex(doc)).toBe(2);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });

  it('trusts a unique /PageLabels match over an ambiguous (multi-page) generic heading match', async () => {
    const doc = await buildDoc({
      pageCount: 6,
      row: { title: 'Overview', label: '10', x: 300, y: 700 },
      pageLabels: { start: 0, firstNum: 9 }, // page index 1 -> "10"
      headingPages: [
        { pageIndex: 3, text: 'Overview' },
        { pageIndex: 5, text: 'Overview' },
      ],
    });

    const parsedPdf = await toParsedPdf(doc);
    try {
      const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0), parsedPdf);
      expect(result.success).toBe(true);
      expect(resolvedDestPageIndex(doc)).toBe(1); // the /PageLabels page, not either ambiguous heading match
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });

  it('declines when a unique /PageLabels match and a unique, different heading match genuinely disagree', async () => {
    const doc = await buildDoc({
      pageCount: 6,
      row: { title: 'Overview', label: '10', x: 300, y: 700 },
      pageLabels: { start: 0, firstNum: 9 }, // page index 1 -> "10"
      headingPages: [{ pageIndex: 4, text: 'Overview' }], // the ONLY heading match -- a different page
    });

    const parsedPdf = await toParsedPdf(doc);
    try {
      const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0), parsedPdf);
      expect(result.success).toBe(false);
      const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
      const annot = doc.context.lookup(annots.get(0), PDFDict);
      expect(annot.get(PDFName.of('A'))).toBeUndefined(); // left untouched
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  });
});
