/**
 * EPUB-from-certified-PDF, 5b-3: the conformance claim, written at release.
 *
 * The converter never claims conformance (design §6.3): dcterms:conformsTo
 * and a11y:certifiedBy are written only when a Team Leader releases an EPUB
 * whose checks passed. This rewrites ONLY the package document's metadata:
 *   - dcterms:conformsTo  EPUB Accessibility 1.1 - WCAG 2.2 Level AA (Q7)
 *   - a11y:certifiedBy    the tenant's certifying organisation
 *   - a11y:certifierCredential, when the tenant set one
 *   - dcterms:modified    the release time
 * Any earlier values of those properties are replaced, never duplicated.
 * Every other file keeps its exact bytes, and `mimetype` stays the first,
 * uncompressed entry. The caller re-runs EPUBCheck on the result.
 */

import JSZip from 'jszip';

/** Q7: build to WCAG 2.2 AA, claim it once the checks confirm it. */
export const EPUB_CONFORMANCE_CLAIM = 'EPUB Accessibility 1.1 - WCAG 2.2 Level AA';

export class EpubStampError extends Error {
  constructor(readonly code: 'NOT_AN_EPUB' | 'OPF_NOT_FOUND' | 'OPF_METADATA_NOT_FOUND', message: string) {
    super(message);
    this.name = 'EpubStampError';
  }
}

export interface AccessibilityClaim {
  conformsTo: string;
  certifiedBy: string;
  certifierCredential?: string | null;
  modified: Date;
}

const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CLAIM_PROPERTIES = ['dcterms:conformsTo', 'a11y:certifiedBy', 'a11y:certifierCredential'];

/** The OPF with the claim written into its metadata (exported for tests). */
export function stampPackageDocument(opf: string, claim: AccessibilityClaim): string {
  const open = /<metadata\b[^>]*>/.exec(opf);
  const closeAt = opf.indexOf('</metadata>');
  if (!open || closeAt < open.index) {
    throw new EpubStampError('OPF_METADATA_NOT_FOUND', 'The EPUB package document has no <metadata> element.');
  }
  const start = open.index + open[0].length;
  let metadata = opf.slice(start, closeAt);

  // Drop earlier claims (with the refinements that point at them, if any had ids).
  const removedIds: string[] = [];
  for (const property of CLAIM_PROPERTIES) {
    const re = new RegExp(`[ \\t]*<meta\\b[^>]*\\bproperty="${property}"[^>]*>[\\s\\S]*?</meta>[ \\t]*\\r?\\n?`, 'g');
    metadata = metadata.replace(re, (m) => {
      const id = /\bid="([^"]+)"/.exec(m)?.[1];
      if (id) removedIds.push(id);
      return '';
    });
  }
  for (const id of removedIds) {
    const re = new RegExp(`[ \\t]*<meta\\b[^>]*\\brefines="#${id}"[^>]*>[\\s\\S]*?</meta>[ \\t]*\\r?\\n?`, 'g');
    metadata = metadata.replace(re, '');
  }

  const modified = claim.modified.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const modifiedRe = /(<meta\b[^>]*\bproperty="dcterms:modified"[^>]*>)[^<]*(<\/meta>)/;
  metadata = modifiedRe.test(metadata)
    ? metadata.replace(modifiedRe, `$1${modified}$2`)
    : `${metadata}  <meta property="dcterms:modified">${modified}</meta>\n`;

  const indent = /\n([ \t]+)<(?:dc:|meta\b)/.exec(metadata)?.[1] ?? '    ';
  const lines = [
    `<meta property="dcterms:conformsTo">${escapeXml(claim.conformsTo)}</meta>`,
    `<meta property="a11y:certifiedBy">${escapeXml(claim.certifiedBy)}</meta>`,
    ...(claim.certifierCredential?.trim()
      ? [`<meta property="a11y:certifierCredential">${escapeXml(claim.certifierCredential.trim())}</meta>`]
      : []),
  ];
  const trimmed = metadata.replace(/\s*$/, '');
  const closingIndent = /\n([ \t]*)$/.exec(metadata)?.[1] ?? '  ';
  metadata = `${trimmed}\n${lines.map((l) => indent + l).join('\n')}\n${closingIndent}`;

  return opf.slice(0, start) + metadata + opf.slice(closeAt);
}

/** Returns a new EPUB with the claim in its package document; every other entry is unchanged. */
export async function stampAccessibilityClaim(epub: Buffer, claim: AccessibilityClaim): Promise<Buffer> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(epub);
  } catch {
    throw new EpubStampError('NOT_AN_EPUB', 'The file is not a readable EPUB (zip) archive.');
  }
  const container = await zip.file('META-INF/container.xml')?.async('string');
  const opfPath = container ? /<rootfile\b[^>]*\bfull-path="([^"]+)"/.exec(container)?.[1] : undefined;
  const opfEntry = opfPath ? zip.file(opfPath) : null;
  if (!opfPath || !opfEntry) throw new EpubStampError('OPF_NOT_FOUND', 'The EPUB has no package document.');

  const stampedOpf = stampPackageDocument(await opfEntry.async('string'), claim);

  const out = new JSZip();
  const mimetype = zip.file('mimetype');
  if (mimetype) out.file('mimetype', await mimetype.async('uint8array'), { compression: 'STORE' });
  for (const entry of Object.values(zip.files)) {
    if (entry.name === 'mimetype') continue;
    if (entry.dir) {
      out.folder(entry.name);
      continue;
    }
    const content = entry.name === opfPath ? stampedOpf : await entry.async('uint8array');
    out.file(entry.name, content, { compression: 'DEFLATE', date: entry.date });
  }
  return out.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}
