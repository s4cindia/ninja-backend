/**
 * Regression coverage for fixDeadLinkRetarget's resolution-signal decision
 * logic: the Contents-row match (findTocRowForAnnotation +
 * resolveTocRowDestination) is PRIMARY; the file's own printed-page
 * arithmetic (resolveGoToROffsetDestination) is used only as a
 * corroborating cross-check, never as its own resolution path when it
 * disagrees with a real row match. Confirmed real: on a real corpus
 * document, the offset-arithmetic rule alone lands on the wrong physical
 * page in roughly a fifth of the cases it resolves (some files carry a
 * constant bias -- a handful of inserted/unnumbered pages right after the
 * file's own zero-point that the arithmetic never accounts for; others are
 * genuinely non-linear) -- see fixDeadLinkRetarget's and
 * resolveGoToROffsetDestination's own doc comments. Synthetic fixtures
 * only; see pdf-structure-writer-dead-link-retarget-continuation-and-
 * proximity.test.ts for the row-matcher's own three strategies and
 * pdf-structure-writer-dead-link-retarget.test.ts for the original
 * single-line match these all build on.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFString } from 'pdf-lib';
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

function span(mcid: number, x: number, y: number, text: string): string {
  return `/P <</MCID ${mcid}>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 ${x} ${y} Tm\n(${text}) Tj\nET EMC\n`;
}

interface AnnotSpec {
  rect: [number, number, number, number];
  /** Omit for a plain no-target annotation; present for a GoToR link. */
  goToR?: { file: string; offset: number };
}

async function buildDoc(opts: {
  pageCount: number;
  content: string;
  annots: AnnotSpec[];
  pageLabels: { start: number; firstNum: number };
}): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < opts.pageCount; i++) doc.addPage([612, 792]);
  writePageContent(doc, 1, opts.content);

  const annotRefs = opts.annots.map((spec) => {
    const dict: Record<string, unknown> = { Type: 'Annot', Subtype: 'Link', Rect: spec.rect };
    if (spec.goToR) {
      // F must be a real PDF string (a file specification), not a Name --
      // context.obj() converts a bare JS string to PDFName by default,
      // which getLinkExternalFileName correctly refuses to treat as a file name.
      dict.A = { S: PDFName.of('GoToR'), F: PDFString.of(spec.goToR.file), D: [spec.goToR.offset] };
    }
    return doc.context.register(doc.context.obj(dict));
  });
  doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj(annotRefs));

  const ref = doc.context.register(pageLabelsDict(doc, opts.pageLabels.start, opts.pageLabels.firstNum));
  doc.catalog.set(PDFName.of('PageLabels'), ref);
  return doc;
}

function destPageIndexFor(doc: PDFDocument, annotIndex: number): number | null {
  const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
  const annot = doc.context.lookup(annots.get(annotIndex), PDFDict);
  const action = annot.get(PDFName.of('A'));
  if (!(action instanceof PDFDict)) return null;
  const dest = action.get(PDFName.of('D'));
  if (!(dest instanceof PDFArray)) return null;
  const pageRef = dest.get(0);
  if (!(pageRef instanceof PDFRef)) return null;
  return doc.getPages().findIndex((p) => p.ref.objectNumber === pageRef.objectNumber);
}

const FILE = 'chapter-a.pdf';

