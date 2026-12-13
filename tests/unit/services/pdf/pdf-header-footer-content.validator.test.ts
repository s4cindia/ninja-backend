/**
 * Tests for PDF Header/Footer Tagged-As-Content Validator (DETECT-ONLY,
 * Matterhorn 01-001). Confirmed real via an S4 Carlisle manual QC report:
 * page-repeating decorative text (a running header/title, or a plain
 * running page number) sometimes tagged as real content instead of
 * /Artifact.
 *
 * Builds real multi-page PDFs via pdf-lib (drawText at known positions)
 * and runs them through the REAL pdfComprehensiveParserService, rather
 * than hand-constructing a PdfParseResult -- this validator's own correct
 * behavior depends on a real, easy-to-get-backwards Y-axis conversion
 * between PdfTextContent's top-left-origin position and
 * artifact-marker.ts's bottom-left-origin bands (see the validator's own
 * header comment, adaptation 1), which a hand-mocked object could too
 * easily paper over without ever exercising the real conversion.
 *
 * Page size is a constant [400, 800] throughout, so the header band (top
 * 12%) is y in [704, 800] and the footer band (bottom 10%) is y in [0, 80]
 * in pdf-lib's own (PDF-native, bottom-left-origin) drawText coordinates --
 * the same space these tests place text in.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFFont, PDFPage, PDFName, PDFNumber, StandardFonts, rgb } from 'pdf-lib';
import {
  pdfHeaderFooterContentValidator,
  collectArtifactAwareTextItems,
  findArtifactStateForItem,
  reconstructHeaderFooterLines,
} from '../../../../src/services/pdf/validators/pdf-header-footer-content.validator';
import { pdfComprehensiveParserService, PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

const PAGE_WIDTH = 400;
const PAGE_HEIGHT = 800;
// Comfortably inside the footer band ([0, 80]) and header band ([704, 800]).
const FOOTER_Y = 30;
const HEADER_Y = 770;

async function parseAndRun(doc: PDFDocument) {
  const buffer = Buffer.from(await doc.save());
  const parsed: PdfParseResult = await pdfComprehensiveParserService.parseBuffer(buffer, 'test.pdf');
  try {
    return await pdfHeaderFooterContentValidator.validate(parsed);
  } finally {
    if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf);
  }
}

function addPage(doc: PDFDocument): PDFPage {
  return doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
}

function draw(page: PDFPage, text: string, x: number, y: number, font: PDFFont): void {
  page.drawText(text, { x, y, size: 10, font, color: rgb(0, 0, 0) });
}

/** Locates the one BT...ET block whose text matrix matches (x, y) exactly -- same technique already established by pdf-contrast-artifact-exclusion.test.ts -- and wraps it in /Artifact BMC...EMC. */
function wrapRunInArtifact(doc: PDFDocument, pageNumber: number, x: number, y: number): void {
  const raw = decodePageContent(doc, pageNumber);
  if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
  const marker = `1 0 0 1 ${x} ${y} Tm`;
  const markerPos = raw.indexOf(marker);
  if (markerPos === -1) throw new Error(`Tm marker "${marker}" not found on page ${pageNumber}`);
  const start = raw.lastIndexOf('BT', markerPos);
  const end = raw.indexOf('ET', markerPos) + 'ET'.length;
  const wrapped = `${raw.slice(0, start)}/Artifact BMC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
  writePageContent(doc, pageNumber, wrapped);
}

/** Same technique as wrapRunInArtifact, but wraps in a real (non-Artifact) MCID-tagged /Span instead -- proves the new exact marked-content mechanism distinguishes a genuinely tagged MCID span from /Artifact, not just "any marked content". No struct-tree entry needed: the main (non-varying) pass only reads content-stream-level tags. */
function wrapRunInMcidSpan(doc: PDFDocument, pageNumber: number, x: number, y: number, mcid: number): void {
  const raw = decodePageContent(doc, pageNumber);
  if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
  const marker = `1 0 0 1 ${x} ${y} Tm`;
  const markerPos = raw.indexOf(marker);
  if (markerPos === -1) throw new Error(`Tm marker "${marker}" not found on page ${pageNumber}`);
  const start = raw.lastIndexOf('BT', markerPos);
  const end = raw.indexOf('ET', markerPos) + 'ET'.length;
  const wrapped = `${raw.slice(0, start)}/Span <</MCID ${mcid}>> BDC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
  writePageContent(doc, pageNumber, wrapped);
}

