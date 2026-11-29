/**
 * Stale PDF/X conformance claims (QC Theme E, F-18).
 *
 * Print-ready sources from InDesign often declare PDF/X (e.g. PDF/X-1a:2001)
 * in the Info dictionary (GTS_PDFXVersion, GTS_PDFXConformance) and in XMP
 * (pdfxid:GTS_PDFXVersion, pdfx:GTS_PDFXVersion / GTS_PDFXConformance). Once
 * Ninja has remediated the file -- rewritten as PDF 1.7 with a structure tree
 * and a PDF/UA identifier -- that claim is no longer true: nothing re-validates
 * the output against PDF/X (PDF/X-1a, for one, is defined on PDF 1.3). T1
 * shipped claiming both PDF/UA-1 and PDF/X-1a:2001.
 *
 * Only the claim is removed. The OutputIntent (colour characterisation) is
 * left in place: it is harmless and still describes the colour data.
 */

import { PDFDict, PDFDocument, PDFName, PDFObject, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from 'pdf-lib';

export const PDFX_CLAIM_CODE = 'PDFX-CLAIM-STALE';

const INFO_KEYS = ['GTS_PDFXVersion', 'GTS_PDFXConformance'];
// Any namespace prefix: the conventional ones are pdfxid: and pdfx:.
const XMP_ELEMENT_RE = /<([A-Za-z_][\w.-]*):(GTS_PDFX(?:Version|Conformance))\b[^>]*?(?:\/>|>[\s\S]*?<\/\1:\2>)/g;
const XMP_ATTRIBUTE_RE = /\s([A-Za-z_][\w.-]*):(GTS_PDFX(?:Version|Conformance))\s*=\s*(?:"[^"]*"|'[^']*')/g;

export interface PdfXClaims {
  infoKeys: string[];
  /** XMP property names found, e.g. 'pdfxid:GTS_PDFXVersion'. */
  xmpProperties: string[];
}

function lookup(doc: PDFDocument, obj: PDFObject | undefined): PDFObject | undefined {
  return obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
}

function infoDict(doc: PDFDocument): PDFDict | undefined {
  const info = lookup(doc, doc.context.trailerInfo.Info as PDFObject | undefined);
  return info instanceof PDFDict ? info : undefined;
}

/** The document-level XMP packet, decoded through its own /Filter, or null. */
export function readXmp(doc: PDFDocument): { ref: PDFRef | null; xml: string } | null {
  const raw = doc.catalog.get(PDFName.of('Metadata'));
  const stream = lookup(doc, raw);
  let bytes: Uint8Array | null = null;
  if (stream instanceof PDFRawStream) bytes = decodePDFRawStream(stream).decode();
  else if (stream instanceof PDFStream) bytes = stream.getContents();
  if (!bytes) return null;
  return { ref: raw instanceof PDFRef ? raw : null, xml: Buffer.from(bytes).toString('utf8') };
}

function xmpMatches(xml: string): string[] {
  const out = new Set<string>();
  for (const m of xml.matchAll(XMP_ELEMENT_RE)) out.add(`${m[1]}:${m[2]}`);
  for (const m of xml.matchAll(XMP_ATTRIBUTE_RE)) out.add(`${m[1]}:${m[2]}`);
  return [...out];
}

export function findPdfXClaims(doc: PDFDocument): PdfXClaims {
  const info = infoDict(doc);
  const infoKeys = info ? INFO_KEYS.filter((k) => info.has(PDFName.of(k))) : [];
  let xmpProperties: string[] = [];
  try {
    const xmp = readXmp(doc);
    if (xmp) xmpProperties = xmpMatches(xmp.xml);
  } catch {
    // An undecodable XMP stream can't be inspected; the Info keys still count.
  }
  return { infoKeys, xmpProperties };
}

export function hasPdfXClaim(doc: PDFDocument): boolean {
  const c = findPdfXClaims(doc);
  return c.infoKeys.length > 0 || c.xmpProperties.length > 0;
}

export interface PdfXStripResult {
  success: boolean;
  removed: string[];
  error?: string;
}

/**
 * Removes the PDF/X claim: the Info keys, and the GTS_PDFX* properties in
 * XMP (element or attribute form). The XMP edit is textual and touches only
 * those properties, so every other property and the packet wrapper are kept
 * byte-for-byte; the new packet replaces the old stream at the same object
 * number, so no reference to it is left dangling. Idempotent.
 */
export function stripPdfXClaims(doc: PDFDocument): PdfXStripResult {
  const removed: string[] = [];

  const info = infoDict(doc);
  if (info) {
    for (const k of INFO_KEYS) {
      if (info.has(PDFName.of(k))) {
        info.delete(PDFName.of(k));
        removed.push(`Info ${k}`);
      }
    }
  }

  let xmp: { ref: PDFRef | null; xml: string } | null = null;
  try {
    xmp = readXmp(doc);
  } catch (err) {
    return { success: removed.length > 0, removed, error: `XMP not decodable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (xmp) {
    const found = xmpMatches(xmp.xml);
    if (found.length > 0) {
      const cleaned = xmp.xml.replace(XMP_ELEMENT_RE, '').replace(XMP_ATTRIBUTE_RE, '');
      const bytes = Buffer.from(cleaned, 'utf8');
      const stream = doc.context.stream(bytes, { Type: PDFName.of('Metadata'), Subtype: PDFName.of('XML'), Length: bytes.length });
      if (xmp.ref) doc.context.assign(xmp.ref, stream);
      else doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
      removed.push(...found.map((p) => `XMP ${p}`));
    }
  }

  return { success: true, removed };
}
