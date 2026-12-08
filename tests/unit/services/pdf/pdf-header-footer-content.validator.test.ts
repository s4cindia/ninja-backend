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
import { pdfHeaderFooterContentValidator } from '../../../../src/services/pdf/validators/pdf-header-footer-content.validator';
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
    async function buildVaryingHeaderFooterDoc(pageTexts: Array<string | null>, x: number, y: number): Promise<PDFDocument> {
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
        return [doc.context.register(doc.context.obj({ S: PDFName.of('Span'), Pg: doc.getPage(i).ref, K: PDFNumber.of(0) }))];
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
  });
});
