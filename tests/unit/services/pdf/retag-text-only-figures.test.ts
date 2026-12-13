import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFDict, PDFName, PDFRef, PDFNumber, PDFObject } from 'pdf-lib';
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
        if (span.text !== undefined) content += `BT (${span.text}) Tj ET\n`;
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

describe('retagTextOnlyFigures', () => {
  it('merges a short text-only Figure into an overlapping P', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'P', spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 120, height: 20 }, text: 'Main paragraph text.' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 100, y: 55, width: 20, height: 10 }, text: '12' }] },
        ],
      },
    ]);

    const beforeFigureCount = extractStructureTagsForPage(doc, 1).filter((e) => e.tag === 'Figure').length;
    const result = retagTextOnlyFigures(doc);

    expect(beforeFigureCount).toBe(1);
    expect(result).toEqual({ retaggedCount: 1, mergedCount: 1, standaloneCount: 0, pagesAffected: [1] });

    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
    const p = after.find((e) => e.tag === 'P');
    expect(p).toBeTruthy();
  });

  it('merges a short text-only Figure sitting beside (not overlapping) a Caption', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Caption', spans: [{ mcid: 0, bbox: { x: 10, y: 100, width: 90, height: 15 }, text: 'FIGURE 1' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 10, y: 125, width: 20, height: 10 }, text: 'A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedCount: 1, standaloneCount: 0, pagesAffected: [1] });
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

    expect(result).toEqual({ retaggedCount: 1, mergedCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after).toHaveLength(1);
    expect(after[0].tag).toBe('P');
  });

  it('never merges a long text-only Figure, even when adjacent to a mergeable Caption', async () => {
    const longText = 'This paragraph-length run of text is long enough that it reads like a real mis-tagged paragraph, not a stray label.';
    expect(longText.length).toBeGreaterThanOrEqual(60);

    const doc = await buildSeamCStyleDocument([
      {
        width: 300,
        height: 300,
        elements: [
          { tag: 'Caption', spans: [{ mcid: 0, bbox: { x: 10, y: 100, width: 90, height: 15 }, text: 'FIGURE 1' }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 10, y: 120, width: 250, height: 40 }, text: longText }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    const caption = after.find((e) => e.tag === 'Caption');
    expect(caption).toBeTruthy();
    const p = after.find((e) => e.tag === 'P');
    expect(p).toBeTruthy();
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(0);
  });

  it('stands a short text-only Figure alone as a Span when it overlaps another element but nothing is mergeable', async () => {
    const doc = await buildSeamCStyleDocument([
      {
        width: 200,
        height: 300,
        elements: [
          { tag: 'Figure', spans: [{ mcid: 0, bbox: { x: 10, y: 50, width: 100, height: 100 }, image: true }] },
          { tag: 'Figure', spans: [{ mcid: 1, bbox: { x: 20, y: 60, width: 30, height: 10 }, text: 'Fig A' }] },
        ],
      },
    ]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 1, mergedCount: 0, standaloneCount: 1, pagesAffected: [1] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(1);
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

    expect(result).toEqual({ retaggedCount: 0, mergedCount: 0, standaloneCount: 0, pagesAffected: [] });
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

    expect(result).toEqual({ retaggedCount: 0, mergedCount: 0, standaloneCount: 0, pagesAffected: [] });
    const after = extractStructureTagsForPage(doc, 1);
    expect(after.filter((e) => e.tag === 'Figure')).toHaveLength(1);
  });

  it('is a no-op on a document with no /StructTreeRoot at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 300]);

    const result = retagTextOnlyFigures(doc);

    expect(result).toEqual({ retaggedCount: 0, mergedCount: 0, standaloneCount: 0, pagesAffected: [] });
  });
});
