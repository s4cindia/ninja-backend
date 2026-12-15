/**
 * Regression coverage for removeEmptyTableShell / isEmptyTableShell.
 *
 * Seam-C's struct-tree-builder.ts `case 'table':` branch builds a
 * placeholder Table > TR > TD unconditionally, even for a zone that turned
 * out to hold no real marked content on the page (unlike its `case
 * 'block':` sibling, which already drops such zones). A genuinely empty
 * shell like this raises TABLE-STRUCT-NO-HEADERS (and often
 * TABLE-STRUCT-SUMMARY-MISSING, since it has no /Pg to find a page number
 * from) and must be removed, not given headers. This fix is the
 * existing-document half only -- source-time prevention in
 * struct-tree-builder.ts is a separate follow-up.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { tableStructElementId, TABLE_STRUCT_NO_HEADERS_CODE } from '../../../../src/services/pdf/table-struct-check';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function kidsOf(doc: PDFDocument, ref: PDFRef): unknown[] {
  const dict = doc.context.lookup(ref, PDFDict);
  const k = dict.get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray() : [];
}

function issueFor(ref: PDFRef): AuditIssue {
  return {
    id: `issue-table-${ref.objectNumber}`,
    source: 'pdf-structure',
    severity: 'serious',
    code: TABLE_STRUCT_NO_HEADERS_CODE,
    message: 'Table has no header row or column',
    wcagCriteria: ['1.3.1'],
    location: 'Document',
    category: 'structure',
    pageNumber: null,
    element: tableStructElementId(ref),
  } as unknown as AuditIssue;
}

/**
 * Builds a minimal StructTreeRoot -> Document -> Table > TR > TD tree.
 * `tdK` controls the TD's own /K (undefined = genuinely empty shell).
 * `documentKAsArray` picks whether /Document's /K is a single ref (the
 * common single-table-shell shape) or an array (several siblings).
 */
async function buildDoc(opts: {
  tdK?: unknown;
  documentKAsArray?: boolean;
  siblingBeforeAndAfter?: boolean;
}): Promise<{ doc: PDFDocument; tableRef: PDFRef; trRef: PDFRef; tdRef: PDFRef; documentRef: PDFRef; structTreeRootRef: PDFRef }> {
  const doc = await PDFDocument.create();

  const tdDict: Record<string, unknown> = { Type: PDFName.of('StructElem'), S: PDFName.of('TD') };
  if (opts.tdK !== undefined) tdDict.K = opts.tdK;
  const tdRef = doc.context.register(doc.context.obj(tdDict));

  const trRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: [tdRef] }));
  const tableRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), K: [trRef] }));
  doc.context.lookup(trRef, PDFDict).set(PDFName.of('P'), tableRef);
  doc.context.lookup(tdRef, PDFDict).set(PDFName.of('P'), trRef);

  let documentK: unknown;
  if (opts.siblingBeforeAndAfter) {
    const beforeRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), K: 0 }));
    const afterRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), K: 1 }));
    documentK = [beforeRef, tableRef, afterRef];
  } else if (opts.documentKAsArray) {
    documentK = [tableRef];
  } else {
    documentK = tableRef;
  }
  const documentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: documentK as never }));
  doc.context.lookup(tableRef, PDFDict).set(PDFName.of('P'), documentRef);

  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] }));
  doc.context.lookup(documentRef, PDFDict).set(PDFName.of('P'), structTreeRootRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

  return { doc, tableRef, trRef, tdRef, documentRef, structTreeRootRef };
}

