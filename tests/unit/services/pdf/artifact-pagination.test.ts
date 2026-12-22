/**
 * Page numbers and running heads inside an Artifact are never freed by the
 * Artifact-unwrap fixes (artifact-pagination.ts). Synthetic content only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict } from 'pdf-lib';
import { paginationShowStarts } from '../../../../src/services/pdf/artifact-pagination';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// Pages 612 x 792: header band y >= 696.96, footer band y <= 79.2.
const at = (x: number, y: number, text: string): string => `BT 1 0 0 1 ${x} ${y} Tm (${text})Tj ET\n`;
const HEAD = 'Part Two Notes';
const GRID_LINE = '0 0 m\n100 0 l\nS\n';
const PATH_FILLER = Array.from({ length: 17 }, () => GRID_LINE).join('');

function issue(code: string): AuditIssue {
  return {
    id: 'issue-1', source: 'pdf-structure', severity: 'serious', code, message: 'm', wcagCriteria: ['1.3.1'],
    location: 'Page 1', category: 'structure', pageNumber: 1, matterhornCheckpoint: '01-005', matterhornHow: 'M',
  } as AuditIssue;
}

/** Page 1 holds `first` between two tagged paragraphs (MCIDs 0 and 1); every later page holds `others`. */
async function book(first: string, others: string[]): Promise<{ doc: PDFDocument; flowParentRef: PDFRef }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, `/P <</MCID 0 >>BDC\n${at(72, 650, 'Before')}EMC\n${first}/P <</MCID 1 >>BDC\n${at(72, 120, 'After')}EMC\n`);
  others.forEach((c, i) => { doc.addPage([612, 792]); writePageContent(doc, i + 2, c); });
  const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
  const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
  const flowParentRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef, rightRef] }));
  doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), flowParentRef);
  doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);
  const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  doc.context.lookup(root, PDFDict).set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, doc.context.obj([leftRef, rightRef])] }));
  return { doc, flowParentRef };
}

const headPages = (n: number, withHead = true): string[] =>
  Array.from({ length: n }, (_, i) => `/Artifact BMC\n${withHead ? at(72, 760, HEAD) : ''}${at(300, 30, String(12 + i))}EMC\n`);

describe('paginationShowStarts', () => {
  it('is a page number alone in a band, or band text on two other pages; never a body line or a symbol', async () => {
    const page1 = at(72, 760, HEAD) + at(72, 400, 'A body line') + at(72, 60, 'A last line low on the page') +
      at(500, 50, '*') + at(300, 30, '11');
    const others = [2, 3].map((p) => at(72, 760, HEAD) + at(500, 50, '*') + at(300, 30, String(10 + p)));
    const { doc } = await book(page1, others);
    const content = decodePageContent(doc, 1)!;
    const got = paginationShowStarts(doc, 1, content);
    const startOf = (t: string) => content.indexOf(`(${t})Tj`);
    expect(got.has(startOf(HEAD))).toBe(true);
    expect(got.has(startOf('11'))).toBe(true);
    expect(got.has(startOf('A body line'))).toBe(false);
    expect(got.has(startOf('A last line low on the page'))).toBe(false);
    expect(got.has(startOf('*'))).toBe(false);
  });

  it('band text on only one other page is not a running head', async () => {
    const { doc } = await book(at(72, 760, HEAD), [at(72, 760, HEAD)]);
    expect(paginationShowStarts(doc, 1, decodePageContent(doc, 1)!).size).toBe(0);
  });
});

describe('fixArtifactSwallowsContentComplex never frees pagination', () => {
  it('frees the body text and leaves the running head and page number in the Artifact', async () => {
    const span = `/Artifact BMC\n${at(72, 760, HEAD)}${PATH_FILLER}${at(72, 400, 'Freed body text')}${GRID_LINE}${at(300, 30, '11')}EMC\n`;
    const { doc } = await book(span, headPages(2));
    const result = pdfStructureWriterService.fixArtifactSwallowsContentComplex(doc, issue('ARTIFACT-SWALLOWS-CONTENT-COMPLEX'));
    expect(result.success).toBe(true);
    expect(result.after).toContain('1 real text segment(s)');
    const fixed = decodePageContent(doc, 1)!;
    expect(fixed.match(/\/Span <<\/MCID/g)).toHaveLength(1);
    expect(fixed).toMatch(/EMC \/Span <<\/MCID 2>> BDC \(Freed body text\)Tj EMC \/Artifact BMC /);
    // Running head and number: still in the Artifact, before and after the freed text.
    expect(fixed.indexOf(`(${HEAD})Tj`)).toBeLessThan(fixed.indexOf('/Span <<'));
    expect(fixed.indexOf('(11)Tj')).toBeGreaterThan(fixed.indexOf('EMC /Artifact BMC'));
  });

  it('declines a span whose only text is pagination', async () => {
    const span = `/Artifact BMC\n${at(72, 760, HEAD)}${PATH_FILLER}${at(300, 30, '11')}EMC\n`;
    const { doc } = await book(span, headPages(2));
    const result = pdfStructureWriterService.fixArtifactSwallowsContentComplex(doc, issue('ARTIFACT-SWALLOWS-CONTENT-COMPLEX'));
    expect(result.success).toBe(false);
  });
});

describe('fixArtifactSwallowsContent never frees pagination', () => {
  const bodyLines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => at(72, 500 - (from + i) * 12, `body ${from + i}`)).join('');

  it('reopens the Artifact before a trailing page number', async () => {
    const span = `/Artifact BMC\n${at(72, 760, HEAD)}${bodyLines(0, 16)}${at(300, 30, '11')}EMC\n`;
    const { doc } = await book(span, headPages(2));
    const result = pdfStructureWriterService.fixArtifactSwallowsContent(doc, issue('ARTIFACT-SWALLOWS-CONTENT'), JSON.stringify(['body 0']));
    expect(result.success).toBe(true);
    const fixed = decodePageContent(doc, 1)!;
    expect(fixed).toMatch(/EMC \/Span <<\/MCID 2>> BDC \(body 0\)Tj/);
    expect(fixed).toMatch(/\(body 15\)Tj EMC \/Artifact BMC  ET\nBT 1 0 0 1 300 30 Tm \(11\)Tj ET\nEMC\n/);
  });

  it('declines when a page number sits between the lines to free', async () => {
    const span = `/Artifact BMC\n${at(72, 760, HEAD)}${bodyLines(0, 8)}${at(300, 30, '11')}${bodyLines(8, 16)}EMC\n`;
    const { doc } = await book(span, headPages(2));
    const before = decodePageContent(doc, 1);
    const result = pdfStructureWriterService.fixArtifactSwallowsContent(doc, issue('ARTIFACT-SWALLOWS-CONTENT'), JSON.stringify(['body 0']));
    expect(result.success).toBe(false);
    expect(result.error).toContain('between the real lines');
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('declines when the confirmed boundary is itself a running head', async () => {
    const span = `/Artifact BMC\n${bodyLines(0, 16)}${at(72, 760, HEAD)}EMC\n`;
    const { doc } = await book(span, headPages(2));
    const result = pdfStructureWriterService.fixArtifactSwallowsContent(doc, issue('ARTIFACT-SWALLOWS-CONTENT'), JSON.stringify([HEAD]));
    expect(result.success).toBe(false);
    expect(result.error).toContain('page number or running head');
  });
});