/** Rewrites the Tf/Tm pair for the BT block at (x, y) to bake `scale` into Tm's a/d while pinning Tf's own size argument at 1 -- the real producer shape (confirmed on a real corpus title) that left a residual under this file's earlier, since-removed position/width-ESTIMATE based Artifact correlation. The new exact marked-content mechanism never reads Tf/Tm at all, so this is a regression guard, not a dependency. Must run BEFORE wrapRunInArtifact, since it still searches for the original `1 0 0 1 x y Tm` marker. */
function rewriteToTf1WithTmScale(doc: PDFDocument, pageNumber: number, x: number, y: number, scale: number): void {
  const raw = decodePageContent(doc, pageNumber);
  if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
  const tmMarker = `1 0 0 1 ${x} ${y} Tm`;
  const tmPos = raw.indexOf(tmMarker);
  if (tmPos === -1) throw new Error(`Tm marker "${tmMarker}" not found on page ${pageNumber}`);
  const btStart = raw.lastIndexOf('BT', tmPos);
  const preamble = raw.slice(btStart, tmPos);
  const tfMatch = /\/\S+\s+[\d.]+\s+Tf/.exec(preamble);
  if (!tfMatch) throw new Error(`Tf operator not found before Tm on page ${pageNumber}`);
  const fontName = /\/\S+/.exec(tfMatch[0])![0];
  const rewrittenPreamble = preamble.replace(tfMatch[0], `${fontName} 1 Tf`);
  const rewrittenTm = `${scale} 0 0 ${scale} ${x} ${y} Tm`;
  const wrapped = `${raw.slice(0, btStart)}${rewrittenPreamble}${rewrittenTm}${raw.slice(tmPos + tmMarker.length)}`;
  writePageContent(doc, pageNumber, wrapped);
}

/** Wraps the whole BT...ET block at (x, y) in an outer /Artifact BMC...EMC, with an inner /Span <</ActualText (...)>> BDC...EMC around the FIRST Tj call only -- the real T1 shape (a ligature/character-substitution span nested inside a larger Artifact-tagged running head). */
function wrapInNestedArtifactWithActualTextSpan(doc: PDFDocument, pageNumber: number, x: number, y: number, actualText: string): void {
  const raw = decodePageContent(doc, pageNumber);
  if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
  const marker = `1 0 0 1 ${x} ${y} Tm`;
  const markerPos = raw.indexOf(marker);
  if (markerPos === -1) throw new Error(`Tm marker "${marker}" not found on page ${pageNumber}`);
  const start = raw.lastIndexOf('BT', markerPos);
  const end = raw.indexOf('ET', markerPos) + 'ET'.length;
  const block = raw.slice(start, end);
  // pdf-lib's own drawText with a StandardFonts font hex-encodes its Tj
  // operand (confirmed via pdf-contrast-artifact-exclusion.test.ts's own
  // comment, and this validator's own header comment, adaptation 2) --
  // matches either the literal `(...)` or hex `<...>` operand form.
  const tjMatch = /(\([^)]*\)|<[^>]*>)\s*Tj/.exec(block);
  if (!tjMatch) throw new Error(`Tj operator not found on page ${pageNumber}`);
  const tjStart = tjMatch.index;
  const tjEnd = tjStart + tjMatch[0].length;
  const nestedBlock =
    block.slice(0, tjStart) +
    `/Span <</ActualText (${actualText})>> BDC\n` +
    block.slice(tjStart, tjEnd) +
    `\nEMC\n` +
    block.slice(tjEnd);
  const wrapped = `${raw.slice(0, start)}/Artifact BMC\n${nestedBlock}\nEMC\n${raw.slice(end)}`;
  writePageContent(doc, pageNumber, wrapped);
}

