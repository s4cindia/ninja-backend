/**
 * Invisible placeholder text marked /Artifact by splitting its tagged span
 * (invisible-placeholder-artifact.ts, reached through
 * fixInvisibleTextArtifact). Synthetic pages only: neutral letters, a white
 * page fill, and the placeholder drawn in white between dark text.
 */
import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { placeholderKind, placeholderOfIssue, withoutMarkedContent } from '../../../../src/services/pdf/invisible-placeholder-artifact';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const W = 400;
const H = 700;
const SIZE = 12;
const BASE_X = 60;
const BASE_Y = 450;

interface Page { doc: PDFDocument; font: PDFFont; fontName: string; li: PDFRef }

/** A one-page tagged document: a white page fill, Helvetica, and one /LI element owning MCID 0 (struct tree and ParentTree). */
async function taggedPage(): Promise<Page> {
  const src = await PDFDocument.create();
  const page = src.addPage([W, H]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  page.drawText('A', { x: 10, y: 10, size: SIZE, font, color: rgb(0, 0, 0) });
  const doc = await PDFDocument.load(await src.save());
  const fontName = /\/(\S+) \d+ Tf/.exec(decodePageContent(doc, 1)!)![1];
  const ctx = doc.context;
  const pageRef = doc.getPage(0).ref;
  const rootRef = ctx.nextRef();
  const li = ctx.register(ctx.obj({ Type: 'StructElem', S: 'LI', P: rootRef, Pg: pageRef, K: 0 }));
  const parentTree = ctx.obj({ Nums: [0, ctx.obj([li])] });
  ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: ctx.obj([li]), ParentTree: parentTree, ParentTreeNextKey: 1 }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  doc.getPage(0).node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  return { doc, font, fontName, li };
}

/** The page's white fill, then one text object at the base line. `body` is the text object's inner operators. */
function stream(p: Page, body: string): string {
  return `q\n1 1 1 rg\n0 0 ${W} ${H} re\nf\nQ\nBT\n/${p.fontName} ${SIZE} Tf\n1 0 0 1 ${BASE_X} ${BASE_Y} Tm\n${body}\nET\n`;
}

/** The no-ink issue the contrast validator raises for the placeholder item, drawn after `before` on the line. */
function placeholderIssue(p: Page, before: string, token = 'blank'): AuditIssue {
  return {
    id: 'contrast-1',
    source: 'contrast-validator',
    severity: 'serious',
    code: 'COLOR-CONTRAST',
    message: 'Text on page 1 has no visually distinguishable ink from its background',
    wcagCriteria: ['1.4.3'],
    location: 'Page 1',
    category: 'contrast',
    pageNumber: 1,
    context: `Text: "${token}", rendered as a single uniform color (#ffffff)`,
    boundingBox: { x: BASE_X + p.font.widthOfTextAtSize(before, SIZE), y: H - BASE_Y, width: p.font.widthOfTextAtSize(token, SIZE), height: SIZE, pageWidth: W, pageHeight: H },
  } as AuditIssue;
}

const DARK = '0 0 0 rg';
const WHITE = '1 1 1 rg';

