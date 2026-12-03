/**
 * Applying the heading plan to a real tagged PDF (QC Theme C2): chapters
 * stay H1 (no single-H1 demotion), chapter-number labels become P, a chapter
 * title still tagged P is promoted, and applying the same plan again, or to
 * a tree whose fixes landed in a different order, ends on the same tags.
 *
 * Fixture: synthetic pages tagged by Seam-C's own from-scratch tagger
 * (buildStructTreeFromZones, the same fixture machinery
 * pdf-heading-style-mismatch.validator.test.ts uses), so pdfjs sees a real
 * ParentTree and MCID-marked content; each element's /S is then set
 * explicitly.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, StandardFonts } from 'pdf-lib';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { applyHeadingPlan } from '../../../../src/services/pdf/heading-plan-writer';
import { buildHeadingPlanFromBuffer } from '../../../../src/services/pdf/heading-plan-store';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';

const W = 432;
const H = 648;

interface Line { page: number; text: string; size: number; y: number; tag: string }

const CHAPTERS = ['Sources of Rivers', 'Meanders and Bends', 'Deltas at the Coast'];

/** Three chapters, each: "CHAPTER n" label + title (both tagged H1 in the source), a section H2, body. */
function bookLines(): Line[] {
  const lines: Line[] = [];
  CHAPTERS.forEach((title, i) => {
    const page = 1 + i * 2;
    lines.push(
      { page, text: `CHAPTER ${i + 1}`, size: 14, y: 560, tag: 'H1' },
      { page, text: title, size: 24, y: 520, tag: 'H1' },
      ...[0, 1, 2, 3, 4].map((k) => ({ page, text: `Body line ${k} of chapter ${i + 1}.`, size: 10, y: 470 - k * 16, tag: 'P' })),
      { page: page + 1, text: `Measuring part ${i + 1}`, size: 16, y: 560, tag: 'H2' },
      ...[0, 1, 2, 3].map((k) => ({ page: page + 1, text: `More body ${k} in part ${i + 1}.`, size: 10, y: 520 - k * 16, tag: 'P' })),
    );
  });
  return lines;
}

/** Struct elements with a P/Hn role, in tree order. */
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

const tags = (doc: PDFDocument) => taggedElements(doc).map((e) => e.dict.get(PDFName.of('S'))!.toString().replace(/^\//, ''));

/** A tagged PDF with one element per line, each element's /S set to line.tag. */
async function buildDoc(lines: Line[]): Promise<PDFDocument> {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const pages = Math.max(...lines.map((l) => l.page));
  for (let p = 1; p <= pages; p++) {
    const page = src.addPage([W, H]);
    for (const l of lines.filter((x) => x.page === p)) page.drawText(l.text, { x: 48, y: l.y, size: l.size, font });
  }
  const doc = await PDFDocument.load(await src.save());
  const zones: OrderableZone[] = lines.map((l) => ({
    pageNumber: l.page,
    zoneType: l.tag === 'P' ? 'paragraph' : 'section-header',
    bbox: { x: 40, y: H - l.y - l.size * 0.75, w: W - 80, h: l.size * 1.5 },
  }));
  buildStructTreeFromZones(doc, zones);
  const els = taggedElements(doc);
  expect(els).toHaveLength(lines.length);
  els.forEach((e, i) => pdfStructureWriterService.renameElement(doc, e.ref, lines[i].tag));
  return doc;
}

async function sourcePlan(lines: Line[]): Promise<HeadingPlan> {
  const doc = await buildDoc(lines);
  return buildHeadingPlanFromBuffer(Buffer.from(await doc.save()), 'source.pdf');
}

describe('applyHeadingPlan', () => {
  it('keeps one H1 per chapter, turns chapter-number labels into P, and keeps sections below', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    expect(plan.source).toBe('tagged-h1');
    expect(plan.openers).toHaveLength(3);

    // The state the old single-H1 rule left behind: every chapter after the first demoted, sections pushed down.
    const demoted = lines.map((l) => ({ ...l }));
    demoted.forEach((l, i) => {
      if (l.tag === 'H1' && i > 1) l.tag = 'H2';
      else if (l.tag === 'H2' && l.page > 2) l.tag = 'H3';
    });
    const doc = await buildDoc(demoted);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    const expected = lines.map((l) => (l.text.startsWith('CHAPTER') ? 'P' : l.tag));
    expect(tags(doc)).toEqual(expected);
    expect(tags(doc).filter((t) => t === 'H1')).toHaveLength(3);
    expect(r.labelsToP).toBe(3);
  });

  it('promotes a chapter title that is still tagged P', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(r.openersPromoted).toBe(1);
    expect(tags(doc)[lines.findIndex((l) => l.text === CHAPTERS[1])]).toBe('H1');
  });

  it('applying the plan twice gives the same tree (second pass renames nothing)', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const doc = await buildDoc(lines);
    await applyHeadingPlan(doc, plan, 'round.pdf');
    const once = tags(doc);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(tags(doc)).toEqual(once);
    expect(r.relevelled + r.labelsToP + r.openersPromoted).toBe(0);
  });

  it('same plan across rounds: two trees whose fixes landed differently end on the same tags', async () => {
    const lines = bookLines();
    const planRound1 = await sourcePlan(lines);
    // The plan as stored on the job and read back in a later round.
    const planRound2: HeadingPlan = JSON.parse(JSON.stringify(await sourcePlan(lines)));
    expect(planRound2).toEqual(planRound1);

    const a = await buildDoc(lines.map((l) => (l.tag === 'H2' ? { ...l, tag: 'H4' } : l)));
    const b = await buildDoc(lines.map((l, i) => (l.tag === 'H1' && i > 1 ? { ...l, tag: 'H3' } : l)));
    await applyHeadingPlan(a, planRound1, 'round1.pdf');
    await applyHeadingPlan(b, planRound2, 'round2.pdf');

    expect(tags(a)).toEqual(tags(b));
  });
});
