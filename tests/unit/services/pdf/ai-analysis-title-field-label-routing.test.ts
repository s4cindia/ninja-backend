/**
 * PDF-TITLE-FIELD-LABEL (a field-label prefix like "Description: " left in
 * front of the real title, found with both Info /Title and XMP dc:title
 * reading "Description: <the actual title>") routes to
 * document-title-label-fix. Auto-applies only when stripping the prefix
 * leaves text matching the first H1 or the title-page/cover text; otherwise
 * held for manual review, since a non-matching remainder might genuinely be
 * the wrong title, not just mislabeled.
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

const LABEL_ISSUE = {
  id: 'pdf-structure-2',
  source: 'pdf-structure',
  severity: 'serious',
  code: 'PDF-TITLE-FIELD-LABEL',
  message: 'Document title starts with a field label, not the actual title',
  category: 'metadata',
  pageNumber: 1,
} as AuditIssue;

let opened: ParsedPDF | undefined;
afterEach(async () => {
  if (opened) await pdfParserService.close(opened);
  opened = undefined;
});

async function parsedWith(title: string, coverText?: { text: string; size: number }): Promise<PdfParseResult> {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([432, 648]);
  if (coverText) page.drawText(coverText.text, { x: 48, y: 460, size: coverText.size, font });
  const body = Array.from({ length: 20 }, (_, i) => ({ text: `Ordinary body text line ${i}.`, size: 10, y: 600 - i * 20 }));
  const bodyPage = doc.addPage([432, 648]);
  for (const t of body) bodyPage.drawText(t.text, { x: 48, y: t.y, size: t.size, font });

  opened = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'synthetic.pdf');
  return { isTagged: false, pages: [{}], parsedPdf: opened } as unknown as PdfParseResult;
}

describe('dispatchIssue: PDF-TITLE-FIELD-LABEL routing', () => {
  it('removes the field-label prefix when the remainder matches the title page', async () => {
    const parsed = await parsedWith('Description: River Ecology', { text: 'River Ecology', size: 30 });
    const res = await svc.dispatchIssue(LABEL_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-label-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('River Ecology');
    expect(res.model).toBe('rule-based');
  });

  it('holds for manual review when the remainder does not match the title page or any H1', async () => {
    const parsed = await parsedWith('Description: Some Unrelated Text', { text: 'River Ecology', size: 30 });
    const res = await svc.dispatchIssue(LABEL_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-label-fix');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
  });

  it('treats a stale issue (the label was already removed since the audit) as guidance-only with no value', async () => {
    const parsed = await parsedWith('River Ecology', { text: 'River Ecology', size: 30 });
    const res = await svc.dispatchIssue(LABEL_ISSUE, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res.suggestionType).toBe('document-title-label-fix');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
    expect(res.rationale).toContain('No field-label prefix found');
  });
});