function kOf(p: Page): number[] {
  const el = p.doc.context.lookup(p.li) as PDFDict;
  const k = el.get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray().map((o) => (o as PDFNumber).asNumber()) : [(k as PDFNumber).asNumber()];
}
function parentTreeArray(p: Page): PDFArray {
  const root = p.doc.context.lookup(p.doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
  const nums = (root.lookup(PDFName.of('ParentTree')) as PDFDict).lookup(PDFName.of('Nums')) as PDFArray;
  return nums.lookup(1) as PDFArray;
}

describe('placeholderKind / placeholderOfIssue', () => {
  it('takes only a whole placeholder token', () => {
    expect(placeholderKind('blank')).toBe('word');
    expect(placeholderKind(' Blank ')).toBe('word');
    expect(placeholderKind('____')).toBe('underscores');
    expect(placeholderKind('.....')).toBe('dots');
    expect(placeholderKind('\u2014\u2014')).toBe('dashes');
    expect(placeholderKind('blanket')).toBeNull();
    expect(placeholderKind('a blank')).toBeNull();
    expect(placeholderKind('_')).toBeNull();
    expect(placeholderKind('Aaa')).toBeNull();
  });

  it('reads only a no-ink contrast issue', () => {
    const base = { code: 'COLOR-CONTRAST', context: 'Text: "blank", rendered as a single uniform color (#ffffff)' };
    expect(placeholderOfIssue(base as AuditIssue)).toEqual({ text: 'blank', kind: 'word' });
    expect(placeholderOfIssue({ ...base, contrastData: { ratio: 1.2 } } as unknown as AuditIssue)).toBeNull();
    expect(placeholderOfIssue({ ...base, code: 'OTHER' } as AuditIssue)).toBeNull();
    expect(placeholderOfIssue({ ...base, context: 'Text: "J0000/Author/F02.01/000000/xx-R1", rendered as a single uniform color (#ffffff)' } as AuditIssue)).toBeNull();
  });
});

describe('fixInvisibleTextArtifact on an invisible placeholder', () => {
  it('splits the span in the middle: only the placeholder becomes an Artifact, the rest keeps the tag under a new MCID on the same element', async () => {
    const p = await taggedPage();
    const before = stream(p, `/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj\nEMC`);
    writePageContent(p.doc, 1, before);

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);

    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    const after = decodePageContent(p.doc, 1)!;
    expect(after).toMatch(/\(Aaa \) Tj\s+1 1 1 rg\s+EMC\s+\/Artifact BMC\s+\(blank\) Tj\s+EMC\s+\/LI <<\/MCID 1>> BDC\s+0 0 0 rg\s+\(\.\) Tj\s+EMC/);
    expect(withoutMarkedContent(after)).toBe(withoutMarkedContent(before)); // nothing drawn changed
    expect(kOf(p)).toEqual([0, 1]);
    const arr = parentTreeArray(p);
    expect(arr.size()).toBe(2);
    expect(arr.get(1)).toBe(p.li);
  });

  it('moves the span\'s opening after the placeholder when nothing comes before it, keeping the MCID', async () => {
    const p = await taggedPage();
    writePageContent(p.doc, 1, stream(p, `/LI <</MCID 0>> BDC\n${WHITE}\n(blank) Tj\n${DARK}\n( Aaa) Tj\nEMC`));

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, '')]);

    expect(r.success).toBe(true);
    const after = decodePageContent(p.doc, 1)!;
    expect(after).toMatch(/\/Artifact BMC\s+\(blank\) Tj\s+EMC\s+\/LI <<\/MCID 0>> BDC\s+0 0 0 rg\s+\( Aaa\) Tj\s+EMC/);
    expect(kOf(p)).toEqual([0]);
    expect(parentTreeArray(p).size()).toBe(1);
  });

  it('closes the span before the placeholder when nothing follows it', async () => {
    const p = await taggedPage();
    writePageContent(p.doc, 1, stream(p, `/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\nEMC`));

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);

    expect(r.success).toBe(true);
    const after = decodePageContent(p.doc, 1)!;
    expect(after).toMatch(/\/LI <<\/MCID 0>> BDC\s+0 0 0 rg\s+\(Aaa \) Tj\s+1 1 1 rg\s+EMC\s+\/Artifact BMC\s+\(blank\) Tj\s+EMC\s+ET/);
    expect(kOf(p)).toEqual([0]);
  });

  it('wraps an untagged placeholder in place', async () => {
    const p = await taggedPage();
    writePageContent(p.doc, 1, stream(p, `${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj`));

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);

    expect(r.success).toBe(true);
    expect(decodePageContent(p.doc, 1)!).toMatch(/\(Aaa \) Tj\s+1 1 1 rg\s+\/Artifact BMC\s+\(blank\) Tj\s+EMC/);
  });

  it('is idempotent: a second apply finds the placeholder already an Artifact and changes nothing', async () => {
    const p = await taggedPage();
    writePageContent(p.doc, 1, stream(p, `/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj\nEMC`));
    await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);
    const once = decodePageContent(p.doc, 1)!;

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('already inside an Artifact');
    expect(decodePageContent(p.doc, 1)).toBe(once);
  });

  describe('leaves the placeholder flagged, the page untouched', () => {
    async function declines(body: string, issueOf: (p: Page) => AuditIssue, reason: string, extraBefore = '', extraAfter = '') {
      const p = await taggedPage();
      const content = extraBefore + stream(p, body) + extraAfter;
      writePageContent(p.doc, 1, content);
      const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [issueOf(p)]);
      expect(r.success).toBe(false);
      expect(r.error).toContain(reason);
      expect(decodePageContent(p.doc, 1)).toBe(content);
      expect(kOf(p)).toEqual([0]);
    }

    it('when the span carries /ActualText', () =>
      declines(`/LI <</ActualText (Aaa.) /MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj\nEMC`, (p) => placeholderIssue(p, 'Aaa '), 'alternate/replacement text'));

    it('when the word is drawn in visible ink', () =>
      declines(`/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n(blank) Tj\n(.) Tj\nEMC`, (p) => placeholderIssue(p, 'Aaa '), 'ink differs'));

    it('when paint lies over it (no solid background reading)', () =>
      declines(`/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj\nEMC`, (p) => placeholderIssue(p, 'Aaa '), 'no solid background', '', `q\n1 1 1 rg\n0 0 ${W} ${H} re\nf\nQ\n`));

    it('when two shows on its run draw the placeholder\'s text', () =>
      declines(`/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n(blank) Tj\nEMC`, (p) => placeholderIssue(p, 'Aaa '), 'more than one text show'));

    it('when the span begins outside the placeholder\'s text object', async () => {
      const p = await taggedPage();
      const body = stream(p, `${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj`);
      const content = `/LI <</MCID 0>> BDC\n${body}EMC\n`;
      writePageContent(p.doc, 1, content);
      const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);
      expect(r.success).toBe(false);
      expect(r.error).toContain('begins outside its text object');
      expect(decodePageContent(p.doc, 1)).toBe(content);
    });

    it('when the placeholder is the whole span', () =>
      declines(`${DARK}\n(Aaa ) Tj\n/LI <</MCID 0>> BDC\n${WHITE}\n(blank) Tj\nEMC`, (p) => placeholderIssue(p, 'Aaa '), 'whole span'));

    it('when the owning element carries /Alt', async () => {
      const p = await taggedPage();
      (p.doc.context.lookup(p.li) as PDFDict).set(PDFName.of('Alt'), p.doc.context.obj('Aaa'));
      const content = stream(p, `/LI <</MCID 0>> BDC\n${DARK}\n(Aaa ) Tj\n${WHITE}\n(blank) Tj\n${DARK}\n(.) Tj\nEMC`);
      writePageContent(p.doc, 1, content);
      const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(p.doc, [placeholderIssue(p, 'Aaa ')]);
      expect(r.success).toBe(false);
      expect(r.error).toContain('/ActualText or /Alt');
      expect(decodePageContent(p.doc, 1)).toBe(content);
      expect(kOf(p)).toEqual([0]);
    });
  });
});

