/**
 * Applying the heading plan to a real tagged PDF (QC Theme C2): chapters
 * stay H1 (no single-H1 demotion), chapter-number labels join their title's
 * H1, one opener per page, a chapter
 * title still tagged P is promoted, and applying the same plan again, or to
 * a tree whose fixes landed in a different order, ends on the same tags.
 *
 * Fixture: synthetic pages tagged by Seam-C's own from-scratch tagger
 * (buildStructTreeFromZones, the same fixture machinery
 * pdf-heading-style-mismatch.validator.test.ts uses), so pdfjs sees a real
 * ParentTree and MCID-marked content; each element's /S is then set
 * explicitly.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, StandardFonts } from 'pdf-lib';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { applyHeadingPlan, planRenames, rankStyleLevels, fontForMcid, type HeadingStyle } from '../../../../src/services/pdf/heading-plan-writer';
import { buildHeadingPlanFromBuffer } from '../../../../src/services/pdf/heading-plan-store';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { findHeadingsInParagraphs } from '../../../../src/services/pdf/heading-in-paragraph';
import type { HeadingPlan, OutlineTreeEntry } from '../../../../src/services/pdf/heading-plan';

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

const isLabel = (l: Line) => l.text.startsWith('CHAPTER');

/** The MCIDs an element holds directly (bare or via MCR). */
const mcidsOf = (doc: PDFDocument, dict: PDFDict): number[] => {
  const k = dict.get(PDFName.of('K'));
  return (k instanceof PDFArray ? k.asArray() : k ? [k] : []).flatMap((x) => {
    const r = x instanceof PDFRef ? doc.context.lookup(x) : x;
    if (r instanceof PDFNumber) return [r.asNumber()];
    const m = r instanceof PDFDict ? r.get(PDFName.of('MCID')) : undefined;
    return m instanceof PDFNumber ? [m.asNumber()] : [];
  });
};

/** The struct element a page's /ParentTree slot points at. */
const parentTreeSlot = (doc: PDFDocument, pageIndex: number, mcid: number): PDFRef | undefined => {
  const root = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  const pt = root.lookup(PDFName.of('ParentTree'), PDFDict);
  const key = (doc.getPage(pageIndex).node.get(PDFName.of('StructParents')) as PDFNumber).asNumber();
  const nums = pt.lookup(PDFName.of('Nums'), PDFArray).asArray();
  for (let i = 0; i < nums.length; i += 2) {
    if ((nums[i] as PDFNumber).asNumber() === key) {
      const arr = (nums[i + 1] instanceof PDFRef ? doc.context.lookup(nums[i + 1] as PDFRef) : nums[i + 1]) as PDFArray;
      return arr.get(mcid) as PDFRef;
    }
  }
  return undefined;
};

/** The object numbers a dict's own /K currently holds, direct children only (resolves an indirect array). */
const kidObjectNumbers = (doc: PDFDocument, dict: PDFDict): number[] => {
  const k = dict.get(PDFName.of('K'));
  const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
  return (kResolved instanceof PDFArray ? kResolved.asArray() : []).map((r) => (r instanceof PDFRef ? r.objectNumber : -1));
};

/** Finds targetRef's current direct parent dict/ref and the live /K array holding it. */
function findSlot(doc: PDFDocument, targetRef: PDFRef): { parentDict: PDFDict; parentRef: PDFRef; kArr: PDFArray } | undefined {
  const root = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  let found: { parentDict: PDFDict; parentRef: PDFRef; kArr: PDFArray } | undefined;
  const visit = (ref: PDFRef, dict: PDFDict) => {
    if (found) return;
    const k = dict.get(PDFName.of('K'));
    const kResolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
    if (!(kResolved instanceof PDFArray)) return;
    for (const item of kResolved.asArray()) {
      if (found) return;
      if (!(item instanceof PDFRef)) continue;
      if (item.objectNumber === targetRef.objectNumber) {
        found = { parentDict: dict, parentRef: ref, kArr: kResolved };
        return;
      }
      const kidDict = doc.context.lookup(item);
      if (kidDict instanceof PDFDict) visit(item, kidDict);
    }
  };
  const rootK = root.get(PDFName.of('K'));
  for (const kid of rootK instanceof PDFArray ? rootK.asArray() : rootK ? [rootK] : []) {
    if (!(kid instanceof PDFRef)) continue;
    const dict = doc.context.lookup(kid);
    if (dict instanceof PDFDict) visit(kid, dict);
  }
  return found;
}

