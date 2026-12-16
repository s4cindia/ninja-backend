import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

/**
 * Both new table-prose-list-retag branches sit ahead of their existing,
 * untouched siblings (the TABLE-STRUCT-NO-HEADERS/SUMMARY-MISSING/
 * TRAILING-NOTE branch, and the TABLE_LAYOUT_CODES branch) and must fall
 * through to them unchanged whenever detection doesn't find a clear
 * prose/list signal -- same pattern as every other *-routing.test.ts in
 * this suite.
 */

// dispatchIssue is private; exercised via cast, same pattern as every
// other *-routing.test.ts in this suite.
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

const PROSE_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n' +
  '(This callout explains why the sample size was limited to fifty) Tj\n' +
  '0 -14 Td\n(participants across the three pilot sites during the trial.) Tj\nEMC\n';

const LIST_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n' +
  '(1. First step of the procedure) Tj\n0 -14 Td\n(2. Second step of the procedure) Tj\n' +
  '0 -14 Td\n(3. Third step of the procedure) Tj\nEMC\n';

async function buildOneCellTableDoc(content: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, content);

  const tdRef = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: page.ref, K: PDFNumber.of(0) }));
  const trRef = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: tdRef }));
  const tableRef = doc.context.register(
    doc.context.obj({ S: PDFName.of('Table'), K: trRef, A: doc.context.obj({ O: PDFName.of('Layout'), BBox: [40, 650, 560, 720] }) }),
  );
  doc.context.lookup(trRef).set(PDFName.of('P'), tableRef);
  doc.context.lookup(tdRef).set(PDFName.of('P'), trRef);
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: tableRef }));
  doc.context.lookup(tableRef).set(PDFName.of('P'), documentRef);
  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

  return { doc, tableRef };
}

// fullWidthRuleInBbox: false -- these fixtures never draw a page rule, so
// this is the realistic value a validator would have computed; detection
// declines on true/undefined (tri-state), so the routing tests below need
// an explicit false to actually reach table-prose-list-retag's own logic.
const noHeadersIssue = (objectNumber: number): AuditIssue => ({
  id: 'issue-1', source: 'pdf-table-struct', severity: 'serious', code: 'TABLE-STRUCT-NO-HEADERS',
  message: 'm', pageNumber: 1, element: `table-struct_r${objectNumber}`, fullWidthRuleInBbox: false,
} as AuditIssue);

const layoutIssue = (objectNumber: number): AuditIssue => ({
  id: 'issue-2', source: 'pdf-table-layout', severity: 'serious', code: 'MATTERHORN-15-005',
  message: 'm', pageNumber: 1, element: `table-struct_r${objectNumber}`, fullWidthRuleInBbox: false,
} as AuditIssue);

describe('dispatchIssue: table-prose-list-retag routing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('TABLE-STRUCT-NO-HEADERS on a misdetected prose callout routes to table-struct-prose-retag, not the header fixer', async () => {
    const { doc, tableRef } = await buildOneCellTableDoc(PROSE_CONTENT);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(noHeadersIssue(tableRef.objectNumber), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).toMatchObject({ suggestionType: 'table-struct-prose-retag', model: 'rule-based' });
  });

  it('TABLE-STRUCT-NO-HEADERS on a misdetected numbered list routes to table-struct-list-retag', async () => {
    const { doc, tableRef } = await buildOneCellTableDoc(LIST_CONTENT);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(noHeadersIssue(tableRef.objectNumber), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).toMatchObject({ suggestionType: 'table-struct-list-retag', model: 'rule-based' });
  });

  it('falls through to the existing TABLE-STRUCT-NO-HEADERS branch unchanged when the element id does not resolve to any object in the doc', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;
    const analyzeSpy = vi.spyOn(svc, 'analyzeTableStructIssue').mockResolvedValue(null);

    await svc.dispatchIssue(noHeadersIssue(999), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(analyzeSpy).toHaveBeenCalled();
  });

  it('MATTERHORN-15-005 on a misdetected prose callout routes to table-struct-prose-retag ahead of the existing TABLE_LAYOUT_CODES branch', async () => {
    const { doc, tableRef } = await buildOneCellTableDoc(PROSE_CONTENT);
    const parsed = { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } as ParsedPDF } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(layoutIssue(tableRef.objectNumber), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).toMatchObject({ suggestionType: 'table-struct-prose-retag', model: 'rule-based' });
  });

  it('falls through to the existing TABLE_LAYOUT_CODES branch unchanged when the element has no matching table at all', async () => {
    const parsed = { isTagged: true, pages: [] } as unknown as PdfParseResult;

    const res = await svc.dispatchIssue(layoutIssue(999), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).toBeNull();
  });
});
