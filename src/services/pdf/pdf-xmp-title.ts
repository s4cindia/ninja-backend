/**
 * XMP dc:title reader, for comparing against the Info dictionary's /Title
 * (pdf-structure.validator.ts's title checks). Same read as
 * epub-from-pdf/tagged-pdf-tree-reader.ts's own local readXmp/readXmpTitle
 * (not imported from there: that module's helpers are local to its own
 * struct-tree read and not exported).
 */

import { PDFDict, PDFName, PDFRawStream, PDFStream, decodePDFRawStream, type PDFDocument } from 'pdf-lib';

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();

function readXmpXml(catalog: PDFDict): string | null {
  try {
    const meta = catalog.lookup(PDFName.of('Metadata'));
    if (!(meta instanceof PDFStream)) return null;
    const bytes = meta instanceof PDFRawStream ? decodePDFRawStream(meta).decode() : meta.getContents();
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * The XMP dc:title value, or null if there's no XMP metadata stream, no
 * dc:title entry, or the dc:title element has no rdf:li (e.g. an empty
 * rdf:Alt). The rdf:li search is bounded to the dc:title element's own
 * contents so it can never pick up an unrelated rdf:li from elsewhere in
 * the XMP packet (e.g. dc:creator's rdf:Seq) when dc:title is empty.
 */
export function readXmpDocTitle(pdfLibDoc: PDFDocument): string | null {
  const xml = readXmpXml(pdfLibDoc.catalog);
  if (!xml) return null;
  const block = /<dc:title>([\s\S]*?)<\/dc:title>/i.exec(xml);
  if (!block) return null;
  const m = /<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(block[1]);
  return m ? unescapeXml(m[1]) || null : null;
}
