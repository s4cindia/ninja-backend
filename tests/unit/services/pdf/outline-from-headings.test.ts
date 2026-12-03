/**
 * QC Theme C3: bookmarks rebuilt from the corrected headings.
 *
 * - The outline Ninja generated follows the headings when they change.
 * - A publisher's own outline is kept.
 * - Front matter before the first heading gets a bookmark.
 * - A heading that runs over two lines keeps the space between them (F-03).
 *
 * Fixtures: synthetic pages tagged by Seam-C's own from-scratch tagger
 * (buildStructTreeFromZones), each element's /S then set explicitly, the
 * same machinery heading-plan-writer.test.ts uses.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFHexString, PDFString, StandardFonts } from 'pdf-lib';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { pdfStructureWriterService, joinHeadingText, NINJA_OUTLINE_MARK } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { rebuildOutlineFromHeadings } from '../../../../src/services/pdf/heading-plan-writer';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';

const W = 432;
const H = 648;

interface Line { page: number; text: string; size: number; y: number; tag: string }

function taggedElements(doc: PDFDocument): Array<{ ref: PDFRef; dict: PDFDict }> {
  const out: Array<{ ref: PDFRef; dict: PDFDict }> = [];
  const root = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  const visit = (ref: PDFRef, depth: number) => {
    if (depth > 40) return;
    const dict = doc.context.lookup(ref);
    if (!(dict instanceof PDFDict)) return;
    const s = dict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
    if (s && /^(P|H[1-6])$/.test(s)) out.push({ ref, dict });
    const k = dict.get(PDFName.of('K'));
    const kids = k instanceof PDFArray ? k.asArray() : k ? [k] : [];
    for (const kid of kids) if (kid instanceof PDFRef) visit(kid, depth + 1);
  };
  const k = root.get(PDFName.of('K'));
  for (const kid of k instanceof PDFArray ? k.asArray() : k ? [k] : []) if (kid instanceof PDFRef) visit(kid, 0);
  return out;
}

/** A tagged PDF, one element per line (a line's text may hold "\n" for a two-line heading). */
async function buildDoc(lines: Line[], pageCount?: number): Promise<PDFDocument> {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const pages = pageCount ?? Math.max(...lines.map((l) => l.page));
  for (let p = 1; p <= pages; p++) {
    const page = src.addPage([W, H]);
    for (const l of lines.filter((x) => x.page === p)) page.drawText(l.text, { x: 48, y: l.y, size: l.size, font, lineHeight: l.size * 1.2 });
  }
  const doc = await PDFDocument.load(await src.save());
  const zones: OrderableZone[] = lines.map((l) => {
    const rows = l.text.split('\n').length;
    return {
      pageNumber: l.page,
      zoneType: l.tag === 'P' ? 'paragraph' : 'section-header',
      bbox: { x: 40, y: H - l.y - l.size * 0.75, w: W - 80, h: l.size * 1.2 * rows + l.size * 0.5 },
    };
  });
  buildStructTreeFromZones(doc, zones);
  const els = taggedElements(doc);
  expect(els).toHaveLength(lines.length);
  els.forEach((e, i) => pdfStructureWriterService.renameElement(doc, e.ref, lines[i].tag));
  return doc;
}

/** The outline as [depth, title, page] rows, in order. */
function outlineRows(doc: PDFDocument): Array<[number, string, number]> {
  const outlines = doc.catalog.lookup(PDFName.of('Outlines'));
  if (!(outlines instanceof PDFDict)) return [];
  const pageIndex = new Map(doc.getPages().map((p, i) => [p.ref.objectNumber, i + 1]));
  const rows: Array<[number, string, number]> = [];
  const walk = (ref: unknown, depth: number) => {
    let cur = ref;
    while (cur instanceof PDFRef) {
      const item = doc.context.lookup(cur, PDFDict);
      const t = item.get(PDFName.of('Title'));
      const title = t instanceof PDFHexString || t instanceof PDFString ? t.decodeText() : '';
      const dest = item.lookup(PDFName.of('Dest'));
      const target = dest instanceof PDFArray ? dest.get(0) : undefined;
      rows.push([depth, title, target instanceof PDFRef ? pageIndex.get(target.objectNumber) ?? 0 : 0]);
      walk(item.get(PDFName.of('First')), depth + 1);
      cur = item.get(PDFName.of('Next'));
    }
  };
  walk(outlines.get(PDFName.of('First')), 1);
  return rows;
}

