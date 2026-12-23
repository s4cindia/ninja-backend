import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, PDFName } from 'pdf-lib';
import { buildStructTreeFromZones, headerFooterZoneVerdicts } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { tagContentStream, type ZoneBand } from '../../../../../src/services/zone-extractor/seam-c/content-stream';
import { decodePageContent } from '../../../../../src/services/pdf/pdf-content-stream-io';
import type { OrderableZone } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';

// Pages 400 x 600: header band y >= 528, footer band y <= 60 (device space).
type Line = { text: string; x: number; y: number; size?: number };
type Entry = { zoneType: CanonicalZoneType; lines: Line[] };

async function book(pages: Entry[][]): Promise<{ doc: PDFDocument; zones: OrderableZone[] }> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const zones: OrderableZone[] = [];
  pages.forEach((entries, i) => {
    const page = doc.addPage([400, 600]);
    for (const e of entries) {
      let x0 = Infinity, x1 = -Infinity, top = -Infinity, bottom = Infinity;
      for (const l of e.lines) {
        const size = l.size ?? 10;
        page.drawText(l.text, { x: l.x, y: l.y, size, font });
        x0 = Math.min(x0, l.x); x1 = Math.max(x1, l.x + font.widthOfTextAtSize(l.text, size));
        top = Math.max(top, l.y + size); bottom = Math.min(bottom, l.y - 3);
      }
      zones.push({ pageNumber: i + 1, zoneType: e.zoneType, bbox: { x: x0 - 1, y: 600 - top - 1, w: x1 - x0 + 2, h: top - bottom + 2 } });
    }
  });
  return { doc: await PDFDocument.load(await doc.save()), zones };
}

const body: Entry = { zoneType: 'paragraph', lines: [{ text: 'Body text of the page.', x: 50, y: 300 }] };
const pageNumberFooter = (n: number): Entry => ({ zoneType: 'footer', lines: [{ text: String(n), x: 190, y: 30 }] });