/**
 * Simulates the #1002 "big flow /P" shape a promoted opener can be re-found
 * nested inside: wraps one or more existing direct siblings (must share the
 * same current parent) in a brand-new /P, inserted at the first one's old
 * position, in the given order.
 *
 * Raw-tagged 'BigFlowP' (RoleMapped to 'P') rather than literally 'P', and
 * each wrapped target's own /P set to point at it: pdfjs's getStructTree()
 * (what collectHeadingStyleData walks) reports RAW tags, un-RoleMapped, and
 * -- confirmed empirically -- drops a struct element's subtree entirely from
 * its own output when that element's /P back-pointer doesn't match where it
 * actually sits in the /K tree. With a correct /P and a raw tag that isn't
 * literally 'P', pdfjs's walk falls through to generic recursion and still
 * finds each wrapped title as its own standalone candidate, exactly as if
 * it were unwrapped -- while pdf-lib's own RoleMap-aware readers
 * (resolveStructElementForMcid, findHeadingsInParagraphs) correctly resolve
 * the wrapper's role to 'P'.
 */
function wrapInIllegalP(doc: PDFDocument, ...targetRefs: PDFRef[]): PDFRef {
  const slot = findSlot(doc, targetRefs[0]);
  if (!slot) throw new Error('wrapInIllegalP: target not found in the tree');
  const root = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  root.set(PDFName.of('RoleMap'), doc.context.obj({ BigFlowP: 'P' }));
  const wrapper = doc.context.obj({ Type: 'StructElem', S: 'BigFlowP', P: slot.parentRef }) as PDFDict;
  wrapper.set(PDFName.of('K'), doc.context.obj(targetRefs as never));
  const wrapperRef = doc.context.register(wrapper);
  for (const t of targetRefs) doc.context.lookup(t, PDFDict).set(PDFName.of('P'), wrapperRef);
  const arr = slot.kArr.asArray();
  const indices = targetRefs
    .map((r) => arr.findIndex((item) => item instanceof PDFRef && item.objectNumber === r.objectNumber))
    .sort((a, b) => a - b);
  const firstIndex = indices[0];
  [...indices].sort((a, b) => b - a).forEach((i) => slot.kArr.remove(i));
  slot.kArr.insert(firstIndex, wrapperRef);
  return wrapperRef;
}

/**
 * resolveStructElementForMcid's own "nearest matching ancestor" search
 * (see its doc comment) always finds the big-flow /P wrapper itself before
 * descending into the opener nested inside it -- a RENAME targeting the
 * wrapper's own aggregate mcid, not the opener's. The real T6 instances
 * this PR fixes come from a DIFFERENT writer (reading-order-float.ts et
 * al.) relocating an about-to-be-promoted /P under an illegal /P parent
 * earlier in the SAME round, before applyHeadingPlan's own
 * collectHeadingStyleData snapshot -- a real search still resolves straight
 * to the nested opener in that shape (it has no shallower /P sibling
 * standing between it and the page's ParentTree entry). Reproducing that
 * exact multi-writer sequence here would mean rebuilding reading-order-
 * float.ts's own fixture; instead, this stubs resolveStructElementForMcid
 * for exactly the one (page, mcid) pair under test so it returns the
 * nested opener directly, leaving every other call -- including the
 * labels' own join-resolution -- on the real implementation.
 */