async function generate(doc: PDFDocument): Promise<void> {
  const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'book.pdf');
  try {
    await pdfStructureWriterService.generateBookmarksFromHeadings(doc, parsed);
  } finally {
    await pdfParserService.close(parsed);
  }
}

/** A publisher-style outline: one unmarked top-level bookmark. */
function addPublisherOutline(doc: PDFDocument): void {
  const root = doc.context.obj({ Type: PDFName.of('Outlines'), Count: 1 }) as PDFDict;
  const rootRef = doc.context.register(root);
  const item = doc.context.obj({
    Title: PDFHexString.fromText('Publisher entry'),
    Parent: rootRef,
    Dest: doc.context.obj([doc.getPage(0).ref, PDFName.of('Fit')]),
  });
  const itemRef = doc.context.register(item);
  root.set(PDFName.of('First'), itemRef);
  root.set(PDFName.of('Last'), itemRef);
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
}

const plan = (sourceHasOutline: boolean): HeadingPlan => ({
  version: 1, source: 'none', chapterLevel: 1, bodyFontSize: 10, openerFontSize: 0,
  openers: [], labels: [], sourceHeadings: [], sizeLevels: [], sourceHasOutline,
});

const BOOK: Line[] = [
  { page: 1, text: 'Sources of Rivers', size: 24, y: 560, tag: 'H1' },
  { page: 1, text: 'Body text on rivers.', size: 10, y: 500, tag: 'P' },
  { page: 2, text: 'Measuring Sources', size: 16, y: 560, tag: 'H2' },
  { page: 2, text: 'Body text on measuring.', size: 10, y: 500, tag: 'P' },
  { page: 3, text: 'Meanders and Bends', size: 24, y: 560, tag: 'H2' },
  { page: 3, text: 'Body text on meanders.', size: 10, y: 500, tag: 'P' },
];

describe('joinHeadingText (F-03)', () => {
  it('puts a space at a line end and between runs on different lines, not inside a line', () => {
    expect(joinHeadingText([{ parts: ['Rivers and', 'Streams'], eols: [true, false], top: 10, height: 20 }])).toBe('Rivers and Streams');
    expect(joinHeadingText([
      { parts: ['Rivers and'], top: 10, height: 20 },
      { parts: ['Streams'], top: 34, height: 20 },
    ])).toBe('Rivers and Streams');
    expect(joinHeadingText([
      { parts: ['Riv'], top: 10, height: 20 },
      { parts: ['ers'], top: 10, height: 20 },
    ])).toBe('Rivers');
    expect(joinHeadingText([{ parts: ['Rivers and ', 'Streams'], eols: [true, false], top: 10, height: 20 }])).toBe('Rivers and Streams');
    expect(joinHeadingText([{ parts: ['Water-', 'shed'], eols: [true, false], top: 10, height: 20 }])).toBe('Water-shed');
  });

  it("drops a soft hyphen at a line break, joining the word", () => {
    expect(joinHeadingText([{ parts: ['Riv\u00ad', 'ers'], eols: [true, false], top: 10, height: 20 }])).toBe('Rivers');
  });
});

