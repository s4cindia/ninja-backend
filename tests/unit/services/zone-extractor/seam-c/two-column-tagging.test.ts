/**
 * Two-column pages through Seam-C's real tagging (buildStructTreeFromZones
 * with the pages' pdfjs glyph boxes): the Document's paragraphs come out
 * column by column, including pages that draw both columns line by line.
 * Synthetic PDFs built from raw content streams only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, degrees } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildStructTreeFromZones } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { collectPageTextBoxes, pageTextUsable } from '../../../../../src/services/zone-extractor/seam-c/page-text-boxes';
import { groupUnzonedLines } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { findUnzonedTextLines } from '../../../../../src/services/zone-extractor/seam-c/content-stream';
import type { OrderableZone } from '../../../../../src/services/zone-extractor/seam-c/reading-order';

const W = 612;
const H = 783;
const FS = 9;
const LEAD = 11;
const COL_W = 240;
const LEFT_X = 48;

interface Para { id: string; x: number; top: number; lines: number }
interface Opts { gutter: number; pad?: number; unzoned?: string[]; paraGap?: number; lineByLine?: boolean; titleOnly?: boolean }

function layout(o: Opts, left: number[], right: number[]): Para[] {
  const paras: Para[] = [];
  for (const [col, x, plan] of [['L', LEFT_X, left], ['R', LEFT_X + COL_W + o.gutter, right]] as const) {
    let top = 130;
    plan.forEach((n, i) => { paras.push({ id: `${col}${i}`, x, top, lines: n }); top += n * LEAD + (o.paraGap ?? 8); });
  }
  return paras;
}

/** Text line k of a paragraph: its id first, so a tagged span can be traced back. ~40 chars of 9 pt Helvetica stays within one 240 pt column. */
const lineText = (p: Para, k: number): string => `${p.id} line ${k} aaaa bbbb cccc dddd eeee`;

async function build(o: Opts, left = [5, 4, 6, 3, 5], right = [3, 6, 4, 5, 4]): Promise<{ bytes: Uint8Array; zones: OrderableZone[]; paras: Para[] }> {
  const paras = layout(o, left, right);
  const show = (p: Para, k: number): string => `1 0 0 1 ${p.x} ${H - (p.top + k * LEAD) - FS} Tm (${lineText(p, k)}) Tj\n`;
  let body = `BT\n/F1 ${FS} Tf\n1 0 0 1 200 ${H - 100 - FS} Tm (Title of the page) Tj\n`;
  if (o.lineByLine) {
    // One text object; left and right lines alternate by baseline, top to bottom.
    const lines = paras.flatMap((p) => Array.from({ length: p.lines }, (_, k) => ({ p, k, y: p.top + k * LEAD, col: p.id[0] })));
    lines.sort((a, b) => a.y - b.y || a.col.localeCompare(b.col));
    for (const l of lines) body += show(l.p, l.k);
  } else {
    for (const p of paras) for (let k = 0; k < p.lines; k++) body += show(p, k);
  }
  body += 'ET\n';
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const font = doc.context.register(doc.context.obj({ Type: PDFName.of('Font'), Subtype: PDFName.of('Type1'), BaseFont: PDFName.of('Helvetica') }));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font } }));
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(body)));
  const pad = o.pad ?? 2;
  const zones: OrderableZone[] = [{ pageNumber: 1, zoneType: 'section-header', bbox: { x: 196, y: 98, w: 120, h: 14 } }];
  if (!o.titleOnly) {
    for (const p of paras) {
      if (o.unzoned?.includes(p.id)) continue;
      zones.push({ pageNumber: 1, zoneType: 'paragraph', bbox: { x: p.x - pad, y: p.top - pad, w: COL_W + 2 * pad, h: (p.lines - 1) * LEAD + FS + 2 * pad } });
    }
  }
  return { bytes: await doc.save(), zones, paras };
}

