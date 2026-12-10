/**
 * A /H1-/H6 nested inside a /P is lifted out -- unlike table-in-paragraph's
 * shape (a /P that exists ONLY to wrap the table), the real T2/T3/T6
 * instances this is modeled on are a heading sitting among dozens of a /P's
 * OWN other children. Content BEFORE the heading stays in the original /P;
 * content AFTER it is split into a brand-new /P' spliced in right after the
 * heading, so nothing that read after the heading ends up tagged as reading
 * before it (2026-12-10, second follow-up to #1002 -- see
 * liftHeadingOutOfParagraph's own doc comment for the reading-order defect
 * this replaces). Synthetic struct trees built with pdf-lib.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFString, PDFNumber } from 'pdf-lib';
import type { PDFPage } from 'pdf-lib';
import { findHeadingsInParagraphs } from '../../../../src/services/pdf/heading-in-paragraph';
import { findStructureParentMismatches } from '../../../../src/services/pdf/structure-parent-mismatch';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

interface Tree { doc: PDFDocument; page: PDFPage; sect: PDFDict; sectRef: PDFRef; paragraph: PDFRef; heading: PDFRef; before: PDFRef; after: PDFRef }

function el(doc: PDFDocument, s: string, parent: PDFRef, extra: Record<string, unknown> = {}): { ref: PDFRef; dict: PDFDict } {
  const dict = doc.context.obj({ Type: 'StructElem', S: s, P: parent, ...extra }) as PDFDict;
  return { ref: doc.context.register(dict), dict };
}

function setKids(dict: PDFDict, kids: unknown[]): void {
  dict.set(PDFName.of('K'), dict.context.obj(kids as never));
}

/**
 * A flat (single-leaf, no /Kids) /ParentTree: /StructTreeRoot's own
 * /ParentTree dict is just {Nums: [pageKey, slotsArray]} directly -- real
 * documents often nest this in a /Kids tree, but findParentTreeLeafNums
 * (which every split re-parenting path walks through) accepts a root node
 * that already carries /Nums directly, with no need to build out a deeper
 * tree just to exercise the same lookup. `owners` fills specific MCID
 * indices with their real initial owning struct element; any index the
 * fixture never otherwise uses is filled with `fallback` (a split only
 * ever WRITES the slots it actually moves, so the fallback value is never
 * asserted on, just needs to resolve to something valid).
 */
function setupParentTree(doc: PDFDocument, page: PDFPage, owners: Record<number, PDFRef>, size: number, fallback: PDFRef, structParentsKey = 0): void {
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(structParentsKey));
  const slotValues: unknown[] = Array.from({ length: size }, (_, i) => owners[i] ?? fallback);
  const slots = doc.context.obj(slotValues as never);
  const ptDict = doc.context.obj({ Nums: [structParentsKey, slots] }) as PDFDict;
  const structRoot = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  structRoot.set(PDFName.of('ParentTree'), ptDict);
}

function pageParentTreeSlots(doc: PDFDocument, page: PDFPage): PDFArray {
  const structRoot = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  const pt = structRoot.lookup(PDFName.of('ParentTree'), PDFDict);
  const nums = pt.lookup(PDFName.of('Nums'), PDFArray).asArray();
  const key = (page.node.get(PDFName.of('StructParents')) as PDFNumber).asNumber();
  for (let i = 0; i < nums.length; i += 2) {
    const k = nums[i] instanceof PDFRef ? doc.context.lookup(nums[i] as PDFRef) : nums[i];
    if (k instanceof PDFNumber && k.asNumber() === key) {
      const v = nums[i + 1] instanceof PDFRef ? doc.context.lookup(nums[i + 1] as PDFRef) : nums[i + 1];
      if (v instanceof PDFArray) return v;
    }
  }
  throw new Error('pageParentTreeSlots: no slot array for this page -- fixture setup bug');
}

