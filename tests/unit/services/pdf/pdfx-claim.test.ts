/**
 * Stale PDF/X claim detection and removal (QC Theme E, F-18). Synthetic
 * documents only: an Info dictionary with the GTS_PDFX keys and an XMP packet
 * (FlateDecode-compressed, as InDesign writes it) carrying the claim in both
 * element and attribute form, next to properties that must survive.
 */
import { describe, it, expect } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFString, decodePDFRawStream } from 'pdf-lib';
import { findPdfXClaims, hasPdfXClaim, stripPdfXClaims } from '../../../../src/services/pdf/pdfx-claim';

const XMP = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">A Book</rdf:li></rdf:Alt></dc:title>
    </rdf:Description>
    <rdf:Description rdf:about="" xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/">
      <pdfxid:GTS_PDFXVersion>PDF/X-1:2001</pdfxid:GTS_PDFXVersion>
    </rdf:Description>
    <rdf:Description rdf:about="" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/" pdfx:GTS_PDFXConformance="PDF/X-1a:2001" pdfx:Custom="keep">
    </rdf:Description>
    <rdf:Description rdf:about="" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">
      <pdfuaid:part>1</pdfuaid:part>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

async function build(opts: { info?: boolean; xmp?: boolean } = { info: true, xmp: true }): Promise<{ doc: PDFDocument; xmpRef?: PDFRef }> {
  const doc = await PDFDocument.create();
  doc.addPage();
  if (opts.info) {
    const info = doc.context.lookup(doc.context.trailerInfo.Info as PDFRef) as PDFDict;
    info.set(PDFName.of('GTS_PDFXVersion'), PDFString.of('PDF/X-1:2001'));
    info.set(PDFName.of('GTS_PDFXConformance'), PDFString.of('PDF/X-1a:2001'));
  }
  let xmpRef: PDFRef | undefined;
  if (opts.xmp) {
    const stream = doc.context.flateStream(Buffer.from(XMP, 'utf8'), { Type: 'Metadata', Subtype: 'XML' });
    xmpRef = doc.context.register(stream);
    doc.catalog.set(PDFName.of('Metadata'), xmpRef);
  }
  return { doc, xmpRef };
}

function xmpText(doc: PDFDocument): string {
  const s = doc.context.lookup(doc.catalog.get(PDFName.of('Metadata')) as PDFRef);
  const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as unknown as { getContents(): Uint8Array }).getContents();
  return Buffer.from(bytes).toString('utf8');
}

describe('findPdfXClaims', () => {
  it('finds the Info keys and both XMP forms in a compressed packet', async () => {
    const { doc } = await build();
    const c = findPdfXClaims(doc);
    expect(c.infoKeys.sort()).toEqual(['GTS_PDFXConformance', 'GTS_PDFXVersion']);
    expect(c.xmpProperties.sort()).toEqual(['pdfx:GTS_PDFXConformance', 'pdfxid:GTS_PDFXVersion']);
    expect(hasPdfXClaim(doc)).toBe(true);
  });

  it('reports nothing for a document with no claim', async () => {
    const { doc } = await build({});
    expect(findPdfXClaims(doc)).toEqual({ infoKeys: [], xmpProperties: [] });
    expect(hasPdfXClaim(doc)).toBe(false);
  });
});

describe('stripPdfXClaims', () => {
  it('removes the claim and keeps every other property, at the same object number', async () => {
    const { doc, xmpRef } = await build();
    const r = stripPdfXClaims(doc);
    expect(r.success).toBe(true);
    expect(r.removed.sort()).toEqual([
      'Info GTS_PDFXConformance', 'Info GTS_PDFXVersion', 'XMP pdfx:GTS_PDFXConformance', 'XMP pdfxid:GTS_PDFXVersion',
    ]);
    expect(hasPdfXClaim(doc)).toBe(false);

    const xml = xmpText(doc);
    expect(xml).not.toMatch(/GTS_PDFX/);
    expect(xml).toContain('<pdfuaid:part>1</pdfuaid:part>');
    expect(xml).toContain('A Book');
    expect(xml).toContain('pdfx:Custom="keep"');
    expect(xml).toContain('<?xpacket end="w"?>');
    expect((doc.catalog.get(PDFName.of('Metadata')) as PDFRef).objectNumber).toBe(xmpRef!.objectNumber);
  });

  it('is idempotent', async () => {
    const { doc } = await build();
    stripPdfXClaims(doc);
    expect(stripPdfXClaims(doc)).toEqual({ success: true, removed: [] });
  });

  it('handles a claim in the Info dictionary only (no XMP)', async () => {
    const { doc } = await build({ info: true });
    expect(stripPdfXClaims(doc).removed.sort()).toEqual(['Info GTS_PDFXConformance', 'Info GTS_PDFXVersion']);
    expect(hasPdfXClaim(doc)).toBe(false);
  });

  it('survives save and reload', async () => {
    const { doc } = await build();
    stripPdfXClaims(doc);
    const reloaded = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    expect(hasPdfXClaim(reloaded)).toBe(false);
    expect(xmpText(reloaded)).toContain('<pdfuaid:part>1</pdfuaid:part>');
  });
});
