/**
 * EPUB-from-certified-PDF, 5b-3: the conformance claim, written at release;
 * Phase 2 (PR F): with the confirmed publication and accessibility metadata.
 *
 * The converter never claims conformance (design §6.3): dcterms:conformsTo
 * and a11y:certifiedBy are written only when a Team Leader releases an EPUB
 * whose checks passed. This rewrites ONLY the package document's metadata:
 *   - dcterms:conformsTo  EPUB Accessibility 1.1 - WCAG 2.2 Level AA (Q7)
 *   - a11y:certifiedBy    the tenant's certifying organisation
 *   - a11y:certifierCredential, when the tenant set one
 *   - dcterms:modified    the release time
 * and, with the release metadata (PR F):
 *   - dc:creator(s) and dc:publisher, as confirmed on the job
 *   - schema:accessibilityHazard, the confirmed list
 *   - schema:accessMode / accessModeSufficient / accessibilityFeature,
 *     re-derived from what the EPUB's files contain
 *     (epub-accessibility-metadata.ts), so nothing is claimed the content
 *     doesn't support
 *   - schema:accessibilitySummary: the operator's text as typed, else the
 *     generated one (regenerated from the content, hazards confirmed)
 * Any earlier values of those properties are replaced, never duplicated,
 * with the refinements that point at them; stamping twice gives the same
 * package document.
 * Every other file keeps its exact bytes, and `mimetype` stays the first,
 * uncompressed entry. The caller re-runs EPUBCheck on the result.
 */

import JSZip from 'jszip';
import { createHash } from 'crypto';
import {
  accessModesFor,
  accessibilityFeaturesFor,
  generatedAccessibilitySummary,
  scanEpubContent,
  type ContentFacts,
} from './epub-accessibility-metadata';

/** Q7: build to WCAG 2.2 AA, claim it once the checks confirm it. */
export const EPUB_CONFORMANCE_CLAIM = 'EPUB Accessibility 1.1 - WCAG 2.2 Level AA';