describe('fixDeadLinkRetarget -- row match vs. offset arithmetic decision logic', () => {
  it('resolves when the row match and the offset arithmetic independently agree on the same page', async () => {
    // Anchor row "12" (D=0) establishes chapter-a.pdf's own zero-point.
    // Test row "14" sits at a real, separate Contents row; the test
    // annotation's own D=2 offset (12 + 2 = 14) agrees with it exactly.
    const content =
      span(0, 550, 700, '12') +
      span(1, 550, 689, '14');
    const doc = await buildDoc({
      pageCount: 3,
      content,
      annots: [
        { rect: [545, 695, 565, 705], goToR: { file: FILE, offset: 0 } },
        { rect: [545, 684, 565, 694], goToR: { file: FILE, offset: 2 } },
      ],
      pageLabels: { start: 0, firstNum: 12 }, // index0->"12", index1->"13", index2->"14"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 1));
    expect(result.success).toBe(true);
    expect(destPageIndexFor(doc, 1)).toBe(2);
  });

  it('resolves via the row match alone when there is no GoToR action to cross-check at all', async () => {
    const content = span(0, 550, 700, '14');
    const doc = await buildDoc({
      pageCount: 3,
      content,
      annots: [{ rect: [545, 695, 565, 705] }], // no /A -- LINK-ANNOTATION-NO-TARGET shape
      pageLabels: { start: 0, firstNum: 12 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 0));
    expect(result.success).toBe(true);
    expect(destPageIndexFor(doc, 0)).toBe(2);
  });

  it('declines when the row match and the offset arithmetic disagree on the target page', async () => {
    // Anchor row "12" (D=0). Test row "16" is a real, separate Contents
    // row the test annotation's rect sits exactly on -- but its own D=4
    // offset (12 + 4 = 16) would also land on "16"... instead give it D=2
    // (12 + 2 = 14, a DIFFERENT real page) so the two signals genuinely
    // disagree rather than one of them simply not resolving.
    const content =
      span(0, 550, 700, '12') +
      span(1, 550, 689, '16');
    const doc = await buildDoc({
      pageCount: 5,
      content,
      annots: [
        { rect: [545, 695, 565, 705], goToR: { file: FILE, offset: 0 } },
        { rect: [545, 684, 565, 694], goToR: { file: FILE, offset: 2 } },
      ],
      pageLabels: { start: 0, firstNum: 12 }, // index0->"12" .. index4->"16"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 1));
    expect(result.success).toBe(false);
    const annots = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
    const annot = doc.context.lookup(annots.get(1), PDFDict);
    const action = annot.get(PDFName.of('A'));
    // Declined -- the original (wrong-file) GoToR action must be left alone, not overwritten with a guess.
    expect(action instanceof PDFDict && action.get(PDFName.of('S'))?.toString()).toBe('/GoToR');
  });

  it('declines when a file carries a constant offset bias against its own anchor, even though the row match itself is unambiguous', async () => {
    // Mirrors the real-corpus failure mode: a file whose /D=0 anchor is
    // real and consistent can still have later offsets land on the wrong
    // printed page by a constant amount (a few inserted/unnumbered pages
    // right after the anchor that the flat "anchor + offset" arithmetic
    // never accounts for). Anchor "12" (D=0); the real target row is "15",
    // but this file's own D=3 offset (12 + 3 = 15) is bias-shifted here to
    // D=5 (12 + 5 = 17) to simulate that constant +2 drift landing on a
    // different real page than the row itself names.
    const content =
      span(0, 550, 700, '12') +
      span(1, 550, 689, '15');
    const doc = await buildDoc({
      pageCount: 6,
      content,
      annots: [
        { rect: [545, 695, 565, 705], goToR: { file: FILE, offset: 0 } },
        { rect: [545, 684, 565, 694], goToR: { file: FILE, offset: 5 } },
      ],
      pageLabels: { start: 0, firstNum: 12 }, // index0->"12" .. index5->"17"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 1));
    expect(result.success).toBe(false);
  });

  it('resolves via the offset arithmetic alone when no row match exists, corroborated by the printed label directly under the annotation', async () => {
    // Anchor row "12" (D=0) at y=700. A SEPARATE printed label "15" at
    // y=690 is real text on the page but deliberately not wrapped as its
    // own annotation target -- the test annotation's rect sits far away in
    // X (no span under it at all) and just outside the page's own
    // row-to-row proximity tolerance in Y, so findTocRowForAnnotation
    // returns null for it via all three of its own strategies, while the
    // independent, row-grouping-free nearest-line read still finds "15".
    const content =
      span(0, 550, 700, '12') +
      span(1, 550, 690, '15');
    const doc = await buildDoc({
      pageCount: 4,
      content,
      annots: [
        { rect: [545, 695, 565, 705], goToR: { file: FILE, offset: 0 } },
        { rect: [50, 678, 60, 688], goToR: { file: FILE, offset: 3 } }, // 12 + 3 = 15
      ],
      pageLabels: { start: 0, firstNum: 12 }, // index0->"12" .. index3->"15"
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 1));
    expect(result.success).toBe(true);
    expect(destPageIndexFor(doc, 1)).toBe(3);
  });

  it('declines via the offset arithmetic alone when no row match exists and the printed label nearby does not confirm it', async () => {
    // Same shape as the previous test, but the test annotation's own
    // offset (12 + 2 = 14) does not match the nearby printed label ("15")
    // at all -- no corroboration, so it must decline rather than trust the
    // arithmetic on its own.
    const content =
      span(0, 550, 700, '12') +
      span(1, 550, 690, '15');
    const doc = await buildDoc({
      pageCount: 4,
      content,
      annots: [
        { rect: [545, 695, 565, 705], goToR: { file: FILE, offset: 0 } },
        { rect: [50, 678, 60, 688], goToR: { file: FILE, offset: 2 } }, // 12 + 2 = 14, but the nearby label says 15
      ],
      pageLabels: { start: 0, firstNum: 12 },
    });

    const result = await pdfStructureWriterService.fixDeadLinkRetarget(doc, deadLinkIssue(1, 1));
    expect(result.success).toBe(false);
  });
});