function resolveOpenerDirectly(doc: PDFDocument, page: number, mcid: number, ref: PDFRef): void {
  const real = pdfStructureWriterService.resolveStructElementForMcid.bind(pdfStructureWriterService);
  vi.spyOn(pdfStructureWriterService, 'resolveStructElementForMcid').mockImplementation((d, p, m, accept) => {
    if (d === doc && p === page && m === mcid && accept('P')) return { ref, role: 'P' };
    return real(d, p, m, accept);
  });
}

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
  it('keeps one H1 per chapter, joins each chapter-number label into its H1, and keeps sections below', async () => {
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

    // The label elements are gone: their content now opens the title's H1.
    const expected = lines.filter((l) => !isLabel(l)).map((l) => l.tag);
    expect(tags(doc)).toEqual(expected);
    expect(tags(doc).filter((t) => t === 'H1')).toHaveLength(3);
    expect(r.labelsJoined).toBe(3);
    expect(r.labelsToP).toBe(0);

    const h1s = taggedElements(doc).filter((e) => e.dict.get(PDFName.of('S'))!.toString() === '/H1');
    CHAPTERS.forEach((_, i) => {
      const ids = mcidsOf(doc, h1s[i].dict);
      expect(ids).toHaveLength(2);             // label MCID first, then the title's
      expect(ids[0]).toBeLessThan(ids[1]);
      for (const m of ids) expect(parentTreeSlot(doc, i * 2, m)).toBe(h1s[i].ref);
    });
  });

  it('turns a label into P when its page has no opener element to join', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const renames = planRenames(plan, {
      headings: [{ pageNumber: 1, mcid: 0, level: 1, text: 'CHAPTER 1', fontSize: 14 }] as never,
      paragraphs: [],
    });
    expect(renames).toEqual([{ page: 1, mcid: 0, from: 'heading', to: 'P' }]);
  });

  it('gives a page only one opener: a subtitle that also prefix-matches the title keeps its own level', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const title = CHAPTERS[0];
    // "1 Sources of Rivers" (13 pt): with its leading number stripped, a match for the title.
    const renames = planRenames(plan, {
      headings: [
        { pageNumber: 1, mcid: 1, level: 4, text: title, fontSize: 24 },
        { pageNumber: 1, mcid: 2, level: 3, text: `1 ${title}`, fontSize: 13 },
      ] as never,
      paragraphs: [],
    });
    expect(renames.find((r) => r.mcid === 1)).toMatchObject({ to: 'H1' });
    expect(renames.find((r) => r.mcid === 2)?.to).not.toBe('H1');
  });

  it('promotes a chapter title that is still tagged P', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(r.openersPromoted).toBe(1);
    const kept = untagged.filter((l) => !isLabel(l));
    expect(tags(doc)[kept.findIndex((l) => l.text === CHAPTERS[1])]).toBe('H1');
  });

  it('applying the plan twice gives the same tree (second pass renames nothing)', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const doc = await buildDoc(lines);
    await applyHeadingPlan(doc, plan, 'round.pdf');
    const once = tags(doc);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(tags(doc)).toEqual(once);
    expect(r.relevelled + r.labelsToP + r.labelsJoined + r.openersPromoted).toBe(0);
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

describe('applyHeadingPlan: lifting a promoted opener out of an illegal /P parent (2026-12-10 follow-up to #1002)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a promotion in the final round leaves no heading nested under a /P', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);
    const titleIndex = untagged.findIndex((l) => l.text === CHAPTERS[1]);
    const titleEl = taggedElements(doc)[titleIndex];
    wrapInIllegalP(doc, titleEl.ref);
    resolveOpenerDirectly(doc, 3, 1, titleEl.ref);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(r.openersPromoted).toBe(1);
    expect(r.headingsLiftedFromParagraph).toBe(1);
    expect(findHeadingsInParagraphs(doc)).toEqual([]);
    const kept = untagged.filter((l) => !isLabel(l));
    expect(tags(doc)[kept.findIndex((l) => l.text === CHAPTERS[1])]).toBe('H1');
  });

  it('lifts both openers out when two promotions each land inside their own illegal /P', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[0] || l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);
    const title0 = taggedElements(doc)[untagged.findIndex((l) => l.text === CHAPTERS[0])];
    const title1 = taggedElements(doc)[untagged.findIndex((l) => l.text === CHAPTERS[1])];
    wrapInIllegalP(doc, title0.ref);
    wrapInIllegalP(doc, title1.ref);
    const real = pdfStructureWriterService.resolveStructElementForMcid.bind(pdfStructureWriterService);
    vi.spyOn(pdfStructureWriterService, 'resolveStructElementForMcid').mockImplementation((d, p, m, accept) => {
      if (d === doc && p === 1 && m === 1 && accept('P')) return { ref: title0.ref, role: 'P' };
      if (d === doc && p === 3 && m === 1 && accept('P')) return { ref: title1.ref, role: 'P' };
      return real(d, p, m, accept);
    });

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(r.openersPromoted).toBe(2);
    expect(r.headingsLiftedFromParagraph).toBe(2);
    expect(findHeadingsInParagraphs(doc)).toEqual([]);
    const expected = lines.filter((l) => !isLabel(l)).map((l) => l.tag);
    expect(tags(doc)).toEqual(expected);
  });

  it('does not move an already-lifted heading again, by the backstop or a later round', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);
    const titleIndex = untagged.findIndex((l) => l.text === CHAPTERS[1]);
    const titleEl = taggedElements(doc)[titleIndex];
    wrapInIllegalP(doc, titleEl.ref);
    resolveOpenerDirectly(doc, 3, 1, titleEl.ref);

    const r1 = await applyHeadingPlan(doc, plan, 'round.pdf');
    expect(r1.headingsLiftedFromParagraph).toBe(1);
    const afterFirst = tags(doc);

    // (b): the backstop finds nothing left once the source fix (a) already lifted it.
    expect(pdfStructureWriterService.liftAllHeadingsFromParagraphs(doc)).toBe(0);

    // A later round re-applying the same plan: no further rename, no further lift.
    vi.restoreAllMocks();
    const r2 = await applyHeadingPlan(doc, plan, 'round.pdf');
    expect(r2.openersPromoted).toBe(0);
    expect(r2.headingsLiftedFromParagraph).toBe(0);
    expect(tags(doc)).toEqual(afterFirst);
  });

  it('preserves heading order and the order of surrounding content after the lift', async () => {
    const lines = bookLines();
    const plan = await sourcePlan(lines);
    const untagged = lines.map((l) => (l.text === CHAPTERS[1] ? { ...l, tag: 'P' } : l));
    const doc = await buildDoc(untagged);
    const titleIndex = untagged.findIndex((l) => l.text === CHAPTERS[1]);
    const titleEl = taggedElements(doc)[titleIndex];
    // Every chapter's own "CHAPTER n" label is EXPECTED to vanish from this
    // same /K array too -- applyHeadingPlan's own, already-tested
    // label-join merges each into its (already- or newly-promoted) title.
    // Unrelated to this fix: excluded from the before/after baseline below
    // so only the wrap+lift's own effect on ordering is being checked.
    const labelRefs = new Set(taggedElements(doc).filter((_, i) => isLabel(untagged[i])).map((e) => e.ref.objectNumber));
    const slot = findSlot(doc, titleEl.ref);
    if (!slot) throw new Error('setup: title element not found');
    const siblingsBefore = kidObjectNumbers(doc, slot.parentDict).filter((n) => !labelRefs.has(n));
    const wrapperIndex = siblingsBefore.indexOf(titleEl.ref.objectNumber);
    wrapInIllegalP(doc, titleEl.ref);
    resolveOpenerDirectly(doc, 3, 1, titleEl.ref);

    const r = await applyHeadingPlan(doc, plan, 'round.pdf');

    expect(r.headingsLiftedFromParagraph).toBe(1);
    const siblingsAfter = kidObjectNumbers(doc, slot.parentDict);
    // Everything before/after the (now-vanished) wrapper's slot keeps its exact
    // identity and order; only that one slot's occupant changed -- from the
    // wrapper to the lifted heading itself (the SAME object, just re-parented).
    expect(siblingsAfter.slice(0, wrapperIndex)).toEqual(siblingsBefore.slice(0, wrapperIndex));
    expect(siblingsAfter.slice(wrapperIndex + 1)).toEqual(siblingsBefore.slice(wrapperIndex + 1));
    expect(siblingsAfter[wrapperIndex]).toBe(titleEl.ref.objectNumber);

    const expected = lines.filter((l) => !isLabel(l)).map((l) => l.tag);
    expect(tags(doc)).toEqual(expected);
  });
});

