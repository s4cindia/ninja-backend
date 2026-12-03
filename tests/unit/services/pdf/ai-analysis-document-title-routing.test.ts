/**
 * WCAG-2.4.2 (missing or filename-like title) routes to document-title-fix
 * in every round, not only once after the audit (QC Theme D, F-01). The
 * value comes from the title page; with no title page and no first H1 it
 * declines to guidance instead of setting another file name.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService, type ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

// dispatchIssue is private; exercise via cast, same pattern as the other *-routing tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const CONFIG = { bookmarkMode: 'guidance-only', confidenceThreshold: 0.75, autoApplyHighConfidence: false } as unknown as AiRemediationConfig;

const TITLE_ISSUE = {
  id: 'pdf-structure-1',
  source: 'pdf-structure',
  severity: 'serious',
  code: 'WCAG-2.4.2',
  message: 'Document title is just a leaked filename',
  category: 'metadata',
  pageNumber: 1,
} as AuditIssue;

let opened: ParsedPDF | undefined;
afterEach(async () => {
  if (opened) await pdfParserService.close(opened);
  opened = undefined;
});

async function parsedWith(pages: { text: string; size: number; y: number }[][], title?: string): Promise<PdfParseResult> {
  const doc = await PDFDocument.create();
  if (title) doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const texts of pages) {
    const page = doc.addPage([432, 648]);
    for (const t of texts) page.drawText(t.text, { x: 48, y: t.y, size: t.size, font });
  }
  opened = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'synthetic.pdf');
  return { isTagged: false, pages: [{}], parsedPdf: opened } as unknown as PdfParseResult;
}

const body = Array.from({ length: 20 }, (_, i) => ({ text: `Ordinary body text line ${i}.`, size: 10, y: 600 - i * 20 }));

describe('dispatchIssue: WCAG-2.4.2 (document title) routing', () => {
  it('routes to an apply-to-pdf document-title-fix carrying the title-page title', async () => {
    const parsed = await parsedWith([[{ text: 'River Ecology', size: 30, y: 460 }], body]);
    const res = await svc.dispatchIssue(TITLE_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('River Ecology');
    expect(res.model).toBe('rule-based');
  });

  it('never offers to overwrite a real title set since the audit (stale issue)', async () => {
    const parsed = await parsedWith([[{ text: 'River Ecology', size: 30, y: 460 }], body], 'River Ecology: Revised Edition');
    const res = await svc.dispatchIssue(TITLE_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-fix');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
  });

  it('still derives a title when the current one is filename-like', async () => {
    const parsed = await parsedWith([[{ text: 'River Ecology', size: 30, y: 460 }], body], 'Name_123456_9780306406157');
    const res = await svc.dispatchIssue(TITLE_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('River Ecology');
  });

  it('declines to guidance when there is no title page and no first heading', async () => {
    const parsed = await parsedWith([body, body]);
    const res = await svc.dispatchIssue(TITLE_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-fix');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
  });
});
