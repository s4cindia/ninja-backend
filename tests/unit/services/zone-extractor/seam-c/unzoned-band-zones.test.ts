import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, PDFName, PDFRef, PDFArray, PDFDict, PDFNumber } from 'pdf-lib';
import { buildStructTreeFromZones, bandZonesForUnzonedText } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { tagContentStream, type ZoneBand } from '../../../../../src/services/zone-extractor/seam-c/content-stream';
import { decodePageContent } from '../../../../../src/services/pdf/pdf-content-stream-io';
import type { OrderableZone } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';

// Pages 400 x 600: the bands for text in no zone are the top and bottom 10% (y >= 540, y <= 60, device space).
type Line = { text: string; x: number; y: number; size?: number };
/** A zone over the lines, or `null`: the lines are drawn with no zone. */
type Entry = { zoneType: CanonicalZoneType | null; lines: Line[] };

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
      if (e.zoneType) zones.push({ pageNumber: i + 1, zoneType: e.zoneType, bbox: { x: x0 - 1, y: 600 - top - 1, w: x1 - x0 + 2, h: top - bottom + 2 } });
    }
  });
  return { doc: await PDFDocument.load(await doc.save()), zones };
}

const body: Entry = { zoneType: 'paragraph', lines: [{ text: 'Body text of the page.', x: 50, y: 300 }] };

/** The tag of the marked-content sequence a page's show of `text` sits in. */
function tagOf(doc: PDFDocument, pageNumber: number, text: string): string | null {
  const content = decodePageContent(doc, pageNumber) ?? '';
  // pdf-lib writes standard-font text as a hex string.
  const hex = [...text].map((c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');
  let at = content.indexOf(`<${hex}>`);
  if (at < 0) at = content.indexOf(`(${text})`);
  if (at < 0) return null;
  const open = [...content.slice(0, at).matchAll(/\/(\w+)\s*(?:<<[^>]*>>\s*)?(BDC|BMC)/g)].pop();
  return open ? open[1] : null;
}

/** A page's P elements' text in struct-tree order (one MCID each, drawn by pdf-lib as one hex show). */
function readingOrder(doc: PDFDocument, pageNumber: number): string[] {
  const content = decodePageContent(doc, pageNumber) ?? '';
  const textOf = (mcid: number): string => {
    const at = content.search(new RegExp(`/MCID ${mcid}\\s*>>\\s*BDC`));
    const hex = /<([0-9A-Fa-f]+)>/.exec(content.slice(at))?.[1] ?? '';
    return hex.replace(/../g, (h) => String.fromCharCode(parseInt(h, 16)));
  };
  const out: string[] = [];
  const walk = (o: unknown): void => {
    const v = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (v instanceof PDFArray) { v.asArray().forEach(walk); return; }
    if (!(v instanceof PDFDict)) return;
    const k = v.get(PDFName.of('K'));
    if (v.get(PDFName.of('S'))?.toString() === '/P' && k instanceof PDFNumber) { out.push(textOf(k.asNumber())); return; }
    walk(k);
  };
  walk(doc.catalog.get(PDFName.of('StructTreeRoot')));
  return out;
}

/** A one-page document from raw content, with font F1 (Helvetica) and FC (a two-byte CID font). */
async function rawPage(content: string, crop?: [number, number, number, number]): Promise<PDFDocument> {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  if (crop) page.setCropBox(...crop);
  page.node.setFontDictionary(PDFName.of('F1'), src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' })));
  page.node.setFontDictionary(PDFName.of('FC'), src.context.register(src.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'Synthetic-CID', Encoding: 'Identity-H' })));
  page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream(content)));
  return PDFDocument.load(await src.save());
}

