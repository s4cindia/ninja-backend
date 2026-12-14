/**
 * Regression coverage for fixSimpleTableHeaders targeting the specific table
 * an issue is about.
 *
 * Previously, fixSimpleTableHeaders(doc, [issue]) never read issue.element --
 * it walked the whole structure tree from the root and fixed (or idempotently
 * no-op'd on) the first /Table it reached, then stopped. Called once per
 * issue against the same mutating doc (as applyApprovedSuggestions does),
 * this meant only the very first table in document order across an entire
 * batch ever received a real fix; every other issue re-found that same
 * already-fixed table and reported a false "success" without ever touching
 * the table it was actually about.
 */

import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFArray } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

/**
 * Builds a /Table -> /TR(x2) -> /TD(x2) structure element, registered as
 * real indirect objects (fixSimpleTableHeaders' helpers only follow PDFRef
 * children, not inline dicts). /Pg lives only on the first /TD, matching
 * Seam C's real tagging convention (no /Pg on /Table or /TR). The second
 * (data) row matters: on a single-row table the header-row fix declines,
 * since promoting its only row would leave no data cells.
 */
function buildTableWithTdRow(doc: PDFDocument, pageRef: PDFRef): PDFRef {
  const td1Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: pageRef }));
  const td2Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: pageRef }));
  const trRef = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: [td1Ref, td2Ref] }));
  const td3Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TD') }));
  const td4Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TD') }));
  const dataTrRef = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: [td3Ref, td4Ref] }));
  return doc.context.register(doc.context.obj({ S: PDFName.of('Table'), K: [trRef, dataTrRef] }));
}

function issueFor(elementId: string): AuditIssue {
  return {
    id: `issue-${elementId}`,
    source: 'pdf-table',
    severity: 'serious',
    code: 'MATTERHORN-15-002',
    message: 'Data table has no headers',
    wcagCriteria: ['1.3.1'],
    location: elementId,
    suggestion: 'Add header row using TH tags',
    category: 'table-headers',
    element: elementId,
  } as AuditIssue;
}

describe('PdfStructureWriterService.fixSimpleTableHeaders targeting', () => {
  it('fixes only the table the issue is about, leaving other tables untouched', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]); // page 1
    doc.addPage([400, 600]); // page 2
    const [page1Ref, page2Ref] = doc.getPages().map(p => p.ref);

    const tableOnPage1Ref = buildTableWithTdRow(doc, page1Ref);
    const tableOnPage2Ref = buildTableWithTdRow(doc, page2Ref);

    const documentRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Document'), K: [tableOnPage1Ref, tableOnPage2Ref] })
    );
    const structTreeRootRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] })
    );
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    // Target ONLY the table on page 2 -- the table detector's per-page index
    // for a single table on a page is always 0, matching structureElementIndex.
    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p2_0')]);

    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('Promoted');

    const tableOnPage1 = doc.context.lookup(tableOnPage1Ref);
    const tableOnPage2 = doc.context.lookup(tableOnPage2Ref);
    expect(tableOnPage1).toBeDefined();
    expect(tableOnPage2).toBeDefined();

    const firstTagOf = (tableDict: unknown): string[] => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trRefArr = (tableDict as any).get(PDFName.of('K')) as PDFArray;
      const tr = doc.context.lookup(trRefArr.get(0) as PDFRef);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cellRefs = (tr as any).get(PDFName.of('K')) as PDFArray;
      return cellRefs.asArray().map(ref => {
        const cell = doc.context.lookup(ref as PDFRef);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (cell as any).get(PDFName.of('S')).toString();
      });
    };

    // The table the issue named was fixed...
    expect(firstTagOf(tableOnPage2)).toEqual(['/TH', '/TH']);
    // ...and the OTHER table (not named by any issue in this call) was not.
    expect(firstTagOf(tableOnPage1)).toEqual(['/TD', '/TD']);
  });

  it('picks the right table by index among multiple tables on the same page', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const [pageRef] = doc.getPages().map(p => p.ref);

    // Two tables, same page, both needing a header fix -- document order on
    // this page is table_p1_0 then table_p1_1.
    const firstTableRef = buildTableWithTdRow(doc, pageRef);
    const secondTableRef = buildTableWithTdRow(doc, pageRef);

    const documentRef = doc.context.register(
      doc.context.obj({ S: PDFName.of('Document'), K: [firstTableRef, secondTableRef] })
    );
    const structTreeRootRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] })
    );
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    // Target only the SECOND table on this shared page.
    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_1')]);
    expect(results[0].success).toBe(true);

    const firstTagOf = (tableDict: unknown): string[] => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trRefArr = (tableDict as any).get(PDFName.of('K')) as PDFArray;
      const tr = doc.context.lookup(trRefArr.get(0) as PDFRef);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cellRefs = (tr as any).get(PDFName.of('K')) as PDFArray;
      return cellRefs.asArray().map(ref => {
        const cell = doc.context.lookup(ref as PDFRef);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (cell as any).get(PDFName.of('S')).toString();
      });
    };

    const firstTable = doc.context.lookup(firstTableRef);
    const secondTable = doc.context.lookup(secondTableRef);
    // Index 1 (the second table in document order) was fixed...
    expect(firstTagOf(secondTable)).toEqual(['/TH', '/TH']);
    // ...and index 0 (the first table, not named by this issue) was not.
    expect(firstTagOf(firstTable)).toEqual(['/TD', '/TD']);
  });

  it('fails rather than guessing when the issue has no resolvable element id', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const [pageRef] = doc.getPages().map(p => p.ref);
    const tableRef = buildTableWithTdRow(doc, pageRef);

    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [tableRef] }));
    const structTreeRootRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] })
    );
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    // A malformed id must fail cleanly rather than guess at some table --
    // even though a real, fixable table exists in the tree.
    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('not-a-table-id')]);
    expect(results[0].success).toBe(false);
    expect(results[0].error).toMatch(/No Table element found/);
  });
});