describe('isEmptyTableShell / removeEmptyTableShell', () => {
  it('removes a genuinely empty Table > TR > TD shell, updating the parent array /K', async () => {
    const { doc, tableRef, documentRef } = await buildDoc({ documentKAsArray: true, siblingBeforeAndAfter: true });

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(true);

    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));

    expect(result.success).toBe(true);
    expect(result.after).toContain('removed');
    const kids = kidsOf(doc, documentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids.some((k) => k.objectNumber === tableRef.objectNumber)).toBe(false);
    expect(kids).toHaveLength(2);
  });

  it('declines when the parent /K is a single (non-array) reference to it -- removing it would orphan the parent', async () => {
    const { doc, tableRef, documentRef } = await buildDoc({ documentKAsArray: false });

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(true);

    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no \/K at all/);
    const parentDict = doc.context.lookup(documentRef, PDFDict);
    expect(parentDict.get(PDFName.of('K'))).toBeDefined();
  });

  it('declines when the parent /K is an array whose only entry is the table -- removing it would leave an empty /K', async () => {
    const { doc, tableRef, documentRef } = await buildDoc({ documentKAsArray: true });

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(true);

    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no children/);
    const kids = kidsOf(doc, documentRef);
    expect(kids).toHaveLength(1);
  });

  it('declines when the TD holds one real MCID', async () => {
    const { doc, tableRef } = await buildDoc({ tdK: PDFNumber.of(0), documentKAsArray: true });

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(false);

    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/real content|referenced/);
  });

  it('declines when the TD holds an OBJR (an embedded annotation)', async () => {
    const doc0 = await PDFDocument.create();
    const annotRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link') }));
    const objrRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef }));
    const { doc, tableRef } = await (async () => {
      // Rebuild on doc0 so annotRef/objrRef live in the same context.
      const tdDict = doc0.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TD'), K: objrRef });
      const tdRef = doc0.context.register(tdDict);
      const trRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: [tdRef] }));
      const tableRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Table'), K: [trRef] }));
      const documentRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [tableRef] }));
      const structTreeRootRef = doc0.context.register(doc0.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] }));
      doc0.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      return { doc: doc0, tableRef };
    })();

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(false);
    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));
    expect(result.success).toBe(false);
  });

  it('declines when an /IDTree entry points at the table itself', async () => {
    const { doc, tableRef, structTreeRootRef } = await buildDoc({ documentKAsArray: true });

    const idTree = doc.context.obj({ Names: [doc.context.obj('some-id'), tableRef] });
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('IDTree'), idTree);

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(false);
    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));
    expect(result.success).toBe(false);
  });

  it('declines when an /IDTree entry points at a descendant (the TR, not the Table itself)', async () => {
    const { doc, tableRef, trRef, structTreeRootRef } = await buildDoc({ documentKAsArray: true });

    const idTree = doc.context.obj({ Names: [doc.context.obj('some-id'), trRef] });
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('IDTree'), idTree);

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(false);
  });

  it('declines when a /ParentTree value (an annotation /StructParent entry) points at the table', async () => {
    const { doc, tableRef, structTreeRootRef } = await buildDoc({ documentKAsArray: true });

    const parentTree = doc.context.obj({ Nums: [0, tableRef] });
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), parentTree);

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(false);
    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));
    expect(result.success).toBe(false);
  });

  it('allows removal when /ParentTree exists but references something else entirely', async () => {
    const { doc, tableRef, structTreeRootRef, documentRef } = await buildDoc({ siblingBeforeAndAfter: true });

    const unrelatedRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P') }));
    const parentTree = doc.context.obj({ Nums: [0, unrelatedRef] });
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), parentTree);

    expect(pdfStructureWriterService.isEmptyTableShell(doc, tableRef)).toBe(true);
    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(tableRef));
    expect(result.success).toBe(true);
    const kids = kidsOf(doc, documentRef);
    expect(kids).toHaveLength(2);
  });

  it('declines a /Table that is not actually empty-shell-shaped to begin with (sanity: non-/Table element id)', async () => {
    const { doc, trRef } = await buildDoc({ documentKAsArray: true });

    const result = pdfStructureWriterService.removeEmptyTableShell(doc, issueFor(trRef));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a \/Table/);
  });
});
