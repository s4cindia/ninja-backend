/**
 * PdfHeaderFooterContentValidator -- THIRD pass: FIXED (single, unchanging-
 * text) running head/footer tagged as real content on a scattered minority
 * of its own occurrences, while correctly /Artifact on the rest.
 *
 * Real incident, T3/T6 QC corpus: T3's running head recurs on ~93% of
 * pages, correctly /Artifact on nearly all of them, but tagged as real
 * content (/Span) on a scattered 19 of 408 pages.
 * Neither existing pass ever saw this: the first (exact-match, detect-only)
 * pass's own per-page artifact-exclusion correctly narrows its candidate
 * group down to just those 19 pages, but its 50%-of-whole-document
 * recurrence threshold can never be cleared by a 19-page subset. The second
 * (per-chapter-varying) pass explicitly skips any slot with only ONE
 * distinct recurring text, assuming (wrongly, for this shape) that the
 * first pass's loop already covers it.
 *
 * This pass instead confirms "is this really a running head" from TOTAL
 * recurrence (tagged + Artifact combined), then flags whichever of its own
 * occurrences are genuinely mistagged, however few -- and, unlike the
 * fuzzy per-chapter-varying pass, is confident enough to auto-apply (see
 * HEADER_FOOTER_FIXED_CODES in ai-analysis.service.ts).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFFont, PDFPage, PDFName, PDFNumber, PDFRef, StandardFonts, rgb } from 'pdf-lib';
import { pdfHeaderFooterContentValidator } from '../../../../src/services/pdf/validators/pdf-header-footer-content.validator';
import { pdfComprehensiveParserService, PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

const PAGE_WIDTH = 400;
const PAGE_HEIGHT = 800;
const HEADER_Y = 770; // inside the header band ([704, 800])
const BODY_Y = 400; // well outside either band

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

type PageSpec = { text: string; tag: 'artifact' | 'span' | 'h1' | 'custom-heading' | 'nested-in-heading' } | null;

/**
 * Same real-save/reload + content-stream-splice technique as the existing
 * "second pass" tests in pdf-header-footer-content.validator.test.ts, widened
 * to produce a MIX of /Artifact-wrapped and real-struct-tagged (/Span or
 * /H1) occurrences of the same text, at the same slot -- the exact shape
 * this pass's own detection depends on telling apart.
 */
async function buildMixedTaggingDoc(pages: PageSpec[], x: number, y: number): Promise<PDFDocument> {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  for (const spec of pages) {
    const page = addPage(src);
    if (spec) draw(page, spec.text, x, y, font);
  }
  const doc = await PDFDocument.load(await src.save());

  const structRefs: PDFRef[] = [];
  pages.forEach((spec, i) => {
    if (!spec) return;
    const pageNumber = i + 1;
    const raw = decodePageContent(doc, pageNumber);
    if (raw === null) throw new Error(`Could not decode content for page ${pageNumber}`);
    const marker = `1 0 0 1 ${x} ${y} Tm`;
    const markerPos = raw.indexOf(marker);
    if (markerPos === -1) throw new Error(`Tm marker "${marker}" not found on page ${pageNumber}`);
    const start = raw.lastIndexOf('BT', markerPos);
    const end = raw.indexOf('ET', markerPos) + 'ET'.length;

    if (spec.tag === 'artifact') {
      const wrapped = `${raw.slice(0, start)}/Artifact BMC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
      writePageContent(doc, pageNumber, wrapped);
      return;
    }

    if (spec.tag === 'nested-in-heading') {
      // The MCID-owning leaf is a /Span -- never itself H/H1-H9 -- nested as
      // the real /H1's own child. Exercises the ANCESTOR half of the
      // heading-exclusion check (own /S alone would wrongly say "not a
      // heading" here).
      const wrapped = `${raw.slice(0, start)}/Span <</MCID 0>> BDC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
      writePageContent(doc, pageNumber, wrapped);
      const leafRef = doc.context.register(
        doc.context.obj({ S: PDFName.of('Span'), Pg: doc.getPage(i).ref, K: PDFNumber.of(0) })
      );
      structRefs.push(doc.context.register(doc.context.obj({ S: PDFName.of('H1'), K: doc.context.obj([leafRef]) })));
      return;
    }

    // 'custom-heading' exercises the ROLEMAP half: /S is a non-standard tag
    // that only resolves to a heading via StructTreeRoot's own /RoleMap
    // (set up below), never a direct /H1 on this element itself.
    const roleTag = spec.tag === 'h1' ? 'H1' : spec.tag === 'custom-heading' ? 'ChapterTitle' : 'Span';
    const wrapped = `${raw.slice(0, start)}/${roleTag} <</MCID 0>> BDC\n${raw.slice(start, end)}\nEMC\n${raw.slice(end)}`;
    writePageContent(doc, pageNumber, wrapped);
    structRefs.push(
      doc.context.register(doc.context.obj({ S: PDFName.of(roleTag), Pg: doc.getPage(i).ref, K: PDFNumber.of(0) }))
    );
  });

  const rootRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(structRefs) }));
  const structRootFields: Record<string, unknown> = { Type: PDFName.of('StructTreeRoot'), K: rootRef };
  if (pages.some((p) => p?.tag === 'custom-heading')) {
    structRootFields.RoleMap = doc.context.obj({ ChapterTitle: PDFName.of('H1') });
  }
  const structRoot = doc.context.register(doc.context.obj(structRootFields));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);
  return doc;
}