export class EpubStampError extends Error {
  constructor(readonly code: 'NOT_AN_EPUB' | 'OPF_NOT_FOUND' | 'OPF_METADATA_NOT_FOUND' | 'HAZARDS_NOT_STATED', message: string) {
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

/** The confirmed values the release writes (PR F). */
export interface ReleaseMetadata {
  creators: string[];
  publisher: string | null;
  /** The confirmed schema:accessibilityHazard list (never "unknown"). */
  hazards: string[];
  /** The operator's summary, used as typed; null = the generated one. */
  summaryOverride: string | null;
}

/** What the stamp writes for the accessibility properties, from the content facts. */
export interface StampedAccessibility {
  accessModes: string[];
  accessModeSufficient: string[];
  features: string[];
  hazards: string[];
  summary: string;
}

export function stampedAccessibility(facts: ContentFacts, release: ReleaseMetadata): StampedAccessibility {
  if (release.hazards.length === 0 || release.hazards.includes('unknown')) {
    throw new EpubStampError('HAZARDS_NOT_STATED', 'The confirmed accessibility hazards must be stated (not "unknown") before release.');
  }
  return {
    ...accessModesFor(facts),
    features: accessibilityFeaturesFor(facts),
    hazards: release.hazards,
    summary: release.summaryOverride?.trim() || generatedAccessibilitySummary(facts, { hazardsConfirmed: true }),
  };
}

const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CLAIM_PROPERTIES = ['dcterms:conformsTo', 'a11y:certifiedBy', 'a11y:certifierCredential'];
const ACCESSIBILITY_PROPERTIES = [
  'schema:accessMode', 'schema:accessModeSufficient', 'schema:accessibilityFeature', 'schema:accessibilityHazard',
  'schema:accessibilitySummary',
];

/**
 * The OPF with the claim (and, when given, the release metadata) written
 * into its metadata (exported for tests).
 */
export function stampPackageDocument(
  opf: string,
  claim: AccessibilityClaim,
  release?: { metadata: ReleaseMetadata; accessibility: StampedAccessibility },
): string {
  const open = /<metadata\b[^>]*>/.exec(opf);
  const closeAt = opf.indexOf('</metadata>');
  if (!open || closeAt < open.index) {
    throw new EpubStampError('OPF_METADATA_NOT_FOUND', 'The EPUB package document has no <metadata> element.');
  }
  const start = open.index + open[0].length;
  let metadata = opf.slice(start, closeAt);

  // Drop earlier values (with the refinements that point at them, if any had ids).
  const removedIds: string[] = [];
  const drop = (re: RegExp) => {
    metadata = metadata.replace(re, (m) => {
      const id = /\bid="([^"]+)"/.exec(m)?.[1];
      if (id) removedIds.push(id);
      return '';
    });
  };
  const properties = release ? [...CLAIM_PROPERTIES, ...ACCESSIBILITY_PROPERTIES] : CLAIM_PROPERTIES;
  for (const property of properties) {
    drop(new RegExp(`[ \\t]*<meta\\b[^>]*\\bproperty="${property}"[^>]*>[\\s\\S]*?</meta>[ \\t]*\\r?\\n?`, 'g'));
  }
  if (release) {
    for (const element of ['dc:creator', 'dc:publisher']) {
      drop(new RegExp(`[ \\t]*<${element}\\b[^>]*>[\\s\\S]*?</${element}>[ \\t]*\\r?\\n?`, 'g'));
    }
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
  const a = release?.accessibility;
  const lines = [
    ...(release
      ? [
          ...release.metadata.creators.map((c, i) => `<dc:creator id="creator-${i + 1}">${escapeXml(c)}</dc:creator>`),
          ...(release.metadata.publisher ? [`<dc:publisher>${escapeXml(release.metadata.publisher)}</dc:publisher>`] : []),
        ]
      : []),
    ...(a
      ? [
          ...a.accessModes.map((m) => `<meta property="schema:accessMode">${escapeXml(m)}</meta>`),
          ...a.accessModeSufficient.map((m) => `<meta property="schema:accessModeSufficient">${escapeXml(m)}</meta>`),
          ...a.features.map((f) => `<meta property="schema:accessibilityFeature">${escapeXml(f)}</meta>`),
          ...a.hazards.map((h) => `<meta property="schema:accessibilityHazard">${escapeXml(h)}</meta>`),
          `<meta property="schema:accessibilitySummary">${escapeXml(a.summary)}</meta>`,
        ]
      : []),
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

/** The content facts of an EPUB, from its nav and its other XHTML manifest items. */
async function contentFactsOf(zip: JSZip, opfPath: string, opf: string): Promise<ContentFacts> {
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  let nav = '';
  const docs: string[] = [];
  for (const item of opf.match(/<item\b[^>]*>/g) ?? []) {
    if (!/\bmedia-type="application\/xhtml\+xml"/.test(item)) continue;
    const href = /\bhref="([^"]+)"/.exec(item)?.[1];
    const text = href ? await zip.file(base + decodeURIComponent(href))?.async('string') : undefined;
    if (text === undefined) continue;
    if (/\bproperties="[^"]*\bnav\b/.test(item)) nav = text;
    else docs.push(text);
  }
  return scanEpubContent(nav, docs);
}

async function openPackage(epub: Buffer): Promise<{ zip: JSZip; opfPath: string; opf: string }> {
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
  return { zip, opfPath, opf: await opfEntry.async('string') };
}

/**
 * The sha256 of the EPUB's cover image (the manifest item with properties
 * "cover-image"), or null when it has none (PR G: release checks it is the
 * confirmed cover).
 */
export async function coverImageSha256(epub: Buffer): Promise<string | null> {
  const { zip, opfPath, opf } = await openPackage(epub);
  const item = (opf.match(/<item\b[^>]*>/g) ?? []).find((i) => /\bproperties="[^"]*\bcover-image\b/.test(i));
  const href = item ? /\bhref="([^"]+)"/.exec(item)?.[1] : undefined;
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const bytes = href ? await zip.file(base + decodeURIComponent(href))?.async('nodebuffer') : undefined;
  return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
}

/**
 * Returns a new EPUB with the claim (and, when given, the release metadata)
 * in its package document; every other entry is unchanged.
 */
export async function stampAccessibilityClaim(epub: Buffer, claim: AccessibilityClaim, release?: ReleaseMetadata): Promise<Buffer> {
  const { zip, opfPath, opf } = await openPackage(epub);
  const stampedOpf = stampPackageDocument(opf, claim, release
    ? { metadata: release, accessibility: stampedAccessibility(await contentFactsOf(zip, opfPath, opf), release) }
    : undefined);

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