/** The tag of the marked-content sequence a page's show of `text` sits in. */
function tagOf(doc: PDFDocument, pageNumber: number, text: string): string | null {
  const content = decodePageContent(doc, pageNumber) ?? '';
  // pdf-lib writes standard-font text as a hex string.
  const hex = [...text].map((c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');
  const at = content.indexOf(`<${hex}>`);
  if (at < 0) return null;
  const before = content.slice(0, at);
  const open = [...before.matchAll(/\/(\w+)\s*(?:<<[^>]*>>\s*)?(BDC|BMC)/g)].pop();
  return open ? open[1] : null;
}

describe('header/footer zones become Artifacts only when they hold pagination', () => {
  it('keeps a page-number footer as an Artifact', async () => {
    const { doc, zones } = await book([[body, pageNumberFooter(7)]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
  });

  it('makes a footer with no pagination (a credit line) a paragraph', async () => {
    const credit: Entry = { zoneType: 'footer', lines: [{ text: 'Photo: Credit Line A', x: 60, y: 30 }] };
    const { doc, zones } = await book([[body, credit]]);
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['paragraph']);
    const result = buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'Photo: Credit Line A')).toBe('P');
    expect(result.headerFooterZones).toEqual({ artifact: 0, paragraph: 1, mixed: 0, cidKept: 0, encodingKept: 0 });
  });

  it('keeps a running head repeated on other pages as an Artifact', async () => {
    const head: Entry = { zoneType: 'header', lines: [{ text: 'Shared Running Head', x: 50, y: 570 }] };
    const { doc, zones } = await book([[head, body], [head, body], [head, body]]);
    buildStructTreeFromZones(doc, zones);
    for (const p of [1, 2, 3]) expect(tagOf(doc, p, 'Shared Running Head')).toBe('Artifact');
  });

  it('keeps a hex-string copy of a running head set as literal strings on other pages an Artifact', async () => {
    const head = 'Shared Running Head';
    const hex = [...head].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    for (const shown of [`(${head})`, `(${head})`, `(${head})`, `<${hex}>`]) {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td ${shown} Tj ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET`)));
    }
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [1, 2, 3, 4].flatMap((p) => [
      { pageNumber: p, zoneType: 'header' as const, bbox: { x: 49, y: 19, w: 120, h: 14 } },
      { pageNumber: p, zoneType: 'paragraph' as const, bbox: { x: 49, y: 289, w: 120, h: 14 } },
    ]);
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['artifact', 'artifact', 'artifact', 'artifact']);
  });

  it('keeps a running head whose words change but whose folio runs with the page index as an Artifact', async () => {
    const titles = ['Alpha Part', 'Beta Part', 'Gamma Part'];
    const { doc, zones } = await book(titles.map((t, i) => [{ zoneType: 'header' as const, lines: [{ text: `${t}  ${i + 11}`, x: 50, y: 570 }] }, body]));
    buildStructTreeFromZones(doc, zones);
    titles.forEach((t, i) => expect(tagOf(doc, i + 1, `${t}  ${i + 11}`)).toBe('Artifact'));
  });

  it('finds a folio set as a show of its own, positioned apart from the title with no space byte', async () => {
    const titles = ['Alpha Part', 'Beta Part', 'Gamma Part'];
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    titles.forEach((t, i) => {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td (${t}) Tj 55 0 Td (${i + 11}) Tj ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET`)));
    });
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [1, 2, 3].flatMap((p) => [
      { pageNumber: p, zoneType: 'header' as const, bbox: { x: 49, y: 19, w: 120, h: 14 } },
      { pageNumber: p, zoneType: 'paragraph' as const, bbox: { x: 49, y: 289, w: 120, h: 14 } },
    ]);
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['artifact', 'artifact', 'artifact']);
  });

  it('finds a folio set apart from its title only by kerning inside one TJ array', async () => {
    const titles = ['Alpha Part', 'Beta Part', 'Gamma Part'];
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    titles.forEach((t, i) => {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td [(${t}) -2000 (${i + 11})] TJ ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET`)));
    });
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [1, 2, 3].flatMap((p) => [
      { pageNumber: p, zoneType: 'header' as const, bbox: { x: 49, y: 19, w: 120, h: 14 } },
      { pageNumber: p, zoneType: 'paragraph' as const, bbox: { x: 49, y: 289, w: 120, h: 14 } },
    ]);
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['artifact', 'artifact', 'artifact']);
  });

  it('gives a title its folio when the two are separate text objects on one baseline', async () => {
    const titles = ['Alpha Part', 'Beta Part', 'Gamma Part'];
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    titles.forEach((t, i) => {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td (${t}) Tj ET BT /F1 10 Tf 105 570 Td (${i + 11}) Tj ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET`)));
    });
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [1, 2, 3].flatMap((p) => [
      { pageNumber: p, zoneType: 'header' as const, bbox: { x: 49, y: 19, w: 120, h: 14 } },
      { pageNumber: p, zoneType: 'paragraph' as const, bbox: { x: 49, y: 289, w: 120, h: 14 } },
    ]);
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['artifact', 'artifact', 'artifact']);
  });

  it('does not take a number joined to a word as a folio: a footer note starting "10-year" stays readable', async () => {
    const note: Entry = { zoneType: 'footer', lines: [{ text: '10-year follow-up of the cohort', x: 60, y: 30 }] };
    const { doc, zones } = await book([[body, note], [body, pageNumberFooter(11)], [body, pageNumberFooter(12)]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, '10-year follow-up of the cohort')).toBe('P');
    expect(tagOf(doc, 2, '11')).toBe('Artifact');
  });

  it('reads a credit drawn on the folio\'s baseline at the other end of the line: only the folio stays an Artifact', async () => {
    const credits = ['Photo: Alpha', 'Map: Beta', 'Drawing: Gamma'];
    const { doc, zones } = await book(credits.map((c, i) => [body, { zoneType: 'footer' as const, lines: [{ text: c, x: 60, y: 30 }, { text: String(i + 11), x: 300, y: 30 }] }]));
    buildStructTreeFromZones(doc, zones);
    credits.forEach((c, i) => {
      expect(tagOf(doc, i + 1, c)).toBe('P');
      expect(tagOf(doc, i + 1, String(i + 11))).toBe('Artifact');
    });
  });

  it('does not give a header line another band line\'s running-head verdict because the two share a baseline', async () => {
    // The credit is drawn after the body text, so it is a band line of its own on the running head's baseline.
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    for (let p = 0; p < 3; p++) {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      const credit = p === 0 ? ' BT /F1 10 Tf 250 570 Td (Photo: Delta) Tj ET' : '';
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td (Shared Running Head) Tj ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET${credit}`)));
    }
    const doc = await PDFDocument.load(await src.save());
    const head = (p: number): OrderableZone => ({ pageNumber: p, zoneType: 'header', bbox: { x: 49, y: 19, w: 120, h: 14 } });
    const creditZone: OrderableZone = { pageNumber: 1, zoneType: 'header', bbox: { x: 249, y: 19, w: 80, h: 14 } };
    const verdicts = headerFooterZoneVerdicts(doc, [head(1), creditZone, head(2), head(3)]);
    expect(verdicts.get(creditZone)?.outcome).toBe('paragraph');
    expect([...verdicts.values()].filter((v) => v.outcome === 'artifact')).toHaveLength(3);
  });

  it('takes no folio evidence from a zone whose bytes can\'t be read: a readable note on another page stays readable', async () => {
    // Pages 2 and 3: footers in a font whose /Differences remap a printable code, so their bytes ("11", "12") are not read.
    const src = await PDFDocument.create();
    const plain = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    const remapped = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: src.context.obj({ Type: 'Encoding', Differences: [65, PDFName.of('one')] }) }));
    ['BT /F1 10 Tf 60 30 Td (10 Note on the method) Tj ET', 'BT /FE 10 Tf 60 30 Td (11) Tj ET', 'BT /FE 10 Tf 60 30 Td (12) Tj ET'].forEach((c) => {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), plain);
      page.node.setFontDictionary(PDFName.of('FE'), remapped);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(c)));
    });
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = [1, 2, 3].map((p) => ({ pageNumber: p, zoneType: 'footer' as const, bbox: { x: 55, y: 555, w: 200, h: 20 } }));
    expect([...headerFooterZoneVerdicts(doc, zones).values()].map((v) => v.outcome)).toEqual(['paragraph', 'artifact', 'artifact']);
  });

  it('does not take a header line ending in a number as a folio when the number does not run with the page index', async () => {
    const lines = ['Alpha notes 4', 'Beta notes 9', 'Gamma notes 2'];
    const { doc, zones } = await book(lines.map((t) => [{ zoneType: 'header' as const, lines: [{ text: t, x: 50, y: 570 }] }, body]));
    buildStructTreeFromZones(doc, zones);
    lines.forEach((t, i) => expect(tagOf(doc, i + 1, t)).toBe('P'));
  });

  it('takes a header line repeated on other pages, digits ignored, as a running head', async () => {
    const lines = ['Table 4', 'Table 9', 'Table 2'];
    const { doc, zones } = await book(lines.map((t) => [{ zoneType: 'header' as const, lines: [{ text: t, x: 50, y: 570 }] }, body]));
    buildStructTreeFromZones(doc, zones);
    lines.forEach((t, i) => expect(tagOf(doc, i + 1, t)).toBe('Artifact'));
  });

  it('keeps a production slug in the footer as an Artifact, but reads a URL line there', async () => {
    const slug: Entry = { zoneType: 'footer', lines: [{ text: 'X1/Name/F AB.01/1234/pulled/R1', x: 60, y: 30 }] };
    const url: Entry = { zoneType: 'footer', lines: [{ text: 'site.example.org/a/b/file.pdf', x: 60, y: 15 }] };
    const { doc, zones } = await book([[body, slug, url]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'X1/Name/F AB.01/1234/pulled/R1')).toBe('Artifact');
    expect(tagOf(doc, 1, 'site.example.org/a/b/file.pdf')).toBe('P');
  });

  it('splits a mixed footer: the credit is read and the page number stays an Artifact', async () => {
    const mixed: Entry = { zoneType: 'footer', lines: [{ text: 'Photo: Credit Line B', x: 60, y: 40 }, { text: '12', x: 190, y: 20 }] };
    const { doc, zones } = await book([[body, mixed]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.headerFooterZones?.mixed).toBe(1);
    expect(tagOf(doc, 1, 'Photo: Credit Line B')).toBe('P');
    expect(tagOf(doc, 1, '12')).toBe('Artifact');
  });

  it('keeps a split-out page number to its own baseline: a text line just above it stays readable', async () => {
    const above: Entry = { zoneType: 'paragraph', lines: [{ text: 'Line just above', x: 190, y: 40 }] };
    const mixed: Entry = { zoneType: 'footer', lines: [{ text: '30', x: 190, y: 30 }, { text: 'Photo: Credit Line D', x: 60, y: 15 }] };
    const { doc, zones } = await book([[body, above, mixed]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'Line just above')).toBe('P');
    expect(tagOf(doc, 1, '30')).toBe('Artifact');
    expect(tagOf(doc, 1, 'Photo: Credit Line D')).toBe('P');
  });

  it('counts running heads toward a folio run, so a chapter title used once still joins it', async () => {
    // Literal-string text (PR 2's band lines read literal strings), one header line per page.
    const heads = ['Shared Part  11', 'Shared Part  12', 'Shared Part  13', 'New Chapter  14'];
    const src = await PDFDocument.create();
    const font = src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    for (const t of heads) {
      const page = src.addPage([400, 600]);
      page.node.setFontDictionary(PDFName.of('F1'), font);
      page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /F1 10 Tf 50 570 Td (${t}) Tj ET BT /F1 10 Tf 50 300 Td (Body text) Tj ET`)));
    }
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = heads.flatMap((_, i) => [
      { pageNumber: i + 1, zoneType: 'header' as const, bbox: { x: 49, y: 19, w: 120, h: 14 } },
      { pageNumber: i + 1, zoneType: 'paragraph' as const, bbox: { x: 49, y: 289, w: 120, h: 14 } },
    ]);
    buildStructTreeFromZones(doc, zones);
    heads.forEach((t, i) => {
      const content = decodePageContent(doc, i + 1) ?? '';
      const open = [...content.slice(0, content.indexOf(`(${t})`)).matchAll(/\/(\w+)\s*(?:<<[^>]*>>\s*)?(BDC|BMC)/g)].pop();
      expect(open?.[1]).toBe('Artifact');
    });
  });

  it('keeps a footer with text in a two-byte (CID) font as an Artifact', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const cidFont = src.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'Synthetic-CID', Encoding: 'Identity-H' });
    page.node.setFontDictionary(PDFName.of('FC'), src.context.register(cidFont));
    page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('BT /FC 10 Tf 60 30 Td <00410042> Tj ET')));
    const doc = await PDFDocument.load(await src.save());
    const zone: OrderableZone = { pageNumber: 1, zoneType: 'footer', bbox: { x: 55, y: 555, w: 100, h: 20 } };
    expect([...headerFooterZoneVerdicts(doc, [zone]).values()].map((v) => v.outcome)).toEqual(['cid']);
  });

  async function footerInEncodedFont(differences: Array<number | string>, shown: string): Promise<PDFDocument> {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const encoding = src.context.obj({ Type: 'Encoding', Differences: differences.map((d) => (typeof d === 'number' ? d : PDFName.of(d))) });
    const font = src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: encoding });
    page.node.setFontDictionary(PDFName.of('FE'), src.context.register(font));
    page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(`BT /FE 10 Tf 60 30 Td (${shown}) Tj ET`)));
    return PDFDocument.load(await src.save());
  }
  const footerZone: OrderableZone = { pageNumber: 1, zoneType: 'footer', bbox: { x: 55, y: 555, w: 100, h: 20 } };

  it('keeps a footer as an Artifact when its text uses a font the page\'s resources don\'t name', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.node.setFontDictionary(PDFName.of('F1'), src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' })));
    page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('BT /FX 10 Tf 60 30 Td (Credit) Tj ET')));
    const doc = await PDFDocument.load(await src.save());
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['cid']);
  });

  it('reads the font a q/Q pair restores: CID text drawn after a nested simple font keeps its zone an Artifact', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.node.setFontDictionary(PDFName.of('FC'), src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'Synthetic-CID', Encoding: 'Identity-H' })));
    page.node.setFontDictionary(PDFName.of('FS'), src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' })));
    page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('BT /FC 10 Tf ET q BT /FS 10 Tf ET Q BT 60 30 Td <0031> Tj ET')));
    const doc = await PDFDocument.load(await src.save());
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['cid']);
  });

  it('keeps a footer as an Artifact when its font\'s /Differences give a printable code another glyph', async () => {
    // Code 65 ("A") drawn as the glyph "one": the page shows a page number its bytes don't spell.
    const doc = await footerInEncodedFont([65, 'one'], 'A');
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['encoding']);
  });

  it('keeps a footer as an Artifact when its font\'s /Differences put a digit glyph on a code outside printable ASCII', async () => {
    const doc = await footerInEncodedFont([128, 'one'], '\\200');
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['encoding']);
  });

  it('still reads a footer whose font\'s /Differences add only non-ASCII glyphs (ligatures) outside printable ASCII', async () => {
    const doc = await footerInEncodedFont([1, 'fi', 'fl'], 'ABC');
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['paragraph']);
  });

  it('still reads a footer whose font\'s /Differences only restate the standard glyphs', async () => {
    const doc = await footerInEncodedFont([65, 'A', 'B', 'C'], 'ABC');
    expect([...headerFooterZoneVerdicts(doc, [footerZone]).values()].map((v) => v.outcome)).toEqual(['paragraph']);
  });
});

