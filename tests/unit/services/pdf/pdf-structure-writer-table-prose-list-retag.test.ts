/**
 * Tests for PdfStructureWriterService.retagMisdetectedTableAsProse -- a
 * Seam-C one-row one-cell Table > TR > TD that is actually a misdetected
 * prose callout or numbered/bulleted list. See table-prose-list-retag.ts's
 * own doc comment for the conservative detection philosophy (every check
 * defaults to "decline" the moment a signal is unclear).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFRef } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { logger } from '../../../../src/lib/logger';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfTableCellTreeValidator } from '../../../../src/services/pdf/validators/pdf-table-cell-tree.validator';
import { pdfTableStructValidator } from '../../../../src/services/pdf/validators/pdf-table-struct.validator';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { TABLE_STRUCT_NO_HEADERS_CODE } from '../../../../src/services/pdf/table-struct-check';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// fullWidthRuleInBbox defaults to false (no rule drawn) -- the realistic
// value for every fixture below except the rule ones, which pass true
// explicitly. The real pdfjs-geometry-derived value is only exercised by
// the real-pipeline tests further down (realFullWidthRuleIssue).
function retagIssue(objectNumber: number, fullWidthRuleInBbox = false): AuditIssue {
  return {
    id: 'issue-1',
    source: 'pdf-table-struct',
    severity: 'serious',
    code: 'TABLE-STRUCT-NO-HEADERS',
    message: 'test',
    element: `table-struct_r${objectNumber}`,
    pageNumber: 1,
    fullWidthRuleInBbox,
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

// Same two-marker, two-body shape as LIST_MCID_ISOLATED_CONTENT, but with
// an extra MCID (2) in the middle whose BDC/EMC span shows no text at all.
// detectMcidIsolatedListItems's own entries filter drops empty-text MCIDs
// before computing marker positions, so mcid 2 never lands in any item's
// markerMcid/bodyMcids -- it would be left with no new owner at all if the
// retag went ahead. The whole multi-item retag must decline instead of
// silently dropping it.
const LIST_MCID_WITH_UNCOVERED_GAP_CONTENT =
  '/P <</MCID 0 >>BDC\n1 0 0 1 50 700 Tm\n(1.) Tj\nEMC\n' +
  '/P <</MCID 1 >>BDC\n1 0 0 1 65 700 Tm\n(First item body text that is long enough for testing purposes.) Tj\nEMC\n' +
  '/P <</MCID 2 >>BDC\nEMC\n' +
  '/P <</MCID 3 >>BDC\n1 0 0 1 50 672 Tm\n(2.) Tj\nEMC\n' +
  '/P <</MCID 4 >>BDC\n1 0 0 1 65 672 Tm\n(Second item body text for testing as well right here.) Tj\nEMC\n';

interface BuildOpts {
  content: string;
  bbox?: [number, number, number, number];
  twoCellRow?: boolean;
  twoRowTable?: boolean;
  tableTag?: string;
  mcids?: number[];
  /**
   * Builds a /ParentTree with page key 0 whose Nums value array has one
   * slot per `mcids` entry (default [0]), each pre-pointed at the TD --
   * the realistic pre-retag state for a document whose ParentTree was
   * built when the table was first tagged. Lets a test confirm stale
   * slots get repointed (or, for the P/single-LBody cases, stay correctly
   * pointed at the same, now-repurposed object) rather than silently
   * skipping the check because no ParentTree exists at all.
   */
  withParentTree?: boolean;
  /** Leaves the /Table without a Layout /BBox attribute. */
  noBBox?: boolean;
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
  // /Type /StructElem matches the confirmed real-document shape (see
  // pdf-table-cell-tree.validator.test.ts's own buildDoc) -- that
  // validator's /TR enumeration pass requires it on a dict to consider it
  // a candidate at all, which the orphan-cleanup tests below rely on.
  const trRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('TR'), K: trK }));

  let tableK: unknown = trRef;
  if (opts.twoRowTable) {
    const tr2Ref = doc.context.register(doc.context.obj({ S: PDFName.of('TR'), K: PDFNumber.of(98) }));
    tableK = doc.context.obj([trRef, tr2Ref]);
  }

  const bbox = opts.bbox ?? [40, 650, 560, 720];
  const tableRef = doc.context.register(
    opts.noBBox
      ? doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(opts.tableTag ?? 'Table'), K: tableK })
      : doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(opts.tableTag ?? 'Table'), K: tableK, A: doc.context.obj({ O: PDFName.of('Layout'), BBox: bbox }) }),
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
  doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));

  if (opts.withParentTree) {
    const mcids = opts.mcids ?? [0];
    const pageArr = doc.context.obj(mcids.map(() => tdRef));
    const parentTreeRef = doc.context.register(doc.context.obj({ Nums: doc.context.obj([PDFNumber.of(0), pageArr]) }));
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), parentTreeRef);
  }

  return { doc, tableRef, trRef, tdRef, documentRef, siblingRef };
}

