import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, PDFNumber, PDFArray, StandardFonts, rgb } from 'pdf-lib';
import {
  isHeadingLikeTag,
  evaluateHeadingTagInstance,
  collectHeadingTagPromotions,
  reapplyHeadingPlanAndPromotions,
  type HeadingTagInstance,
  type PrecedingHeading,
} from '../../../../src/services/pdf/heading-tag-promote';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { collectHeadingStyleData } from '../../../../src/services/pdf/heading-style-classifier';
import { structureAnalyzerService } from '../../../../src/services/pdf/structure-analyzer.service';
import { headingKey } from '../../../../src/services/pdf/heading-plan';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';

describe('isHeadingLikeTag', () => {
  it('matches H-plus-digit-plus-optional-letter and Head* names', () => {
    expect(isHeadingLikeTag('H1A')).toBe(true);
    expect(isHeadingLikeTag('H2A')).toBe(true);
    expect(isHeadingLikeTag('H1')).toBe(true);
    expect(isHeadingLikeTag('H10B')).toBe(true);
    expect(isHeadingLikeTag('Heading1')).toBe(true);
    expect(isHeadingLikeTag('HeadA')).toBe(true);
  });

  it('does not match unrelated or generic tags', () => {
    expect(isHeadingLikeTag('P')).toBe(false);
    expect(isHeadingLikeTag('TFN')).toBe(false);
    expect(isHeadingLikeTag('FGC')).toBe(false);
    expect(isHeadingLikeTag('IDX1')).toBe(false);
  });

  it('excludes running-header/running-footer style names even though they spell like Head*', () => {
    expect(isHeadingLikeTag('Header')).toBe(false);
    expect(isHeadingLikeTag('Header1')).toBe(false);
    expect(isHeadingLikeTag('HeaderA')).toBe(false);
    expect(isHeadingLikeTag('RunningHead')).toBe(false);
    expect(isHeadingLikeTag('RunningHeadLeft')).toBe(false);
    expect(isHeadingLikeTag('RH')).toBe(false);
    expect(isHeadingLikeTag('RH1')).toBe(false);
  });
});

function instance(overrides: Partial<HeadingTagInstance> = {}): HeadingTagInstance {
  const text = overrides.text ?? 'Subsection';
  return { pageNumber: 1, mcid: 0, rawTag: 'H1A', text, charCount: text.length, fontSize: 14, bold: true, ...overrides };
}

function preceding(level: number, rawTag: string | null = null): PrecedingHeading {
  return { level, rawTag };
}