describe('mergeElementInto', () => {
  it('changes nothing when the source holds MCIDs on a different page from the one given', async () => {
    const doc = await buildDoc(bookLines());
    const els = taggedElements(doc);
    const before = tags(doc);
    // Element 0 is page 1's label; claim it is on page 3.
    expect(pdfStructureWriterService.mergeElementInto(doc, els[0].ref, els[1].ref, 3)).toBe(false);
    expect(tags(doc)).toEqual(before);
    expect(mcidsOf(doc, els[1].dict)).toHaveLength(1);
  });
});

describe('rankStyleLevels: levels from heading style for an untagged source', () => {
  const st = (size: number, bold = true, caps = false, family = 'Sans'): HeadingStyle => ({ size, bold, caps, family });
  const e = (page: number, key: string, style: HeadingStyle) => ({ page, key, style });

  it('nests each style one level below the nearest larger one, with no skipped levels', () => {
    // section 15 bold > category 12 bold caps > item 11 bold, under one chapter opener
    const levels = rankStyleLevels([10], [
      e(11, 'a', st(15)), e(11, 'b', st(12, true, true)), e(11, 'c', st(11)), e(11, 'd', st(11)),
      e(12, 'f', st(12, true, true)), e(12, 'g', st(11)),
    ], 1);
    expect(levels).toEqual([2, 3, 4, 4, 3, 4]);
  });

  it('ranks bold above regular, and all caps above mixed case, at the same size', () => {
    expect(rankStyleLevels([1], [e(2, 'a', st(12, true)), e(2, 'b', st(12, false))], 1)).toEqual([2, 3]);
    expect(rankStyleLevels([1], [e(2, 'a', st(12, false, true)), e(2, 'b', st(12, false, false))], 1)).toEqual([2, 3]);
  });

  it('starts each chapter afresh below its opener', () => {
    const levels = rankStyleLevels([1, 5], [e(2, 'a', st(16)), e(3, 'b', st(12)), e(6, 'c', st(12))], 1);
    expect(levels).toEqual([2, 3, 2]);
  });

  it('gives a label recurring on 3+ pages one level everywhere', () => {
    const box = st(13, false);
    const levels = rankStyleLevels([1], [
      e(2, 'big', st(18)), e(2, 'box', box),
      e(3, 'big2', st(18)), e(3, 'box', box),
      e(4, 'box', box),
    ], 1);
    expect(new Set([levels[1], levels[3], levels[4]]).size).toBe(1);
    expect(levels[1]).toBe(3);
  });

  it('never goes below H6', () => {
    const levels = rankStyleLevels([1], [20, 18, 16, 14, 13, 12, 11].map((s, i) => e(2, `k${i}`, st(s))), 1);
    expect(Math.max(...levels)).toBe(6);
  });
});