/**
 * Real end-to-end round trip (mirrors table-grid.test.ts's own
 * noHeadersIssue pattern): saves doc, reparses via pdfParserService, runs
 * the real PdfTableStructValidator to get a genuine, pdfjs-geometry-
 * derived issue.fullWidthRuleInBbox -- not a hand-set flag.
 */
async function realFullWidthRuleIssue(doc: PDFDocument): Promise<{ issue: AuditIssue; reloaded: PDFDocument }> {
  const bytes = Buffer.from(await doc.save());
  const parsed = await pdfParserService.parseBuffer(bytes, 'retag-geometry.pdf');
  const { issues } = await pdfTableStructValidator.validate(parsed);
  const issue = issues.find((i) => i.code === TABLE_STRUCT_NO_HEADERS_CODE);
  expect(issue).toBeDefined();
  const reloaded = await PDFDocument.load(bytes);
  return { issue: issue as AuditIssue, reloaded };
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
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber, true));
    expect(result.success).toBe(false);
    expect(result.error).toContain('full-width rule');
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  // Bug 1 (found live on #1068's Q1 run, p77/p457): the real rule is drawn
  // in LOCALLY TRANSLATED coordinates (q/cm/Q), as several abutting pieces
  // (e.g. interrupted by a column divider crossing it twice). A raw
  // content-stream scan has no CTM tracking and would never see this at
  // all -- this is a genuine end-to-end test of hasFullWidthRuleInBbox
  // (table-grid-plan.ts) against pdfjs's own CTM-resolved geometry, via
  // the real validator, not a hand-set issue flag.
  it('declines when a full-width rule is drawn via q/cm/Q translated local coordinates, as abutting pieces (p77/p457-style)', async () => {
    const ruleContent =
      'q 1 0 0 1 45 714 cm 0 0 m 160 0 l S Q\n' +
      'q 1 0 0 1 205 714 cm 0 0 m 160 0 l S Q\n' +
      'q 1 0 0 1 365 714 cm 0 0 m 190 0 l S Q\n' +
      PROSE_CONTENT;
    const { doc, tdRef } = await buildDoc({ content: ruleContent, withParentTree: true });

    const { issue, reloaded } = await realFullWidthRuleIssue(doc);
    expect(issue.fullWidthRuleInBbox).toBe(true);

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
    expect(result.success).toBe(false);
    expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  // Same blind spot, inside a Form XObject invoked via Do -- pdfjs's own
  // operator-list CTM tracking descends into Form XObject matrices too
  // (table-grid-geometry.ts's own doc comment), which a raw string scan
  // over the page's own content stream could never do at all.
  it('declines when a full-width rule is drawn inside a Form XObject invoked via Do', async () => {
    const { doc, tdRef } = await buildDoc({ content: PROSE_CONTENT, withParentTree: true });
    const formRef = doc.context.register(
      doc.context.stream('0 0 m 510 0 l S', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 510, 1] } as never),
    );
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm1: formRef } }));
    writePageContent(doc, 1, `q 1 0 0 1 45 714 cm /Fm1 Do Q\n${PROSE_CONTENT}`);

    const { issue, reloaded } = await realFullWidthRuleIssue(doc);
    expect(issue.fullWidthRuleInBbox).toBe(true);

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
    expect(result.success).toBe(false);
    expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  it('declines without crashing when the issue has no fullWidthRuleInBbox at all -- an older job\'s stored issue, from before this field existed', async () => {
    const { doc, tableRef, tdRef } = await buildDoc({ content: PROSE_CONTENT });
    const oldJobIssue = {
      id: 'issue-1',
      source: 'pdf-table-struct',
      severity: 'serious',
      code: 'TABLE-STRUCT-NO-HEADERS',
      message: 'test',
      element: `table-struct_r${tableRef.objectNumber}`,
      pageNumber: 1,
    } as AuditIssue;
    expect(oldJobIssue.fullWidthRuleInBbox).toBeUndefined();

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, oldJobIssue);
    expect(result.success).toBe(false);
    expect(result.error).toContain('re-audit');
    expect(doc.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  // Issue level: a table with no Layout bbox was never checked for a rule, so the
  // real validator must leave the flag unset (not false), and the retag declines.
  it('leaves fullWidthRuleInBbox unset on the real issue when the table has no Layout bbox, and the retag declines', async () => {
    const { doc, tdRef } = await buildDoc({ content: PROSE_CONTENT, noBBox: true });
    const { issue, reloaded } = await realFullWidthRuleIssue(doc);
    expect(issue.fullWidthRuleInBbox).toBeUndefined();

    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
    expect(result.success).toBe(false);
    expect(result.error).toContain('re-audit');
    expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
  });

  // Filled bars of different thickness across the default bbox (70 pt tall, so the
  // band cap is max(6, 8% of 70) = 6 pt): 2 pt is a thin rule, 3 pt and 5 pt are
  // thick rules, all decline; a 30 pt shaded band is background, not a rule.
  describe('filled-bar thickness, via the real validator', () => {
    const barContent = (height: number): string => `q\n0.5 0.5 0.5 rg\n45 ${712 - height} 510 ${height} re f\nQ\n${PROSE_CONTENT}`;

    for (const height of [2, 3, 5]) {
      it(`declines when a ${height} pt full-width filled bar is drawn across the bbox`, async () => {
        const { doc, tdRef } = await buildDoc({ content: barContent(height) });
        const { issue, reloaded } = await realFullWidthRuleIssue(doc);
        expect(issue.fullWidthRuleInBbox).toBe(true);

        const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
        expect(result.success).toBe(false);
        expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
      });
    }

    it('declines when the 5 pt bar is drawn with close-fill-stroke (`re b`), as with `re B`', async () => {
      const { doc, tdRef } = await buildDoc({ content: `q\n0.5 0.5 0.5 rg\n45 707 510 5 re b\nQ\n${PROSE_CONTENT}` });
      const { issue, reloaded } = await realFullWidthRuleIssue(doc);
      expect(issue.fullWidthRuleInBbox).toBe(true);

      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
      expect(result.success).toBe(false);
      expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/TD');
    });

    it('does not count a tall (30 pt) shaded band as a rule, so the prose retag still goes ahead', async () => {
      const { doc, tdRef } = await buildDoc({ content: `q\n0.9 0.9 0.9 rg\n45 680 510 30 re f\nQ\n${PROSE_CONTENT}` });
      const { issue, reloaded } = await realFullWidthRuleIssue(doc);
      expect(issue.fullWidthRuleInBbox).toBe(false);

      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(reloaded, issue);
      expect(result.success).toBe(true);
      expect(reloaded.context.lookup(tdRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/P');
    });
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

  it('declines the whole per-item retag when one MCID has no text and so would be left covered by no new Lbl/LBody at all', async () => {
    const { doc, tableRef, tdRef } = await buildDoc({ content: LIST_MCID_WITH_UNCOVERED_GAP_CONTENT, mcids: [0, 1, 2, 3, 4] });
    const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
    expect(result.success).toBe(false);
    // No mutation at all -- the TD is still the TD, still carrying every
    // original MCID, so nothing is left half-migrated or orphaned.
    const tdDict = doc.context.lookup(tdRef, PDFDict);
    expect(tdDict.get(PDFName.of('S'))?.toString()).toBe('/TD');
    const k = tdDict.get(PDFName.of('K')) as PDFArray;
    expect(k.asArray().map((n) => (n as PDFNumber).asNumber())).toEqual([0, 1, 2, 3, 4]);
  });

  describe('orphaned Table/TR cleanup', () => {
    it('clears the orphaned Table/TR\'s own /K and /P after a /P retag, and the real validator reports nothing', async () => {
      const { doc, tableRef, trRef, tdRef, documentRef } = await buildDoc({ content: PROSE_CONTENT, withParentTree: true });
      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
      expect(result.success).toBe(true);

      // The reused element's own /P moved to the new parent, not left on the orphaned TR.
      const movedP = doc.context.lookup(tdRef, PDFDict).get(PDFName.of('P')) as PDFRef;
      expect(movedP.objectNumber).toBe(documentRef.objectNumber);
      expect(movedP.objectNumber).not.toBe(trRef.objectNumber);

      const tableDict = doc.context.lookup(tableRef, PDFDict);
      const trDict = doc.context.lookup(trRef, PDFDict);
      expect(tableDict.get(PDFName.of('K'))).toBeUndefined();
      expect(tableDict.get(PDFName.of('P'))).toBeUndefined();
      expect(trDict.get(PDFName.of('K'))).toBeUndefined();
      expect(trDict.get(PDFName.of('P'))).toBeUndefined();

      const validation = await pdfTableCellTreeValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
      expect(validation.issues.filter((i) => i.code === 'TABLE-ROW-DISCONNECTED')).toHaveLength(0);
      expect(validation.issues.filter((i) => i.code === 'TABLE-CELL-DISCONNECTED')).toHaveLength(0);
    });

    it('clears the orphaned Table/TR\'s own /K and /P after a single-merged /LBody retag, and the real validator reports nothing', async () => {
      const { doc, tableRef, trRef, tdRef, documentRef } = await buildDoc({ content: LIST_CONTENT, withParentTree: true });
      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
      expect(result.success).toBe(true);

      // The reused element (now the LBody) points at the new LI, whose L sits under the old parent.
      const liRef = doc.context.lookup(tdRef, PDFDict).get(PDFName.of('P')) as PDFRef;
      expect(liRef.objectNumber).not.toBe(trRef.objectNumber);
      const liDict = doc.context.lookup(liRef, PDFDict);
      expect(liDict.get(PDFName.of('S'))?.toString()).toBe('/LI');
      const lDict = doc.context.lookup(liDict.get(PDFName.of('P')) as PDFRef, PDFDict);
      expect((lDict.get(PDFName.of('P')) as PDFRef).objectNumber).toBe(documentRef.objectNumber);

      const tableDict = doc.context.lookup(tableRef, PDFDict);
      const trDict = doc.context.lookup(trRef, PDFDict);
      expect(tableDict.get(PDFName.of('K'))).toBeUndefined();
      expect(tableDict.get(PDFName.of('P'))).toBeUndefined();
      expect(trDict.get(PDFName.of('K'))).toBeUndefined();
      expect(trDict.get(PDFName.of('P'))).toBeUndefined();

      const validation = await pdfTableCellTreeValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
      expect(validation.issues.filter((i) => i.code === 'TABLE-ROW-DISCONNECTED')).toHaveLength(0);
      expect(validation.issues.filter((i) => i.code === 'TABLE-CELL-DISCONNECTED')).toHaveLength(0);
    });

    it('clears the orphaned Table/TR\'s own /K and /P after a per-item retag, and the real validator reports nothing', async () => {
      const { doc, tableRef, trRef } = await buildDoc({
        content: LIST_MCID_ISOLATED_CONTENT,
        mcids: [0, 1, 2, 3],
        withParentTree: true,
      });
      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
      expect(result.success).toBe(true);

      const tableDict = doc.context.lookup(tableRef, PDFDict);
      const trDict = doc.context.lookup(trRef, PDFDict);
      expect(tableDict.get(PDFName.of('K'))).toBeUndefined();
      expect(tableDict.get(PDFName.of('P'))).toBeUndefined();
      expect(trDict.get(PDFName.of('K'))).toBeUndefined();
      expect(trDict.get(PDFName.of('P'))).toBeUndefined();

      const validation = await pdfTableCellTreeValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
      expect(validation.issues.filter((i) => i.code === 'TABLE-ROW-DISCONNECTED')).toHaveLength(0);
      expect(validation.issues.filter((i) => i.code === 'TABLE-CELL-DISCONNECTED')).toHaveLength(0);
    });

    describe('repointParentTreeEntries (direct)', () => {
      const repoint = (doc: PDFDocument, entries: Array<{ mcid: number; structElementRef: PDFRef }>): void =>
        pdfStructureWriterService['repointParentTreeEntries'](doc, 1, entries);
      const pageArray = (doc: PDFDocument): PDFArray => {
        const structRoot = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef, PDFDict);
        const parentTree = doc.context.lookup(structRoot.get(PDFName.of('ParentTree')) as PDFRef, PDFDict);
        return (parentTree.get(PDFName.of('Nums')) as PDFArray).get(1) as PDFArray;
      };

      afterEach(() => { vi.restoreAllMocks(); });

      it('repoints an existing slot to the given element, without a warning', async () => {
        const { doc, siblingRef } = await buildDoc({ content: PROSE_CONTENT, mcids: [0, 1], withParentTree: true });
        const warn = vi.spyOn(logger, 'warn');
        repoint(doc, [{ mcid: 1, structElementRef: siblingRef }]);
        const arr = pageArray(doc);
        expect((arr.get(1) as PDFRef).objectNumber).toBe(siblingRef.objectNumber);
        expect(arr.size()).toBe(2);
        expect(warn).not.toHaveBeenCalled();
      });

      it('leaves the page array unchanged for an out-of-range or negative MCID, still repointing the in-range one, and warns', async () => {
        const { doc, tdRef, siblingRef } = await buildDoc({ content: PROSE_CONTENT, mcids: [0, 1], withParentTree: true });
        const warn = vi.spyOn(logger, 'warn');
        repoint(doc, [
          { mcid: 5, structElementRef: siblingRef },
          { mcid: -1, structElementRef: siblingRef },
          { mcid: 0, structElementRef: siblingRef },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('MCID(s) 5, -1');
        const arr = pageArray(doc);
        expect(arr.size()).toBe(2);
        expect((arr.get(0) as PDFRef).objectNumber).toBe(siblingRef.objectNumber);
        expect((arr.get(1) as PDFRef).objectNumber).toBe(tdRef.objectNumber);
      });

      it('does nothing but warn, and builds no ParentTree, when the page has no ParentTree entry', async () => {
        const { doc, siblingRef } = await buildDoc({ content: PROSE_CONTENT });
        const warn = vi.spyOn(logger, 'warn');
        expect(() => repoint(doc, [{ mcid: 0, structElementRef: siblingRef }])).not.toThrow();
        expect(warn).toHaveBeenCalledTimes(1);
        const structRoot = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef, PDFDict);
        expect(structRoot.get(PDFName.of('ParentTree'))).toBeUndefined();
      });
    });

    it('repoints stale /ParentTree slots from the orphaned TD to the new Lbl/LBody elements after a per-item retag', async () => {
      const { doc, tableRef, tdRef, documentRef } = await buildDoc({
        content: LIST_MCID_ISOLATED_CONTENT,
        mcids: [0, 1, 2, 3],
        withParentTree: true,
      });

      const result = pdfStructureWriterService.retagMisdetectedTableAsProse(doc, retagIssue(tableRef.objectNumber));
      expect(result.success).toBe(true);

      // Locate the new /L > /LI > (/Lbl, /LBody) tree the same way the
      // existing "isolated MCID" success test does.
      const docK = doc.context.lookup(documentRef, PDFDict).get(PDFName.of('K')) as PDFArray;
      const lRef = docK.asArray()[1] as PDFRef;
      const liRefs = (doc.context.lookup(lRef, PDFDict).get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
      const firstLiKids = (doc.context.lookup(liRefs[0], PDFDict).get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
      const secondLiKids = (doc.context.lookup(liRefs[1], PDFDict).get(PDFName.of('K')) as PDFArray).asArray() as PDFRef[];
      const expectedRefByMcid = [firstLiKids[0], firstLiKids[1], secondLiKids[0], secondLiKids[1]];

      const structRootRef = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
      const structRoot = doc.context.lookup(structRootRef, PDFDict);
      const parentTree = doc.context.lookup(structRoot.get(PDFName.of('ParentTree')) as PDFRef, PDFDict);
      const nums = parentTree.get(PDFName.of('Nums')) as PDFArray;
      const pageArrRaw = nums.get(1);
      const pageArr = pageArrRaw instanceof PDFRef ? doc.context.lookup(pageArrRaw, PDFArray) : (pageArrRaw as PDFArray);

      for (let mcid = 0; mcid < 4; mcid++) {
        const slot = pageArr.get(mcid);
        const slotRef = slot instanceof PDFRef ? slot : undefined;
        expect(slotRef?.objectNumber).not.toBe(tdRef.objectNumber);
        expect(slotRef?.objectNumber).toBe(expectedRefByMcid[mcid].objectNumber);
      }
    });
  });
});