/** Tag the page and return, per Document child in /K order, the paragraph ids of the text it holds. */
async function tagAndRead(bytes: Uint8Array, zones: OrderableZone[]): Promise<string[][]> {
  const pageText = await collectPageTextBoxes(bytes);
  const doc = await PDFDocument.load(bytes);
  buildStructTreeFromZones(doc, zones, undefined, pageText);
  const tagged = await doc.save();

  const pdf = await pdfjsLib.getDocument({ data: tagged.slice(), verbosity: 0, isEvalSupported: false }).promise;
  const page = await pdf.getPage(1);
  const tc = await page.getTextContent({ includeMarkedContent: true });
  const stack: Array<string | null> = [];
  const idsByMcid = new Map<number, Set<string>>();
  for (const it of tc.items as Array<{ type?: string; id?: string; str?: string }>) {
    if (it.type === 'beginMarkedContentProps' || it.type === 'beginMarkedContent') { stack.push(it.id ?? null); continue; }
    if (it.type === 'endMarkedContent') { stack.pop(); continue; }
    if (!it.str || !it.str.trim()) continue;
    const id = [...stack].reverse().find((s): s is string => !!s);
    if (!id) continue;
    const m = Number(id.split('_mc')[1]);
    const set = idsByMcid.get(m) ?? new Set<string>();
    for (const w of it.str.split(/\s+/)) if (/^[LR]\d$/.test(w) || w === 'Title') set.add(w);
    idsByMcid.set(m, set);
  }
  await pdf.destroy();

  const out = await PDFDocument.load(tagged);
  const L = <T>(o: unknown): T => (o instanceof PDFRef ? out.context.lookup(o) : o) as T;
  const mcidsOf = (d: PDFDict): number[] => {
    const K = L<unknown>(d.get(PDFName.of('K')));
    const kids = K instanceof PDFArray ? K.asArray() : K === undefined ? [] : [K];
    return kids.flatMap((k) => { const v = L<unknown>(k); return v instanceof PDFNumber ? [v.asNumber()] : v instanceof PDFDict ? mcidsOf(v) : []; });
  };
  const root = L<PDFDict>(out.catalog.get(PDFName.of('StructTreeRoot')));
  const docEl = L<PDFDict>(L<PDFArray>(root.get(PDFName.of('K'))).get(0));
  return L<PDFArray>(docEl.get(PDFName.of('K'))).asArray().map((k) => {
    const ids = new Set<string>();
    for (const m of mcidsOf(L<PDFDict>(k))) for (const id of idsByMcid.get(m) ?? []) ids.add(id);
    return [...ids];
  });
}

// Paragraph ids in reading order, a repeat of the previous id dropped: a paragraph in no zone
// can lose its last line to the zone just below it (regionFor's nearest-zone fallback, unrelated
// to columns), which splits one id over two neighbouring elements without changing the order.
const flat = (kids: string[][]): string[] => kids.flat().filter((id, i, a) => id !== 'Title' && id !== a[i - 1]);
const columnMajor = (paras: Para[]): string[] => [...paras.filter((p) => p.id[0] === 'L'), ...paras.filter((p) => p.id[0] === 'R')].map((p) => p.id);

async function expectColumnMajor(o: Opts, left?: number[], right?: number[]): Promise<void> {
  const { bytes, zones, paras } = await build(o, left, right);
  const kids = await tagAndRead(bytes, zones);
  expect(kids[0]).toEqual(['Title']);
  // No element mixes the two columns, and the paragraphs read left column first.
  for (const k of kids) expect(new Set(k.map((id) => id[0])).size).toBe(1);
  expect(flat(kids)).toEqual(columnMajor(paras));
}

describe('Seam-C tagging of two-column pages', () => {
  it('A: 12 pt gutter, all zoned -> column by column', async () => { await expectColumnMajor({ gutter: 12 }); });
  it('B: 28 pt gutter, all zoned', async () => { await expectColumnMajor({ gutter: 28 }); });
  it('C: 28 pt gutter, one right paragraph in no zone', async () => { await expectColumnMajor({ gutter: 28, unzoned: ['R2'] }); });
  it('D: 28 pt gutter, one left paragraph in no zone', async () => { await expectColumnMajor({ gutter: 28, unzoned: ['L1'] }); });
  it('E: shared baseline grid, a side-by-side pair in no zone', async () => { await expectColumnMajor({ gutter: 28, unzoned: ['L1', 'R1'], paraGap: 11 }); });
  it('F: shared baseline grid, all zoned', async () => { await expectColumnMajor({ gutter: 28, paraGap: 11 }); });
  it('zones 8 pt wider than their text on a 28 pt gutter', async () => { await expectColumnMajor({ gutter: 28, pad: 4 }); });
  it('both columns drawn line by line, all zoned', async () => { await expectColumnMajor({ gutter: 12, lineByLine: true }); });
  it('both columns drawn line by line, no zones but the title', async () => { await expectColumnMajor({ gutter: 28, lineByLine: true, titleOnly: true, paraGap: 11 }); });

  it('a single column with an indented block keeps its top-to-bottom order', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    const font = doc.context.register(doc.context.obj({ Type: PDFName.of('Font'), Subtype: PDFName.of('Type1'), BaseFont: PDFName.of('Helvetica') }));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font } }));
    const blocks = [{ id: 'L0', x: 48, top: 130 }, { id: 'L1', x: 90, top: 200 }, { id: 'L2', x: 48, top: 270 }];
    let body = `BT\n/F1 ${FS} Tf\n1 0 0 1 200 ${H - 100 - FS} Tm (Title of the page) Tj\n`;
    for (const b of blocks) for (let k = 0; k < 5; k++) body += `1 0 0 1 ${b.x} ${H - (b.top + k * LEAD) - FS} Tm (${b.id} line ${k} ${'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk'.slice(0, b.x === 48 ? 70 : 55)}) Tj\n`;
    body += 'ET\n';
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(body)));
    const zones: OrderableZone[] = [
      { pageNumber: 1, zoneType: 'section-header', bbox: { x: 196, y: 98, w: 120, h: 14 } },
      ...blocks.map((b) => ({ pageNumber: 1, zoneType: 'paragraph' as const, bbox: { x: b.x - 2, y: b.top - 2, w: 400, h: 4 * LEAD + FS + 4 } })),
    ];
    const kids = await tagAndRead(await doc.save(), zones);
    expect(kids).toEqual([['Title'], ['L0'], ['L1'], ['L2']]);
  });
});

