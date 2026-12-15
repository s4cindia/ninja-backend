/**
 * Tests for PdfStructureWriterService.retagMisdetectedTableAsProse -- a
 * Seam-C one-row one-cell Table > TR > TD that is actually a misdetected
 * prose callout or numbered/bulleted list. See table-prose-list-retag.ts's
 * own doc comment for the conservative detection philosophy (every check
 * defaults to "decline" the moment a signal is unclear).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFRef } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function retagIssue(objectNumber: number): AuditIssue {
  return {
    id: 'issue-1',
    source: 'pdf-table-struct',
    severity: 'serious',
    code: 'TABLE-STRUCT-NO-HEADERS',
    message: 'test',
    element: `table-struct_r${objectNumber}`,
    pageNumber: 1,
  } as AuditIssue;
}

const PROSE_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n' +
  '(This callout explains why the sample size was limited to fifty) Tj\n' +
  '0 -14 Td\n(participants across the three pilot sites during the trial.) Tj\nEMC\n';

const LIST_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n' +
  '(1. First step of the procedure) Tj\n0 -14 Td\n(2. Second step of the procedure) Tj\n' +
  '0 -14 Td\n(3. Third step of the procedure) Tj\nEMC\n';

// Hard-acceptance case: a two-column glossary must decline, not retag as P.
const GLOSSARY_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n(Alpha) Tj\n' +
  '200 0 Td\n(The first letter of the Greek alphabet.) Tj\n' +
  '-200 -14 Td\n(Beta) Tj\n200 0 Td\n(The second letter of the Greek alphabet.) Tj\nEMC\n';

const RULE_CONTENT = `q\n0 0 0 rg\n45 715 510 2 re f\nQ\n${PROSE_CONTENT}`;

const SHORT_CONTENT = '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n(Figure 3.) Tj\nEMC\n';

// Each marker sits in its own MCID with nothing else in it -- no space
// after the marker anywhere, since marker and body never share a BDC/EMC.
const LIST_MCID_ISOLATED_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n(1.) Tj\nEMC\n' +
  '/P <</MCID 1 >>BDC\n1 0 0 1 65 700 Tm\n(People often underestimate how long the procedure takes.) Tj\nEMC\n' +
  '/P <</MCID 2 >>BDC\n1 0 0 1 50 686 Tm\n(2.) Tj\nEMC\n' +
  '/P <</MCID 3 >>BDC\n1 0 0 1 65 686 Tm\n(Review the checklist before beginning the next step.) Tj\nEMC\n';

// A marker MCID immediately followed by another marker MCID -- the first
// item has no body at all, so the structure must decline, not guess.
const LIST_MCID_AMBIGUOUS_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n(1.) Tj\nEMC\n' +
  '/P <</MCID 1 >>BDC\n1 0 0 1 50 686 Tm\n(2.) Tj\nEMC\n' +
  '/P <</MCID 2 >>BDC\n1 0 0 1 65 686 Tm\n(Only the second item has any body text at all.) Tj\nEMC\n';

interface BuildOpts {
  content: string;
  bbox?: [number, number, number, number];
  twoCellRow?: boolean;
  twoRowTable?: boolean;
  tableTag?: string;
  mcids?: number[];
}

async function buildDoc(opts: BuildOpts) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, opts.content);

  const tdK = opts.mcids ? doc.context.obj(opts.mcids.map((m) => PDFNumber.of(m))) : PDFNumber.of(0);
  const tdRef = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: page.ref, K: tdK }));

  let trK: unknown = tdRef;
  if (opts.twoCellRow) {
    const td2Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TD'), Pg: page.ref, K: PDFNumber.of(99) }));
    trK = doc.context.obj([tdRef, td2Ref]);
  }
  const trRef = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: trK }));

  let tableK: unknown = trRef;
  if (opts.twoRowTable) {
    const tr2Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: PDFNumber.of(98) }));
    tableK = doc.context.obj([trRef, tr2Ref]);
  }

  const bbox = opts.bbox ?? [40, 650, 560, 720];
  const tableRef = doc.context.register(
    doc.context.obj({ S: PDFName.of(opts.tableTag ?? 'Table'), K: tableK, A: doc.context.obj({ O: PDFName.of('Layout'), BBox: bbox }) }),
  );
  doc.context.lookup(trRef, PDFDict).set(PDFName.of('P'), tableRef);
  doc.context.lookup(tdRef, PDFDict).set(PDFName.of('P'), trRef);

  const siblingRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: PDFNumber.of(50) }));
  const documentRef = doc.context.register(
    doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([siblingRef, tableRef]) }),
  );
  doc.context.lookup(siblingRef, PDFDict).set(PDFName.of('P'), documentRef);
  doc.context.lookup(tableRef, PDFDict).set(PDFName.of('P'), documentRef);

  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

  return { doc, tableRef, trRef, tdRef, documentRef, siblingRef };
}

describe('PdfStructureWriterService.retagMisdetectedTableAsProse', () => {
  it('retags a one-cell table wrapping a prose callout as /P, reparenting it in the grandparent\'s /K', async () => {
    const { doc, tableRef, tdRef, documentRef, siblingRef } = await buildDoc({ content: PROSE_CONTENT });

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(true);
    expect(result.after).toContain('/P');

    const tdDict = doc.context.lookup(tdRef, PDFDict);
    expect(tdDict.get(PDFName.of('S'))?.toString()).toBe('/P');
    expect(tdDict.get(PDFName.of('A'))).toBeUndefined();
    expect((tdDict.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(documentRef.objectNumber);

    const docK = doc.context.lookup(documentRef, PDFDict).get(PDFName.of('K')) as PDFArray;
    const ids = docK.asArray().map((r) => (r as PDFRef).objectNumber);
    expect(ids).toEqual([siblingRef.objectNumber, tdRef.objectNumber]);
  });

  it('retags a one-cell table wrapping a numbered list as /L > /LI > /LBody, repurposing the existing TD as the LBody', async () => {
    const { doc, tableRef, tdRef, documentRef, siblingRef } = await buildDoc({ content: LIST_CONTENT });

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(true);
    expect(result.after).toContain('/L');

    const tdDict = doc.context.lookup(tdRef, PDFDict);
    expect(tdDict.get(PDFName.of('S'))?.toString()).toBe('/LBody');
    expect(tdDict.get(PDFName.of('A'))).toBeUndefined();

    const liRef = tdDict.get(PDFName.of('P')) as PDFRef;
    const liDict = doc.context.lookup(liRef, PDFDict);
    expect(liDict.get(PDFName.of('S'))?.toString()).toBe('/LI');
    expect((liDict.get(PDFName.of('K')) as PDFRef).objectNumber).toBe(tdRef.objectNumber);

    const lRef = liDict.get(PDFName.of('P')) as PDFRef;
    const lDict = doc.context.lookup(lRef, PDFDict);
    expect(lDict.get(PDFName.of('S'))?.toString()).toBe('/L');
    expect((lDict.get(PDFName.of('K')) as PDFRef).objectNumber).toBe(liRef.objectNumber);

    const docK = doc.context.lookup(documentRef, PDFDict).get(PDFName.of('K')) as PDFArray;
    const ids = docK.asArray().map((r) => (r as PDFRef).objectNumber);
    expect(ids).toEqual([siblingRef.objectNumber, lRef.objectNumber]);
  });

  it('retags a one-cell table whose list markers are isolated in their own MCID (no space needed after the marker) as /L with a full /LI > (/Lbl, /LBody) per item', async () => {
    const { doc, tableRef, tdRef, documentRef, siblingRef } = await buildDoc({ content: LIST_MCID_ISOLATED_CONTENT, mcids: [0, 1, 2, 3] });

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(true);
    expect(result.after).toContain('/L');

    const docK = doc.context.lookup(documentRef, PDFDict).get(PDFName.of('K')) as PDFArray;
    const ids = docK.asArray();
    expect(ids).toHaveLength(2);
    expect((ids[0] as PDFRef).objectNumber).toBe(siblingRef.objectNumber);
    const lRef = ids[1] as PDFRef;

    const lDict = doc.context.lookup(lRef, PDFDict);
    expect(lDict.get(PDFName.of('S'))?.toString()).toBe('/L');
    const liRefs = (lDict.get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
    expect(liRefs).toHaveLength(2);

    const firstLi = doc.context.lookup(liRefs[0], PDFDict);
    expect(firstLi.get(PDFName.of('S'))?.toString()).toBe('/LI');
    const firstLiKids = (firstLi.get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
    expect(firstLiKids).toHaveLength(2);

    const lblDict = doc.context.lookup(firstLiKids[0], PDFDict);
    expect(lblDict.get(PDFName.of('S'))?.toString()).toBe('/Lbl');
    expect((lblDict.get(PDFName.of('K')) as PDFNumber).asNumber()).toBe(0);

    const lBodyDict = doc.context.lookup(firstLiKids[1], PDFDict);
    expect(lBodyDict.get(PDFName.of('S'))?.toString()).toBe('/LBody');
    expect((lBodyDict.get(PDFName.of('K')) as PDFNumber).asNumber()).toBe(1);

    const secondLi = doc.context.lookup(liRefs[1], PDFDict);
    const secondLiKids = (secondLi.get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
    expect((doc.context.lookup(secondLiKids[0], PDFDict).get(PDFName.of('K')) as PDFNumber).asNumber()).toBe(2);
    expect((doc.context.lookup(secondLiKids[1], PDFDict).get(PDFName.of('K')) as PDFNumber).asNumber()).toBe(3);

    // The original TD is left behind untouched, unreferenced -- same convention as Table/TR.
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  it('declines when a marker MCID is immediately followed by another marker MCID with no body in between -- structure unclear, must never become /P', async () => {
    const { doc, tableRef, tdRef } = await buildDoc({ content: LIST_MCID_AMBIGUOUS_CONTENT, mcids: [0, 1, 2] });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  it('declines the two-column glossary shape -- a second repeating x-cluster means this is not single-column prose', async () => {
    const { doc, tableRef, tdRef } = await buildDoc({ content: GLOSSARY_CONTENT });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  it('declines when a full-width rule is drawn across the table\'s layout bbox', async () => {
    const { doc, tableRef, tdRef } = await buildDoc({ content: RULE_CONTENT });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  it('declines a real multi-cell row -- not the simple one-row one-cell shape this fix handles', async () => {
    const { doc, tableRef } = await buildDoc({ content: PROSE_CONTENT, twoCellRow: true });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
  });

  it('declines a real multi-row table -- not the simple one-row one-cell shape this fix handles', async () => {
    const { doc, tableRef } = await buildDoc({ content: PROSE_CONTENT, twoRowTable: true });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
  });

  it('declines short, ambiguous text with no clear prose or list signal', async () => {
    const { doc, tableRef } = await buildDoc({ content: SHORT_CONTENT });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
  });

  it('declines an element that is not a /Table', async () => {
    const { doc, tableRef } = await buildDoc({ content: PROSE_CONTENT, tableTag: 'Sect' });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
    expect(result.error).toContain('not a /Table');
  });

  it('fails cleanly with no mutation when the issue element id is unrecognized', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const badIssue: AuditIssue = { ...retagIssue(1), element: 'not-a-valid-id' };
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, badIssue);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unrecognized element id');
  });

  it('is idempotent -- re-running after a successful /P retag finds nothing left to fix', async () => {
    const { doc, tableRef } = await buildDoc({ content: PROSE_CONTENT });
    const first = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(first.success).toBe(true);
    const second = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(second.success).toBe(false);
  });

  it('is idempotent -- re-running after a successful /L retag finds nothing left to fix', async () => {
    const { doc, tableRef } = await buildDoc({ content: LIST_CONTENT });
    const first = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(first.success).toBe(true);
    const second = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(second.success).toBe(false);
  });
});