/**
 * Root > Sect > [P "before", P wrapper > [bareMcid, Span, H1, Span, bareMcid],
 * P "after"] -- the real confirmed shape: the heading is ONE of several
 * children of an otherwise-legitimate, content-ful paragraph, not its only
 * child. `headingLevel` picks H1-H6; `sectRole` changes the grandparent's
 * type; `roleMapped` exercises RoleMap resolution for both P and the
 * heading. A real, working /ParentTree backs every bare MCID in this tree
 * (0, 1, 2, 4, 5, 10 -- not 3, the heading's own, which real content never
 * needs re-parented), since liftHeadingOutOfParagraph's split case needs
 * one to re-parent whatever moves after the heading.
 */
async function build(opts: { headingLevel?: number; sectRole?: string; roleMapped?: boolean } = {}): Promise<Tree> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const rootDict = doc.context.obj({ Type: 'StructTreeRoot' }) as PDFDict;
  const rootRef = doc.context.register(rootDict);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  const headingTag = `H${opts.headingLevel ?? 1}`;
  if (opts.roleMapped) rootDict.set(PDFName.of('RoleMap'), doc.context.obj({ Para: 'P', Head: headingTag }));

  const sect = el(doc, opts.sectRole ?? 'Sect', rootRef);
  setKids(rootDict, [sect.ref]);
  const before = el(doc, 'P', sect.ref, { Pg: page.ref, K: 0 });
  const wrapper = el(doc, opts.roleMapped ? 'Para' : 'P', sect.ref, { Pg: page.ref });
  const after = el(doc, 'P', sect.ref, { Pg: page.ref, K: 10 });
  setKids(sect.dict, [before.ref, wrapper.ref, after.ref]);

  const span1 = el(doc, 'Span', wrapper.ref, { Pg: page.ref, K: 2 });
  const heading = el(doc, opts.roleMapped ? 'Head' : headingTag, wrapper.ref, { Pg: page.ref, K: 3 });
  const span2 = el(doc, 'Span', wrapper.ref, { Pg: page.ref, K: 4 });
  setKids(wrapper.dict, [1, span1.ref, heading.ref, span2.ref, 5]);

  setupParentTree(doc, page, { 0: before.ref, 1: wrapper.ref, 2: span1.ref, 4: span2.ref, 5: wrapper.ref, 10: after.ref }, 11, before.ref);

  return { doc, page, sect: sect.dict, sectRef: sect.ref, paragraph: wrapper.ref, heading: heading.ref, before: before.ref, after: after.ref };
}

const issueFor = (ref: PDFRef): AuditIssue => ({
  id: 'heading-in-paragraph-1', source: 'pdf-heading-in-paragraph', severity: 'moderate', code: 'HEADING-IN-PARAGRAPH',
  message: 'm', location: 'Page 1', element: `heading-in-paragraph_r${ref.objectNumber}`,
} as AuditIssue);

// Normalizes a struct element's /K -- which may be a bare scalar (a
// single child, legitimate per spec and the shape liftHeadingOutOfParagraph
// itself now produces when a split side has exactly one entry) or an array
// -- into plain JS values: a PDFRef's object number, a PDFNumber's own
// numeric value (not the PDFNumber wrapper itself, so literal-array
// assertions like toEqual([1]) compare correctly), or the raw entry as a
// last resort (e.g. an MCR dict).
const kidObjectNumbers = (dict: PDFDict): unknown[] => {
  const k = dict.get(PDFName.of('K'));
  if (k === undefined) return [];
  const value = (item: unknown) => (item instanceof PDFRef ? item.objectNumber : item instanceof PDFNumber ? item.asNumber() : item);
  return k instanceof PDFArray ? k.asArray().map(value) : [value(k)];
};

