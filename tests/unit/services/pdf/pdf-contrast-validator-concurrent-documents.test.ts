/**
 * PR #952 acceptance follow-up, 2026-12-02: the live T1/T3/T6 acceptance
 * measurement (poolSize=1, T3+T6 concurrently via Promise.all) found T3
 * returning 456 issues instead of its usual 452 -- but only because the
 * diagnostic script itself called `.validate()` on the shared
 * `pdfContrastValidator` singleton for BOTH concurrent documents. Root
 * cause (at the time): `PdfContrastValidator.issueCounter` and
 * `backgroundSignatureCounts` were INSTANCE fields, reset at the top of
 * every `validate()` call but otherwise shared -- two `validate()` calls
 * racing on one instance mixed their recurrence counts together, changing
 * which background candidate gets sampled (confirmed by diffing the real
 * repro's extra/missing issues: all were on the SAME document's own pages,
 * with zero color/location overlap with the OTHER concurrent document,
 * i.e. corrupted recurrence accounting, not literal cross-document pixel
 * leakage).
 *
 * 2026-12-03 follow-up: that state is now local to each `validate()` call
 * (see pdf-contrast.validator.ts's own issueCounterState/
 * backgroundSignatureCounts declaration comment) rather than resting on
 * pdf-audit.service.ts's own call-site guarantee (a fresh instance per
 * job) to stay safe. Both tests below now assert the SAME thing --
 * concurrent validate() calls never corrupt each other's result -- the
 * only difference is whether they share one instance or each gets its own.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { PdfContrastValidator, pdfContrastValidator } from '../../../../src/services/pdf/validators/pdf-contrast.validator';
import { pdfComprehensiveParserService } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// 3 pages, each with the SAME non-near-white/near-black patch (so it's
// never recurrence-exempt -- see RECURRENCE_EXEMPT_LUMINANCE) tightly
// behind low-contrast text, at the IDENTICAL canvas position every page --
// so its recurrence signature (quantized position + color) is identical
// not just across this document's own pages, but across BOTH documents
// built by this helper, which is what lets two concurrent calls sharing
// one instance pool their recurrence counts together.
async function buildRecurringLowContrastDoc(pageCount: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 440, width: 130, height: 24, color: rgb(0.45, 0.35, 0.55) });
    page.drawText('Low contrast text', { x: 100, y: 448, size: 14, font, color: rgb(0.55, 0.45, 0.65) });
  }
  return Buffer.from(await doc.save());
}

function stripIds(issues: AuditIssue[]): Omit<AuditIssue, 'id'>[] {
  return issues.map(({ id: _id, ...rest }) => rest);
}

async function parseAndValidate(buffer: Buffer, fileName: string, validator: PdfContrastValidator): Promise<AuditIssue[]> {
  const parsed = await pdfComprehensiveParserService.parseBuffer(buffer, fileName);
  try {
    return await validator.validate(parsed);
  } finally {
    if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf).catch(() => {});
  }
}

describe('PdfContrastValidator -- two documents validated concurrently', () => {
  it(
    'give each document its own correct, uncorrupted result when each gets its own instance (the real pdf-audit.service.ts pattern)',
    async () => {
      const bufA = await buildRecurringLowContrastDoc(3);
      const bufB = await buildRecurringLowContrastDoc(3);

      // Ground truth: each document validated entirely alone, fresh instance.
      const standaloneA = await parseAndValidate(bufA, 'a.pdf', new PdfContrastValidator());
      const standaloneB = await parseAndValidate(bufB, 'b.pdf', new PdfContrastValidator());
      expect(standaloneA.length).toBe(3); // sanity: every page's recurring low-contrast patch is genuinely detected
      expect(standaloneB.length).toBe(3);

      // Same two documents, validated CONCURRENTLY -- but each with its
      // OWN fresh instance, exactly like pdf-audit.service.ts's real
      // `new PdfContrastValidator()`-per-job call sites.
      const [concurrentA, concurrentB] = await Promise.all([
        parseAndValidate(bufA, 'a.pdf', new PdfContrastValidator()),
        parseAndValidate(bufB, 'b.pdf', new PdfContrastValidator()),
      ]);

      expect(stripIds(concurrentA)).toEqual(stripIds(standaloneA));
      expect(stripIds(concurrentB)).toEqual(stripIds(standaloneB));
    },
    30_000
  );

  it(
    'gives each document its own correct, uncorrupted result even when they DELIBERATELY share one instance ' +
      '(the pdfContrastValidator singleton export) -- issueCounter/backgroundSignatureCounts are local to each ' +
      'validate() call now, not instance fields, so sharing an instance across concurrent calls is also safe',
    async () => {
      const bufA = await buildRecurringLowContrastDoc(3);
      const bufB = await buildRecurringLowContrastDoc(3);

      const standaloneA = await parseAndValidate(bufA, 'a.pdf', new PdfContrastValidator());
      const standaloneB = await parseAndValidate(bufB, 'b.pdf', new PdfContrastValidator());
      expect(standaloneA.length).toBe(3);
      expect(standaloneB.length).toBe(3);

      // Deliberately the SAME instance (the real exported singleton) for
      // both concurrent calls -- this is exactly the test-harness shape
      // that produced the 456-vs-452 drift during #952's own acceptance
      // measurement, before issueCounter/backgroundSignatureCounts moved
      // off the instance.
      const [sharedA, sharedB] = await Promise.all([
        parseAndValidate(bufA, 'a.pdf', pdfContrastValidator),
        parseAndValidate(bufB, 'b.pdf', pdfContrastValidator),
      ]);

      expect(stripIds(sharedA)).toEqual(stripIds(standaloneA));
      expect(stripIds(sharedB)).toEqual(stripIds(standaloneB));
    },
    30_000
  );
});