describe('PdfHeaderFooterContentValidator -- third pass: FIXED running head/footer', () => {
  it('flags a running head mistagged on a scattered minority of pages, correctly /Artifact on the rest', async () => {
    const pages: PageSpec[] = [
      ...Array.from({ length: 2 }, (): PageSpec => ({ text: 'Sample Running Head', tag: 'span' })),
      ...Array.from({ length: 18 }, (): PageSpec => ({ text: 'Sample Running Head', tag: 'artifact' })),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);
    const fixed = issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT');

    expect(fixed).toBeDefined();
    expect(fixed?.element).toBe('sample running head');
    expect(fixed?.context).toBe('Region: header; Pages: 1, 2');
    // Never also raised under the fuzzy, manual-review-gated varying code.
    expect(issues.find((i) => i.code === 'HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT')).toBeUndefined();
  });

  it('never flags a running head whose total recurrence (tagged + Artifact) stays below the whole-document threshold', async () => {
    const pages: PageSpec[] = [
      ...Array.from({ length: 2 }, (): PageSpec => ({ text: 'Rare Phrase', tag: 'span' })),
      ...Array.from({ length: 2 }, (): PageSpec => ({ text: 'Rare Phrase', tag: 'artifact' })),
      // Pad to 20 total pages -- 4/20 = 20%, well below the 50% floor.
      ...Array.from({ length: 16 }, () => null),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);

    expect(issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT')).toBeUndefined();
  });

  it('running head = chapter title: excludes the one genuine /H1 occurrence, still flags the real defect pages', async () => {
    // "Chapter One" opens its own chapter as a real heading on page 1
    // (tagged /H1 -- still geometrically inside the header band, the one
    // case this pass cannot rule out purely by position) -- it must never
    // be swept up. The SAME text is then the book's running head on every
    // later page: correctly /Artifact on most, but mistagged /Span (real
    // defect) on pages 5 and 6.
    const pages: PageSpec[] = [
      { text: 'Chapter One', tag: 'h1' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'span' },
      { text: 'Chapter One', tag: 'span' },
      ...Array.from({ length: 14 }, (): PageSpec => ({ text: 'Chapter One', tag: 'artifact' })),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);
    const fixed = issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT');

    expect(fixed).toBeDefined();
    expect(fixed?.context).toBe('Region: header; Pages: 5, 6');
    expect(fixed?.context).not.toContain('1,');
  });

  it('running head = chapter title tagged with a custom RoleMap tag that resolves to H1: excludes it the same as a direct /H1', async () => {
    const pages: PageSpec[] = [
      { text: 'Chapter One', tag: 'custom-heading' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'span' },
      { text: 'Chapter One', tag: 'span' },
      ...Array.from({ length: 14 }, (): PageSpec => ({ text: 'Chapter One', tag: 'artifact' })),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);
    const fixed = issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT');

    expect(fixed).toBeDefined();
    expect(fixed?.context).toBe('Region: header; Pages: 5, 6');
    expect(fixed?.context).not.toContain('1,');
  });

  it('running head = chapter title where the MCID-owning element is a /Span nested inside the real /H1: excludes it via the ancestor check', async () => {
    const pages: PageSpec[] = [
      { text: 'Chapter One', tag: 'nested-in-heading' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'artifact' },
      { text: 'Chapter One', tag: 'span' },
      { text: 'Chapter One', tag: 'span' },
      ...Array.from({ length: 14 }, (): PageSpec => ({ text: 'Chapter One', tag: 'artifact' })),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);
    const fixed = issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT');

    expect(fixed).toBeDefined();
    expect(fixed?.context).toBe('Region: header; Pages: 5, 6');
    expect(fixed?.context).not.toContain('1,');
  });

  it('body text that happens to repeat (outside the header/footer band) is never flagged, no matter how often it recurs', async () => {
    const pages: PageSpec[] = [
      ...Array.from({ length: 2 }, (): PageSpec => ({ text: 'Standard Disclaimer', tag: 'span' })),
      ...Array.from({ length: 18 }, (): PageSpec => ({ text: 'Standard Disclaimer', tag: 'artifact' })),
    ];
    const doc = await buildMixedTaggingDoc(pages, 60, BODY_Y);

    const issues = await parseAndRun(doc);

    expect(issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT')).toBeUndefined();
  });

  it('a bare running page number (digit pattern) qualifies the same as any other recurring text', async () => {
    const pageTexts = [...Array.from({ length: 18 }, (_, i) => `${i + 1}`), null, null];
    const pages: PageSpec[] = pageTexts.map((t, i): PageSpec => {
      if (t === null) return null;
      return { text: t, tag: i < 2 ? 'span' : 'artifact' };
    });
    const doc = await buildMixedTaggingDoc(pages, 60, HEADER_Y);

    const issues = await parseAndRun(doc);
    const fixed = issues.find((i) => i.code === 'HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT');

    expect(fixed).toBeDefined();
    expect(fixed?.element).toBe('#');
    expect(fixed?.context).toBe('Region: header; Pages: 1, 2');
  });
});