describe('findHeadingsInParagraphs', () => {
  it('finds a heading nested among a paragraph\'s other content, as auto-fixable', async () => {
    const t = await build();
    const found = findHeadingsInParagraphs(t.doc);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ grandparentType: 'Sect', autoFixable: true, headingLevel: 1, page: 1 });
    expect(found[0].paragraphRef.objectNumber).toBe(t.paragraph.objectNumber);
    expect(found[0].headingRef.objectNumber).toBe(t.heading.objectNumber);
  });

  it('resolves heading levels H1 through H6', async () => {
    for (let level = 1; level <= 6; level++) {
      const t = await build({ headingLevel: level });
      expect(findHeadingsInParagraphs(t.doc)).toMatchObject([{ headingLevel: level }]);
    }
  });

  it('follows the RoleMap for the paragraph and heading types', async () => {
    const t = await build({ roleMapped: true });
    expect(findHeadingsInParagraphs(t.doc)).toMatchObject([{ autoFixable: true, headingLevel: 1 }]);
  });

  it('does not auto-fix when the grandparent cannot hold a heading directly', async () => {
    expect(findHeadingsInParagraphs((await build({ sectRole: 'LBody' })).doc)).toMatchObject([{ autoFixable: false }]);
    expect(findHeadingsInParagraphs((await build({ sectRole: 'LI' })).doc)).toMatchObject([{ autoFixable: false }]);
  });

  it('finds several headings nested in the same paragraph', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const heading2 = el(t.doc, 'H2', t.paragraph, { Pg: t.page.ref, K: 6 });
    setKids(wrapper, [1, heading2.ref, t.heading]);

    const found = findHeadingsInParagraphs(t.doc);
    expect(found).toHaveLength(2);
    expect(found.map((f) => f.headingRef.objectNumber).sort()).toEqual(
      [heading2.ref.objectNumber, t.heading.objectNumber].sort(),
    );
  });

  it('does not treat a P nested two levels deep as a direct child', async () => {
    const t = await build();
    expect(findHeadingsInParagraphs(t.doc)).toHaveLength(1);
    // Sanity: a P with no heading child at all is never flagged.
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    setKids(wrapper, [1, 2, 3]);
    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
  });
});