describe('page-band text in no zone is judged like a header/footer zone', () => {
  it('reads a credit, a table note and a URL set in the footer band with no zone', async () => {
    const footerLines: Entry = { zoneType: null, lines: [
      { text: 'Photo: Credit Line A', x: 60, y: 45 },
      { text: 'Note: Values are rounded.', x: 60, y: 33 },
      { text: 'www.example.org/notes/page', x: 60, y: 21 },
    ] };
    const { doc, zones } = await book([[body, footerLines]]);
    const result = buildStructTreeFromZones(doc, zones);
    for (const l of footerLines.lines) expect(tagOf(doc, 1, l.text)).toBe('P');
    expect(result.unzonedBandZones).toBe(1);
    expect(result.headerFooterZones).toEqual({ artifact: 0, paragraph: 1, mixed: 0, cidKept: 0, encodingKept: 0 });
  });

  it('reads a note set in the header band with no zone', async () => {
    const { doc, zones } = await book([[{ zoneType: null, lines: [{ text: 'Note: Figures are approximate.', x: 60, y: 560 }] }, body]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'Note: Figures are approximate.')).toBe('P');
  });

  it('keeps a page number and a running head in the bands as Artifacts', async () => {
    const page = (n: number): Entry[] => [
      { zoneType: null, lines: [{ text: 'Shared Running Head', x: 50, y: 570 }] },
      body,
      { zoneType: null, lines: [{ text: String(n), x: 190, y: 20 }] },
    ];
    const { doc, zones } = await book([page(11), page(12), page(13)]);
    buildStructTreeFromZones(doc, zones);
    for (const p of [1, 2, 3]) {
      expect(tagOf(doc, p, 'Shared Running Head')).toBe('Artifact');
      expect(tagOf(doc, p, String(p + 10))).toBe('Artifact');
      expect(tagOf(doc, p, 'Body text of the page.')).toBe('P');
    }
  });

  it('keeps a running head whose words change but whose folio runs with the page index as an Artifact', async () => {
    const titles = ['Alpha Part', 'Beta Part', 'Gamma Part'];
    const { doc, zones } = await book(titles.map((t, i) => [{ zoneType: null, lines: [{ text: `${t}  ${i + 11}`, x: 50, y: 570 }] }, body]));
    buildStructTreeFromZones(doc, zones);
    titles.forEach((t, i) => expect(tagOf(doc, i + 1, `${t}  ${i + 11}`)).toBe('Artifact'));
  });

  it('splits a credit and the page number on one baseline: the credit is read, the number stays an Artifact', async () => {
    const footer: Entry = { zoneType: null, lines: [{ text: 'Photo: Credit Line B', x: 60, y: 30 }, { text: '7', x: 300, y: 30 }] };
    const { doc, zones } = await book([[body, footer]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'Photo: Credit Line B')).toBe('P');
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
    expect(result.headerFooterZones?.mixed).toBe(1);
  });

  it('splits a credit set above the page number: the credit is read, not hidden by the nearest split-out number', async () => {
    const footer: Entry = { zoneType: null, lines: [{ text: 'Photo: Credit Line C', x: 60, y: 42 }, { text: '7', x: 60, y: 30 }] };
    const { doc, zones } = await book([[body, footer]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.headerFooterZones?.mixed).toBe(1);
    expect(tagOf(doc, 1, 'Photo: Credit Line C')).toBe('P');
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
  });

  it('keeps body text just above a mixed footer group read: the split-out number is never its nearest zone', async () => {
    // Body band starts at y 60: the body line at y 70 has no zone; the footer group (credit, number) is mixed.
    const { doc, zones } = await book([[body,
      { zoneType: null, lines: [{ text: 'Unzoned body line', x: 60, y: 70 }] },
      { zoneType: null, lines: [{ text: '7', x: 60, y: 58 }, { text: 'Photo: Credit Line D', x: 60, y: 46 }] },
    ]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.headerFooterZones?.mixed).toBe(1);
    expect(tagOf(doc, 1, 'Unzoned body line')).toBe('P');
    expect(tagOf(doc, 1, 'Photo: Credit Line D')).toBe('P');
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
  });

  it('keeps body text just above the band edge read: a split-out page number\'s box stops at its band', async () => {
    const { doc, zones } = await book([[body,
      { zoneType: null, lines: [{ text: 'Edge body line', x: 60, y: 61 }] },
      { zoneType: null, lines: [{ text: '7', x: 60, y: 58 }, { text: 'Photo: Credit Line E', x: 60, y: 46 }] },
    ]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.headerFooterZones?.mixed).toBe(1);
    expect(tagOf(doc, 1, 'Edge body line')).toBe('P');
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
  });

  it('keeps text a detected paragraph wins as its nearest zone read, though a split-out page number\'s box holds it', async () => {
    // The detected paragraph's box ends at y 50: 'Extra' (y 39) is within 12 pt of it, inside the number's box
    // (y 34..40); the number (y 37) is not, so it stays in no zone.
    const { doc, zones } = await book([[
      { zoneType: 'paragraph', lines: [{ text: 'Body near footer', x: 200, y: 54 }] },
      { zoneType: null, lines: [{ text: 'Extra', x: 200, y: 39 }] },
      { zoneType: null, lines: [{ text: '7', x: 200, y: 37 }, { text: 'Photo: Credit Line F', x: 200, y: 25 }] },
    ]]);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.headerFooterZones?.mixed).toBe(1);
    expect(tagOf(doc, 1, 'Extra')).toBe('P');
    expect(tagOf(doc, 1, '7')).toBe('Artifact');
    expect(tagOf(doc, 1, 'Photo: Credit Line F')).toBe('P');
  });

  it('reads a header note, the body and a footer credit in that order', async () => {
    const { doc, zones } = await book([[
      { zoneType: null, lines: [{ text: 'Note: Header Line', x: 60, y: 560 }] }, body,
      { zoneType: null, lines: [{ text: 'Photo: Footer Line', x: 60, y: 30 }] },
    ]]);
    buildStructTreeFromZones(doc, zones);
    expect(readingOrder(doc, 1)).toEqual(['Note: Header Line', 'Body text of the page.', 'Photo: Footer Line']);
  });

  it('keeps a layout file\'s slug line in the band an Artifact, on a page with nothing else', async () => {
    const { doc, zones } = await book([[body], [{ zoneType: null, lines: [{ text: 'Sample.indd   4', x: 20, y: 9, size: 6 }] }]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 2, 'Sample.indd   4')).toBe('Artifact');
  });

  it('reads a footer sentence that mentions a layout file: only a line that is the slug is a stamp', async () => {
    const { doc, zones } = await book([[body, { zoneType: null, lines: [{ text: 'See the Sample.indd file for the layout.', x: 60, y: 30 }] }]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'See the Sample.indd file for the layout.')).toBe('P');
  });

  it('keeps a layout slug with a page number, date and time an Artifact', async () => {
    const { doc, zones } = await book([[body, { zoneType: null, lines: [{ text: 'Sample_ch01.indd   4   12/24/26   3:15 PM', x: 20, y: 9, size: 6 }] }]]);
    buildStructTreeFromZones(doc, zones);
    expect(tagOf(doc, 1, 'Sample_ch01.indd   4   12/24/26   3:15 PM')).toBe('Artifact');
    const withPath = await book([[body, { zoneType: null, lines: [{ text: 'Job/Sample_ch02.indd   5', x: 20, y: 9, size: 6 }] }]]);
    buildStructTreeFromZones(withPath.doc, withPath.zones);
    expect(tagOf(withPath.doc, 1, 'Job/Sample_ch02.indd   5')).toBe('Artifact');
  });

  it('keeps body text just above the footer band read when the band line below it is unreadable (CID)', async () => {
    // The CID show's box would reach above the band edge (y 60) to its ascent; the body show at y 64 is above the edge.
    const doc = await rawPage('BT /F1 10 Tf 50 300 Td (Body text) Tj ET BT /FC 10 Tf 60 58 Td <00410042> Tj ET BT /F1 10 Tf 60 64 Td (Near edge) Tj ET');
    buildStructTreeFromZones(doc, [{ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 49, y: 289, w: 120, h: 14 } }]);
    expect(tagOf(doc, 1, 'Near edge')).toBe('P');
  });

  it('keeps band text in a two-byte (CID) font an Artifact', async () => {
    const doc = await rawPage('BT /F1 10 Tf 50 300 Td (Body text) Tj ET BT /FC 10 Tf 60 30 Td <00410042> Tj ET');
    const result = buildStructTreeFromZones(doc, [{ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 49, y: 289, w: 120, h: 14 } }]);
    const content = decodePageContent(doc, 1) ?? '';
    const at = content.indexOf('<00410042>');
    expect([...content.slice(0, at).matchAll(/\/(\w+)\s*(?:<<[^>]*>>\s*)?(BDC|BMC)/g)].pop()?.[1]).toBe('Artifact');
    expect(result.headerFooterZones?.cidKept).toBe(1);
  });

  it('keeps text outside the CropBox an Artifact and gives it no zone; band text inside the CropBox is read', async () => {
    // Visible page y 100..500: y 50 is below it; y 110 is in its bottom band.
    const doc = await rawPage('BT /F1 10 Tf 50 300 Td (Body text) Tj ET BT /F1 10 Tf 60 50 Td (Outside line) Tj ET BT /F1 10 Tf 60 110 Td (Inside credit) Tj ET', [0, 100, 400, 400]);
    // From the CropBox top (500): the body line is 190 pt down.
    const zones: OrderableZone[] = [{ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 49, y: 189, w: 120, h: 14 } }];
    expect(bandZonesForUnzonedText(doc, zones)).toHaveLength(1);
    const result = buildStructTreeFromZones(doc, zones);
    expect(result.unzonedBandZones).toBe(1);
    expect(tagOf(doc, 1, 'Outside line')).toBe('Artifact');
    expect(tagOf(doc, 1, 'Inside credit')).toBe('P');
  });

  it('keeps a show past the CropBox an Artifact when it shares a line with band text inside it', async () => {
    // CropBox x 0..300: the second show, on the credit's baseline, starts at x 320.
    const doc = await rawPage('BT /F1 10 Tf 50 300 Td (Body text) Tj ET BT /F1 10 Tf 60 30 Td (Inside credit) Tj 260 0 Td (Clipped slug) Tj ET', [0, 0, 300, 600]);
    buildStructTreeFromZones(doc, [{ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 49, y: 289, w: 120, h: 14 } }]);
    expect(tagOf(doc, 1, 'Inside credit')).toBe('P');
    expect(tagOf(doc, 1, 'Clipped slug')).toBe('Artifact');
  });

  it('keeps a show just past the CropBox bottom an Artifact when it merges into a band line inside it', async () => {
    // CropBox y 100..500: the first show's baseline is inside it, the next show's, 2 pt lower, is not.
    const doc = await rawPage('BT /F1 10 Tf 50 300 Td (Body text) Tj ET BT /F1 10 Tf 60 101 Td (Inside credit) Tj 0 -2 Td (Below edge) Tj ET', [0, 100, 400, 400]);
    buildStructTreeFromZones(doc, [{ pageNumber: 1, zoneType: 'paragraph', bbox: { x: 49, y: 189, w: 120, h: 14 } }]);
    expect(tagOf(doc, 1, 'Inside credit')).toBe('P');
    expect(tagOf(doc, 1, 'Below edge')).toBe('Artifact');
  });

  it('changes nothing for text a detected zone holds: a figure box reaching into the band keeps its label', async () => {
    const figure: Entry = { zoneType: 'figure', lines: [{ text: 'Label in figure', x: 60, y: 30 }] };
    const credit: Entry = { zoneType: null, lines: [{ text: 'Photo: Credit Line C', x: 220, y: 30 }] };
    const withCredit = await book([[body, figure, credit]]);
    const without = await book([[body, figure]]);
    buildStructTreeFromZones(withCredit.doc, withCredit.zones);
    buildStructTreeFromZones(without.doc, without.zones);
    for (const text of ['Body text of the page.', 'Label in figure']) expect(tagOf(withCredit.doc, 1, text)).toBe(tagOf(without.doc, 1, text));
    expect(tagOf(withCredit.doc, 1, 'Photo: Credit Line C')).toBe('P');
  });
});