describe('evaluateHeadingTagInstance (pure decision core)', () => {
  it('assigns one level below the nearest preceding REAL heading, capped at H6', () => {
    const underH1 = evaluateHeadingTagInstance(instance(), 10.5, false, preceding(1));
    expect(underH1).toMatchObject({ accept: true, level: 2 });

    const underH5 = evaluateHeadingTagInstance(instance(), 10.5, false, preceding(5));
    expect(underH5).toMatchObject({ accept: true, level: 6 });

    const underH6 = evaluateHeadingTagInstance(instance(), 10.5, false, preceding(6));
    expect(underH6).toMatchObject({ accept: true, level: 6 });
  });

  it('gives two uses of the SAME raw tag different levels when their preceding REAL heading differs', () => {
    const underChapterH1 = evaluateHeadingTagInstance(instance({ text: 'Figures' }), 10.5, false, preceding(1));
    const underSectionH2 = evaluateHeadingTagInstance(instance({ text: 'Product Strategy', fontSize: 10.5 }), 10.5, false, preceding(2));

    expect(underChapterH1).toMatchObject({ accept: true, level: 2 });
    expect(underSectionH2).toMatchObject({ accept: true, level: 3 });
  });

  it('gives a SIBLING use of the same raw tag the SAME level, not one deeper, when the preceding heading is itself a promotion of that tag', () => {
    const first = evaluateHeadingTagInstance(instance({ text: 'Figures', rawTag: 'H1A' }), 10.5, false, preceding(1));
    expect(first).toMatchObject({ accept: true, level: 2 });

    // "Figures" was just promoted to H2 as an H1A instance -- "Tables",
    // the very next H1A instance, must also land at H2 (a sibling under
    // the same parent), not H3.
    const second = evaluateHeadingTagInstance(
      instance({ text: 'Tables', rawTag: 'H1A' }),
      10.5,
      false,
      preceding((first as { level: number }).level, 'H1A'),
    );
    expect(second).toMatchObject({ accept: true, level: 2 });
  });

  it('still steps one level deeper when the preceding promoted heading is a DIFFERENT raw tag', () => {
    const decision = evaluateHeadingTagInstance(instance({ rawTag: 'H2A' }), 10.5, false, preceding(2, 'H1A'));
    expect(decision).toMatchObject({ accept: true, level: 3 });
  });

  it('passes on size alone when the ratio clears the threshold, even if not bold', () => {
    const decision = evaluateHeadingTagInstance(instance({ fontSize: 12.5, bold: false }), 10.5, false, preceding(1));
    expect(decision).toMatchObject({ accept: true, level: 2 });
  });

  it('passes on weight alone when same-sized as body text but bold while body is not', () => {
    const decision = evaluateHeadingTagInstance(instance({ fontSize: 10.5, bold: true }), 10.5, false, preceding(2));
    expect(decision).toMatchObject({ accept: true, level: 3 });
  });

  it('declines when neither size nor weight gives evidence', () => {
    const decision = evaluateHeadingTagInstance(instance({ fontSize: 10.5, bold: false }), 10.5, false, preceding(1));
    expect(decision).toMatchObject({ accept: false, reason: 'no-evidence' });
  });

  it('declines boldness as evidence when the body text itself is generally bold', () => {
    const decision = evaluateHeadingTagInstance(instance({ fontSize: 10.5, bold: true }), 10.5, /* bodyIsBold */ true, preceding(1));
    expect(decision).toMatchObject({ accept: false, reason: 'no-evidence' });
  });

  it('declines when there is no preceding heading to anchor a level to, even with strong evidence', () => {
    const decision = evaluateHeadingTagInstance(instance({ fontSize: 20, bold: true }), 10.5, false, null);
    expect(decision).toMatchObject({ accept: false, reason: 'no-preceding-heading' });
  });

  it('declines text that is too long to be a heading candidate', () => {
    const longText = 'x'.repeat(200);
    const decision = evaluateHeadingTagInstance(instance({ text: longText, fontSize: 20, bold: true }), 10.5, false, preceding(1));
    expect(decision).toMatchObject({ accept: false, reason: 'text-too-long' });
  });

  it('declines based on the TRUE character count, not the (possibly truncated) display sample', () => {
    // heading-style-classifier.ts's own textSample is capped at 120 chars,
    // well under MAX_HEADING_CANDIDATE_CHARS (150) -- a candidate whose
    // real paragraph is 300 chars long would otherwise always look short
    // enough via text.length alone. Only charCount (the real, untruncated
    // length) can catch this.
    const decision = evaluateHeadingTagInstance(
      instance({ text: 'x'.repeat(100), charCount: 300, fontSize: 20, bold: true }),
      10.5,
      false,
      preceding(1),
    );
    expect(decision).toMatchObject({ accept: false, reason: 'text-too-long' });
  });
});

// Full-pipeline fixture: a flat sibling list of struct elements directly
// under /Document, each bound to its own page-1 MCID -- "nearest preceding
// heading" is a document-order rule (see heading-tag-promote.ts's own
// header comment), so no real parent/child struct nesting is needed to
// exercise it, only the right reading order.
// mcid defaults to the row's own position when omitted (every existing
// test's behavior, unchanged); an explicit override lets a test put a row
// EARLIER in struct-tree /K reading order (determined by row position,
// below) while giving it a HIGHER numeric MCID than a row that follows it
// -- the exact mismatch collectHeadingTagPromotions' reading-order fix is
// for. When used, the full row set's mcid values (explicit or defaulted)
// must form a dense permutation of 0..rows.length-1 (one slot per
// /ParentTree entry).
interface Row { text: string; y: number; size: number; bold: boolean; tag: string; mcid?: number }