describe('rankStyleLevels: a matching source-outline entry overrides the style guess (QC T5)', () => {
  const st = (size: number): HeadingStyle => ({ size, bold: true, caps: false, family: 'Sans' });
  const e = (page: number, key: string, style: HeadingStyle) => ({ page, key, style });
  const oe = (page: number, key: string, depth: number): OutlineTreeEntry => ({ page, key, depth, y: null });

  it('clamps a style-ranked level down to match its OWN matched entry\'s outline depth', () => {
    const entries = [e(2, 'a', st(16)), e(3, 'b', st(14))];
    expect(rankStyleLevels([1], entries, 1)).toEqual([2, 3]);
    // 'b' has its own outline entry, two levels deeper (depth 3, H4) than
    // the style ranking alone would give it (H3): the outline wins. 'a' has
    // no outline entry and no calibrated tier shallower than its own (it IS
    // the shallowest tier in this chapter), so it has no anchor to inherit
    // from: it falls straight to the chapter's only ceiling, one past the
    // deepest level anything in the chapter actually matched (H4 -> H5).
    const levels = rankStyleLevels([1], entries, 1, [oe(3, 'b', 3)]);
    expect(levels).toEqual([5, 4]);
  });

  it('leaves a style-ranked level unchanged when its matched entry already agrees', () => {
    const entries = [e(2, 'a', st(16)), e(3, 'b', st(14))];
    // Style ranking alone gives 'b' H3; its own outline entry agrees (depth
    // 2 -> H3). 'a' still has no anchor of its own (nothing shallower than
    // its tier is calibrated), so it caps at one past 'b''s matched level.
    const levels = rankStyleLevels([1], entries, 1, [oe(3, 'b', 2)]);
    expect(levels).toEqual([4, 3]);
  });

  it('falls back to pure style ranking when no entry matches any zone', () => {
    const entries = [e(2, 'a', st(16)), e(3, 'b', st(14)), e(4, 'c', st(12))];
    const withUnrelatedOutline = rankStyleLevels([1], entries, 1, [oe(500, 'zzz', 0)]);
    expect(withUnrelatedOutline).toEqual(rankStyleLevels([1], entries, 1));
    expect(withUnrelatedOutline).toEqual([2, 3, 4]);
  });

  it('matches each zone to its own entry, not the page\'s shallowest depth (no flattening of a section plus its subsections)', () => {
    const entries = [e(5, 'section', st(16)), e(5, 'subone', st(14)), e(5, 'subtwo', st(14))];
    const outline = [oe(5, 'section', 1), oe(5, 'subone', 2), oe(5, 'subtwo', 2)];
    const levels = rankStyleLevels([1], entries, 1, outline);
    // The section stays shallower than its two subsections (not all three
    // flattened to depth 1's level, the bug a page-level version of this
    // fix had); the two subsections share a level with each other.
    expect(levels[0]).toBeLessThan(levels[1]);
    expect(levels[1]).toBe(levels[2]);
    expect(new Set(levels).size).toBe(2);
  });

  it('keeps an unmatched heading at its tier\'s level even when a later, different-tier heading matches deeper', () => {
    // 'sibling' shares 'topic''s own style/tier and has no outline entry of
    // its own; 'detail' is a smaller, different tier, matched two levels
    // deeper, and comes LATER in the document. Levelling is purely a
    // function of tier membership now, not document order: 'sibling' stays
    // at 'topic''s own level regardless of what 'detail' matches to later.
    const entries = [e(2, 'topic', st(16)), e(3, 'sibling', st(16)), e(4, 'detail', st(12))];
    const outline = [oe(2, 'topic', 1), oe(4, 'detail', 3)];
    const levels = rankStyleLevels([1], entries, 1, outline);
    expect(levels[1]).toBe(levels[0]);
    expect(levels[2]).toBeGreaterThan(levels[1]);
  });

  it('caps a whole stack of unmatched tiers at the same ceiling instead of letting them increment layer by layer', () => {
    const entries = [
      e(2, 'top', st(20)),   // tier0, matched -> H2: the only outline evidence in the chapter
      e(3, 'mid1', st(16)),  // tier1, unmatched
      e(3, 'mid2', st(14)),  // tier2, unmatched
      e(3, 'mid3', st(12)),  // tier3, unmatched
      e(3, 'mid4', st(10)),  // tier4, unmatched
    ];
    const outline = [oe(2, 'top', 1)];
    const levels = rankStyleLevels([1], entries, 1, outline);
    expect(levels[0]).toBe(2);
    // None of the four smaller, unmatched tiers has any evidence of its
    // own, nor a calibrated tier directly above it once the other unmatched
    // tiers in between are skipped (not chained through): all four land on
    // the same deepest-evidenced-level+1 ceiling, not an incrementing chain
    // (which would have given them H3, H4, H5, H6).
    const unmatchedLevels = levels.slice(1);
    expect(new Set(unmatchedLevels).size).toBe(1);
    expect(unmatchedLevels[0]).toBe(3);
  });
});

