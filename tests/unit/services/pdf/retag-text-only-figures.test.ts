import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFDict, PDFName, PDFRef, PDFNumber, PDFArray, PDFObject } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { extractStructureTagsForPage, resolveElementRef } from '../../../../src/services/pdf/structure-tag-inventory.service';
import { retagTextOnlyFigures } from '../../../../src/services/pdf/retag-text-only-figures';

// Synthetic-fixture-only: builds a minimal but real Seam-C-shaped tagged PDF
// (a genuine /StructTreeRoot + /ParentTree + content-stream BDC/EMC spans)
// entirely from pdf-lib primitives -- no bytes from any real document.
// Mirrors the real shape struct-tree-builder.ts produces closely enough for
// pdfStructureWriterService.mergeElementInto to actually operate on it (it
// needs a real, correctly-sized /ParentTree leaf array per page, which
// multi-panel-figure-grouping.test.ts's own simpler fixture builder doesn't
// need since it never mutates the tree).
//
// Every text span gets an explicit `Tm` placing its own baseline at its own
// bbox's lower-left corner (same origin the `re` below it uses) -- not just
// a bare `BT (text) Tj ET` left at whatever the text matrix happened to be.
// retagTextOnlyFigures's baseline-overlap check is specifically about real
// per-span line position, so the fixture has to actually position each
// span's text independently, not rely on every span coincidentally reading
// as "anchored at the origin."

interface FixtureSpan {
  mcid: number;
  /** Top-left origin, matching StructureTagBoundingBox's own convention. */
  bbox: { x: number; y: number; width: number; height: number };
  /** Real vector-paint content (a filled rect) under this span. */
  paint?: boolean;
  /** A bare image XObject invocation under this span. */
  image?: boolean;
  /** Text-show content under this span. */
  text?: string;
}

interface FixtureElement {
  tag: string;
  spans: FixtureSpan[];
}

interface FixturePage {
  width: number;
  height: number;
  elements: FixtureElement[];
}

async function buildSeamCStyleDocument(pages: FixturePage[]): Promise<PDFDocument> {
  const doc = await PDFDocument.create();

  const rootObj = doc.context.obj({ Type: PDFName.of('StructTreeRoot') }) as PDFDict;
  const rootRef = doc.context.register(rootObj);
  const docObj = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), P: rootRef }) as PDFDict;
  const docRef = doc.context.register(docObj);
  const docKids: PDFRef[] = [];
  const numsEntries: PDFObject[] = [];

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const pageSpec = pages[pageIdx];
    const page = doc.addPage([pageSpec.width, pageSpec.height]);
    page.node.set(PDFName.of('StructParents'), PDFNumber.of(pageIdx));

    let content = '';
    const slotOwners = new Map<number, PDFRef>();
    let maxMcid = -1;

    for (const el of pageSpec.elements) {
      const dict = doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(el.tag), P: docRef, Pg: page.ref }) as PDFDict;
      const ref = doc.context.register(dict);
      if (el.spans.length === 1) {
        dict.set(PDFName.of('K'), PDFNumber.of(el.spans[0].mcid));
      } else {
        dict.set(PDFName.of('K'), doc.context.obj(el.spans.map((s) => PDFNumber.of(s.mcid))));
      }
      docKids.push(ref);

      for (const span of el.spans) {
        maxMcid = Math.max(maxMcid, span.mcid);
        slotOwners.set(span.mcid, ref);

        const pdfY = pageSpec.height - span.bbox.y - span.bbox.height;
        content += `/Tag <</MCID ${span.mcid}>> BDC\n`;
        // A bare `re` (no paint operator) still contributes real geometry to
        // the bbox walk (mcid-bounding-box.ts's own `case 're'` tracks it
        // unconditionally) without tripping mcidHasImageOrVectorContent
        // (which only matches an actual paint/Do/BI operator) -- this is how
        // a "text-only" fixture span still gets a real, detectable bbox.
        content += `${span.bbox.x} ${pdfY} ${span.bbox.width} ${span.bbox.height} re\n`;
        if (span.paint) content += 'f\n';
        if (span.image) content += '/Im0 Do\n';
        if (span.text !== undefined) content += `BT 1 0 0 1 ${span.bbox.x} ${pdfY} Tm (${span.text}) Tj ET\n`;
        content += 'EMC\n';
      }
    }

    writePageContent(doc, pageIdx + 1, content);

    const slots: PDFObject[] = [];
    for (let m = 0; m <= maxMcid; m++) slots.push((slotOwners.get(m) ?? doc.context.obj({})) as PDFObject);
    numsEntries.push(PDFNumber.of(pageIdx), doc.context.obj(slots));
  }

  docObj.set(PDFName.of('K'), doc.context.obj(docKids as unknown as PDFObject[]));
  rootObj.set(PDFName.of('K'), doc.context.obj([docRef]));
  const parentTreeObj = doc.context.obj({ Nums: doc.context.obj(numsEntries) });
  const parentTreeRef = doc.context.register(parentTreeObj);
  rootObj.set(PDFName.of('ParentTree'), parentTreeRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);

  return doc;
}

