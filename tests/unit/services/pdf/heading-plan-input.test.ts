import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import { collectPlanInput } from '../../../../src/services/pdf/heading-plan-input';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

// Real, live-confirmed shape (QC, 2026-12-15): a Contents
// page whose own "Contents" title (24pt) sits directly above its first row
// ("List of Figures and Tables", 10.5pt, dot leaders, page label "9") with
// no MCID gap between them -- the exact shape
// toc-entry-extractor.test.ts's PAGE7_EXCERPT fixture already documents as
// a known, accepted residual of extractTocRowCandidates itself ("sweeps the
// page heading's own MCID into the FIRST row only, as a leading prefix").
// That residual is SAFE for pdf-structure-writer.service.ts's
// fixTocStructure, which matches on the MCID suffix rather than full-array
// equality -- but readContents (heading-plan-input.ts) takes titleText
// verbatim, with no equivalent tolerance, so the heading TEXT itself (not
// just an MCID) leaks into the first row's title and the row never matches
// anything later in the document.
interface Line { text: string; y: number; size: number }

/** Draws each line with pdf-lib's own drawText (so pdfjs can read the text
 *  layer back correctly -- same convention as
 *  pdf-structure-writer-heading-promote.test.ts), then wraps each resulting
 *  BT..ET block in a bare-MCID /P marked-content span, same shape as
 *  toc-entry-extractor.test.ts's PAGE7_EXCERPT -- extractTocRowCandidates
 *  only recognizes marked-content spans, not bare text-showing operators.
 *  `unwrappedCount` leaves that many of the FIRST blocks un-tagged (plain
 *  Tj, no BDC/EMC at all) -- invisible to extractTocRowCandidates' span
 *  walk, the same way a real page's heading sometimes isn't itself part of
 *  the Contents page's own marked-content row run. */
async function buildContentsPagePdf(lines: Line[], unwrappedCount = 0): Promise<Buffer> {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  for (const line of lines) {
    page.drawText(line.text, { x: 60, y: line.y, size: line.size, font, color: rgb(0, 0, 0) });
  }
  const doc = await PDFDocument.load(await src.save());
  const original = decodePageContent(doc, 1)!;

  let blockIndex = 0;
  let mcid = 0;
  const wrapped = original.replace(/BT\n([\s\S]*?)\nET/g, (_match, inner) => {
    const skip = blockIndex < unwrappedCount;
    blockIndex++;
    if (skip) return `BT\n${inner}\nET`;
    const tagged = `/P <</MCID ${mcid}>>BDC\nBT\n${inner}\nET\nEMC`;
    mcid++;
    return tagged;
  });

  const newContentRef = doc.context.register(doc.context.stream(wrapped));
  doc.getPage(0).node.set(PDFName.of('Contents'), newContentRef);
  return Buffer.from(await doc.save());
}

describe('collectPlanInput -- Contents row extraction', () => {
  it('reads "List of Figures and Tables" as its own contents row, not fused with the page\'s own "Contents" heading', async () => {
    const buffer = await buildContentsPagePdf([
      { text: 'Contents', y: 555, size: 24 },
      { text: 'List of Figures and Tables ..................... 9', y: 513, size: 10.5 },
    ]);
    const parsed = await pdfParserService.parseBuffer(buffer, 'contents.pdf');
    try {
      const input = await collectPlanInput(parsed);
      expect(input.contentsRows).toHaveLength(1);
      expect(input.contentsRows[0]).toBe('List of Figures and Tables');
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });

  it('leaves the first row unchanged when it does not start with an exact match of the detected title (no sweep to undo)', async () => {
    // "Contents" here is never wrapped in its own marked-content span (see
    // unwrappedCount), so extractTocRowCandidates never sweeps it into the
    // first row at all -- the fix's exact-prefix strip must not fire on a
    // row that was never contaminated in the first place.
    const buffer = await buildContentsPagePdf(
      [
        { text: 'Contents', y: 555, size: 24 },
        { text: 'List of Figures and Tables ..................... 9', y: 513, size: 10.5 },
      ],
      1,
    );
    const parsed = await pdfParserService.parseBuffer(buffer, 'contents.pdf');
    try {
      const input = await collectPlanInput(parsed);
      expect(input.contentsRows).toHaveLength(1);
      expect(input.contentsRows[0]).toBe('List of Figures and Tables');
    } finally {
      await pdfParserService.close(parsed).catch(() => undefined);
    }
  });
});
