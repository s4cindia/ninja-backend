/**
 * The release-time conformance claim (5b-3). EPUBCheck runs on the stamped
 * EPUB when EPUBCHECK_JAR is set (CI requires it, as for the writer test).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import JSZip from 'jszip';
import { buildTaggedPdf, mc } from './fixtures/build-tagged-pdf';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildBookModel } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import { writeEpub } from '../../../../src/services/epub-from-pdf/epub-writer';
import {
  stampAccessibilityClaim, stampPackageDocument, EPUB_CONFORMANCE_CLAIM, EpubStampError,
} from '../../../../src/services/epub-from-pdf/epub-accessibility-stamp';

const execFileAsync = promisify(execFile);
const MODIFIED = new Date('2026-12-01T10:20:30.456Z');
const CLAIM = { conformsTo: EPUB_CONFORMANCE_CLAIM, certifiedBy: 'Example Certifiers & Co <Ltd>', certifierCredential: 'Cert #42', modified: MODIFIED };

let epub: Buffer;
let workDir: string;

beforeAll(async () => {
  const pdf = await buildTaggedPdf({
    lang: 'en',
    title: 'Synthetic Book',
    pages: [mc('H1', 0, 'Chapter One', '{F2}', 720) + mc('P', 1, 'First paragraph of invented text.', '{F1}', 700)],
    tree: [{ tag: 'Document', kids: [{ tag: 'H1', kids: [{ mcid: 0 }] }, { tag: 'P', kids: [{ mcid: 1 }] }] }],
  });
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stamp-test-'));
  const model = await buildBookModel(await readTaggedPdfTree(pdf));
  const out = path.join(workDir, 'book.epub');
  await writeEpub(model, {}, { isbn: '9780306406157', placeholderUuid: '00000000-0000-4000-8000-000000000001' }, out);
  epub = await fs.promises.readFile(out);
}, 60000);

async function opfOf(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  return zip.file('OEBPS/package.opf')!.async('string');
}

describe('stampAccessibilityClaim', () => {
  it('writes conformsTo, certifiedBy (escaped), the credential and the release time into the OPF', async () => {
    const before = await opfOf(epub);
    expect(before).not.toContain('dcterms:conformsTo');

    const opf = await opfOf(await stampAccessibilityClaim(epub, CLAIM));

    expect(opf).toContain('<meta property="dcterms:conformsTo">EPUB Accessibility 1.1 - WCAG 2.2 Level AA</meta>');
    expect(opf).toContain('<meta property="a11y:certifiedBy">Example Certifiers &amp; Co &lt;Ltd&gt;</meta>');
    expect(opf).toContain('<meta property="a11y:certifierCredential">Cert #42</meta>');
    expect(opf).toContain('<meta property="dcterms:modified">2026-12-01T10:20:30Z</meta>');
    expect(opf.match(/dcterms:modified/g)).toHaveLength(1);
    // Nothing else in the package document changed.
    const strip = (s: string) => s.replace(/<meta property="(dcterms:conformsTo|a11y:certifiedBy|a11y:certifierCredential)">[^<]*<\/meta>\s*/g, '')
      .replace(/(dcterms:modified">)[^<]*/, '$1');
    expect(strip(opf).replace(/\s+/g, ' ')).toBe(strip(before).replace(/\s+/g, ' '));
  });

  it('keeps mimetype first and uncompressed, and every other entry byte-identical', async () => {
    const stamped = await stampAccessibilityClaim(epub, CLAIM);
    // Local file header of the first entry: name "mimetype", method 0 (stored).
    expect(stamped.subarray(30, 38).toString('ascii')).toBe('mimetype');
    expect(stamped.readUInt16LE(8)).toBe(0);

    const [a, b] = await Promise.all([JSZip.loadAsync(epub), JSZip.loadAsync(stamped)]);
    const names = (z: JSZip) => Object.values(z.files).filter((f) => !f.dir).map((f) => f.name);
    expect(names(b)).toEqual(names(a));
    for (const name of names(a).filter((n) => n !== 'OEBPS/package.opf')) {
      expect(Buffer.from(await b.file(name)!.async('uint8array'))).toEqual(Buffer.from(await a.file(name)!.async('uint8array')));
    }
  });

  it('replaces an earlier claim instead of adding a second one, and leaves out an empty credential', async () => {
    const once = await stampAccessibilityClaim(epub, CLAIM);
    const twice = await opfOf(await stampAccessibilityClaim(once, { ...CLAIM, certifiedBy: 'Second Org', certifierCredential: '  ' }));
    expect(twice.match(/dcterms:conformsTo/g)).toHaveLength(1);
    expect(twice.match(/a11y:certifiedBy/g)).toHaveLength(1);
    expect(twice).toContain('>Second Org<');
    expect(twice).not.toContain('a11y:certifierCredential');
  });

  it('passes EPUBCheck after stamping', async () => {
    const jar = process.env.EPUBCHECK_JAR;
    if (!jar) {
      if (process.env.CI) throw new Error('EPUBCHECK_JAR is not set: CI must run EPUBCheck (see pr-checks.yml).');
      console.warn('EPUBCHECK_JAR not set: skipping the EPUBCheck run locally.');
      return;
    }
    const file = path.join(workDir, 'stamped.epub');
    await fs.promises.writeFile(file, await stampAccessibilityClaim(epub, CLAIM));
    const report = path.join(workDir, 'stamped.json');
    await execFileAsync(process.env.EPUBCHECK_JAVA || 'java', ['-Xmx256m', '-jar', jar, file, '--json', report]).catch(() => undefined);
    const messages = JSON.parse(await fs.promises.readFile(report, 'utf-8')).messages as { severity: string; message: string }[];
    expect(messages.filter((m) => m.severity === 'ERROR' || m.severity === 'FATAL')).toEqual([]);
  }, 120000);

  it('refuses a file that is not an EPUB', async () => {
    await expect(stampAccessibilityClaim(Buffer.from('not a zip'), CLAIM)).rejects.toMatchObject({ code: 'NOT_AN_EPUB' });
    const noOpf = await new JSZip().file('mimetype', 'application/epub+zip').generateAsync({ type: 'nodebuffer' });
    await expect(stampAccessibilityClaim(noOpf, CLAIM)).rejects.toBeInstanceOf(EpubStampError);
  });
});

describe('stampPackageDocument', () => {
  it('drops an earlier claim together with the refinements that point at it', () => {
    const opf = [
      '<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
      '    <dc:title>T</dc:title>',
      '    <meta property="dcterms:conformsTo" id="c1">Old claim</meta>',
      '    <meta refines="#c1" property="a11y:certifierReport">old.html</meta>',
      '    <meta property="dcterms:modified">2020-01-01T00:00:00Z</meta>',
      '  </metadata><manifest/></package>',
    ].join('\n');
    const out = stampPackageDocument(opf, { ...CLAIM, certifierCredential: null });
    expect(out).not.toContain('Old claim');
    expect(out).not.toContain('refines="#c1"');
    expect(out).toContain('    <meta property="dcterms:conformsTo">EPUB Accessibility 1.1 - WCAG 2.2 Level AA</meta>');
    expect(out).toContain('2026-12-01T10:20:30Z');
    expect(out).toMatch(/<\/meta>\n {2}<\/metadata>/);
  });

  it('refuses a package document without metadata', () => {
    expect(() => stampPackageDocument('<package/>', CLAIM)).toThrow(EpubStampError);
  });
});
