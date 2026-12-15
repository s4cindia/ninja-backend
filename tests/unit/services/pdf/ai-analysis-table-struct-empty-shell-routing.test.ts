import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFNumber } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { tableStructElementId, TABLE_STRUCT_NO_HEADERS_CODE } from '../../../../src/services/pdf/table-struct-check';

/**
 * Regression coverage for the new empty-Seam-C-table-shell dispatch
 * branch: it must intercept TABLE-STRUCT-NO-HEADERS/-SUMMARY-MISSING
 * ONLY for a genuinely empty Table > TR > TD shell, and must never shadow
 * the existing header-fix branch (analyzeTableStructIssue, untouched by
 * this change) for a table that actually has content.
 */

// dispatchIssue is private; exercise via cast, same pattern as
// ai-analysis-placedpdf-routing.test.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const CONFIG: AiRemediationConfig = {
  tableFixMode: 'apply-to-pdf',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
};

async function buildTableDoc(tdHasMcid: boolean): Promise<{ doc: PDFDocument; tableRef: PDFRef }> {
  const doc = await PDFDocument.create();
  const tdDict: Record<string, unknown> = { Type: PDFName.of('StructElem'), S: PDFName.of('TD') };
  if (tdHasMcid) tdDict.K = PDFNumber.of(0);
  const tdRef = doc.context.register(doc.context.obj(tdDict));
  const trRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: [tdRef] }));
  const tableRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), K: [trRef] }));
  doc.context.lookup(trRef, PDFDict).set(PDFName.of('P'), tableRef);
  doc.context.lookup(tdRef, PDFDict).set(PDFName.of('P'), trRef);
  const documentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [tableRef] }));
  doc.context.lookup(tableRef, PDFDict).set(PDFName.of('P'), documentRef);
  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] }));
  doc.context.lookup(documentRef, PDFDict).set(PDFName.of('P'), structTreeRootRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  return { doc, tableRef };
}

function tableStructIssue(ref: PDFRef): AuditIssue {
  return {
    id: 'table-struct-issue-1',
    source: 'pdf-structure',
    severity: 'serious',
    code: TABLE_STRUCT_NO_HEADERS_CODE,
    message: 'Table has no header row or column',
    location: 'Document',
    category: 'structure',
    pageNumber: null,
    element: tableStructElementId(ref),
  } as unknown as AuditIssue;
}

describe('dispatchIssue: TABLE-STRUCT-NO-HEADERS routing, empty-shell branch', () => {
  it('routes a genuinely empty Table > TR > TD shell to table-struct-empty-shell-removal', async () => {
    const { doc, tableRef } = await buildTableDoc(false);
    const parsed = { isTagged: true, pages: [{}], parsedPdf: { pdfLibDoc: doc } } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(tableStructIssue(tableRef), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('table-struct-empty-shell-removal');
    expect(res.model).toBe('rule-based');
    expect(res.applyMode).toBe('apply-to-pdf');
  });

  it('never shadows the existing header-fix branch for a table that actually has content', async () => {
    const { doc, tableRef } = await buildTableDoc(true);
    const parsed = { isTagged: true, pages: [{}], parsedPdf: { pdfLibDoc: doc } } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(tableStructIssue(tableRef), parsed, CONFIG, new Map(), new Map(), new Map());

    // Whatever the existing analyzeTableStructIssue path decides for this
    // minimal content-bearing table (it may itself decline / return null --
    // not this test's concern), it must never be the new removal branch.
    expect(res?.suggestionType).not.toBe('table-struct-empty-shell-removal');
  });
});
