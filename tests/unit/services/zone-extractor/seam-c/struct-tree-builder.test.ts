import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, PDFName, PDFDict, PDFBool, PDFString, PDFArray, PDFRef, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { buildStructTreeFromZones, groupUnzonedLines, zoneToDevice, isBodyProse, isProseHeading, pageDensityFromTextBoxes } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { serializeStructTreeAsync } from '../../../../../src/services/zone-extractor/struct-tree-serializer';
import type { OrderableZone, PageTextBoxes, TextBox } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';

const H = 600;
// Draw a single-column page; each line's baseline is chosen so its zone band contains it.
async function makeUntaggedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([450, H]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const draw = (text: string, y: number, size = 12): void => page.drawText(text, { x: 50, y, size, font });
  draw('Chapter One', 560, 18);   // heading
  draw('First paragraph text.', 520);
  draw('Second paragraph text.', 490);
  draw('First list item', 450);
  draw('Second list item', 430);
  return doc.save();
}

const z = (zoneType: CanonicalZoneType, y: number, h: number): OrderableZone => ({
  pageNumber: 1, bbox: { x: 50, y, w: 400, h }, zoneType,
});

// A second page with only production/print-shop slug text -- no real body
// content, so the detector would find zero zones on it.
async function makeUntaggedPdfWithBlankSlugPage(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page1 = doc.addPage([450, H]);
  page1.drawText('Chapter One', { x: 50, y: 560, size: 18, font });
  const page2 = doc.addPage([450, H]);
  page2.drawText('CSHP.indd   2', { x: 20, y: 9, size: 6, font });
  return doc.save();
}

// zones in top-left convention; device band = [H-(y+h), H-y] must contain each baseline
const ZONES: OrderableZone[] = [
  z('section-header', 30, 20),  // band [550,570] ∋ 560
  z('paragraph', 70, 20),       // band [510,530] ∋ 520
  z('paragraph', 100, 20),      // band [480,500] ∋ 490
  z('list-item', 140, 18),      // band [442,460] ∋ 450
  z('list-item', 160, 18),      // band [422,440] ∋ 430
];

