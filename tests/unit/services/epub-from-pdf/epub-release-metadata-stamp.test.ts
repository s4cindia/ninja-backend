/**
 * Phase 2, PR F: the release stamp with the confirmed publication and
 * accessibility metadata -- replacement without duplicates, idempotence,
 * features re-derived from the content, confirmed hazards, and the
 * operator's or the regenerated summary. EPUBCheck runs on the stamped EPUB
 * when EPUBCHECK_JAR is set (CI requires it). Synthetic data only.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import JSZip from 'jszip';
import { buildTaggedPdf } from './fixtures/build-tagged-pdf';
import { notesBook } from './fixtures/notes-book';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildBookModel } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import { writeEpub } from '../../../../src/services/epub-from-pdf/epub-writer';
import {
  stampAccessibilityClaim, stampPackageDocument, stampedAccessibility, EPUB_CONFORMANCE_CLAIM, EpubStampError,
  type ReleaseMetadata,
} from '../../../../src/services/epub-from-pdf/epub-accessibility-stamp';

const execFileAsync = promisify(execFile);
const CLAIM = { conformsTo: EPUB_CONFORMANCE_CLAIM, certifiedBy: 'Example Certifiers Ltd', modified: new Date('2026-12-01T10:20:30Z') };
const RELEASE: ReleaseMetadata = {
  creators: ['Ada Example', 'Ben & Sample'], publisher: 'Example Press', hazards: ['none'], summaryOverride: null,
};

let built: Buffer;
let workDir: string;

beforeAll(async () => {
  // Notes, and a page list (roman page labels) -- no index, no images.
  const pdf = await buildTaggedPdf({ ...notesBook(), pageLabels: [{ start: 0, style: 'r' }] });
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'release-stamp-test-'));
  const model = await buildBookModel(await readTaggedPdfTree(pdf));
  const out = path.join(workDir, 'book.epub');
  // Build-time prefills, which the release replaces.
  await writeEpub(model, {}, {
    placeholderUuid: '00000000-0000-4000-8000-000000000002', creators: ['Prefilled Creator'], publisher: 'Prefilled House',
    pageBreakSource: 'xmp.did:synthetic-doc',
  }, out);
  built = await fs.promises.readFile(out);
}, 60000);

async function opfOf(buffer: Buffer): Promise<string> {
  return (await JSZip.loadAsync(buffer)).file('OEBPS/package.opf')!.async('string');
}
const values = (opf: string, property: string) =>
  [...opf.matchAll(new RegExp(`<meta property="${property}">([^<]*)</meta>`, 'g'))].map((m) => m[1]);

describe('release stamp with the confirmed metadata', () => {
  it('replaces creators, publisher, hazards, features and summary without duplicating them', async () => {
    const before = await opfOf(built);
    expect(values(before, 'schema:accessibilityHazard')).toEqual(['unknown']);
    expect(values(before, 'schema:accessibilitySummary')[0]).toContain('Hazards have not yet been assessed.');

    const opf = await opfOf(await stampAccessibilityClaim(built, CLAIM, RELEASE));
    expect(opf.match(/<dc:creator\b[^>]*>[^<]*<\/dc:creator>/g)).toEqual([
      '<dc:creator id="creator-1">Ada Example</dc:creator>', '<dc:creator id="creator-2">Ben &amp; Sample</dc:creator>',
    ]);
    expect(opf.match(/<dc:publisher>[^<]*<\/dc:publisher>/g)).toEqual(['<dc:publisher>Example Press</dc:publisher>']);
    expect(opf).not.toContain('Prefilled');
    expect(values(opf, 'schema:accessibilityHazard')).toEqual(['none']);
    expect(values(opf, 'schema:accessMode')).toEqual(['textual']);
    expect(values(opf, 'schema:accessModeSufficient')).toEqual(['textual']);
    expect(values(opf, 'schema:accessibilityFeature')).toEqual([
      'structuralNavigation', 'tableOfContents', 'readingOrder', 'pageBreakMarkers', 'pageNavigation',
    ]);
    const [summary, ...more] = values(opf, 'schema:accessibilitySummary');
    expect(more).toEqual([]);
    expect(summary).toContain('Page-break markers and a page list give the page numbers of the source.');
    expect(summary).toContain('Note references link to their notes, and each note links back to the text.');
    expect(summary).not.toContain('Hazards');
    // Untouched: the identifier, the page source, the claim, a single modified.
    expect(opf).toContain('<meta property="pageBreakSource">xmp.did:synthetic-doc</meta>');
    expect(values(opf, 'dcterms:conformsTo')).toEqual([EPUB_CONFORMANCE_CLAIM]);
    expect(values(opf, 'dcterms:modified')).toEqual(['2026-12-01T10:20:30Z']);
  });

  it('is idempotent: stamping the stamped EPUB again gives the same package document', async () => {
    const once = await stampAccessibilityClaim(built, CLAIM, RELEASE);
    const twice = await stampAccessibilityClaim(once, CLAIM, RELEASE);
    expect(await opfOf(twice)).toBe(await opfOf(once));
    const opf = await opfOf(built);
    const a = stampPackageDocument(opf, CLAIM, { metadata: RELEASE, accessibility: stampedAccessibility(EMPTY_FACTS, RELEASE) });
    expect(stampPackageDocument(a, CLAIM, { metadata: RELEASE, accessibility: stampedAccessibility(EMPTY_FACTS, RELEASE) })).toBe(a);
  });

  it('drops a feature the content does not support, even if the build claimed it', async () => {
    const opf = (await opfOf(built)).replace(
      '<meta property="schema:accessibilityFeature">readingOrder</meta>',
      '<meta property="schema:accessibilityFeature">readingOrder</meta><meta property="schema:accessibilityFeature">index</meta><meta property="schema:accessibilityFeature">longDescription</meta>',
    );
    const zip = await JSZip.loadAsync(built);
    zip.file('OEBPS/package.opf', opf);
    const doctored = await zip.generateAsync({ type: 'nodebuffer' });
    const stamped = await opfOf(await stampAccessibilityClaim(doctored, CLAIM, RELEASE));
    expect(values(stamped, 'schema:accessibilityFeature')).not.toContain('index');
    expect(values(stamped, 'schema:accessibilityFeature')).not.toContain('longDescription');
  });

  it('writes the confirmed hazard list, and refuses hazards that are not stated or "unknown"', async () => {
    const opf = await opfOf(await stampAccessibilityClaim(built, CLAIM, { ...RELEASE, hazards: ['noFlashingHazard', 'noSoundHazard', 'motionSimulation'] }));
    expect(values(opf, 'schema:accessibilityHazard')).toEqual(['noFlashingHazard', 'noSoundHazard', 'motionSimulation']);
    for (const hazards of [[], ['unknown']]) {
      const error = await stampAccessibilityClaim(built, CLAIM, { ...RELEASE, hazards }).catch((e) => e);
      expect(error).toBeInstanceOf(EpubStampError);
      expect(error.code).toBe('HAZARDS_NOT_STATED');
    }
  });

  it('uses the operator\'s summary as typed (escaped), and writes no publisher when none is given', async () => {
    const opf = await opfOf(await stampAccessibilityClaim(built, CLAIM, { ...RELEASE, publisher: null, summaryOverride: 'An invented <summary> & more.' }));
    expect(values(opf, 'schema:accessibilitySummary')).toEqual(['An invented &lt;summary&gt; &amp; more.']);
    expect(opf).not.toContain('<dc:publisher>');
  });

  it('without release metadata, stamps only the claim (as before PR F)', async () => {
    const opf = await opfOf(await stampAccessibilityClaim(built, CLAIM));
    expect(opf).toContain('Prefilled Creator');
    expect(values(opf, 'schema:accessibilityHazard')).toEqual(['unknown']);
  });

  it('passes EPUBCheck after stamping the release metadata', async () => {
    const jar = process.env.EPUBCHECK_JAR;
    if (!jar) {
      if (process.env.CI) throw new Error('EPUBCHECK_JAR is not set: CI must run EPUBCheck (see pr-checks.yml).');
      console.warn('EPUBCHECK_JAR not set: skipping the EPUBCheck run locally.');
      return;
    }
    const file = path.join(workDir, 'released.epub');
    await fs.promises.writeFile(file, await stampAccessibilityClaim(built, CLAIM, RELEASE));
    const report = path.join(workDir, 'released.json');
    await execFileAsync(process.env.EPUBCHECK_JAVA || 'java', ['-Xmx256m', '-jar', jar, file, '--json', report]).catch(() => undefined);
    const messages = JSON.parse(await fs.promises.readFile(report, 'utf-8')).messages as { severity: string; message: string }[];
    expect(messages.filter((m) => m.severity === 'ERROR' || m.severity === 'FATAL')).toEqual([]);
  }, 120000);
});

const EMPTY_FACTS = {
  headings: 0, tocEntries: 0, images: 0, imagesWithoutAlt: 0, tables: 0, pageBreakMarkers: 0, pageListEntries: 0,
  indexLinks: 0, noteRefs: 0, longDescriptions: 0,
};
