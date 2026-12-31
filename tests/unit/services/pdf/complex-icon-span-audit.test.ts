/**
 * ARTIFACT-SWALLOWS-CONTENT-COMPLEX is not raised for a span the path-only rule reads as icons only: Tier 2 would
 * decline it with no vision call, so reporting it only re-raised it every round. A curved drawing that is not an
 * icon is still reported. Synthetic one-page documents.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFNumber } from 'pdf-lib';
import { pdfStructureValidator } from '../../../../src/services/pdf/validators/pdf-structure.validator';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

const BODY_LINES = [0, 1, 2, 3, 4, 5]
  .map((i) => `BT /F1 10 Tf 50 ${400 - i * 14} Td (${'A'.repeat(40)}) Tj ET`)
  .join('\n');

/** One page; each element owns one MCID, under a Document, with a ParentTree for the page. */
async function buildDoc(content: string, els: Array<{ role: string; mcid: number }>): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  writePageContent(doc, 1, content);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  const refs = els.map((e) => doc.context.register(doc.context.obj({ S: PDFName.of(e.role), K: e.mcid, Pg: page.ref }) as PDFDict));
  const docRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(refs) }));
  for (const r of refs) (doc.context.lookup(r) as PDFDict).set(PDFName.of('P'), docRef);
  const byMcid: PDFRef[] = [];
  els.forEach((e, i) => { byMcid[e.mcid] = refs[i]; });
  const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef, ParentTree: doc.context.obj({ Nums: [0, doc.context.obj(byMcid)] }) }));
  (doc.context.lookup(docRef) as PDFDict).set(PDFName.of('P'), root);
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  return doc;
}

/** 18 small curved shapes, in three overlapping rows, filling a 19 x 13 box at (x, y): one icon-sized cluster. */
const curvedIcon = (x: number, y: number): string =>
  Array.from({ length: 18 }, (_, i) => {
    const cx = x + (i % 6) * 3;
    const cy = y + Math.floor(i / 6) * 2;
    return `${cx} ${cy} m ${cx + 1} ${cy + 3} ${cx + 3} ${cy + 3} ${cx + 4} ${cy} c f`;
  }).join('\n');

const page = (artAt: [number, number]) => [
  '/H1 <</MCID 0>> BDC BT /F1 16 Tf 80 704 Td (BBBBBBBB) Tj ET EMC',
  `/Artifact BMC\n${curvedIcon(...artAt)}\nEMC`,
  `/P <</MCID 2>> BDC\n${BODY_LINES}\nEMC`,
].join('\n');
const ELS = [{ role: 'H1', mcid: 0 }, { role: 'P', mcid: 2 }];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const complexIssues = (doc: PDFDocument) => (pdfStructureValidator as any).validateArtifactSwallowsContent({ pdfLibDoc: doc })
  .filter((i: { code: string }) => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX');

describe('the audit and path-only icons in oversized Artifact spans', () => {
  it('an icon beside a heading is not reported', async () => {
    expect(complexIssues(await buildDoc(page([50, 700]), ELS))).toHaveLength(0);
  });

  it('the same drawing with no heading beside it (not an icon) is still reported', async () => {
    const issues = complexIssues(await buildDoc(page([300, 150]), ELS));
    expect(issues).toHaveLength(1);
    expect(JSON.parse(issues[0].element)).toHaveLength(1);
  });
});
