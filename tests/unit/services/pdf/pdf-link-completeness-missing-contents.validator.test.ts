/**
 * PdfLinkCompletenessValidator -- native MATTERHORN-28-004 detection for an
 * EXISTING /Link annotation with no /Contents. Distinct from this
 * validator's other checks (which are all about text that never became a
 * real link at all): this is about a link that already exists but carries
 * no accessible description.
 *
 * Previously only ever surfaced by pdfa11y, an optional external validator
 * not configured in this platform's own staging environment -- see this
 * check's own doc comment in pdf-link-completeness.validator.ts for the
 * full incident. Native detection closes that gap unconditionally.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFHexString } from 'pdf-lib';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';

async function runLinks(buildDoc: (doc: PDFDocument) => void): Promise<import('../../../../src/services/audit/base-audit.service').AuditIssue[]> {
  const src = await PDFDocument.create();
  src.addPage([400, 600]);
  buildDoc(src);
  const buffer = Buffer.from(await src.save());
  const report = await pdfAuditService.runAuditFromBuffer(buffer, `link-missing-contents-${Date.now()}-${Math.random()}`, 'test.pdf', 'custom', ['links']);
  return report.issues.filter(i => i.code === 'MATTERHORN-28-004');
}

describe('PdfLinkCompletenessValidator -- MATTERHORN-28-004 (existing Link, no /Contents)', () => {
  it('flags a Link annotation with no /Contents at all', async () => {
    let registeredRef!: import('pdf-lib').PDFRef;
    const issues = await runLinks((doc) => {
      registeredRef = doc.context.register(
        doc.context.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Link'),
          Rect: doc.context.obj([100, 400, 300, 420]),
        })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([registeredRef]));
    });

    expect(issues.length).toBe(1);
    expect(issues[0].pageNumber).toBe(1);
    expect(issues[0].category).toBe('links');
    expect(issues[0].matterhornCheckpoint).toBe('28-004');
    // boundingBox is top-left-origin; PDF /Rect [100,400,300,420] on a
    // 600pt-tall page -> x:100, y:600-420=180, width:200, height:20 (same
    // y-flip convention setLinkAltText's own positional match inverts).
    expect(issues[0].boundingBox).toMatchObject({ x: 100, y: 180, width: 200, height: 20, pageWidth: 400, pageHeight: 600 });
    // Sole /Annots entry -> index 0 -- the direct handle setLinkAltText and
    // analyzeLinkMissingContents resolve by instead of positional matching.
    // objNum/gen (the annotation's own indirect-object identity) is also
    // captured now -- buildIssueFingerprint's stable-across-re-audit key
    // for this code (see that function's own doc comment for why annotIndex
    // alone isn't enough).
    expect(issues[0].linkMissingContentsRef).toEqual({
      annotIndex: 0,
      objNum: registeredRef.objectNumber,
      gen: registeredRef.generationNumber,
    });
  });

  it('flags a Link annotation with an empty-string /Contents the same as missing', async () => {
    const issues = await runLinks((doc) => {
      const linkRef = doc.context.register(
        doc.context.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Link'),
          Rect: doc.context.obj([100, 400, 300, 420]),
          Contents: PDFHexString.fromText(''),
        })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([linkRef]));
    });

    expect(issues.length).toBe(1);
  });

  it('does not flag a Link annotation that already has a real /Contents', async () => {
    const issues = await runLinks((doc) => {
      const linkRef = doc.context.register(
        doc.context.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Link'),
          Rect: doc.context.obj([100, 400, 300, 420]),
          Contents: PDFHexString.fromText('Link to https://example.com'),
        })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([linkRef]));
    });

    expect(issues.length).toBe(0);
  });

  it('does not flag a non-Link annotation (e.g. a Popup) with no /Contents', async () => {
    const issues = await runLinks((doc) => {
      const popupRef = doc.context.register(
        doc.context.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Popup'),
          Rect: doc.context.obj([100, 400, 300, 420]),
        })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([popupRef]));
    });

    expect(issues.length).toBe(0);
  });

  it('reports two undescribed Link annotations on the same page as two separate, positionally distinct issues', async () => {
    const issues = await runLinks((doc) => {
      const linkRef1 = doc.context.register(
        doc.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: doc.context.obj([100, 400, 300, 420]) })
      );
      const linkRef2 = doc.context.register(
        doc.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: doc.context.obj([100, 300, 300, 320]) })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([linkRef1, linkRef2]));
    });

    expect(issues.length).toBe(2);
    const ys = issues.map(i => i.boundingBox!.y).sort((a, b) => a - b);
    expect(ys).toEqual([180, 280]);
    // Each issue's annotIndex matches its own annotation's real position in
    // /Annots (linkRef1 at index 0, linkRef2 at index 1) -- not interchangeable,
    // and not just "a" distinct index per issue.
    const byY = new Map(issues.map(i => [i.boundingBox!.y, i.linkMissingContentsRef?.annotIndex]));
    expect(byY.get(180)).toBe(0);
    expect(byY.get(280)).toBe(1);
  });

  it('declines (no issue, no crash) when the Link annotation has no /Rect', async () => {
    const issues = await runLinks((doc) => {
      const linkRef = doc.context.register(
        doc.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link') })
      );
      doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([linkRef]));
    });

    expect(issues.length).toBe(0);
  });
});
