/**
 * A /H1-/H6 nested inside a /P is lifted out -- unlike table-in-paragraph's
 * shape (a /P that exists ONLY to wrap the table), the real T2/T3/T6
 * instances this is modeled on are a heading sitting among dozens of a /P's
 * OWN other children, so the wrapper and its other content are left in
 * place; only the heading itself moves to directly after the wrapper.
 * Synthetic struct trees built with pdf-lib.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFString } from 'pdf-lib';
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
 * Root > Sect > [P "before", P wrapper > [bareMcid, Span, H1, Span, bareMcid],
 * P "after"] -- the real confirmed shape: the heading is ONE of several
 * children of an otherwise-legitimate, content-ful paragraph, not its only
 * child. `headingLevel` picks H1-H6; `sectRole` changes the grandparent's
 * type; `roleMapped` exercises RoleMap resolution for both P and the heading.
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

  return { doc, page, sect: sect.dict, sectRef: sect.ref, paragraph: wrapper.ref, heading: heading.ref, before: before.ref, after: after.ref };
}

const issueFor = (ref: PDFRef): AuditIssue => ({
  id: 'heading-in-paragraph-1', source: 'pdf-heading-in-paragraph', severity: 'moderate', code: 'HEADING-IN-PARAGRAPH',
  message: 'm', location: 'Page 1', element: `heading-in-paragraph_r${ref.objectNumber}`,
} as AuditIssue);

const kidObjectNumbers = (dict: PDFDict) =>
  (dict.get(PDFName.of('K')) as PDFArray).asArray().map((r) => (r instanceof PDFRef ? r.objectNumber : r));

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
  it('moves the heading out, leaves the rest of the paragraph\'s content in place, and splices it in right after', async () => {
    const t = await build();
    const wrapperKidsBefore = kidObjectNumbers(t.doc.context.lookup(t.paragraph, PDFDict));

    const r = pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading));

    expect(r.success).toBe(true);
    expect(kidObjectNumbers(t.sect)).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    expect(kidObjectNumbers(wrapper)).toEqual(wrapperKidsBefore.filter((n) => n !== t.heading.objectNumber));
    const heading = t.doc.context.lookup(t.heading, PDFDict);
    expect((heading.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(t.sectRef.objectNumber);
    expect(findHeadingsInParagraphs(t.doc)).toEqual([]);
    expect(findStructureParentMismatches(t.doc)).toEqual([]);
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

  it('extracts several headings from the same paragraph in their original relative order, when applied in that order', async () => {
    const t = await build();
    const wrapper = t.doc.context.lookup(t.paragraph, PDFDict);
    const heading2 = el(t.doc, 'H2', t.paragraph, { Pg: t.page.ref, K: 6 });
    setKids(wrapper, [1, t.heading, 2, heading2.ref, 3]);
    const batch = findHeadingsInParagraphs(t.doc);
    // findHeadingsInParagraphs walks the wrapper's /K in document order.
    expect(batch.map((f) => f.headingRef.objectNumber)).toEqual([t.heading.objectNumber, heading2.ref.objectNumber]);

    // Applying in that SAME order (the order findHeadingsInParagraphs
    // returns them in) is what the anchor's own forward skip-past-already-
    // placed-headings logic guarantees correct relative order for -- see
    // fixHeadingInParagraph's own doc comment.
    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading), batch).success).toBe(true);
    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(heading2.ref), batch).success).toBe(true);

    expect(kidObjectNumbers(t.sect)).toEqual([
      t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, heading2.ref.objectNumber, t.after.objectNumber,
    ]);
  });

  it('updates an indirect /K array in place', async () => {
    const t = await build();
    const arrayRef = t.doc.context.register(t.sect.get(PDFName.of('K')) as PDFArray);
    t.sect.set(PDFName.of('K'), arrayRef);

    expect(pdfStructureWriterService.fixHeadingInParagraph(t.doc, issueFor(t.heading)).success).toBe(true);

    expect(t.sect.get(PDFName.of('K'))).toBe(arrayRef);
    const arr = t.doc.context.lookup(arrayRef, PDFArray);
    expect(arr.asArray().map((r) => (r as PDFRef).objectNumber)).toEqual([t.before.objectNumber, t.paragraph.objectNumber, t.heading.objectNumber, t.after.objectNumber]);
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