function tagOf(doc: PDFDocument, elementId: string): string | undefined {
  const ref = resolveElementRef(doc, elementId);
  const dict = ref ? doc.context.lookup(ref) : null;
  if (!(dict instanceof PDFDict)) return undefined;
  const s = dict.get(PDFName.of('S'));
  return s instanceof PDFName ? s.decodeText() : undefined;
}

/** The bare-MCID values of `elementId`'s own /K, in array order -- only
 *  meaningful for an element whose kids are all bare MCIDs (true of every
 *  P/Caption fixture below), used to assert real reading-order position. */
function kidMcids(doc: PDFDocument, elementId: string): number[] {
  const ref = resolveElementRef(doc, elementId);
  const dict = ref ? doc.context.lookup(ref) : null;
  if (!(dict instanceof PDFDict)) return [];
  const k = dict.get(PDFName.of('K'));
  if (k instanceof PDFNumber) return [k.asNumber()];
  if (k instanceof PDFArray) {
    return k.asArray().map((item) => (item instanceof PDFNumber ? item.asNumber() : -1));
  }
  return [];
}

describe('retagTextOnlyFigures', () => {
  it('merges a short text-only Figure into an overlapping P on the same text line', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'P', spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 70, height: 20 }, text: 'Main paragraph text.' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 75, y: 50, width: 20, height: 20 }, text: '12' }] },
        ],
      },
    ]);

    const beforeFigureCount = extractStructureTagsForPage(doc, 1).filter((e) => e.tag === 'Figure').length;
    const result = retagTextOnlyFigures(doc);

    expect(beforeFigureCount).toBe(1);
    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 1, standaloneCount: 0, pagesAffected: [1] });

    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
    const p = after.find((e) => e.tag === 'P');
    expect(p).toBeTruthy();
  });

  it('merges a short text-only Figure that overlaps a Caption on its own text line', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Caption', spans: [{ mcid: 0, bbox: { x: 10, y: 100, width: 90, height: 15 }, text: 'FIGURE 1' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 70, y: 100, width: 20, height: 15 }, text: 'A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 1, standaloneCount: 0, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
    expect(after.filter((e) => e.tag === 'Caption')).toHaveLength(1);
  });

  it('stands a short text-only Figure alone as its own P when nothing is nearby', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', spans: [{ mcid: 0, bbox: { x: 10, y: 10, width: 20, height: 10 }, text: '7' } ] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after).toHaveLength(1);
    expect(after[0].tag).toBe('P');
  });

  it('never merges a long text-only Figure, even when it perfectly overlaps a Caption on its own text line', async () => {
    const longText = 'This paragraph-length run of text is long enough that it reads like a real mis-tagged paragraph, not a stray label.';
    expect(longText.length).toBeGreaterThanOrEqual(60);

    const doc = await buildSeamCStyleDocument([
      {
        width: 300,
        height: 300,
        elements: [
          { tag: 'Caption', spans: [{ mcid: 0, bbox: { x: 10, y: 100, width: 90, height: 15 }, text: 'FIGURE 1' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 10, y: 100, width: 250, height: 15 }, text: longText }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    const caption = after.find((e) => e.tag === 'Caption');
    expect(caption).toBeTruthy();
    const p = after.find((e) => e.tag === 'P');
    expect(p).toBeTruthy();
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
  });

  it('merges a short text-only Figure into a nearby real (image) Figure, not into an also-overlapping P', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 100, height: 100 }, image: true }] },
          { tag: 'P', spans: [{ mcid: 2, bbox: { x: 90, y: 55, width: 100, height: 10 }, text: 'Body text continues here.' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 95, y: 58, width: 20, height: 8 }, text: 'Fig A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 1, mergedIntoTextCount: 0, standaloneCount: 0, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(1);
    expect(after.filter((e) => e.tag === 'P')).toHaveLength(1);
  });

  it('does not merge a fragment that overlaps a multi-line P\'s overall box but sits in the gap between its lines', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          {
            tag: 'P',
            spans: [
              { mcid: 0, bbox: { x: 10, y: 50, width: 150, height: 15 }, text: 'First wrapped line of the paragraph.' },
              { mcid: 2, bbox: { x: 10, y: 80, width: 150, height: 15 }, text: 'Second wrapped line continues it.' },
            ],
          },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 10, y: 65, width: 20, height: 8 }, text: 'Fig A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
    expect(after.filter((e) => e.tag === 'P')).toHaveLength(1);
    const span = after.find((e) => e.tag === 'Span');
    expect(span).toBeTruthy(); // overlaps the P's own aggregate box, just not on a real line of it
  });

  it('inserts a merged fragment in real reading-order position, not prepended to the front', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          {
            tag: 'P',
            spans: [
              { mcid: 0, bbox: { x: 10, y: 50, width: 40, height: 15 }, text: 'Line one' },
              { mcid: 2, bbox: { x: 10, y: 70, width: 40, height: 15 }, text: 'Line two' },
            ],
          },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 45, y: 50, width: 20, height: 15 }, text: 'X' }] },
        ],
      },
    ]);

    const pElementId = extractStructureTagsForPage(doc, 1).find((e) => e.tag === 'P')!.elementId;
    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 1, standaloneCount: 0, pagesAffected: [1] });
    expect(kidMcids(doc, pElementId)).toEqual([0, 1, 2]);
  });

  it('stands a short text-only Figure alone as a Span when it overlaps a non-mergeable element with no Figure or P/Caption/Lbl nearby', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'TD', spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 100, height: 100 }, text: 'Cell content' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 20, y: 60, width: 30, height: 10 }, text: 'Fig A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
    const span = after.find((e) => e.tag === 'Span');
    expect(span).toBeTruthy();
  });

  it('leaves an image Figure untouched even when it bundles a second, short text-only MCID', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          {
            tag: 'Figure',
            spans: [
              { mcid: 0, bbox: { x: 10, y: 50, width: 100, height: 100 }, image: true },
              { mcid: 1, bbox: { x: 10, y: 40, width: 40, height: 10 }, text: 'Fig. 1' },
            ],
          },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 0, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 0, pagesAffected: [] });
    expect(tagOf(doc, extractStructureTagsForPage(doc, 1)[0].elementId)).toBe('Figure');
  });

  it('leaves a real vector diagram with a text label untouched', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          {
            tag: 'Figure',
            spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 100, height: 100 }, paint: true, text: 'Diagram label' }],
          },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 0, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 0, pagesAffected: [] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(1);
  });

  it('is a no-op on a document with no /StructTreeRoot at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 300]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 0, mergedIntoFigureCount: 0, mergedIntoTextCount: 0, standaloneCount: 0, pagesAffected: [] });
  });
});