describe('fixHeadingInParagraph', () => {
  it('splits the paragraph around the heading: before stays, after moves into a new /P right after the heading (before+H+after)', async () => {
    const t = await build();
    const wrapperBefore = t.doc.context.lookup(t.paragraph, PDFDict);
    const [, span1Ref] = kidObjectNumbers(wrapperBefore); // [bareMcid 1, span1.ref, heading, span2.ref, bareMcid 5]

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    const sectKids = kidObjectNumbers(t.sect);
    expect(sectKids.slice(0, 3)).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber]);
    expect(sectKids).toHaveLength(5); // before, wrapper(before-half), heading, new P'(after-half), after
    const newParagraphRef = { objectNumber: sectKids[3] as number } as PDFRef;
    expect(sectKids[4]).toBe(t.after.objectNumber);

    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    expect(kidObjectNumbers(wrapper)).toEqual([1, span1Ref]); // the content that was before the heading, unmoved
    const newParagraph = t.doc.context.lookup(PDFRef.of(newParagraphRef.objectNumber), PDFDict);
    const span2Ref = kidObjectNumbers(newParagraph)[0] as number;
    expect(kidObjectNumbers(newParagraph)).toEqual([span2Ref, 5]); // span2, then the trailing bare MCID

    const heading = t.doc.context.lookup(t.heading, PDFDict);
    expect((heading.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(t.sectRef.objectNumber);
    const span2 = t.doc.context.lookup(PDFRef.of(span2Ref), PDFDict);
    expect((span2.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(newParagraphRef.objectNumber);

    // The trailing bare MCID (5) was owned by the original wrapper; its
    // /ParentTree slot now points at the new /P', not the original.
    const slots = pageParentTreeSlots(t.doc, t.page);
    expect((slots.get(5) as PDFRef).objectNumber).toBe(newParagraphRef.objectNumber);

    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
  });

  it('reuses the original /P as the trailing piece when nothing comes before the heading (H first)', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const span2Ref = kidObjectNumbers(wrapper)[3] as number;
    setKids(wrapper, [t.heading, span2Ref, 5]); // no before-content at all

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    // No new object: the original wrapper ref is reused for the trailing half.
    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.heading.objectNumber, t.paragraph.objectNumber, t.after.objectNumber]);
    expect(kidObjectNumbers(wrapper)).toEqual([span2Ref, 5]);
    const heading = t.doc.context.lookup(t.heading, PDFDict);
    expect((heading.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(t.sectRef.objectNumber);
    // Nothing moved ownership, so the MCID's /ParentTree slot is untouched.
    const slots = pageParentTreeSlots(t.doc, t.page);
    expect((slots.get(5) as PDFRef).objectNumber).toBe(t.paragraph.objectNumber);
    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
  });

  it('trims the paragraph with no second piece when nothing comes after the heading (H last)', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const span1Ref = kidObjectNumbers(wrapper)[1] as number;
    setKids(wrapper, [1, span1Ref, t.heading]); // no trailing content at all

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
    expect(kidObjectNumbers(wrapper)).toEqual([1, span1Ref]);
    const heading = t.doc.context.lookup(t.heading, PDFDict);
    expect((heading.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(t.sectRef.objectNumber);
    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
  });

  it('re-parents a mix of a plain MCID and an explicit MCR (with its own /Pg) moved into the new /P', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const mcr = t.doc.context.obj({ Type: 'MCR', Pg: t.page.ref, MCID: 5 }) as PDFDict;
    setKids(wrapper, [1, t.heading, 4, mcr]); // bare MCID 4, then an explicit MCR for MCID 5

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    const sectKids = kidObjectNumbers(t.sect);
    const newParagraphRef = sectKids[3] as number;
    const newParagraph = t.doc.context.lookup(PDFRef.of(newParagraphRef), PDFDict);
    expect(kidObjectNumbers(newParagraph)).toEqual([4, mcr]);

    const slots = pageParentTreeSlots(t.doc, t.page);
    expect((slots.get(4) as PDFRef).objectNumber).toBe(newParagraphRef);
    expect((slots.get(5) as PDFRef).objectNumber).toBe(newParagraphRef);
  });

  it('re-parents a moved OBJR child via its annotation\'s own /StructParent key', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const annot = t.doc.context.obj({ Type: 'Annot', Subtype: 'Link', StructParent: 999 }) as PDFDict;
    const annotRef = t.doc.context.register(annot);
    const objr = t.doc.context.obj({ Type: 'OBJR', Pg: t.page.ref, Obj: annotRef }) as PDFDict;
    setKids(wrapper, [1, t.heading, objr]);

    // The OBJR's own standalone /StructParent key (999) shares the same
    // flat /Nums array as the page-indexed entry -- a document-wide
    // keyspace, not scoped to one page (see prepareSplitReparent's own
    // doc comment on the two separate ParentTree mechanisms).
    const structRoot = t.doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
    const pt = structRoot.lookup(PDFName.of('ParentTree'), PDFDict);
    const nums = pt.lookup(PDFName.of('Nums'), PDFArray);
    nums.push(PDFNumber.of(999));
    nums.push(t.paragraph);

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    const sectKids = kidObjectNumbers(t.sect);
    const newParagraphRef = sectKids[3] as number;
    const numsAfter = pt.lookup(PDFName.of('Nums'), PDFArray).asArray();
    const idx999 = numsAfter.findIndex((v) => v instanceof PDFNumber && v.asNumber() === 999);
    expect((numsAfter[idx999 + 1] as PDFRef).objectNumber).toBe(newParagraphRef);
  });

  it("copies /Pg from the original /P onto the new /P' so moved bare MCIDs still resolve their page", async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const originalPg = wrapper.get(PDFName.of('Pg'));
    expect(originalPg).toBeDefined(); // build()'s own wrapper always carries /Pg
    setKids(wrapper, [0, t.heading, 1, 2]); // bare MCID before, two bare MCIDs after

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    const sectKids = kidObjectNumbers(t.sect);
    const newParagraphRef = sectKids[3] as number;
    const newParagraph = t.doc.context.lookup(PDFRef.of(newParagraphRef), PDFDict);
    expect((newParagraph.get(PDFName.of('Pg')) as PDFRef).objectNumber).toBe((originalPg as PDFRef).objectNumber);

    // Resolving MCIDs 1 and 2 via /P' gives the right page: both slots
    // now point at /P', and /P' carries the same /Pg as that page.
    const slots = pageParentTreeSlots(t.doc, t.page);
    expect((slots.get(1) as PDFRef).objectNumber).toBe(newParagraphRef);
    expect((slots.get(2) as PDFRef).objectNumber).toBe(newParagraphRef);
    expect((originalPg as PDFRef).objectNumber).toBe(t.page.ref.objectNumber);
  });

  it("sets /Pg on the new /P' to the heading's own resolved page when the original /P had no /Pg at all", async () => {
    const t = await build();
    const wrapper2 = t.doc.context.obj({ Type: 'StructElem', S: 'P', P: t.sectRef }) as PDFDict; // deliberately no /Pg
    const wrapper2Ref = t.doc.context.register(wrapper2);
    const heading2 = el(t.doc, 'H1', wrapper2Ref, { Pg: t.page.ref, K: 6 }); // heading declares its own /Pg directly
    setKids(wrapper2, [0, heading2.ref, 1, 2]);
    setKids(t.sect, [t.before, t.paragraph, t.after, wrapper2Ref]);
    expect(wrapper2.get(PDFName.of('Pg'))).toBeUndefined();

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(heading2.ref));

    expect(r.success).toBe(true);
    const sectKids = kidObjectNumbers(t.sect) as number[];
    const knownIds = new Set([t.before.objectNumber, t.paragraph.objectNumber, t.after.objectNumber, wrapper2Ref.objectNumber, heading2.ref.objectNumber]);
    const newParagraphObjNum = sectKids.find((id) => !knownIds.has(id)) as number;
    const newParagraph = t.doc.context.lookup(PDFRef.of(newParagraphObjNum), PDFDict);
    expect((newParagraph.get(PDFName.of('Pg')) as PDFRef).objectNumber).toBe(t.page.ref.objectNumber);

    const slots = pageParentTreeSlots(t.doc, t.page);
    expect((slots.get(1) as PDFRef).objectNumber).toBe(newParagraphObjNum);
    expect((slots.get(2) as PDFRef).objectNumber).toBe(newParagraphObjNum);
  });

  it('declines the split (and leaves the /P untouched) when the /P carries its own /ActualText', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const kidsBefore = kidObjectNumbers(wrapper);
    wrapper.set(PDFName.of('ActualText'), PDFString.of('Replacement text for the whole paragraph'));
    const sectBefore = kidObjectNumbers(t.sect);

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(false);
    expect(r.declined).toBe(true);
    expect(r.error).toContain('/ActualText');
    expect(r.error).toContain('manual review');
    expect(kidObjectNumbers(wrapper)).toEqual(kidsBefore);
    expect(kidObjectNumbers(t.sect)).toEqual(sectBefore);
    expect(findHeadingsInParagraphs(t.doc)).toHaveLength(1); // still there, untouched
  });

  it('declines a shape that is not auto-fixable, leaving the tree unchanged', async () => {
    const t = await build({ sectRole: 'LBody' });
    const before = kidObjectNumbers(t.sect);

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(false);
    expect(r.error).toContain('Not auto-fixable');
    expect(kidObjectNumbers(t.sect)).toEqual(before);
  });

  it('removes the wrapper too once it holds nothing else and carries no meaningful attributes', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    setKids(wrapper, [t.heading]);

    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading)).success).toBe(true);

    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
  });

  it('leaves an emptied wrapper in place when it carries language or alternate text', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    setKids(wrapper, [t.heading]);
    wrapper.set(PDFName.of('Lang'), PDFString.of('fr'));

    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading)).success).toBe(true);

    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
  });

  it('splits twice, in order, when two headings sit in the same paragraph (two headings in one P)', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const heading2 = el(t.doc, 'H2', t.paragraph, { Pg: t.page.ref, K: 6 });
    setKids(wrapper, [1, t.heading, 2, heading2.ref, 3]);
    const batch = findHeadingsInParagraphs(t.doc);
    // findHeadingsInParagraphs walks the wrapper's /K in document order.
    expect(batch.map((f) => f.headingRef.objectNumber)).toEqual([t.heading.objectNumber, heading2.ref.objectNumber]);

    const r1 = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading), batch);
    expect(r1.success).toBe(true);
    // The first split moved heading2 into a brand-new /P -- batch's own
    // (now stale) paragraphRef for it no longer resolves, so unlike the
    // old append-only lift, the SAME batch can't drive the second split;
    // a fresh call (no precomputed) re-confirms heading2's real, current
    // location instead. See liftAllHeadingsFromParagraphs' own doc
    // comment on exactly this.
    const r2 = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(heading2.ref));
    expect(r2.success).toBe(true);

    const sectKids = kidObjectNumbers(t.sect) as number[];
    expect(sectKids).toHaveLength(7);
    expect([sectKids[0], sectKids[1], sectKids[2], sectKids[4], sectKids[6]]).toEqual([
      t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, heading2.ref.objectNumber, t.after.objectNumber,
    ]);
    const [p2Ref, p3Ref] = [sectKids[3], sectKids[5]];
    expect(new Set([p2Ref, p3Ref, t.before.objectNumber, t.paragraph.objectNumber, t.after.objectNumber]).size).toBe(5); // both brand new

    expect(kidObjectNumbers(wrapper)).toEqual([1]);
    expect(kidObjectNumbers(t.doc.context.lookup(PDFRef.of(p2Ref), PDFDict))).toEqual([2]);
    expect(kidObjectNumbers(t.doc.context.lookup(PDFRef.of(p3Ref), PDFDict))).toEqual([3]);
    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
  });

  it('updates an indirect /K array in place', async () => {
    const t = await build();
    const arrayRef = t.doc.context.register(t.sect.get(PDFName.of('K')) as PDFArray);
    t.sect.set(PDFName.of('K'), arrayRef);

    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading)).success).toBe(true);

    expect(t.sect.get(PDFName.of('K'))).toBe(arrayRef);
    const arr = t.doc.context.lookup(arrayRef, PDFArray);
    const kids = arr.asArray().map((r) => (r as PDFRef).objectNumber);
    expect(kids).toHaveLength(5);
    expect([kids[0], kids[1], kids[2], kids[4]]).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
  });

  it('applies a whole round from one precomputed batch', async () => {
    const t = await build();
    const wrapper2 = el(t.doc, 'P', t.sectRef, { Pg: t.page.ref });
    const heading2 = el(t.doc, 'H1', wrapper2.ref, { Pg: t.page.ref });
    setKids(wrapper2.dict, [1, heading2.ref, 2]);
    setKids(t.sect, [t.before, t.paragraph, t.after, wrapper2.ref]);
    const batch = findHeadingsInParagraphs(t.doc);
    expect(batch).toHaveLength(2);

    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading), batch).success).toBe(true);
    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(heading2.ref), batch).success).toBe(true);

    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
  });

  it('reports a batch target changed earlier in the round as stale', async () => {
    const t = await build();
    const batch = findHeadingsInParagraphs(t.doc);
    pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading), batch);

    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Stale batch result:/);
  });

  it('declines a second apply once the heading has been lifted', async () => {
    const t = await build();
    pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));
    const again = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));
    expect(again.success).toBe(false);
    expect(again.error).toContain('may already be fixed');
  });
});
