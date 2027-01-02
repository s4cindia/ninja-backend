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

/** The XMP dc:title value, or null if there's no XMP metadata stream or no dc:title entry. */
export function readXmpDocTitle(pdfLibDoc: PDFDocument): string | null {
  const xml = readXmpXml(pdfLibDoc.catalog);
  const m = xml ? /<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(xml) : null;
  return m ? unescapeXml(m[1]) || null : null;
}