describe('PdfHeaderFooterContentValidator', () => {
  it('flags a footer recurring on exactly the 5-page absolute minimum, but not one on 4 pages (same 8-page doc, 50% ratio either way)', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 8; i++) {
      const page = addPage(doc);
      if (i < 5) draw(page, 'Recurring Footer', 60, FOOTER_Y, font);
      if (i < 4) draw(page, 'Four Pager', 250, FOOTER_Y, font);
    }

    const issues = await parseAndRun(doc);

    const recurring = issues.find((i) => i.element === 'recurring footer');
    expect(recurring).toBeDefined();
    expect(recurring?.code).toBe('HEADER-FOOTER-TAGGED-AS-CONTENT');
    expect(recurring?.category).toBe('structure');
    expect(recurring?.severity).toBe('minor');
    expect(recurring?.matterhornCheckpoint).toBe('01-001');
    expect(recurring?.wcagCriteria).toEqual(['1.3.1']);
    expect(recurring?.context).toBe('Pages: 1, 2, 3, 4, 5');
    expect(recurring?.message).toContain('5 of 8 pages');

    // 4/8 = 50% (meets the ratio) but only 4 pages (fails the >=5 absolute minimum).
    expect(issues.find((i) => i.element === 'four pager')).toBeUndefined();
  });

  it('flags a footer recurring on exactly the 35% ratio minimum, but not one on 6-of-20 pages (both >=5 pages absolute)', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 20; i++) {
      const page = addPage(doc);
      if (i < 7) draw(page, 'Seven Of Twenty', 60, FOOTER_Y, font);
      if (i < 6) draw(page, 'Six Of Twenty', 250, FOOTER_Y, font);
    }

    const issues = await parseAndRun(doc);

    // 7/20 = 35% exactly, and 7 >= 5 -- passes both conditions.
    expect(issues.find((i) => i.element === 'seven of twenty')).toBeDefined();
    // 6 >= 5 (absolute minimum met) but 6/20 = 30% (fails the 35% ratio).
    expect(issues.find((i) => i.element === 'six of twenty')).toBeUndefined();
  });

  it('flags a running title that recurs on 42% of a long document -- real T3/T6 QC corpus shape: a running head applied with total consistency on the pages it is meant for, but absent from chapter-opener/front-matter/full-page-figure pages that are the rest of the book, never reaching a literal 50% majority', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 40; i++) {
      const page = addPage(doc);
      if (i < 17) draw(page, 'Running Title', 60, HEADER_Y, font);
    }

    const issues = await parseAndRun(doc);

    // 17/40 = 42.5%: below the old 50% floor (would have been silently
    // invisible to this validator), above the new 35% floor and the >=5
    // absolute-pages floor -- now correctly flagged.
    const recurring = issues.find((i) => i.element === 'running title');
    expect(recurring).toBeDefined();
    expect(recurring?.code).toBe('HEADER-FOOTER-TAGGED-AS-CONTENT');
  });

  it('catches a plain running page number (digit-collapse case) with the [page-number pattern] wording', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 10; i++) {
      const page = addPage(doc);
      draw(page, String(i + 1), 150, FOOTER_Y, font);
    }

    const issues = await parseAndRun(doc);

    expect(issues).toHaveLength(1);
    expect(issues[0].element).toBe('#');
    expect(issues[0].message).toContain('[page-number pattern]');
    expect(issues[0].context).toBe('Pages: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10');
  });

  it('does not flag ordinary, non-repeating text that happens to sit in the header band', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const words = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'];
    for (const word of words) {
      const page = addPage(doc);
      draw(page, word, 60, HEADER_Y, font);
    }

    const issues = await parseAndRun(doc);

    expect(issues).toHaveLength(0);
  });

  it('does not flag text already wrapped in /Artifact, while still flagging an untouched recurring sibling', async () => {
    const src = await PDFDocument.create();
    const font = await src.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 6; i++) {
      const page = addPage(src);
      draw(page, 'Confidential Draft', 60, FOOTER_Y, font);
      draw(page, 'Running Footer Two', 250, FOOTER_Y, font);
    }
    const doc = await PDFDocument.load(await src.save());
    for (let pageNumber = 1; pageNumber <= 6; pageNumber++) {
      wrapRunInArtifact(doc, pageNumber, 60, FOOTER_Y);
    }

    const issues = await parseAndRun(doc);

    expect(issues.find((i) => i.element === 'confidential draft')).toBeUndefined();
    const sibling = issues.find((i) => i.element === 'running footer two');
    expect(sibling).toBeDefined();
    expect(sibling?.context).toBe('Pages: 1, 2, 3, 4, 5, 6');
  });

  // Second-pass (HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT) coverage -- see
  // header-footer-varying-content.ts's own header comment for why this
  // pass needs a REAL struct tree + MCID-wrapped content (unlike the
  // pdfjs-drawText-only fixtures above, which correctly never trigger it:
  // no struct tree at all). One BDC/EMC per PAGE here (not letter-by-letter
  // like the real T1 incident) is deliberate: it keeps this fixture
  // simple while still exercising the real struct-tree-native code path --
  // the letter-fragmentation-specific behavior already has its own
  // dedicated coverage in header-footer-varying-content.test.ts.
  describe('second pass: per-chapter-varying running heads', () => {
    // Draws via page.drawText() first (so pdf-lib sets up a real font
    // resource + Tf operator -- without it, pdfjs's own text extraction
    // silently sees nothing there, confirmed real while writing this test),
    // saves + reloads (pdf-lib's own drawText content isn't readable via
    // decodePageContent until a save/reload round-trip, same reason the
    // existing "does not flag text already wrapped in /Artifact" test above
    // builds on a separate `src` and reloads before calling
    // wrapRunInArtifact), THEN wraps each page's drawn run in
    // /Span <</MCID n>> BDC...EMC and builds a matching struct element --
    // letting BOTH the pdfjs-based sibling loop AND this pass's own
    // struct-tree-native reader see the identical text.
    // A null entry is a blank page (no drawn text, no candidate) -- used to
    // pad out totalPages so a variant's own page count stays below the
    // sibling exact-match loop's 50%-of-document floor without changing
    // which pages actually carry recurring text at the slot under test.
    async function buildVaryingHeaderFooterDoc(pageTexts: Array<string | null>, x: number, y: number, headingPages: Set<number> = new Set()): Promise<PDFDocument> {
      const src = await PDFDocument.create();
      const font = await src.embedFont(StandardFonts.Helvetica);
      for (const text of pageTexts) {
        const page = addPage(src);
        if (text !== null) draw(page, text, x, y, font);
      }
      const doc = await PDFDocument.load(await src.save());

      const candidateRefs = pageTexts.flatMap((text, i) => {
        if (text === null) return [];
        const pageNumber = i + 1;
        const raw = decodePageContent(doc, pageNumber);
        if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
        const marker = `1 0 0 1 ${x} ${y} Tm`;
        const markerPos = raw.indexOf(marker);
        if (markerPos === -1) throw new Error(`Tm marker "${marker}" not found on page ${pageNumber}`);
        const start = raw.lastIndexOf('BT', markerPos);
        const end = raw.indexOf('ET', markerPos) + 'ET'.length;
        const wrapped = `${raw.slice(0, start)}/Span <</MCID 0>> BDC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
        writePageContent(doc, pageNumber, wrapped);
        // headingPages: this page's occurrence is a genuine heading (own
        // /S is /H1, not just an ancestor) -- same real shape as T1's own
        // "chapter title also opens that chapter as a real section
        // heading" case. Everywhere else stays plain /Span, matching the
        // pre-existing fixture exactly.
        const ownRole = headingPages.has(pageNumber) ? PDFName.of('H1') : PDFName.of('Span');
        return [doc.context.register(doc.context.obj({ S: ownRole, Pg: doc.getPage(i).ref, K: PDFNumber.of(0) }))];
      });

      const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(candidateRefs) }));
      const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);

      return doc;
    }

    it('flags two distinct, independently-qualifying variants at the same slot', async () => {
      const pageTexts: Array<string | null> = [
        ...Array.from({ length: 6 }, () => 'Chapter One'),
        ...Array.from({ length: 3 }, () => 'Chapter Two'),
        // Padding (no header-band content at all) so neither variant's own
        // page count reaches the SIBLING exact-match loop's 50%-of-document
        // floor on its own (6/19 ≈ 32%, 3/19 ≈ 16%) -- isolates this test to
        // the varying pass's own thresholds specifically.
        ...Array.from({ length: 10 }, () => null),
      ];
      const doc = await buildVaryingHeaderFooterDoc(pageTexts, 60, HEADER_Y);

      const issues = await parseAndRun(doc);
      const varying = issues.filter((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT');

      expect(varying.find((i) => i.element === 'chapter one')).toBeDefined();
      expect(varying.find((i) => i.element === 'chapter one')?.context).toBe('Region: header; Pages: 1, 2, 3, 4, 5, 6');
      expect(varying.find((i) => i.element === 'chapter two')).toBeDefined();
      expect(varying.find((i) => i.element === 'chapter two')?.context).toBe('Region: header; Pages: 7, 8, 9');
    });

    it('does not flag a variant that fails the minimum-pages-per-variant threshold, even though its slot sibling qualifies', async () => {
      const pageTexts: Array<string | null> = [
        ...Array.from({ length: 6 }, () => 'Chapter One'),
        ...Array.from({ length: 2 }, () => 'Chapter Two'), // only 2 pages -- below MIN_VARIANT_PAGES
        // Padding, same reasoning as the test above (6/20 = 30% < 35%).
        ...Array.from({ length: 12 }, () => null),
      ];
      const doc = await buildVaryingHeaderFooterDoc(pageTexts, 60, HEADER_Y);

      const issues = await parseAndRun(doc);
      const varying = issues.filter((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT');

      expect(varying.find((i) => i.element === 'chapter one')).toBeDefined();
      expect(varying.find((i) => i.element === 'chapter two')).toBeUndefined();
    });

    it('does not double-flag a variant that already independently clears the exact-match sibling\'s own thresholds, but still flags a slot sibling that only clears the varying thresholds', async () => {
      const pageTexts = [
        // 10 of 20 pages (50% ratio, >=5 absolute) -- clears the SIBLING
        // exact-match loop's own thresholds on its own merits.
        ...Array.from({ length: 10 }, () => 'Same Text Everywhere'),
        // 3 pages -- clears ONLY this pass's own thresholds (3 >= MIN_VARIANT_PAGES,
        // contiguous), never the sibling's (3 < 5 absolute, 3/20 = 15% < 50%).
        ...Array.from({ length: 3 }, () => 'Only Varying Qualifies'),
        // Pad out to 20 total pages (unrelated, non-recurring content).
        ...Array.from({ length: 7 }, (_, i) => `Unrelated ${i}`),
      ];
      const doc = await buildVaryingHeaderFooterDoc(pageTexts, 60, HEADER_Y);

      const issues = await parseAndRun(doc);

      const exactMatch = issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT' && i.element === 'same text everywhere');
      expect(exactMatch).toBeDefined();
      // Never ALSO emitted under the varying code for the same text/position.
      expect(issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'same text everywhere')).toBeUndefined();

      const varyingOnly = issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'only varying qualifies');
      expect(varyingOnly).toBeDefined();
    });

    // Ambai's decision, 2026-12-08: a per-chapter-varying running head may
    // auto-apply (skip the human click) when every surviving (non-heading)
    // occurrence clears the same >=3-pages/>=0.4-contiguity floor on its
    // own. headerFooterVaryingData is this pass's own per-issue signal for
    // that decision -- see ai-analysis.service.ts's HEADER_FOOTER_VARYING_CODES
    // dispatch, which reads it to set requiresManualReview.
    describe('autoFixEligible (Ambai\'s decision, 2026-12-08)', () => {
      // A slot with only ONE distinct variant is the FIXED (single-text)
      // pass's own case (slot.variants.size === 1, see the validator's own
      // third-pass comment above) -- it never even reaches this loop. Every
      // fixture below keeps the same "Chapter One" (6 pages) + "Chapter Two"
      // (3 pages) + 10-page padding shape as the "flags two distinct,
      // independently-qualifying variants" test above specifically so
      // slot.variants.size === 2 and both of this pass's own thresholds
      // are exercised, not the FIXED pass's.
      function twoVariantPageTexts(): Array<string | null> {
        return [
          ...Array.from({ length: 6 }, () => 'Chapter One'),
          ...Array.from({ length: 3 }, () => 'Chapter Two'),
          ...Array.from({ length: 10 }, () => null),
        ];
      }

      it('marks a clean variant (no heading occurrences) auto-fix eligible', async () => {
        const doc = await buildVaryingHeaderFooterDoc(twoVariantPageTexts(), 60, HEADER_Y);

        const issues = await parseAndRun(doc);
        const issue = issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'chapter one');

        expect(issue?.headerFooterVaryingData).toEqual({ autoFixEligible: true, cleanPageCount: 6 });
        expect(issue?.context).toBe('Region: header; Pages: 1, 2, 3, 4, 5, 6');
      });

      it('excludes a heading-tainted occurrence from the fixable page list, but still auto-applies on the surviving pages when they alone clear the threshold', async () => {
        // Page 1's occurrence is a genuine /H1 -- e.g. the chapter-opener
        // page where this same wording ALSO opens the chapter as a real
        // heading. The other 5 "Chapter One" pages stay plain decorative
        // /Span; "Chapter Two" is untouched (not this variant's own taint).
        const doc = await buildVaryingHeaderFooterDoc(twoVariantPageTexts(), 60, HEADER_Y, new Set([1]));

        const issues = await parseAndRun(doc);
        const issue = issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'chapter one');

        // Page 1 is never a defect to fix at all, auto or manual.
        expect(issue?.context).toBe('Region: header; Pages: 2, 3, 4, 5, 6');
        // 5 surviving pages, contiguous (span 5, ratio 1.0) -- still clears
        // MIN_VARIANT_PAGES(3)/MIN_VARIANT_CONTIGUITY_RATIO(0.4) on its own.
        expect(issue?.headerFooterVaryingData).toEqual({ autoFixEligible: true, cleanPageCount: 5 });
      });

      it('falls back to manual review when the surviving (non-heading) pages alone no longer clear the recurrence floor', async () => {
        // 4 of "Chapter One"'s own 6 pages are genuine headings, leaving
        // only 2 clean -- below MIN_VARIANT_PAGES(3). The raw 6-page/
        // contiguous set still qualifies this as a real variant at all
        // (never silently dropped), just not auto-apply eligible.
        const doc = await buildVaryingHeaderFooterDoc(twoVariantPageTexts(), 60, HEADER_Y, new Set([1, 2, 3, 4]));

        const issues = await parseAndRun(doc);
        const issue = issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'chapter one');

        expect(issue).toBeDefined();
        expect(issue?.context).toBe('Region: header; Pages: 5, 6');
        expect(issue?.headerFooterVaryingData).toEqual({ autoFixEligible: false, cleanPageCount: 2 });
      });

      it('drops the variant entirely when EVERY occurrence is a genuine heading (nothing left to fix), without disturbing its slot sibling', async () => {
        const doc = await buildVaryingHeaderFooterDoc(twoVariantPageTexts(), 60, HEADER_Y, new Set([1, 2, 3, 4, 5, 6]));

        const issues = await parseAndRun(doc);
        expect(issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'chapter one')).toBeUndefined();
        // "Chapter Two" is a different variant at the same slot, untouched
        // by "Chapter One"'s own heading taint -- confirms the whole slot
        // wasn't dropped, just this one variant.
        expect(issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT' && i.element === 'chapter two')).toBeDefined();
      });
    });
  });

  // Fix 1 (exact marked-content-state Artifact correlation via pdfjs's own
  // getTextContent({ includeMarkedContent: true }), replacing two
  // successively-rejected earlier mechanisms -- see the validator's own
  // header comment, adaptation 2) and Fix 2 (same-line fragment
  // reconstruction, adaptation 3). The real incident this fixes: pdfjs
  // extracted a single-character item ("o") from inside a larger
  // /Artifact-wrapped running head, and the original exact-TRIMMED-STRING
  // correlation never found an exact match for it (the content-stream
  // text-show operator's own decoded text didn't equal pdfjs's own item
  // text). A follow-up position/width-ESTIMATE based correlation fixed that
  // but still left a residual on a producer that bakes its real font size
  // into Tm's scale across many back-to-back text-shows -- any width
  // ESTIMATE leaves SOME residual. Exact marked-content state needs no
  // string match, no position tolerance, and no width estimate at all.
  describe('exact marked-content Artifact correlation and line reconstruction (Fix 1 / Fix 2)', () => {
    describe('collectArtifactAwareTextItems / findArtifactStateForItem (direct unit coverage)', () => {
      it('determines Artifact status from the real marked-content tag, independent of what text the item shows', async () => {
        const src = await PDFDocument.create();
        const font = await src.embedFont(StandardFonts.Helvetica);
        const page = addPage(src);
        draw(page, 'whatever', 50, 700, font);
        const doc = await PDFDocument.load(await src.save());
        wrapRunInArtifact(doc, 1, 50, 700);

        const parsed = await pdfComprehensiveParserService.parseBuffer(Buffer.from(await doc.save()), 'test.pdf');
        try {
          const items = await collectArtifactAwareTextItems(parsed.parsedPdf!.pdfjsDoc, 1);

          expect(items).toHaveLength(1);
          expect(items[0].isArtifact).toBe(true);
          expect(findArtifactStateForItem(items, 'whatever', items[0].x, items[0].y)).toBe(true);
        } finally {
          if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf);
        }
      });

      it('tracks independent Artifact state for text items inside vs. outside the tag, and defaults an unmatched item to not-excluded', async () => {
        const src = await PDFDocument.create();
        const font = await src.embedFont(StandardFonts.Helvetica);
        const page = addPage(src);
        draw(page, 'tagged', 50, 700, font);
        draw(page, 'untagged', 50, 650, font);
        const doc = await PDFDocument.load(await src.save());
        wrapRunInArtifact(doc, 1, 50, 700);

        const parsed = await pdfComprehensiveParserService.parseBuffer(Buffer.from(await doc.save()), 'test.pdf');
        try {
          const items = await collectArtifactAwareTextItems(parsed.parsedPdf!.pdfjsDoc, 1);

          expect(items).toHaveLength(2);
          // findArtifactStateForItem expects the same top-left-origin y
          // ArtifactAwareTextItem itself uses (PdfTextContent's own
          // convention) -- draw() above places text in pdf-lib's native
          // bottom-left-origin space, so the query y is PAGE_HEIGHT minus
          // that.
          expect(findArtifactStateForItem(items, 'tagged', 50, PAGE_HEIGHT - 700)).toBe(true);
          expect(findArtifactStateForItem(items, 'untagged', 50, PAGE_HEIGHT - 650)).toBe(false);
          // No item anywhere near this text/position -- conservative
          // default (not excluded), same as this file's earlier
          // correlation mechanisms' own default when nothing matched.
          expect(findArtifactStateForItem(items, 'nonexistent', 300, 300)).toBe(false);
        } finally {
          if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf);
        }
      });

      it('keeps Artifact state true across multiple separate text items within one open BDC/EMC span', async () => {
        const src = await PDFDocument.create();
        const font = await src.embedFont(StandardFonts.Helvetica);
        const page = addPage(src);
        draw(page, 'first', 50, 700, font);
        draw(page, 'second', 50, 650, font);
        const doc = await PDFDocument.load(await src.save());
        const raw = decodePageContent(doc, 1);
        if (raw === null) throw new Error('Could not decode content for page 1');
        // Wraps BOTH drawText-produced BT...ET blocks in one outer /Artifact span.
        writePageContent(doc, 1, `/Artifact BMC\n${raw}\nEMC\n`);

        const parsed = await pdfComprehensiveParserService.parseBuffer(Buffer.from(await doc.save()), 'test.pdf');
        try {
          const items = await collectArtifactAwareTextItems(parsed.parsedPdf!.pdfjsDoc, 1);

          expect(items).toHaveLength(2);
          expect(items.every((item) => item.isArtifact)).toBe(true);
        } finally {
          if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf);
        }
      });
    });

    describe('reconstructHeaderFooterLines (direct unit coverage)', () => {
      it('merges horizontally-adjacent same-line fragments into one candidate, in left-to-right order', () => {
        const merged = reconstructHeaderFooterLines([
          { text: 'Run', x: 60, y: 770, width: 20, region: 'header' },
          { text: 'ning Head', x: 81, y: 770, width: 50, region: 'header' },
        ]);

        expect(merged).toHaveLength(1);
        expect(merged[0].text).toBe('Running Head');
        expect(merged[0].x).toBe(60);
      });

      it('inserts a space between fragments separated by a genuine inter-word gap, while still concatenating a true sub-character split directly -- same page shape seen in a real corpus title (a running head with both an intra-word font-substitution split and ordinary inter-word spacing)', () => {
        const merged = reconstructHeaderFooterLines([
          { text: 'Q', x: 300.0, y: 400, width: 5.5, region: 'header' }, // end ~305.5
          { text: 'Z', x: 307.8, y: 400, width: 6.8, region: 'header' }, // gap ~2.3pt -- word gap
          { text: 'YXWORB', x: 314.6, y: 400, width: 38.0, region: 'header' }, // gap ~0pt -- sub-character split
        ]);

        expect(merged).toHaveLength(1);
        expect(merged[0].text).toBe('Q ZYXWORB');
      });

      it('does not merge same-line fragments separated by a large gap (title vs. page number)', () => {
        const merged = reconstructHeaderFooterLines([
          { text: 'Title', x: 60, y: 30, width: 40, region: 'footer' },
          { text: '12', x: 250, y: 30, width: 10, region: 'footer' },
        ]);

        expect(merged).toHaveLength(2);
      });

      it('does not merge fragments on different lines (y outside tolerance), even if horizontally adjacent', () => {
        const merged = reconstructHeaderFooterLines([
          { text: 'Line One', x: 60, y: 770, width: 40, region: 'header' },
          { text: 'Line Two', x: 100, y: 755, width: 40, region: 'header' },
        ]);

        expect(merged).toHaveLength(2);
      });
    });

    it('excludes a recurring header that is genuinely /Artifact-wrapped, even when a single-character fragment is drawn as its own separate text-show call -- the real false-positive this fix targets', async () => {
      const src = await PDFDocument.create();
      const font = await src.embedFont(StandardFonts.Helvetica);
      const splitX = 60 + font.widthOfTextAtSize('Running Head ', 10);
      for (let i = 0; i < 8; i++) {
        const page = addPage(src);
        draw(page, 'Running Head ', 60, HEADER_Y, font);
        draw(page, 'o', splitX, HEADER_Y, font);
      }
      const doc = await PDFDocument.load(await src.save());
      for (let pageNumber = 1; pageNumber <= 8; pageNumber++) {
        const raw = decodePageContent(doc, pageNumber);
        if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
        // Wraps the WHOLE page content (both separate drawText-produced
        // BT...ET blocks) in one outer /Artifact span -- mirrors the real
        // corpus shape: one outer Artifact-tagged running head containing
        // more than one text-show call.
        const start = raw.indexOf('BT');
        const wrapped = `${raw.slice(0, start)}/Artifact BMC\n${raw.slice(start)}\nEMC\n`;
        writePageContent(doc, pageNumber, wrapped);
      }

      const issues = await parseAndRun(doc);

      expect(issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT')).toBeUndefined();
    });

    it("excludes an /Artifact-wrapped running head even when the producer bakes its real font size into Tm's scale instead of Tf (Tf 1 + Tm scale 8) -- the real T1 shape that left a residual under this file's earlier, since-removed position/width-ESTIMATE based correlation; the new exact marked-content mechanism never reads Tf/Tm at all", async () => {
      const src = await PDFDocument.create();
      const font = await src.embedFont(StandardFonts.Helvetica);
      for (let i = 0; i < 8; i++) {
        const page = addPage(src);
        draw(page, 'Scaled Running Head', 60, HEADER_Y, font);
      }
      const doc = await PDFDocument.load(await src.save());
      for (let pageNumber = 1; pageNumber <= 8; pageNumber++) {
        // Must wrap in /Artifact BEFORE rewriting Tf/Tm -- see
        // rewriteToTf1WithTmScale's own comment.
        wrapRunInArtifact(doc, pageNumber, 60, HEADER_Y);
        rewriteToTf1WithTmScale(doc, pageNumber, 60, HEADER_Y, 8);
      }

      const issues = await parseAndRun(doc);

      expect(issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT')).toBeUndefined();
    });

    it('excludes an /Artifact-wrapped running head even when a ligature/character-substitution span (/Span with /ActualText) is nested inside it -- the real T1 shape', async () => {
      const src = await PDFDocument.create();
      const font = await src.embedFont(StandardFonts.Helvetica);
      for (let i = 0; i < 8; i++) {
        const page = addPage(src);
        draw(page, 'Ligature Head', 60, HEADER_Y, font);
      }
      const doc = await PDFDocument.load(await src.save());
      for (let pageNumber = 1; pageNumber <= 8; pageNumber++) {
        wrapInNestedArtifactWithActualTextSpan(doc, pageNumber, 60, HEADER_Y, 'fi');
      }

      const issues = await parseAndRun(doc);

      expect(issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT')).toBeUndefined();
    });

    it('flags a recurring running head wrapped in a real (non-Artifact) MCID-tagged /Span, distinguishing it from /Artifact rather than treating "any marked content" as excluded', async () => {
      const src = await PDFDocument.create();
      const font = await src.embedFont(StandardFonts.Helvetica);
      for (let i = 0; i < 8; i++) {
        const page = addPage(src);
        draw(page, 'Mcid Tagged Head', 60, HEADER_Y, font);
      }
      const doc = await PDFDocument.load(await src.save());
      for (let pageNumber = 1; pageNumber <= 8; pageNumber++) {
        wrapRunInMcidSpan(doc, pageNumber, 60, HEADER_Y, 0);
      }

      const issues = await parseAndRun(doc);

      const recurring = issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT' && i.element === 'mcid tagged head');
      expect(recurring).toBeDefined();
      expect(recurring?.context).toBe('Pages: 1, 2, 3, 4, 5, 6, 7, 8');
    });

    it('flags a genuinely tagged (non-Artifact) recurring running head present on both even and odd pages, with the complete page list', async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (let i = 0; i < 10; i++) {
        const page = addPage(doc);
        draw(page, 'Steady Header', 60, HEADER_Y, font);
      }

      const issues = await parseAndRun(doc);

      const recurring = issues.find((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT' && i.element === 'steady header');
      expect(recurring).toBeDefined();
      expect(recurring?.context).toBe('Pages: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10');
    });

    it('merges a header split mid-word across two adjacent text-show calls into exactly one issue, not one per fragment -- same shape as the real incident (a single character split out of a running head by a neighboring marked-content span)', async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const splitX = 60 + font.widthOfTextAtSize('Runn', 10);
      for (let i = 0; i < 8; i++) {
        const page = addPage(doc);
        draw(page, 'Runn', 60, HEADER_Y, font);
        draw(page, 'ing Head', splitX, HEADER_Y, font);
      }

      const issues = await parseAndRun(doc);
      const headerIssues = issues.filter((i) => i.code === 'HEADER-FOOTER-TAGGED-AS-CONTENT');

      expect(headerIssues).toHaveLength(1);
      expect(headerIssues[0].element).toBe('running head');
      expect(headerIssues[0].context).toBe('Pages: 1, 2, 3, 4, 5, 6, 7, 8');
    });
  });
});
