/**
 * Every float reported for manual review carries a review reason, so the
 * reviewer knows what to check. Synthetic fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { findFloatInterruptions } from '../../../../src/services/pdf/reading-order-float';
import { pdfReadingOrderFloatValidator } from '../../../../src/services/pdf/validators/pdf-reading-order-float.validator';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

type Item = { mcid: number; y: number; text: string };

async function pages(...content: Item[][]): Promise<{ doc: PDFDocument; refs: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const refs = content.map(() => doc.addPage([400, 800]).ref);
  const stream = (items: Item[]) =>
    items.map((i) => `/P <</MCID ${i.mcid}>> BDC\nBT\n1 0 0 1 60 ${i.y} Tm\n(${i.text})Tj\nET\nEMC\n`).join('');
  content.forEach((items, i) => writePageContent(doc, i + 1, stream(items)));
  return { doc, refs };
}

function el(doc: PDFDocument, tag: string, mcrs: Array<[PDFRef, number]>): PDFRef {
  const k = mcrs.map(([pg, mcid]) => doc.context.obj({ Type: PDFName.of('MCR'), Pg: pg, MCID: PDFNumber.of(mcid) }));
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(k) }));
}

function wrap(doc: PDFDocument, tag: string, kids: PDFRef[]): PDFRef {
  const ref = doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(kids) }));
  for (const c of kids) (doc.context.lookup(c) as PDFDict).set(PDFName.of('P'), ref);
  return ref;
}

function finish(doc: PDFDocument, top: PDFRef[]): void {
  const docRef = wrap(doc, 'Document', top);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef })));
}

/** A list item holding one MCID. */
function li(doc: PDFDocument, pg: PDFRef, mcid: number): PDFRef {
  return wrap(doc, 'LI', [el(doc, 'LBody', [[pg, mcid]])]);
}

async function manualIssues(doc: PDFDocument): Promise<AuditIssue[]> {
  const { issues } = await pdfReadingOrderFloatValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
  return issues.filter((i) => i.code === 'READING-ORDER-FLOAT-INTERRUPTION-MANUAL');
}

describe('every manual float carries a review reason', () => {
  /** A heading at page 1 MCID 2, after a two-page list in the tree but inside its content. */
  async function headingInsideList(itemMcids: number[]) {
    const { doc, refs: [p1, p2] } = await pages(
      [
        { mcid: 0, y: 700, text: 'Item.' },
        { mcid: 1, y: 650, text: 'Item.' },
        { mcid: 2, y: 600, text: 'A heading' },
        { mcid: 3, y: 550, text: 'Item.' },
      ],
      [{ mcid: 0, y: 700, text: 'Last item.' }],
    );
    const list = wrap(doc, 'L', [...itemMcids.map((m) => li(doc, p1, m)), li(doc, p2, 0)]);
    const heading = el(doc, 'H3', [[p1, 2]]);
    finish(doc, [list, heading]);
    return { doc, heading };
  }

  it('reports a list whose items are out of content order', async () => {
    const { doc, heading } = await headingInsideList([0, 3, 1]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(heading.objectNumber);
    expect(r.anchor).toBeNull();
    expect(r.reviewReason).toBe('list-items-out-of-order');

    const [issue] = await manualIssues(doc);
    expect(issue.suggestion).toContain('list whose content is out of order');
  });

  it('reports no safe position when nothing else explains a manual item', async () => {
    const { doc } = await headingInsideList([0, 1, 3]);
    const [r] = findFloatInterruptions(doc);
    expect(r.anchor).toBeNull();
    expect(r.reviewReason).toBe('no-safe-position');

    const [issue] = await manualIssues(doc);
    expect(issue.suggestion).toContain('no position was found');
  });
});
