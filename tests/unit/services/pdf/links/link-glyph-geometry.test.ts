/**
 * Link creation where the printed text and the drawn glyphs disagree:
 * rotated text (the annotation rectangle would miss the glyphs), a row that
 * takes in a larger heading from the other column (the rectangle would
 * cover the line above), and text inside a span with /ActualText (splitting
 * it would leave the replacement text on only part of the glyphs).
 * Synthetic pdfjs-shaped items and pdf-lib fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray } from 'pdf-lib';
import { buildPageText, type PdfjsContentItem } from '../../../../../src/services/pdf/links/page-lines';
import { findUriCandidates } from '../../../../../src/services/pdf/links/uri-candidates';
import { pdfStructureWriterService } from '../../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../../src/services/audit/base-audit.service';

const CHAR_W = 0.5; // advance per character, in font sizes

function item(str: string, fs: number, x: number, y: number, rotated = false): PdfjsContentItem {
  const transform = rotated ? [0, fs, -fs, 0, x, y] : [fs, 0, 0, fs, x, y];
  return { str, transform, width: str.length * CHAR_W * fs };
}
function mc(mcid: number, ...items: PdfjsContentItem[]): PdfjsContentItem[] {
  return [{ type: 'beginMarkedContentProps', tag: 'P', id: `p1R_mc${mcid}` }, ...items, { type: 'endMarkedContent' }];
}

describe('findUriCandidates on text not drawn upright', () => {
  const LINE = 'See https://example.com/page for details.';

  it('upright text: auto', () => {
    const c = findUriCandidates(buildPageText(mc(0, item(LINE, 10, 50, 700)), 612));
    expect(c[0]).toMatchObject({ confidence: 'auto', reason: 'complete-mid-line' });
  });

  it('text rotated 90 degrees: guidance only, because its rectangle would miss the glyphs', () => {
    const c = findUriCandidates(buildPageText(mc(0, item(LINE, 10, 300, 100, true)), 612));
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ url: 'https://example.com/page', confidence: 'guidance', reason: 'glyph-position-mismatch' });
  });

  it('a wrapped DOI with one rotated piece: guidance only', () => {
    const items = [
      item('Doe, A. (2019). Title. https://doi.org/10.1234/', 10, 50, 700),
      item('abcd.5678', 10, 50, 686, true),
      item('Roe, B. (2020). Next.', 10, 50, 672),
    ];
    const c = findUriCandidates(buildPageText(mc(0, ...items), 612));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'glyph-position-mismatch' });
  });
});

describe('fragment rectangle height', () => {
  it('comes from the address line itself, not from a larger heading the row takes in from the other column', () => {
    // A 12pt heading in the left column, 3.7pt above the 9pt address line in
    // the right column: close enough to share one row.
    const items = [
      ...mc(0, item('Heading', 12, 48, 520.6)),
      ...mc(1, item('Support group: https://example.org', 9, 324, 516.9)),
    ];
    const c = findUriCandidates(buildPageText(items, 612));
    expect(c).toHaveLength(1);
    const [, y0, , y1] = c[0].fragments[0].rect;
    expect(y0).toBeCloseTo(516.9 - 0.25 * 9, 5);
    expect(y1).toBeCloseTo(516.9 + 0.85 * 9, 5);
  });
});

describe('fixLinkMissingAnnotation inside a span with /ActualText', () => {
  const URL = 'https://example.com/a-page';

  async function buildDoc(content: string): Promise<{ doc: PDFDocument }> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const font = doc.context.register(doc.context.obj({ Type: PDFName.of('Font'), Subtype: PDFName.of('Type1'), BaseFont: PDFName.of('Helvetica') }));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font } }));
    writePageContent(doc, 1, content);
    const pRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: [0] }));
    const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [pRef] }));
    doc.context.lookup(pRef, PDFDict).set(PDFName.of('P'), rootRef);
    doc.context.lookup(rootRef, PDFDict).set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, [pRef]] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
    return { doc };
  }

  function issue(): AuditIssue {
    return {
      id: 'link-completeness-1', source: 'link-completeness-validator', severity: 'minor', code: 'LINK-MISSING-ANNOTATION',
      message: 'm', category: 'links', pageNumber: 1,
      linkCompletenessData: {
        url: URL, confidence: 'auto', reason: 'complete-mid-line', key: `uri:${URL}#0`,
        fragments: [{ text: URL, ordinal: 0, occurrences: 1, rect: [100, 600, 300, 612] as [number, number, number, number] }],
      },
    } as AuditIssue;
  }

  it('without /ActualText the link is made (control)', async () => {
    const { doc } = await buildDoc(`/P <</MCID 0>> BDC BT\n/F1 12 Tf\n[(See ${URL} here.)]TJ\nET EMC`);
    expect(pdfStructureWriterService.fixLinkMissingAnnotation(doc, issue()).success).toBe(true);
  });

  it.each([
    ['on the span itself', `/P <</MCID 0 /ActualText (See the page here.)>> BDC BT\n/F1 12 Tf\n[(See ${URL} here.)]TJ\nET EMC`],
    ['on an enclosing span', `/P <</MCID 0>> BDC /Span <</ActualText (See the page here.)>> BDC BT\n/F1 12 Tf\n[(See ${URL} here.)]TJ\nET EMC EMC`],
  ])('with /ActualText %s it declines and leaves the page as it was', async (_label, content) => {
    const { doc } = await buildDoc(content);
    const before = decodePageContent(doc, 1);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(doc, issue());
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ActualText/);
    expect(decodePageContent(doc, 1)).toBe(before);
    const annots = doc.getPage(0).node.get(PDFName.of('Annots'));
    expect(annots instanceof PDFArray ? annots.size() : 0).toBe(0);
  });

  // The single-rectangle path (an issue without matcher fragments; also
  // the route cross-reference and TOC links take) splices through
  // applyLinkSplice.
  function bboxIssue(): AuditIssue {
    return {
      id: 'link-completeness-2', source: 'link-completeness-validator', severity: 'minor', code: 'LINK-MISSING-ANNOTATION',
      message: 'm', category: 'links', pageNumber: 1,
      linkCompletenessData: { url: URL },
      boundingBox: { x: 100, y: 180, width: 200, height: 12, pageWidth: 612, pageHeight: 792 },
    } as AuditIssue;
  }

  it.each([
    ['its own operator (clean path)', `/P <</MCID 0>> BDC BT\n/F1 12 Tf\n(See )Tj\n(${URL})Tj\n( here.)Tj\nET EMC`, true],
    ['its own operator inside /ActualText', `/P <</MCID 0 /ActualText (See the page here.)>> BDC BT\n/F1 12 Tf\n(See )Tj\n(${URL})Tj\n( here.)Tj\nET EMC`, false],
    ['a shared operand inside /ActualText', `/P <</MCID 0 /ActualText (See the page here.)>> BDC BT\n/F1 12 Tf\n[(See ${URL} here.)]TJ\nET EMC`, false],
  ])('single-rectangle path, address in %s', async (_label, content, made) => {
    const { doc } = await buildDoc(content);
    const before = decodePageContent(doc, 1);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(doc, bboxIssue());
    expect(r.success).toBe(made);
    if (!made) {
      expect(r.error).toMatch(/ActualText/);
      expect(decodePageContent(doc, 1)).toBe(before);
    }
  });
});