describe('rankStyleLevels: chapterTierDepth (a deeper outline level chosen as the chapter tier)', () => {
  const st = (size: number): HeadingStyle => ({ size, bold: true, caps: false, family: 'Sans' });
  const e = (page: number, key: string, style: HeadingStyle) => ({ page, key, style });
  const oe = (page: number, key: string, depth: number): OutlineTreeEntry => ({ page, key, depth, y: null });

  it('reads a matched entry\'s depth relative to the chapter tier, not from the raw top of the tree', () => {
    // 'section' sits one outline level below the CHAPTER tier itself
    // (depth 2, chapterTierDepth 1) -- real chapters are openers (depth 1),
    // so 'section' should land one level below the chapter (H2), not
    // chapterLevel + its raw depth (which would wrongly skip straight to H3).
    const entries = [e(5, 'section', st(16))];
    const outline = [oe(5, 'section', 2)];
    expect(rankStyleLevels([1], entries, 1, outline, 1)).toEqual([2]);
    // Without the chapterTierDepth adjustment (default 0, today's existing
    // documents), the same raw depth is read literally: chapterLevel + 2 = H3.
    expect(rankStyleLevels([1], entries, 1, outline)).toEqual([3]);
  });

  it('floors a zone matched at or above the chapter tier\'s own depth to chapterLevel + 1, never chapterLevel itself', () => {
    // 'frontMatter' matches a depth-0 entry while the chapter tier is depth
    // 1 (relative depth -1): still H2, never H1 -- a matched zone that
    // isn't itself an opener can never claim the opener's own level.
    const entries = [e(5, 'frontMatter', st(16))];
    const outline = [oe(5, 'frontMatter', 0)];
    expect(rankStyleLevels([1], entries, 1, outline, 1)).toEqual([2]);
  });
});