describe('band zones made over unzoned text take only text no other zone would', () => {
  // One show at (100, 100).
  const content = 'BT /F1 10 Tf 100 100 Td (Shared) Tj ET';
  const band = (zoneIndex: number, tag: string, extra: Partial<ZoneBand> = {}): ZoneBand => ({ zoneIndex, tag, yTop: 120, yBottom: 90, xLeft: 80, xRight: 200, ...extra });
  const winner = (bands: ZoneBand[]): number | undefined => tagContentStream(content, bands).assignments[0]?.zoneIndex;

  it('loses text it shares with any detected zone, a figure box included', () => {
    expect(winner([band(1, 'P', { unzonedOnly: true }), band(0, 'P')])).toBe(0);
    expect(winner([band(1, 'P', { unzonedOnly: true }), band(0, 'Figure')])).toBe(0);
  });

  it('takes text inside its box that no other zone holds', () => {
    expect(winner([band(0, 'P', { unzonedOnly: true })])).toBe(0);
  });

  it('a split-out page number keeps its text from a discovered paragraph that is only the nearest, and yields it to one that contains it', () => {
    // The show is inside the split-out box; the paragraph is 5 pt below it (nearest only), then over it.
    const split = band(0, 'Artifact', { splitPagination: true });
    expect(winner([split, band(1, 'P', { discovered: true, yTop: 95, yBottom: 80 })])).toBe(0);
    expect(winner([split, band(1, 'P', { discovered: true })])).toBe(1);
  });

  it('a split-out page number yields its text to a detected zone that wins it as the nearest, as before', () => {
    expect(winner([band(0, 'Artifact', { splitPagination: true }), band(1, 'P', { yTop: 95, yBottom: 80 })])).toBe(1);
  });

  it('a split-out page number is never the nearest zone where band zones exist', () => {
    expect(winner([band(0, 'Artifact', { splitPagination: true, yTop: 95, yBottom: 80 }), band(1, 'P', { unzonedOnly: true, yTop: 60, yBottom: 40 })])).toBe(undefined);
  });

  it('a split-out page number nearer than a detected zone leaves the text to that zone, as before', () => {
    // The show is 6 pt above the split-out box and 8 pt above a figure box: it stays the figure's.
    expect(winner([
      band(0, 'Artifact', { splitPagination: true, yTop: 94, yBottom: 86 }),
      band(1, 'Figure', { yTop: 92, yBottom: 70 }),
      band(2, 'P', { unzonedOnly: true, yTop: 60, yBottom: 40 }),
    ])).toBe(1);
  });

  it('is never the nearest zone: text just outside its box stays in no zone, as before', () => {
    // The show is 5 pt above the box: within the nearest-zone tolerance of an ordinary zone.
    expect(winner([band(0, 'P', { unzonedOnly: true, yTop: 95, yBottom: 80 })])).toBe(undefined);
    expect(winner([band(0, 'P', { yTop: 95, yBottom: 80 })])).toBe(0);
  });
});
