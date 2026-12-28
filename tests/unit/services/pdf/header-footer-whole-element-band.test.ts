/**
 * The header/footer writer artifacts an element only when the whole element
 * is page furniture: every one of its MCIDs inside the band, read at apply
 * time. A candidate is found by its first MCID's top alone, so a body
 * paragraph whose first line touches the band can qualify; it must be
 * declined, on both the fixed-text and the varying-text issue.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { findVaryingHeaderFooterCandidates, occurrenceWithinBand } from '../../../../src/services/pdf/header-footer-varying-content';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// Page 400 x 600: the header band starts at 528, the footer band ends at 60.
const PAGE: [number, number] = [400, 600];

type Code = 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT' | 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT';

function issueFor(code: Code, region: 'header' | 'footer', element: string): AuditIssue {
  return {
    id: 'issue-1',
    source: 'pdf-header-footer-content',
    severity: 'minor',
    code,
    message: 'test',
    element,
    context: `Region: ${region}; Pages: 1`,
    matterhornCheckpoint: '01-001',
    matterhornHow: 'H',
  } as AuditIssue;
}

/** One page, one /P element holding `mcids`, drawn by `content`; returns the doc and the element's ref. */
async function buildDoc(content: string, mcids: number[]): Promise<{ doc: PDFDocument; elementRef: PDFRef; parentRef: PDFRef }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage(PAGE);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, content);
  const elementRef = doc.context.register(doc.context.obj({
    Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: doc.context.obj(mcids),
  }));
  const parentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [elementRef] }));
  doc.context.lookup(elementRef, PDFDict).set(PDFName.of('P'), parentRef);
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [parentRef] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  const slots = Array.from({ length: Math.max(...mcids) + 1 }, () => elementRef);
  doc.context.lookup(rootRef, PDFDict).set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, slots] }));
  return { doc, elementRef, parentRef };
}

const kids = (doc: PDFDocument, ref: PDFRef): PDFRef[] => {
  const k = doc.context.lookup(ref, PDFDict).get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray().filter((x): x is PDFRef => x instanceof PDFRef) : [];
};

describe('header/footer writer: whole element in the band', () => {
  for (const code of ['HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT', 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT'] as const) {
    it(`declines a body paragraph whose first line touches the header band (${code})`, async () => {
      // One MCID: its first line at 540 (in the band), then two more lines down into the body.
      const content =
        '/P <</MCID 0>> BDC BT 1 0 0 1 60 540 Tm (Alpha)Tj 0 -14 Td (beta)Tj 0 -14 Td (gamma)Tj ET EMC\n';
      const { doc, elementRef, parentRef } = await buildDoc(content, [0]);

      const candidates = await findVaryingHeaderFooterCandidates(doc);
      expect(candidates).toHaveLength(1); // the first-line rule alone still finds it
      expect(candidates[0].region).toBe('header');

      const result = await pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent(doc, issueFor(code, 'header', 'alphabetagamma'), candidates);

      expect(result.success).toBe(false);
      expect(result.error).toContain('outside the header band');
      expect(kids(doc, parentRef).map((r) => r.objectNumber)).toEqual([elementRef.objectNumber]);
      expect(decodePageContent(doc, 1)).toBe(content);
    });

    it(`declines an element with one MCID in the footer band and another in the body (${code})`, async () => {
      const content =
        '/P <</MCID 0>> BDC BT 1 0 0 1 60 40 Tm (Alpha)Tj ET EMC\n' +
        '/P <</MCID 1>> BDC BT 1 0 0 1 60 300 Tm (beta)Tj ET EMC\n';
      const { doc, parentRef, elementRef } = await buildDoc(content, [0, 1]);

      const result = await pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent(doc, issueFor(code, 'footer', 'alphabeta'));

      expect(result.success).toBe(false);
      expect(result.error).toContain('outside the footer band');
      expect(kids(doc, parentRef).map((r) => r.objectNumber)).toEqual([elementRef.objectNumber]);
    });

    it(`still artifacts a running head wholly inside the band (${code})`, async () => {
      const content =
        '/Span <</MCID 0>> BDC BT 1 0 0 1 60 550 Tm (Ru)Tj ET EMC\n' +
        '/Span <</MCID 1>> BDC BT 1 0 0 1 90 550 Tm (nning Head)Tj ET EMC\n';
      const { doc, parentRef } = await buildDoc(content, [0, 1]);

      const result = await pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent(doc, issueFor(code, 'header', 'running head'));

      expect(result.success).toBe(true);
      expect(kids(doc, parentRef)).toHaveLength(0);
      expect(decodePageContent(doc, 1)).toContain('/Artifact BMC');
    });
  }

  it('occurrenceWithinBand is false for an MCID with no geometry, or no MCIDs', () => {
    const content = '/Span <</MCID 0>> BDC BT 1 0 0 1 60 550 Tm (A)Tj ET EMC\n';

    expect(occurrenceWithinBand(content, [0], 'header', 600)).toBe(true);
    expect(occurrenceWithinBand(content, [0, 7], 'header', 600)).toBe(false);
    expect(occurrenceWithinBand(content, [], 'header', 600)).toBe(false);
    expect(occurrenceWithinBand(content, [0], 'footer', 600)).toBe(false);
  });
});