/**
 * Coverage for fixSimpleTableHeaders' mode-based row-skip logic -- the real
 * X2 regression this was built for: row 0 is often a running page
 * header or a table caption merged into a single cell, not the real header.
 * The writer must find the real header row on its own from the struct tree
 * (no columnCount available at apply time), using the MODE cell count
 * across all real rows as a self-contained proxy for "how many columns does
 * this table actually have".
 */
describe('PdfStructureWriterService.fixSimpleTableHeaders mode-based row skip', () => {
  function buildCell(doc: PDFDocument, tag: 'TD' | 'TH', pageRef: PDFRef): PDFRef {
    return doc.context.register(doc.context.obj({ S: PDFName.of(tag), Pg: pageRef }));
  }
  function buildRow(doc: PDFDocument, cellRefs: PDFRef[]): PDFRef {
    return doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: cellRefs }));
  }
  async function buildDocWithRows(rowCellCounts: number[]): Promise<{ doc: PDFDocument; tableRef: PDFRef }> {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const [pageRef] = doc.getPages().map(p => p.ref);
    const rowRefs = rowCellCounts.map(count =>
      buildRow(doc, Array.from({ length: count }, () => buildCell(doc, 'TD', pageRef)))
    );
    const tableRef = doc.context.register(doc.context.obj({ S: PDFName.of('Table'), K: rowRefs }));
    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [tableRef] }));
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    return { doc, tableRef };
  }
  function tagsOfRow(doc: PDFDocument, tableRef: PDFRef, rowIndex: number): string[] {
    const table = doc.context.lookup(tableRef);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rowRefs = (table as any).get(PDFName.of('K')) as PDFArray;
    const row = doc.context.lookup(rowRefs.get(rowIndex) as PDFRef);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cellRefs = (row as any).get(PDFName.of('K')) as PDFArray;
    return cellRefs.asArray().map(ref => {
      const cell = doc.context.lookup(ref as PDFRef);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (cell as any).get(PDFName.of('S')).toString();
    });
  }

  it('skips a single-cell leading caption row and promotes the real 2-cell header row (real X2 shape)', async () => {
    // Real shape confirmed live: row 0 = caption merged into one cell, row 1
    // = the genuine header, rows 2+ = real 2-cell data rows -- mode is 2.
    const { doc, tableRef } = await buildDocWithRows([1, 2, 2, 2, 2]);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 1');
    expect(tagsOfRow(doc, tableRef, 0)).toEqual(['/TD']); // caption row untouched
    expect(tagsOfRow(doc, tableRef, 1)).toEqual(['/TH', '/TH']); // real header promoted
    expect(tagsOfRow(doc, tableRef, 2)).toEqual(['/TD', '/TD']); // data rows untouched
  });

  it('promotes row 0 directly when it already matches the mode (no leading caption row -- unchanged simple case)', async () => {
    const { doc, tableRef } = await buildDocWithRows([2, 2, 2]);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 0');
    expect(tagsOfRow(doc, tableRef, 0)).toEqual(['/TH', '/TH']);
  });

  it('skips up to two leading irregular rows (page header AND caption) to find the real header at row 2', async () => {
    const { doc, tableRef } = await buildDocWithRows([1, 1, 3, 3, 3]);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 2');
    expect(tagsOfRow(doc, tableRef, 0)).toEqual(['/TD']);
    expect(tagsOfRow(doc, tableRef, 1)).toEqual(['/TD']);
    expect(tagsOfRow(doc, tableRef, 2)).toEqual(['/TH', '/TH', '/TH']);
  });

  it('fails cleanly when the table\'s true (widest) column count only appears AFTER the leading-row-skip bound', async () => {
    // Rows 0-3 are each a distinct, strictly increasing width; the table's
    // true column count (5, its widest row) only starts repeating at row
    // 4, past MAX_LEADING_ROWS_TO_SKIP -- none of the first 4 rows reach
    // that width, so this correctly fails rather than guessing at one of
    // them.
    const { doc } = await buildDocWithRows([1, 2, 3, 4, 5, 5, 5]);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(false);
    expect(results[0].error).toMatch(/full \(span-adjusted\) column width/);
  });

  it('picks the row matching the table\'s true (widest) column count, not whichever width is most frequent', async () => {
    // [1,1,3,3]: under the OLD modal-cell-count picker (CodeRabbit finding
    // on PR #560), 1 and 3 are tied for most frequent, so it refused to
    // guess. The span-adjusted picker asks a different, unambiguous
    // question instead -- the table's true column count is its widest row
    // (3, with no colSpan anywhere here, same as raw cell count) -- so row
    // 2 (the first row within the leading window reaching that width) is
    // the correct, non-arbitrary pick, not a guess between two equally
    // likely shapes.
    const { doc, tableRef } = await buildDocWithRows([1, 1, 3, 3]);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 2');
    expect(tagsOfRow(doc, tableRef, 2)).toEqual(['/TH', '/TH', '/TH']);
  });

  it('preserves true document order for a Table -> [THead, TBody] shape, finding the header inside THead rather than a TBody row', async () => {
    // CodeRabbit finding on PR #560, confirmed real: the first version
    // concatenated [...direct TRs, ...ALL TBody rows, ...ALL THead rows,
    // ...ALL TFoot rows] -- for this exact shape (THead BEFORE TBody in the
    // real struct tree), that wrongly put every body row ahead of the real
    // header row in the search order.
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const [pageRef] = doc.getPages().map(p => p.ref);

    const headerRowRef = buildRow(doc, [buildCell(doc, 'TD', pageRef), buildCell(doc, 'TD', pageRef)]);
    const theadRef = doc.context.register(doc.context.obj({ S: PDFName.of('THead'), K: [headerRowRef] }));
    const bodyRow1Ref = buildRow(doc, [buildCell(doc, 'TD', pageRef), buildCell(doc, 'TD', pageRef)]);
    const bodyRow2Ref = buildRow(doc, [buildCell(doc, 'TD', pageRef), buildCell(doc, 'TD', pageRef)]);
    const tbodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('TBody'), K: [bodyRow1Ref, bodyRow2Ref] }));
    const tableRef = doc.context.register(doc.context.obj({ S: PDFName.of('Table'), K: [theadRef, tbodyRef] }));
    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [tableRef] }));
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [documentRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    const results = pdfStructureWriterService.fixSimpleTableHeaders(doc, [issueFor('table_p1_0')]);

    expect(results[0].success).toBe(true);
    expect(results[0].after).toContain('at row 0');
    const headerRow = doc.context.lookup(headerRowRef);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const headerCellRefs = (headerRow as any).get(PDFName.of('K')) as PDFArray;
    for (const ref of headerCellRefs.asArray()) {
      const cell = doc.context.lookup(ref as PDFRef);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((cell as any).get(PDFName.of('S')).toString()).toBe('/TH');
    }
    // The body rows must NOT have been touched.
    for (const bodyRowRef of [bodyRow1Ref, bodyRow2Ref]) {
      const bodyRow = doc.context.lookup(bodyRowRef);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cellRefs = (bodyRow as any).get(PDFName.of('K')) as PDFArray;
      for (const ref of cellRefs.asArray()) {
        const cell = doc.context.lookup(ref as PDFRef);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((cell as any).get(PDFName.of('S')).toString()).toBe('/TD');
      }
    }
  });
});