describe('fixInvisibleTextArtifact relocation guard', () => {
  it('does not relocate a text object that also draws other text, which would be hidden with it', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([W, H]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('A', { x: 10, y: 10, size: SIZE, font });
    const doc = await PDFDocument.load(await src.save());
    const fontName = /\/(\S+) \d+ Tf/.exec(decodePageContent(doc, 1)!)![1];
    // One text object: an invisible run, then a visible run on another line, inside a /Figure span.
    const content = `/Figure <</MCID 0>>BDC\nBT\n/${fontName} 14 Tf\n1 1 1 rg\n1 0 0 1 60 450 Tm\n(Aaaa) Tj\n0 0 0 rg\n1 0 0 1 60 300 Tm\n(Bbbb) Tj\nET\nEMC\n`;
    writePageContent(doc, 1, content);
    const issue = {
      id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, source: 'contrast-validator', severity: 'serious', category: 'contrast',
      message: 'm', wcagCriteria: ['1.4.3'], location: 'Page 1',
      boundingBox: { x: 60, y: H - 450, width: font.widthOfTextAtSize('Aaaa', 14), height: 14, pageWidth: W, pageHeight: H },
    } as AuditIssue;

    const [r] = await pdfStructureWriterService.fixInvisibleTextArtifact(doc, [issue]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('also draws other text');
    expect(decodePageContent(doc, 1)).toBe(content);
  });
});