describe('page text limits', () => {
  it('a page over the text-item cap is left out of the glyph boxes', async () => {
    const { bytes } = await build({ gutter: 12 });
    expect((await collectPageTextBoxes(bytes)).get(1)?.length).toBeGreaterThan(40);
    expect((await collectPageTextBoxes(bytes, { maxItemsPerPage: 10, pageTimeoutMs: 5_000 })).has(1)).toBe(false);
  });

  it('a page with /Rotate is left out', async () => {
    const { bytes } = await build({ gutter: 12 });
    const doc = await PDFDocument.load(bytes);
    doc.getPage(0).setRotation(degrees(90));
    expect((await collectPageTextBoxes(await doc.save())).has(1)).toBe(false);
  });

  it('a page whose text is drawn sideways (rotated text matrix) is left out', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    const font = doc.context.register(doc.context.obj({ Type: PDFName.of('Font'), Subtype: PDFName.of('Type1'), BaseFont: PDFName.of('Helvetica') }));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font } }));
    let body = `BT\n/F1 ${FS} Tf\n`;
    for (const x of [100, 360]) for (let k = 0; k < 20; k++) body += `0 1 -1 0 ${x + k * LEAD} 60 Tm (sideways line ${k} aaaa bbbb cccc) Tj\n`;
    body += `1 0 0 1 48 ${H - 40} Tm (upright header) Tj\nET\n`;
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(body)));
    expect((await collectPageTextBoxes(await doc.save())).has(1)).toBe(false);
  });

  it('pageTextUsable: upright text is usable, /Rotate or mostly sideways text is not', () => {
    const up = { str: 'a', transform: [9, 0, 0, 9, 50, 700] };
    const side = { str: 'b', transform: [0, 9, -9, 0, 50, 700] };
    expect(pageTextUsable(0, [up, up, side])).toBe('ok');
    expect(pageTextUsable(-360, [up])).toBe('ok');
    expect(pageTextUsable(90, [up])).toBe('rotated');
    expect(pageTextUsable(270, [up])).toBe('rotated');
    expect(pageTextUsable(0, [up, side, side])).toBe('non-upright');
  });
});

describe('unzoned lines drawn across two columns', () => {
  it('findUnzonedTextLines does not join shows on one baseline either side of a column gutter', () => {
    const content = `BT\n/F1 9 Tf\n1 0 0 1 48 600 Tm (left words here) Tj\n1 0 0 1 300 600 Tm (right words here) Tj\nET`;
    expect(findUnzonedTextLines(content, [], [[290, 298]])).toHaveLength(2);
    expect(findUnzonedTextLines(content, [])).toHaveLength(1); // no gutter known: one line, as before
  });

  it('groupUnzonedLines keeps alternating left/right lines in their own column paragraphs', () => {
    const line = (x: number, y: number) => ({ x, endX: x + 240, y, size: 9 });
    // Columns 48-288 and 300-540: a 12 pt gutter.
    const paras = groupUnzonedLines([line(48, 600), line(300, 600), line(48, 589), line(300, 589), line(48, 578), line(300, 578)], [[288, 300]]);
    expect(paras.map((p) => p.map((l) => l.x))).toEqual([[48, 48, 48], [300, 300, 300]]);
  });
});