async function buildDoc(rows: Row[]): Promise<ParsedPDF> {
  const src = await PDFDocument.create();
  const page = src.addPage([500, 760]);
  const regular = await src.embedFont(StandardFonts.Helvetica);
  const bold = await src.embedFont(StandardFonts.HelveticaBold);
  for (const row of rows) {
    page.drawText(row.text, { x: 60, y: row.y, size: row.size, font: row.bold ? bold : regular, color: rgb(0, 0, 0) });
  }
  const doc = await PDFDocument.load(await src.save());
  const original = decodePageContent(doc, 1)!;

  let i = 0;
  const wrapped = original.replace(/BT\n([\s\S]*?)\nET/g, (_match, inner) => {
    const row = rows[i];
    const mcid = row.mcid ?? i;
    i++;
    return `/${row.tag} <</MCID ${mcid}>>BDC\nBT\n${inner}\nET\nEMC`;
  });

  const newContentRef = doc.context.register(doc.context.stream(wrapped));
  const pdfPage = doc.getPage(0);
  pdfPage.node.set(PDFName.of('Contents'), newContentRef);
  const pageRef = pdfPage.ref;
  pdfPage.node.set(PDFName.of('StructParents'), PDFNumber.of(0));

  // /P back-references on every struct element (required for pdfjs's own
  // getStructTree() to walk the tree at all -- see
  // seam-c/struct-tree-builder.ts's own makeElem for the proven convention)
  // need each dict's final ref known before the dict pointing AT it is
  // built, hence the nextRef()/assign() two-step rather than a single obj()
  // + register().
  const documentRef = doc.context.nextRef();
  // kidRefs[idx] is row idx's own struct leaf, in ROW ORDER -- this array's
  // POSITION order is the struct tree's own /K reading order; a row's
  // `mcid` override (used for its own /K MCID value below) can disagree
  // with that position order on purpose, see Row's own comment above.
  const kidRefs = rows.map((row, idx) => {
    const mcid = row.mcid ?? idx;
    const dict = doc.context.obj({ S: PDFName.of(row.tag), Pg: pageRef, K: PDFNumber.of(mcid), P: documentRef });
    return doc.context.register(dict);
  });
  const structTreeRootRef = doc.context.nextRef();
  const documentDict = doc.context.obj({
    S: PDFName.of('Document'),
    P: structTreeRootRef,
    // Inline array, not a ref to one -- pdf-structure-writer.service.ts's
    // own traverseStructTree only dereferences a child /K that is itself a
    // PDFRef or PDFDict, not a PDFRef-to-PDFArray (pdfjs's own struct-tree
    // reader tolerates both shapes, so this only surfaces once a test
    // exercises a pdf-lib-side struct-tree walk, e.g. resolveStructElementForMcid).
    K: doc.context.obj(kidRefs) as PDFArray,
  });
  doc.context.assign(documentRef, documentDict);

  // /ParentTree: one Nums entry per page (keyed by its /StructParents),
  // each a dense array of leaf struct-element refs indexed by MCID VALUE
  // (not row order) -- same shape struct-tree-builder.ts's own ParentTree
  // write uses.
  const parentTreeArray: unknown[] = new Array(rows.length);
  rows.forEach((row, idx) => { parentTreeArray[row.mcid ?? idx] = kidRefs[idx]; });
  const parentTreeArrayRef = doc.context.register(doc.context.obj(parentTreeArray));
  const parentTreeDict = doc.context.obj({ Nums: doc.context.obj([PDFNumber.of(0), parentTreeArrayRef]) });
  // Every non-standard raw tag used by a row maps to /P -- same real-world
  // shape as H1A/H2A, and needed so a custom tag like "Header" genuinely
  // resolves to /P (and so reaches collectHeadingStyleData's /P walk at
  // all) rather than being excluded by an unrelated resolution quirk.
  const STANDARD_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const customTags = [...new Set(rows.map((r) => r.tag))].filter((t) => !STANDARD_TAGS.has(t));
  const roleMapEntries = Object.fromEntries(customTags.map((t) => [t, PDFName.of('P')]));
  const structTreeRootDict = doc.context.obj({
    Type: PDFName.of('StructTreeRoot'),
    K: documentRef,
    RoleMap: doc.context.obj(roleMapEntries),
    ParentTree: doc.context.register(parentTreeDict),
  });
  doc.context.assign(structTreeRootRef, structTreeRootDict);
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));

  const buffer = Buffer.from(await doc.save());
  return pdfParserService.parseBuffer(buffer, 'heading-tag-promote-fixture.pdf');
}

