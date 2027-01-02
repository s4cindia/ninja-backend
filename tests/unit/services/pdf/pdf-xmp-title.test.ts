import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { readXmpDocTitle } from '../../../../src/services/pdf/pdf-xmp-title';

async function docWithXmp(xmlInner: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const xml = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
      ${xmlInner}
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
  const bytes = Buffer.from(xml, 'utf8');
  const stream = doc.context.stream(bytes, {
    Type: PDFName.of('Metadata'),
    Subtype: PDFName.of('XML'),
    Length: bytes.length,
  });
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  return doc;
}

describe('readXmpDocTitle', () => {
  it('reads the dc:title value from rdf:Alt/rdf:li', async () => {
    const doc = await docWithXmp(`
      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">The Silent Orchard</rdf:li></rdf:Alt></dc:title>
    `);
    expect(readXmpDocTitle(doc)).toBe('The Silent Orchard');
  });

  it('returns null for an empty rdf:Alt, and does not leak an unrelated rdf:li from elsewhere in the packet (Codex finding on #1195)', async () => {
    const doc = await docWithXmp(`
      <dc:title><rdf:Alt></rdf:Alt></dc:title>
      <dc:creator><rdf:Seq><rdf:li>Jane Doe</rdf:li></rdf:Seq></dc:creator>
    `);
    expect(readXmpDocTitle(doc)).toBeNull();
  });

  it('returns null when there is no dc:title element at all', async () => {
    const doc = await docWithXmp(`
      <dc:creator><rdf:Seq><rdf:li>Jane Doe</rdf:li></rdf:Seq></dc:creator>
    `);
    expect(readXmpDocTitle(doc)).toBeNull();
  });

  it('returns null when there is no Metadata stream at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    expect(readXmpDocTitle(doc)).toBeNull();
  });
});