describe('buildStructTreeFromZones (end-to-end)', () => {
  it('tags an untagged single-column PDF and the tree round-trips', async () => {
    const untagged = await makeUntaggedPdf();

    // load as we would a received PDF, then build the tree
    const doc = await PDFDocument.load(untagged);
    const result = buildStructTreeFromZones(doc, ZONES);
    expect(result.pages).toBe(1);
    expect(result.mcids).toBe(5);       // one MCID per zone
    const tagged = await doc.save();

    // catalog markers
    const reloaded = await PDFDocument.load(tagged);
    const catalog = reloaded.catalog;
    expect(catalog.get(PDFName.of('StructTreeRoot'))).toBeTruthy();
    const markInfo = reloaded.context.lookup(catalog.get(PDFName.of('MarkInfo'))) as PDFDict;
    expect(markInfo.get(PDFName.of('Marked'))).toBe(PDFBool.True);
    // /Lang (clears veraPDF 7.2-34) and /Tabs=S on the page
    expect(catalog.get(PDFName.of('Lang'))?.toString()).toContain('en-US');
    expect(reloaded.getPage(0).node.get(PDFName.of('Tabs'))?.toString()).toBe('/S');
    // ViewerPreferences/DisplayDocTitle (7.1-10) and PDF/UA XMP metadata (5-1)
    const vp = reloaded.context.lookup(catalog.get(PDFName.of('ViewerPreferences'))) as PDFDict;
    expect(vp.get(PDFName.of('DisplayDocTitle'))).toBe(PDFBool.True);
    expect(catalog.get(PDFName.of('Metadata'))).toBeTruthy();

    // content stream carries MCID marked content
    const page = reloaded.getPage(0);
    const streamObj = reloaded.context.lookup(page.node.get(PDFName.of('Contents')));
    const bytes = streamObj instanceof PDFRawStream
      ? decodePDFRawStream(streamObj).decode()
      : (streamObj as unknown as { decode(): Uint8Array }).decode();
    let cs = '';
    for (let i = 0; i < bytes.length; i++) cs += String.fromCharCode(bytes[i]);
    expect(cs).toContain('/H1 <</MCID 0>> BDC');
    expect(cs).toContain('BDC');
    expect((cs.match(/EMC/g) || []).length).toBe(5);

    // round-trip the /StructTreeRoot back to a tag tree via the repo's own reader
    const { tree } = await serializeStructTreeAsync(tagged as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    expect(tree).toHaveLength(1);
    const document = tree[0];
    expect(document.tag).toBe('Document');
    const top = (document.children || []).map((c) => c.tag);
    expect(top).toEqual(['H1', 'P', 'P', 'L']);

    // leaves carry their MCID; the list nests L > LI > LBody
    const [h1, p1] = document.children!;
    expect(h1.mcids).toEqual([0]);
    expect(p1.mcids).toEqual([1]);
    const list = document.children![3];
    expect((list.children || []).map((c) => c.tag)).toEqual(['LI', 'LI']);
    const firstLi = list.children![0];
    expect((firstLi.children || []).map((c) => c.tag)).toEqual(['LBody']);
    expect(firstLi.children![0].mcids).toEqual([3]);
  });

  it('tags a Link annotation as a Link element with an OBJR and /Contents', async () => {
    const doc = await PDFDocument.load(await makeUntaggedPdf());
    const page = doc.getPage(0);
    const linkRef = doc.context.register(doc.context.obj({
      Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'),
      Rect: doc.context.obj([50, 40, 150, 60]),
      A: doc.context.obj({ S: PDFName.of('URI'), URI: PDFString.of('https://example.com') }),
    }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([linkRef]));

    buildStructTreeFromZones(doc, ZONES);
    const tagged = await doc.save();

    // a Link element now sits under the Document
    const { tree } = await serializeStructTreeAsync(tagged as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    expect((tree[0].children || []).map((c) => c.tag)).toContain('Link');

    // the annotation gained a /Contents alt (the URI) and a /StructParent
    const reloaded = await PDFDocument.load(tagged);
    const annots = reloaded.context.lookup(reloaded.getPage(0).node.get(PDFName.of('Annots'))) as PDFArray;
    const annot = reloaded.context.lookup(annots.get(0)) as PDFDict;
    expect(annot.get(PDFName.of('Contents'))?.toString()).toContain('example.com');
    expect(annot.get(PDFName.of('StructParent'))).toBeTruthy();
  });

  it('refuses a PDF that already has a /StructTreeRoot (no double-tagging)', async () => {
    const doc = await PDFDocument.load(await makeUntaggedPdf());
    buildStructTreeFromZones(doc, ZONES);                 // now tagged
    expect(() => buildStructTreeFromZones(doc, ZONES)).toThrow(/ALREADY_TAGGED/);
  });

  it('sets an /A /BBox on Figure elements (region for downstream crop/alt)', async () => {
    // A diagram label (one short line) -- a Figure, not prose.
    const src = await PDFDocument.create();
    const pg = src.addPage([400, 600]);
    pg.drawText('Fig. 1', { x: 60, y: 460, size: 8, font: await src.embedFont(StandardFonts.Helvetica) });
    const doc = await PDFDocument.load(await src.save());
    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 50, y: 100, w: 200, h: 80 }, zoneType: 'figure' }]);
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let figureBBox: unknown = null;
    const walk = (n: unknown): void => {
      if (!(n instanceof PDFDict)) return;
      if (n.get(PDFName.of('S'))?.toString() === '/Figure') {
        const a = n.get(PDFName.of('A'));
        if (a instanceof PDFDict) figureBBox = a.get(PDFName.of('BBox'));
      }
      const k = n.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureBBox).toBeInstanceOf(PDFArray); // device-space [x1 y1 x2 y2]
  });

  it('drops a Figure zone that overlaps no real content (a zone-detector false positive)', async () => {
    // Real incident (2026-09-27, X3 title page): the YOLO detector flagged a
    // "figure" region over blank whitespace -- no text, image, or path painted
    // anywhere inside its bbox. Creating a Figure StructElem there left an
    // orphan with no /K (invalid PDF/UA) and an unfixable "missing alt text"
    // issue for content that doesn't exist. Pick a bbox far from any drawn
    // text (the page's content sits in y=[420,570]; this sits at y=[50,90]).
    const doc = await PDFDocument.load(await makeUntaggedPdf());
    const result = buildStructTreeFromZones(doc, [
      z('section-header', 30, 20),                                    // real: bound to 'Chapter One'
      { pageNumber: 1, bbox: { x: 50, y: 500, w: 200, h: 40 }, zoneType: 'figure' }, // blank region
    ]);
    // The section-header binds; the four body lines the zones miss become
    // paragraphs of their own (30-40 pt apart at 12 pt: wider than normal
    // spacing). Nothing binds the blank Figure zone.
    expect(result.mcids).toBe(5);
    expect(result.unzonedParagraphZones).toBe(4);

    const tagged = await doc.save();
    const { tree } = await serializeStructTreeAsync(tagged as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    const topTags = (tree[0].children || []).map((c) => c.tag);
    expect(topTags).not.toContain('Figure');
    expect(topTags).toEqual(['H1', 'P', 'P', 'P', 'P']);
  });

  it('demotes a Figure zone whose only content is an internal production stamp to Artifact, not a Figure', async () => {
    // Real bug, 2026-11-25 (see git log): tagContentStream assigns an MCID
    // to a zone whenever ANY marked content falls inside its bbox -- a
    // lone production stamp (job/author/figure-code slug, no image or
    // vector under it at all) satisfies that and used to survive as a
    // real Figure struct element, which Auto Mode's own alt-text drafting
    // then hallucinated page-irrelevant alt text for (confirmed live on a
    // real title). This text is NOT an image/vector, and it's NOT a
    // genuine diagram caption either (T1's own legitimate
    // text-only diagrams must still survive -- see the next test) --
    // it's a pure internal artifact a reader never needs announced.
    const doc = await PDFDocument.create();
    const page = doc.addPage([450, H]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Chapter One', { x: 50, y: 560, size: 18, font });
    page.drawText('X1234/Smith/A01.01/123456/ab-R2', { x: 50, y: 520, size: 6, font });
    const untagged = await doc.save();

    const loaded = await PDFDocument.load(untagged);
    const result = buildStructTreeFromZones(loaded, [
      z('section-header', 30, 20),
      z('figure', 70, 20),
    ]);
    // The heading's own MCID still counts; the stamp's MCID was retagged
    // to /Artifact before the content stream was ever committed, so it
    // never reaches zoneMcids/build() as a kept element either.
    expect(result.mcids).toBe(1);

    const tagged = await loaded.save();
    const { tree } = await serializeStructTreeAsync(tagged as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    const topTags = (tree[0].children || []).map((c) => c.tag);
    expect(topTags).not.toContain('Figure');
    expect(topTags).toEqual(['H1']);
  });

  it('keeps a genuine text-only Figure (a real diagram made of positioned text, not a production stamp)', async () => {
    // T1 pp72/74's own real shape: a text-only Figure that's a
    // legitimate diagram, not a stamp -- must NOT be demoted just because
    // it has no image/vector content. looksLikeProductionStamp's own
    // pattern (3+ slash-delimited short tokens, no internal spaces) is
    // deliberately narrow so ordinary prose like this survives untouched.
    const doc = await PDFDocument.create();
    const page = doc.addPage([450, H]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Chapter One', { x: 50, y: 560, size: 18, font });
    page.drawText('Low cost leadership vs differentiation strategy', { x: 50, y: 520, size: 10, font });
    const untagged = await doc.save();

    const loaded = await PDFDocument.load(untagged);
    const result = buildStructTreeFromZones(loaded, [
      z('section-header', 30, 20),
      z('figure', 70, 20),
    ]);
    expect(result.mcids).toBe(2); // both the heading AND the diagram's own text survive

    const tagged = await loaded.save();
    const { tree } = await serializeStructTreeAsync(tagged as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    const topTags = (tree[0].children || []).map((c) => c.tag);
    expect(topTags).toContain('Figure');
  });

  it('artifact-wraps a page with zero detected zones instead of skipping it entirely', async () => {
    // Real incident (X3, confirmed by an external PAC-tool report): pages
    // with only print-shop registration marks / production slug text and no
    // real body content got zero detected zones, so the old per-page loop
    // (keyed off zonesByPage) skipped them completely -- leaving their raw
    // text totally unmarked (not even /Artifact), a genuine "Text object not
    // tagged" violation repeated on every such page in a real 242-page doc.
    const doc = await PDFDocument.load(await makeUntaggedPdfWithBlankSlugPage());
    buildStructTreeFromZones(doc, [z('section-header', 30, 20)]); // zones only for page 1
    const tagged = await doc.save();

    const reloaded = await PDFDocument.load(tagged);
    const page2 = reloaded.getPage(1);
    expect(page2.node.get(PDFName.of('StructParents'))).toBeTruthy(); // now processed, not skipped

    const streamObj = reloaded.context.lookup(page2.node.get(PDFName.of('Contents')));
    const bytes = streamObj instanceof PDFRawStream
      ? decodePDFRawStream(streamObj).decode()
      : (streamObj as unknown as { decode(): Uint8Array }).decode();
    let cs = '';
    for (let i = 0; i < bytes.length; i++) cs += String.fromCharCode(bytes[i]);
    expect(cs).toContain('/Artifact BMC');
    expect(cs).toContain('EMC');
  });

  it('does not destroy a page whose /Contents cannot be decoded', async () => {
    // Real risk flagged in review: since every page is now processed (not
    // just zoned ones), a page whose content genuinely can't be decoded must
    // not have its real (still-intact) Contents silently replaced with an
    // empty stream. Swap in a raw stream declaring an unsupported filter --
    // decodePDFRawStream throws synchronously for it, simulating a genuine
    // decode failure (as opposed to a legitimately empty page).
    const doc = await PDFDocument.load(await makeUntaggedPdf());
    const page = doc.getPage(0);
    const corrupt = PDFRawStream.of(
      doc.context.obj({ Filter: PDFName.of('CCITTFaxDecode') }),
      new Uint8Array([1, 2, 3]),
    );
    const corruptRef = doc.context.register(corrupt);
    page.node.set(PDFName.of('Contents'), corruptRef);

    buildStructTreeFromZones(doc, ZONES);

    // Contents must be untouched -- still the same corrupt stream, not an
    // empty replacement that would have destroyed real content on an
    // actually-valid page hitting this same decode-failure path.
    expect(page.node.get(PDFName.of('Contents'))).toBe(corruptRef);
    expect(page.node.get(PDFName.of('StructParents'))).toBeUndefined();
  });

  it('is a no-op for a PDF with no zones', async () => {
    const doc = await PDFDocument.load(await makeUntaggedPdf());
    const result = buildStructTreeFromZones(doc, []);
    expect(result).toEqual({ elements: 0, mcids: 0, pages: 0, droppedZoneCounts: {}, unzonedParagraphZones: 0, runningHeadZones: 0, proseFigures: 0, proseHeadings: 0, hasParts: false, headingCappedHeadings: [] });
    expect(doc.catalog.get(PDFName.of('StructTreeRoot'))).toBeFalsy();
  });
});

describe('pageDensityFromTextBoxes', () => {
  const box = (width: number): TextBox => ({ x0: 0, x1: width, y0: 0, y1: 10 });

  it('sums box width, not box count, so a divider page of many short runs reads sparser than a body page of few long ones (regression, Codex PR #1126)', () => {
    // Codex's own counterexample: textBoxesFromItems makes one box per
    // pdfjs text run, not per character. A divider page's text can come
    // back as several short, separately-encoded runs (here: 6 single-
    // character boxes) while a body page's text comes back as a handful of
    // long runs (here: 20 wide boxes) holding far more actual content.
    // Box COUNT alone (6 vs 20) doesn't show that gap -- summed width does.
    const pageText: PageTextBoxes = new Map([
      [1, Array.from({ length: 6 }, () => box(6))], // divider page: 6 narrow runs
      [2, Array.from({ length: 20 }, () => box(500))], // body page: 20 wide runs
    ]);

    const byCount = new Map([...pageText.entries()].map(([p, boxes]) => [p, boxes.length]));
    // Box count alone: the divider page's count (6) is well above 20% of
    // the body page's count (20) -- isSparsePage's threshold -- so the old
    // computation would NOT have read the divider page as sparse.
    expect(byCount.get(1)!).toBeGreaterThan(0.2 * byCount.get(2)!);

    const density = pageDensityFromTextBoxes(pageText);
    expect(density.get(1)).toBe(36);
    expect(density.get(2)).toBe(10000);
    // Summed width: the divider page is comfortably below the same 20%
    // threshold relative to the body page -- correctly read as sparse.
    expect(density.get(1)!).toBeLessThan(0.2 * density.get(2)!);
  });
});

describe('groupUnzonedLines', () => {
  const line = (x: number, y: number, size = 10) => ({ x, endX: x + 200, y, size });

  it('joins lines at normal spacing in one column, including a paragraph’s indented first line', () => {
    const paras = groupUnzonedLines([line(65, 500), line(50, 488), line(50, 476)]);
    expect(paras.map((p) => p.length)).toEqual([3]);
  });

  it('starts a new paragraph at an indent, a larger gap, another column or a size change', () => {
    const paras = groupUnzonedLines([
      line(50, 500), line(50, 488),       // paragraph 1
      line(65, 476),                      // indented: new paragraph
      line(50, 464),                      // continues it (back from the indent)
      line(50, 430),                      // 34 pt gap: new paragraph
      line(260, 418),                     // another column: new paragraph
      line(260, 400, 16),                 // bigger type: new paragraph
    ]);
    expect(paras.map((p) => p.length)).toEqual([2, 2, 1, 1, 1]);
  });
});

describe('buildStructTreeFromZones: body text the detector left in no zone', () => {
  // Three pages, so the running head recurs: band text in no zone is judged like a header/footer zone's
  // (bandZonesForUnzonedText), and a running head is one by recurring on other pages.
  async function pageWithOneTextObject(crop?: [number, number, number, number]): Promise<PDFDocument> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 3; i++) {
      const page = doc.addPage([450, H]);
      if (crop) page.setCropBox(...crop);
      page.drawText('Section title', { x: 50, y: 520, size: 16, font });
    }
    const untagged = await PDFDocument.load(await doc.save());
    // Append to each page one text object holding a running head, a page number and two body lines.
    untagged.getPages().forEach((p, i) => {
      const fontKey = (p.node.Resources()!.lookup(PDFName.of('Font'), PDFDict).keys()[0]).toString();
      const extra = untagged.context.flateStream(
        `BT ${fontKey} 10 Tf 1 0 0 1 50 585 Tm (Running head) Tj 0 -95 Td (Body one) Tj 0 -12 Td (Body two) Tj 150 -470 Td (${7 + i}) Tj ET`,
      );
      const ref = untagged.context.register(extra);
      const contents = p.node.lookup(PDFName.of('Contents'));
      if (contents instanceof PDFArray) contents.push(ref);
      else p.node.set(PDFName.of('Contents'), untagged.context.obj([p.node.get(PDFName.of('Contents')) as PDFRef, ref]));
    });
    return untagged;
  }

  function tagsInContent(doc: PDFDocument): string {
    const c = doc.getPage(0).node.lookup(PDFName.of('Contents'));
    const stream = c instanceof PDFArray ? doc.context.lookup(c.get(0)) : c;
    return Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString('latin1');
  }

  it('tags body lines as one paragraph and leaves the running head and page number as Artifacts', async () => {
    const doc = await pageWithOneTextObject();
    // Only the titles have zones (top-left y = 600 - 536).
    const result = buildStructTreeFromZones(doc, [1, 2, 3].map((p) => ({ pageNumber: p, bbox: { x: 40, y: 64, w: 300, h: 24 }, zoneType: 'section-header' as const })));
    expect(result.unzonedParagraphZones).toBe(3);
    // Per page, the running head and the page number: one band zone each, both kept as Artifacts.
    expect(result.unzonedBandZones).toBe(6);
    const content = tagsInContent(doc);
    expect(content).toMatch(/\/Artifact BMC BT .*\(Running head\) Tj\s+EMC\s+\/P <<\/MCID \d+>> BDC 0 -95 Td \(Body one\) Tj 0 -12 Td \(Body two\) Tj\s+EMC\s+\/Artifact BMC 150 -470 Td \(7\) Tj ET\s+EMC/);

    const { tree } = await serializeStructTreeAsync((await doc.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    expect((tree[0].children || []).map((c) => c.tag).slice(0, 2)).toEqual(['H1', 'P']);
  });

  it('judges the header/footer bands by the CropBox, not the MediaBox', async () => {
    // Visible page y 100..500: the line at y=490 is in its top band (judged as a header line,
    // not made a body paragraph), though it is mid-page by the MediaBox (600 tall).
    const doc = await PDFDocument.create();
    const page = doc.addPage([450, H]);
    page.setCropBox(0, 100, 450, 400);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Cropped running head', { x: 50, y: 490, size: 9, font });
    page.drawText('Body text', { x: 50, y: 300, size: 10, font });
    const loaded = await PDFDocument.load(await doc.save());
    // Only the body line has a zone: device band 290..310, i.e. 190 pt below the CropBox top (500).
    const result = buildStructTreeFromZones(loaded, [{ pageNumber: 1, bbox: { x: 40, y: 190, w: 300, h: 20 }, zoneType: 'paragraph' }]);
    expect(result.unzonedParagraphZones).toBe(0);
    expect(result.unzonedBandZones).toBe(1);
  });
});

describe('zoneToDevice: zones are measured from the CropBox', () => {
  it('maps a zone from the CropBox top-left to device space', () => {
    const page = { getCropBox: () => ({ x: 80, y: 100, width: 430, height: 650 }) };
    expect(zoneToDevice(page, { x: 50, y: 100, w: 300, h: 20 })).toEqual({ xLeft: 130, xRight: 430, yTop: 650, yBottom: 630 });
  });

  it('binds the text of a cropped page to its zone (the MediaBox reading missed it)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    page.setCropBox(80, 100, 430, 650);           // visible page: x 80..510, y 100..750
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Body line', { x: 130, y: 640, size: 10, font });
    const loaded = await PDFDocument.load(await doc.save());
    // From the CropBox top-left: x 130-80 = 50, y 750-650 = 100.
    const result = buildStructTreeFromZones(loaded, [{ pageNumber: 1, bbox: { x: 40, y: 95, w: 300, h: 20 }, zoneType: 'section-header' }]);
    expect(result.unzonedParagraphZones).toBe(0);
    const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    expect((tree[0].children || []).map((c) => c.tag)).toEqual(['H1']);
  });
});

describe('buildStructTreeFromZones: running heads the detector labelled section-header', () => {
  // Page 400 x 600; the header band is the top 12% (y >= 528), the footer the bottom 10% (y <= 60).
  type PageSpec = { head?: string; headY?: number; rightAligned?: boolean; boxH?: number; secondLineY?: number };
  async function book(pagesSpec: PageSpec[]) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const zones: OrderableZone[] = [];
    pagesSpec.forEach((spec, i) => {
      const page = doc.addPage([400, 600]);
      const headY = spec.headY ?? 560;
      if (spec.head) {
        // Right-aligned heads end at x 350, so their left edge moves with their length.
        const width = font.widthOfTextAtSize(spec.head, 9);
        const x = spec.rightAligned ? 350 - width : 50;
        page.drawText(spec.head, { x, y: headY, size: 9, font });
        if (spec.secondLineY !== undefined) page.drawText('continued', { x, y: spec.secondLineY, size: 9, font });
        // Box edges sit a fraction of a point inside the glyphs, as detector boxes do.
        const left = x + 0.4;
        const right = spec.rightAligned ? 350 : x + width;
        zones.push({ pageNumber: i + 1, zoneType: 'section-header', bbox: { x: left, y: 600 - headY - 12, w: right - left, h: spec.boxH ?? 18 } });
      }
      page.drawText(`Body text on page ${i + 1}.`, { x: 50, y: 300, size: 11, font });
      zones.push({ pageNumber: i + 1, zoneType: 'paragraph', bbox: { x: 40, y: 285, w: 300, h: 25 } });
    });
    const loaded = await PDFDocument.load(await doc.save());
    const result = buildStructTreeFromZones(loaded, zones);
    const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    const headings = (tree[0].children || []).filter((c) => /^H\d$/.test(c.tag)).length;
    return { result, headings };
  }

  it('tags a running head with the same text on every page as an Artifact', async () => {
    // Page numbers in the head differ per page; digits are normalised away.
    const { result, headings } = await book([1, 2, 3, 4, 5, 6].map((n) => ({ head: `${n}  A Field Guide` })));
    expect(result.runningHeadZones).toBe(6);
    expect(headings).toBe(0);
  });

  it('tags per-chapter running heads (one variant per run of pages) as Artifacts', async () => {
    const heads = ['Chapter One Title', 'Chapter One Title', 'Chapter One Title', 'Another Chapter', 'Another Chapter', 'Another Chapter'];
    const { result, headings } = await book(heads.map((head) => ({ head })));
    expect(result.runningHeadZones).toBe(6);
    expect(headings).toBe(0);
  });

  it('tags right-aligned per-chapter running heads as Artifacts (one slot by their right edge)', async () => {
    const heads = ['Short', 'Short', 'Short', 'A Much Longer Chapter Title', 'A Much Longer Chapter Title', 'A Much Longer Chapter Title'];
    const { result, headings } = await book(heads.map((head) => ({ head, rightAligned: true })));
    expect(result.runningHeadZones).toBe(6);
    expect(headings).toBe(0);
  });

  it('judges the band by the text, not the box: a box reaching past the band line still qualifies', async () => {
    // Box from y 572 down to 512, past the header band line (528); the text's baseline (560) is inside.
    const { result, headings } = await book([1, 2, 3, 4, 5, 6].map(() => ({ head: 'A Field Guide', boxH: 60 })));
    expect(result.runningHeadZones).toBe(6);
    expect(headings).toBe(0);
  });

  it('keeps a recurring heading with a text line below the band line', async () => {
    const { result, headings } = await book([1, 2, 3, 4, 5, 6].map(() => ({ head: 'A Field Guide', boxH: 60, secondLineY: 520 })));
    expect(result.runningHeadZones).toBe(0);
    expect(headings).toBe(6);
  });

  it('keeps a heading whose text recurs below the thresholds (4 pages, one variant)', async () => {
    const { result, headings } = await book([
      { head: 'Repeated Head' }, { head: 'Repeated Head' }, { head: 'Repeated Head' }, { head: 'Repeated Head' }, {}, {}, {}, {}, {}, {},
    ]);
    expect(result.runningHeadZones).toBe(0);
    expect(headings).toBe(4);
  });

  it('keeps a recurring heading that is not inside a page band', async () => {
    const { result, headings } = await book([1, 2, 3, 4, 5, 6].map(() => ({ head: 'Section Opening', headY: 450 })));
    expect(result.runningHeadZones).toBe(0);
    expect(headings).toBe(6);
  });
});

describe('a Figure box over body text with no image (detector false positive)', () => {
  async function page(figureLines: string[], figureSize: number) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pg = doc.addPage([400, 600]);
    // Body text sets the document's body size (11 pt).
    [0, 1, 2, 3, 4, 5].forEach((i) => pg.drawText(`Ordinary body text line number ${i}.`, { x: 50, y: 300 - i * 14, size: 11, font }));
    figureLines.forEach((t, i) => pg.drawText(t, { x: 50, y: 500 - i * 14, size: figureSize, font }));
    const loaded = await PDFDocument.load(await doc.save());
    const result = buildStructTreeFromZones(loaded, [
      { pageNumber: 1, zoneType: 'figure', bbox: { x: 40, y: 85, w: 320, h: 20 + figureLines.length * 14 } },
      { pageNumber: 1, zoneType: 'paragraph', bbox: { x: 40, y: 285, w: 320, h: 90 } },
    ]);
    const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    return { result, tags: (tree[0].children || []).map((c) => c.tag) };
  }

  it('tags two or more lines of body-size text as P', async () => {
    const { result, tags } = await page(['A paragraph the detector boxed', 'as a figure, in body type.'], 11);
    expect(result.proseFigures).toBe(1);
    expect(tags).not.toContain('Figure');
  });

  it('keeps one short body-size line as a Figure (a diagram label, #886)', async () => {
    const { result, tags } = await page(['Low cost vs differentiation'], 11);
    expect(result.proseFigures).toBe(0);
    expect(tags).toContain('Figure');
  });

  it('keeps small-type labels as a Figure, however many lines', async () => {
    const { result, tags } = await page(['Input', 'Process', 'Output'], 7);
    expect(result.proseFigures).toBe(0);
    expect(tags).toContain('Figure');
  });
});

describe('isBodyProse', () => {
  const stats = (sizes: Array<[number, number]>, baselines: number[], glyphs: number) => ({ sizes: new Map(sizes), baselines, glyphs });
  it('one long body-size line (12+ words) is prose', () => {
    expect(isBodyProse(stats([[11, 1]], [500], 70), 11)).toBe(true);
  });
  it('mostly small text is not prose', () => {
    expect(isBodyProse(stats([[11, 1], [7, 3]], [500, 480, 460, 440], 80), 11)).toBe(false);
  });
});

describe('a section-header box over body prose (detector false positive)', () => {
  async function page(lines: string[], size: number, bold = false) {
    const doc = await PDFDocument.create();
    const regular = await doc.embedFont(StandardFonts.Helvetica);
    const heavy = await doc.embedFont(StandardFonts.HelveticaBold);
    const pg = doc.addPage([400, 600]);
    // Body text sets the document's body size (11 pt).
    [0, 1, 2, 3, 4, 5].forEach((i) => pg.drawText(`Ordinary body text line number ${i}.`, { x: 50, y: 300 - i * 14, size: 11, font: regular }));
    lines.forEach((t, i) => pg.drawText(t, { x: 50, y: 500 - i * 14, size, font: bold ? heavy : regular }));
    const loaded = await PDFDocument.load(await doc.save());
    const result = buildStructTreeFromZones(loaded, [
      { pageNumber: 1, zoneType: 'section-header', bbox: { x: 40, y: 85, w: 320, h: 20 + lines.length * 14 } },
      { pageNumber: 1, zoneType: 'paragraph', bbox: { x: 40, y: 285, w: 320, h: 90 } },
    ]);
    const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
    return { result, tags: (tree[0].children || []).map((c) => c.tag) };
  }
  const isHeading = (t: string | undefined) => /^H[1-6]$/.test(t ?? '');

  it('tags three lines of regular body-size text as P', async () => {
    const { result, tags } = await page(['The detector boxed this paragraph', 'as a section header, but it runs', 'over three lines of body type'], 11);
    expect(result.proseHeadings).toBe(1);
    expect(tags.some(isHeading)).toBe(false);
  });

  it('tags a one-line sentence in regular body type as P', async () => {
    const { result, tags } = await page(['This line ends like a sentence.'], 11);
    expect(result.proseHeadings).toBe(1);
    expect(tags.some(isHeading)).toBe(false);
  });

  it('keeps a short regular body-size heading', async () => {
    const { result, tags } = await page(['Key terms'], 11);
    expect(result.proseHeadings).toBe(0);
    expect(tags.some(isHeading)).toBe(true);
  });

  it('keeps a bold heading at body size, even one that ends with a full stop', async () => {
    const { result, tags } = await page(['Practice what you learned.'], 11, true);
    expect(result.proseHeadings).toBe(0);
    expect(tags.some(isHeading)).toBe(true);
  });

  it('keeps a heading set larger than body type, however long', async () => {
    const { result, tags } = await page(['A long display heading that wraps', 'onto a second line and then', 'onto a third one as well'], 16);
    expect(result.proseHeadings).toBe(0);
    expect(tags.some(isHeading)).toBe(true);
  });
});

describe('isProseHeading', () => {
  const regular = () => ({ bold: false, simple: true });
  const stats = (lastChar: string, glyphs = 20, baselines = [500]) => ({ sizes: new Map([[11, baselines.length]]), baselines, glyphs, fonts: new Map([['F1', baselines.length]]), lastChar });
  it('reads a sentence ending only from a one-byte font', () => {
    expect(isProseHeading(stats('.'), 11, regular)).toBe(true);
    expect(isProseHeading(stats('.'), 11, () => ({ bold: false, simple: false }))).toBe(false);
  });
  it('treats about 12+ words (~60 glyphs) as prose', () => {
    expect(isProseHeading(stats('s', 60), 11, regular)).toBe(true);
    expect(isProseHeading(stats('s', 30), 11, regular)).toBe(false);
  });
});