describe('collectHeadingTagPromotions (full pipeline, synthetic fixture)', () => {
  it('gives siblings of the same raw tag the same level, different parents different levels, and declines no-evidence/no-preceding-heading instances', async () => {
    const rows: Row[] = [
      // No preceding heading yet -- even though bold and oversized, this must decline.
      { text: 'Orphan Note', y: 740, size: 14, bold: true, tag: 'H1A' },
      { text: 'Chapter One', y: 700, size: 24, bold: true, tag: 'H1' },
      { text: 'Figures', y: 660, size: 14, bold: true, tag: 'H1A' },
      // Immediately follows another H1A instance with no real heading in
      // between -- a SIBLING under the same parent, must land at the SAME
      // level as "Figures" (H2), not one deeper.
      { text: 'Tables', y: 620, size: 14, bold: true, tag: 'H1A' },
      { text: 'Body text under chapter one for surrounding context here.', y: 580, size: 10.5, bold: false, tag: 'P' },
      { text: 'Chapter Two', y: 540, size: 24, bold: true, tag: 'H1' },
      { text: 'Part B', y: 500, size: 18, bold: true, tag: 'H2' },
      // Same size as body text, but bold while body text is not -- passes on weight alone.
      { text: 'Product Strategy', y: 460, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Body text under part b for surrounding context here.', y: 420, size: 10.5, bold: false, tag: 'P' },
      // Same raw tag again, but neither oversized nor bold -- must decline.
      { text: 'Routine Note', y: 380, size: 10.5, bold: false, tag: 'H1A' },
      { text: 'More body text to keep the body-size median stable here.', y: 340, size: 10.5, bold: false, tag: 'P' },
    ];
    const parsed = await buildDoc(rows);
    try {
      const result = await collectHeadingTagPromotions(parsed);
      expect(result.bodyIsBold).toBe(false);

      const byText = new Map(result.decisions.map((d) => [d.instance.text, d]));

      expect(byText.get('Orphan Note')).toMatchObject({ accept: false, reason: 'no-preceding-heading' });

      expect(byText.get('Figures')).toMatchObject({ accept: true, level: 2 }); // under Chapter One (/H1) -> H2
      expect(byText.get('Tables')).toMatchObject({ accept: true, level: 2 }); // sibling of "Figures" -> SAME level, not H3

      expect(byText.get('Product Strategy')).toMatchObject({ accept: true, level: 3 }); // under Part B (/H2) -> H3 -- SAME raw tag, different (non-sibling) context

      expect(byText.get('Routine Note')).toMatchObject({ accept: false, reason: 'no-evidence' });
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });

  it('orders candidates by struct-tree reading order, not numeric (page, MCID) order', async () => {
    const rows: Row[] = [
      // First in /K reading order (row position 0), but given a HIGHER
      // numeric MCID than the row right after it -- numeric (page, MCID)
      // order would process "Figures" BEFORE "Chapter One" and decline it
      // with no-preceding-heading; /K reading order (this row's actual
      // position) must process "Chapter One" first.
      { text: 'Chapter One', y: 740, size: 24, bold: true, tag: 'H1', mcid: 5 },
      { text: 'Figures', y: 700, size: 14, bold: true, tag: 'H1A', mcid: 2 },
      { text: 'Body text one for surrounding context here, long enough.', y: 660, size: 10.5, bold: false, tag: 'P', mcid: 0 },
      { text: 'Body text two for surrounding context here, long enough.', y: 620, size: 10.5, bold: false, tag: 'P', mcid: 1 },
      { text: 'Body text three for surrounding context, long enough too.', y: 580, size: 10.5, bold: false, tag: 'P', mcid: 3 },
      { text: 'Body text four for surrounding context, long enough too.', y: 540, size: 10.5, bold: false, tag: 'P', mcid: 4 },
      { text: 'Body text five for surrounding context, long enough too.', y: 500, size: 10.5, bold: false, tag: 'P', mcid: 6 },
    ];
    const parsed = await buildDoc(rows);
    try {
      const result = await collectHeadingTagPromotions(parsed);
      const byText = new Map(result.decisions.map((d) => [d.instance.text, d]));
      expect(byText.get('Figures')).toMatchObject({ accept: true, level: 2 });
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });

  it('excludes the heading-tag candidates themselves from the body-weight sample used to decide if body text is generally bold', async () => {
    const rows: Row[] = [
      { text: 'Chapter One', y: 740, size: 24, bold: true, tag: 'H1' },
      // Six same-size, bold custom-tagged candidates: if these were
      // counted into the body-weight sample (the bug), they would outvote
      // the five real (not bold) body paragraphs below and wrongly
      // conclude the document's OWN body text is generally bold --
      // discarding boldness as evidence for every one of them
      // (weightEvidence requires !bodyIsBold).
      { text: 'Aside One', y: 700, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Aside Two', y: 670, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Aside Three', y: 640, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Aside Four', y: 610, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Aside Five', y: 580, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Aside Six', y: 550, size: 10.5, bold: true, tag: 'H1A' },
      { text: 'Body text one for surrounding context here, long enough.', y: 520, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text two for surrounding context here, long enough.', y: 490, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text three for surrounding context, long enough too.', y: 460, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text four for surrounding context, long enough too.', y: 430, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text five for surrounding context, long enough too.', y: 400, size: 10.5, bold: false, tag: 'P' },
    ];
    const parsed = await buildDoc(rows);
    try {
      const result = await collectHeadingTagPromotions(parsed);
      expect(result.bodyIsBold).toBe(false);
      const byText = new Map(result.decisions.map((d) => [d.instance.text, d]));
      // Same size as body (no size evidence) -- only passes via weight
      // evidence, which requires bodyIsBold to be correctly false.
      expect(byText.get('Aside One')).toMatchObject({ accept: true, level: 2 });
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });

  it('never promotes a bold, large "Header" tag -- a running-header style, not a heading', async () => {
    // collectHeadingStyleData declines the whole /P population below
    // MIN_SAMPLE_SIZE (5) -- enough body rows here to clear that and
    // actually exercise isHeadingLikeTag's own exclusion, not just an
    // early, unrelated bail-out.
    const rows: Row[] = [
      { text: 'Chapter One', y: 740, size: 24, bold: true, tag: 'H1' },
      { text: 'Running head text', y: 700, size: 16, bold: true, tag: 'Header' },
      { text: 'Body text one for surrounding context here, long enough.', y: 660, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text two for surrounding context here, long enough.', y: 620, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text three for surrounding context, long enough too.', y: 580, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text four for surrounding context, long enough too.', y: 540, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text five for surrounding context, long enough too.', y: 500, size: 10.5, bold: false, tag: 'P' },
    ];
    const parsed = await buildDoc(rows);
    try {
      const result = await collectHeadingTagPromotions(parsed);
      expect(result.bodyMedianFontSize).toBeGreaterThan(0); // confirms the real walk ran, not an early bail-out
      const byText = new Map(result.decisions.map((d) => [d.instance.text, d]));
      expect(byText.has('Running head text')).toBe(false);
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });
});

describe('reapplyHeadingPlanAndPromotions (ordering regression)', () => {
  // "List of Figures and Tables" starts tagged /FRMT -- not heading-like by
  // isHeadingLikeTag, so only the heading PLAN's own opener-promotion step
  // (never heading-tag-promote.ts's own detection) can turn it into a real
  // heading. "Figures" and "Tables" are /H1A, same raw tag, with nothing
  // else between them and "List of Figures and Tables" -- the exact
  // real-data shape this module's ordering requirement was found against
  // (see heading-tag-promote.ts's own top-of-file doc comment).
  //
  // Run heading-tag promotion BEFORE the plan (the bug this locks in
  // against): "List of Figures and Tables" is still /P, so both "Figures"
  // and "Tables" decline with no-preceding-heading and are never promoted
  // at all -- this test's own assertions (H1/H2/H2) would then fail.
  it('promotes "Figures"/"Tables" as H2 siblings under "List of Figures and Tables" once the plan has made it a real H1', async () => {
    const rows: Row[] = [
      { text: 'List of Figures and Tables', y: 740, size: 16, bold: true, tag: 'FRMT' },
      { text: 'Figures', y: 700, size: 14, bold: true, tag: 'H1A' },
      { text: 'Tables', y: 660, size: 14, bold: true, tag: 'H1A' },
      { text: 'Body text one for surrounding context here, long enough.', y: 620, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text two for surrounding context here, long enough.', y: 580, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text three for surrounding context, long enough too.', y: 540, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text four for surrounding context, long enough too.', y: 500, size: 10.5, bold: false, tag: 'P' },
      { text: 'Body text five for surrounding context, long enough too.', y: 460, size: 10.5, bold: false, tag: 'P' },
    ];
    const parsed = await buildDoc(rows);
    const plan: HeadingPlan = {
      version: 1,
      source: 'contents',
      chapterLevel: 1,
      bodyFontSize: 10.5,
      openerFontSize: 16,
      openers: [{ page: 1, key: headingKey('List of Figures and Tables') }],
      labels: [],
      sourceHeadings: [],
      sizeLevels: [],
    };
    try {
      await reapplyHeadingPlanAndPromotions(parsed.pdfLibDoc, plan, 'heading-tag-promote-fixture.pdf');

      const finalBuf = Buffer.from(await parsed.pdfLibDoc.save());
      const finalParsed = await pdfParserService.parseBuffer(finalBuf, 'heading-tag-promote-fixture-final.pdf');
      try {
        const data = await collectHeadingStyleData(finalParsed);
        const byText = new Map(data.existingHeadings.map((h) => [h.text, h]));

        expect(byText.get('List of Figures and Tables')).toMatchObject({ level: 1 });
        expect(byText.get('Figures')).toMatchObject({ level: 2 });
        expect(byText.get('Tables')).toMatchObject({ level: 2 });
      } finally {
        await pdfParserService.close(finalParsed).catch(() => undefined);
      }
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });
});

describe('reapplyHeadingPlanAndPromotions: plausibility counts come from getHeadingsOnly, real tags only', () => {
  // Real corpus finding (QC regression tooling, 2026-12-17):
  // collectHeadingStyleData's struct-tree walk found zero existing headings
  // on a real document getHeadingsOnly correctly read over two thousand
  // headings from -- feeding the plausibility checks from the former would
  // make them silently never fire. Proven here by mocking getHeadingsOnly
  // to report a level collectHeadingStyleData's own real walk of this tiny
  // synthetic doc could never produce (there is no H5 anywhere in it) and
  // confirming the plausibility result reflects the mock, not reality.
  const fakePlan: HeadingPlan = {
    version: 1,
    source: 'contents',
    chapterLevel: 1,
    bodyFontSize: 10.5,
    openerFontSize: 16,
    openers: [{ page: 1, key: headingKey('Opener') }],
    labels: [],
    sourceHeadings: [],
    sizeLevels: [],
  };

  async function buildFixtureDoc() {
    const rows: Row[] = [
      { text: 'Opener', y: 740, size: 16, bold: true, tag: 'H1' },
      { text: 'Body text for surrounding context here, long enough.', y: 700, size: 10.5, bold: false, tag: 'P' },
    ];
    return buildDoc(rows);
  }

  it("reads plausibility's heading counts from getHeadingsOnly, not collectHeadingStyleData", async () => {
    const parsed = await buildFixtureDoc();
    const spy = vi.spyOn(structureAnalyzerService, 'getHeadingsOnly').mockResolvedValue({
      headings: [{ id: 'x', level: 5, text: 'mocked', pageNumber: 1, isFromTags: true } as never],
      hasProperHierarchy: true,
      hasH1: true,
      multipleH1: false,
      skippedLevels: [],
      issues: [],
    } as never);
    try {
      const result = await reapplyHeadingPlanAndPromotions(parsed.pdfLibDoc, fakePlan, 'plausibility-fixture.pdf');
      expect(result.plausibility?.depthOverflow.maxLevelUsed).toBe(5);
    } finally {
      spy.mockRestore();
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });

  it('leaves plausibility null when getHeadingsOnly has no real tags (heuristic-only fallback)', async () => {
    // Same real-corpus finding as above, the other half of it: on a
    // document with no real tagged headings yet, getHeadingsOnly's own
    // font-size/bold heuristic fills in a plausible-looking census
    // (isFromTags: false throughout) that isn't reliable enough to judge
    // plausibility against -- confirmed by mocking exactly that shape here
    // and checking plausibility was never computed from it.
    const parsed = await buildFixtureDoc();
    const spy = vi.spyOn(structureAnalyzerService, 'getHeadingsOnly').mockResolvedValue({
      headings: [{ id: 'x', level: 5, text: 'mocked', pageNumber: 1, isFromTags: false } as never],
      hasProperHierarchy: true,
      hasH1: true,
      multipleH1: false,
      skippedLevels: [],
      issues: [],
    } as never);
    try {
      const result = await reapplyHeadingPlanAndPromotions(parsed.pdfLibDoc, fakePlan, 'plausibility-fixture.pdf');
      expect(result.plausibility).toBeNull();
    } finally {
      spy.mockRestore();
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });
});