describe('fontForMcid', () => {
  it('takes the first Tf inside the marked content', () => {
    expect(fontForMcid('/F1 10 Tf /H2 <</MCID 3>> BDC BT /F7 12 Tf (x) Tj ET EMC', 3)).toBe('F7');
  });
  it('falls back to the last Tf before it', () => {
    expect(fontForMcid('BT /F1 10 Tf /F2 11 Tf /H2 <</MCID 4>> BDC (x) Tj EMC ET', 4)).toBe('F2');
  });
  it('returns null for an MCID not on the page', () => {
    expect(fontForMcid('/H2 <</MCID 4>> BDC EMC', 9)).toBeNull();
  });
});

describe('rankStyleLevels: a banner label in another family', () => {
  const st = (size: number, bold: boolean, family: string): HeadingStyle => ({ size, bold, caps: false, family });
  const e = (page: number, key: string, style: HeadingStyle) => ({ page, key, style });

  it('ranks a regular style in another family below the bold styles, so it does not parent them', () => {
    const levels = rankStyleLevels([1], [
      e(2, 'section', st(18, true, 'Sans')),
      e(3, 'banner', st(15, false, 'Display')),   // a box's banner label
      e(4, 'methods', st(12, true, 'Sans')),       // the outline that follows
      e(4, 'item', st(11, true, 'Sans')),
      e(5, 'more', st(12, true, 'Sans')),
    ], 1);
    // No outline entries at all here, so this chapter has no outline
    // evidence whatsoever: every zone in it gets exactly the original,
    // pre-outline style-only level (document-order nesting under the
    // nearest preceding higher-ranked style) -- unaffected by tiers or
    // calibration, since there's none to have.
    expect(levels).toEqual([2, 3, 3, 4, 3]);
  });

  it('keeps a regular style in the main family ranked by size', () => {
    const levels = rankStyleLevels([1], [e(2, 'a', st(15, false, 'Sans')), e(2, 'b', st(12, true, 'Sans')), e(3, 'c', st(12, true, 'Sans'))], 1);
    expect(levels).toEqual([2, 3, 3]);
  });
});

describe('rankStyleLevels: recurring labels', () => {
  const st = (size: number): HeadingStyle => ({ size, bold: true, caps: false, family: 'Sans' });
  const e = (page: number, key: string, style: HeadingStyle) => ({ page, key, style });

  it('does not treat the same word in a different style as the same label', () => {
    const levels = rankStyleLevels([1], [
      e(2, 'big', st(18)), e(2, 'word', st(18)),
      e(3, 'word', st(18)),
      e(4, 'section', st(15)), e(4, 'cat', st(12)), e(4, 'word', st(11)),
    ], 1);
    expect(levels[5]).toBe(5);   // H2 > H3 > H4 > H5 under its own section, not pulled up to H2
  });
});