describe('split pagination priority', () => {
  // One show at (100, 100) inside every band below.
  const content = 'BT /F1 10 Tf 100 100 Td (Shared) Tj ET';
  const band = (zoneIndex: number, tag: string, extra: Partial<ZoneBand> = {}): ZoneBand => ({ zoneIndex, tag, yTop: 120, yBottom: 90, xLeft: 80, xRight: 200, ...extra });
  const winner = (bands: ZoneBand[]): number | undefined => tagContentStream(content, bands).assignments[0]?.zoneIndex;

  it('gives a pagination zone split out of a mixed zone the text it shares with that zone', () => {
    const r = tagContentStream(content, [band(0, 'P', { splitSource: true }), band(1, 'Artifact', { isArtifact: true, splitPagination: true })]);
    expect(r.assignments).toHaveLength(0);
    expect(r.content).toContain('/Artifact BMC');
  });

  it('never gives a split-out pagination zone text another zone wins', () => {
    expect(winner([band(0, 'P'), band(1, 'Artifact', { isArtifact: true, splitPagination: true }), band(2, 'P', { splitSource: true })])).toBe(0);
  });

  it('leaves every other overlap as before: the first text zone wins, an Artifact zone without the flag does not', () => {
    expect(winner([band(0, 'P'), band(1, 'Artifact', { isArtifact: true })])).toBe(0);
    expect(winner([band(0, 'Figure'), band(1, 'P')])).toBe(1);
    expect(winner([band(0, 'P', { yieldsToText: true }), band(1, 'P')])).toBe(1);
    expect(winner([band(0, 'Figure'), band(1, 'P', { yieldsToText: true })])).toBe(1);
  });

  it('changes nothing on the page but the split zone: body and figure text are tagged as without the mixed footer', async () => {
    const figure: Entry = { zoneType: 'figure', lines: [{ text: 'Label in figure', x: 60, y: 200 }] };
    const over: Entry = { zoneType: 'paragraph', lines: [{ text: 'Label in figure', x: 60, y: 200 }] };
    const mixed: Entry = { zoneType: 'footer', lines: [{ text: 'Photo: Credit Line C', x: 60, y: 40 }, { text: '3', x: 190, y: 20 }] };
    const withFooter = await book([[body, figure, over, mixed]]);
    const without = await book([[body, figure, over]]);
    buildStructTreeFromZones(withFooter.doc, withFooter.zones);
    buildStructTreeFromZones(without.doc, without.zones.filter((z) => z.zoneType !== 'footer'));
    for (const text of ['Body text of the page.', 'Label in figure']) expect(tagOf(withFooter.doc, 1, text)).toBe(tagOf(without.doc, 1, text));
  });
});