describe('generateBookmarksFromHeadings', () => {
  it('keeps the space in a heading that runs over two lines', async () => {
    const doc = await buildDoc([
      { page: 1, text: 'Rivers and\nStreams', size: 24, y: 560, tag: 'H1' },
      { page: 1, text: 'Body text.', size: 10, y: 460, tag: 'P' },
    ]);
    await generate(doc);
    expect(outlineRows(doc).map((r) => r[1])).toEqual(['Rivers and Streams']);
  });

  it('marks the outline as generated by Ninja', async () => {
    const doc = await buildDoc(BOOK);
    await generate(doc);
    const outlines = doc.catalog.lookup(PDFName.of('Outlines'), PDFDict);
    expect(outlines.get(NINJA_OUTLINE_MARK)).toBeDefined();
  });

  it('keeps the mark through a save and reload, so a later round still rebuilds its own outline', async () => {
    const doc = await buildDoc(BOOK);
    await generate(doc);
    const reloaded = await PDFDocument.load(await doc.save());

    expect(reloaded.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(NINJA_OUTLINE_MARK)).toBeDefined();
    // Even with a plan that says the source had an outline, a marked one is Ninja's.
    expect(pdfStructureWriterService.isPublisherOutline(reloaded, true)).toBe(false);
    expect((await rebuildOutlineFromHeadings(reloaded, plan(true), 'book.pdf')).rebuilt).toBe(true);
  });

  it('gives front matter a bookmark when the first heading starts after the uncovered-page limit', async () => {
    const lines = BOOK.map((l) => ({ ...l, page: l.page + 12 }));
    const doc = await buildDoc(lines, 15);
    doc.setTitle('Rivers of the World');
    await generate(doc);
    const rows = outlineRows(doc);
    expect(rows[0]).toEqual([1, 'Rivers of the World', 1]);
    expect(rows.slice(1).map((r) => r[2])).toEqual([13, 14, 15]);
  });

  it("uses the validator's boundary: a first heading on page 11 needs no front-matter bookmark, one on page 12 does", async () => {
    for (const [firstPage, expected] of [[11, 'Sources of Rivers'], [12, 'Front Matter']] as const) {
      const doc = await buildDoc(BOOK.map((l) => ({ ...l, page: l.page + firstPage - 1 })), firstPage + 2);
      await generate(doc);
      expect(outlineRows(doc)[0]).toEqual([1, expected, 1 + (expected === 'Front Matter' ? 0 : firstPage - 1)]);
    }
  });

  it('judges front matter by the lowest heading page, not the first heading in tree order', async () => {
    const doc = await buildDoc([
      { page: 2, text: 'Sources of Rivers', size: 24, y: 560, tag: 'H1' },
      { page: 14, text: 'Deltas at the Coast', size: 24, y: 560, tag: 'H1' },
    ], 14);
    // A struct tree out of page order: the page-14 heading comes first.
    const parent = doc.context.lookup(taggedElements(doc)[0].dict.get(PDFName.of('P')) as PDFRef, PDFDict);
    const kids = parent.lookup(PDFName.of('K'), PDFArray);
    parent.set(PDFName.of('K'), doc.context.obj(kids.asArray().reverse()));

    await generate(doc);

    expect(outlineRows(doc).map((r) => r[1])).toEqual(['Deltas at the Coast', 'Sources of Rivers']);
  });

  it('adds no front-matter bookmark when the first heading is near the start', async () => {
    const doc = await buildDoc(BOOK);
    await generate(doc);
    expect(outlineRows(doc)[0]).toEqual([1, 'Sources of Rivers', 1]);
  });
});

describe('rebuildOutlineFromHeadings', () => {
  it('headings change in the same round, and the outline follows', async () => {
    const doc = await buildDoc(BOOK);
    await generate(doc);
    expect(outlineRows(doc).map((r) => r[0])).toEqual([1, 2, 2]);

    // The round's heading fixes: "Meanders and Bends" becomes a chapter (H1).
    const meanders = taggedElements(doc)[BOOK.findIndex((l) => l.text === 'Meanders and Bends')];
    pdfStructureWriterService.renameElement(doc, meanders.ref, 'H1');

    const r = await rebuildOutlineFromHeadings(doc, plan(false), 'book.pdf');

    expect(r.rebuilt).toBe(true);
    expect(outlineRows(doc)).toEqual([
      [1, 'Sources of Rivers', 1],
      [2, 'Measuring Sources', 2],
      [1, 'Meanders and Bends', 3],
    ]);
  });

  it('rebuilds an unmarked outline when the original upload had none (an outline Ninja made before the mark existed)', async () => {
    const doc = await buildDoc(BOOK);
    addPublisherOutline(doc);
    const r = await rebuildOutlineFromHeadings(doc, plan(false), 'book.pdf');
    expect(r.rebuilt).toBe(true);
    expect(outlineRows(doc).map((row) => row[1])).toEqual(['Sources of Rivers', 'Measuring Sources', 'Meanders and Bends']);
  });

  it("keeps a publisher's outline", async () => {
    const doc = await buildDoc(BOOK);
    addPublisherOutline(doc);
    const before = outlineRows(doc);

    expect(await rebuildOutlineFromHeadings(doc, plan(true), 'book.pdf')).toMatchObject({ rebuilt: false, reason: 'publisher outline kept' });
    // No plan: provenance unknown, so the unmarked outline is kept too.
    expect(await rebuildOutlineFromHeadings(doc, null, 'book.pdf')).toMatchObject({ rebuilt: false });
    expect(outlineRows(doc)).toEqual(before);
  });

  it('adds no outline to a document that has none', async () => {
    const doc = await buildDoc(BOOK);
    expect(await rebuildOutlineFromHeadings(doc, plan(false), 'book.pdf')).toMatchObject({ rebuilt: false, reason: 'no outline' });
    expect(doc.catalog.get(PDFName.of('Outlines'))).toBeUndefined();
  });
});
