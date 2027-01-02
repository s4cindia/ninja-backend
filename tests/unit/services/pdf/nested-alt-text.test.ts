/**
 * Nested alternate text (nested-alt-text.ts): the audit rule, the Link /Alt
 * fix and its dispatch. Synthetic documents only: a Link with /Alt wrapping
 * text drawn in pieces, with a Span inside carrying /ActualText.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFNumber, PDFString, PDFHexString } from 'pdf-lib';
import { pdfNestedAltValidator, NESTED_ALT_TEXT_CODE } from '../../../../src/services/pdf/validators/pdf-nested-alt.validator';
import { findNestedAltText, nestedAltElementId, parseNestedAltElementId, normalizeReadText } from '../../../../src/services/pdf/nested-alt-text';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

const show = (mcid: number, s: string, tag = 'Span') => `/${tag} <</MCID ${mcid}>> BDC BT /F1 12 Tf 72 ${700 - mcid * 14} Td (${s}) Tj ET EMC\n`;

interface LinkOpts {
  /** The Link's /Alt (undefined: none). */
  alt?: string;
  /** Each annotation's /Contents (undefined entry: no /Contents). */
  contents?: Array<string | undefined>;
  /** Text of MCID 0 and MCID 1, drawn before and after the Span. */
  before?: string;
  after?: string;
  /** The Span's /ActualText and the glyph it draws (MCID 2). */
  spanActualText?: string;
  spanAlt?: string;
  /** The outer element's role (Link by default). */
  outerRole?: string;
  roleMap?: Record<string, string>;
}

interface Built {
  doc: PDFDocument;
  outer: PDFRef;
  span: PDFRef;
  annots: PDFRef[];
}

async function buildLinkDoc(o: LinkOpts = {}): Promise<Built> {
  const opts = {
    alt: 'alpha beta', contents: ['alpha beta'], before: 'alph', after: ' beta', spanActualText: 'a', outerRole: 'Link', ...o,
  };
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(
    show(0, opts.before, 'Link') + show(2, 'x') + show(1, opts.after, 'Link'),
  )));

  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot') }));
  const docElRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), P: rootRef }));
  const outer = doc.context.register(doc.context.obj({ S: PDFName.of(opts.outerRole), P: docElRef, Pg: page.ref }));
  const span = doc.context.register(doc.context.obj({ S: PDFName.of('Span'), P: outer, Pg: page.ref, K: PDFNumber.of(2) }));
  const spanDict = doc.context.lookup(span, PDFDict);
  if (opts.spanActualText !== undefined) spanDict.set(PDFName.of('ActualText'), PDFHexString.fromText(opts.spanActualText));
  if (opts.spanAlt !== undefined) spanDict.set(PDFName.of('Alt'), PDFString.of(opts.spanAlt));

  const annots = opts.contents.map((c) => {
    const a = doc.context.obj({ Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: [72, 680, 300, 712], StructParent: 1 });
    if (c !== undefined) a.set(PDFName.of('Contents'), PDFString.of(c));
    return doc.context.register(a);
  });
  page.node.set(PDFName.of('Annots'), doc.context.obj(annots));
  const objrs = annots.map((a) => doc.context.obj({ Type: PDFName.of('OBJR'), Obj: a, Pg: page.ref }));

  const outerDict = doc.context.lookup(outer, PDFDict);
  outerDict.set(PDFName.of('K'), doc.context.obj([PDFNumber.of(0), span, PDFNumber.of(1), ...objrs]));
  if (opts.alt !== undefined) outerDict.set(PDFName.of('Alt'), PDFString.of(opts.alt));
  doc.context.lookup(docElRef, PDFDict).set(PDFName.of('K'), doc.context.obj([outer]));

  const root = doc.context.lookup(rootRef, PDFDict);
  root.set(PDFName.of('K'), doc.context.obj([docElRef]));
  root.set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, doc.context.obj([outer, outer, span]), 1, outer] }));
  if (opts.roleMap) {
    root.set(PDFName.of('RoleMap'), doc.context.obj(Object.fromEntries(Object.entries(opts.roleMap).map(([k, v]) => [k, PDFName.of(v)]))));
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  return { doc, outer, span, annots };
}

async function issuesOf(doc: PDFDocument): Promise<AuditIssue[]> {
  return (await pdfNestedAltValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF)).issues;
}

const hasAlt = (doc: PDFDocument, ref: PDFRef) => doc.context.lookup(ref, PDFDict).get(PDFName.of('Alt')) !== undefined;
const actualTextOf = (doc: PDFDocument, ref: PDFRef) => {
  const v = doc.context.lookup(ref, PDFDict).get(PDFName.of('ActualText'));
  return v instanceof PDFHexString || v instanceof PDFString ? v.decodeText() : undefined;
};

describe('the nested alt text rule', () => {
  it('flags a Span /ActualText inside a Link with /Alt, naming both', async () => {
    const b = await buildLinkDoc();
    const issues = await issuesOf(b.doc);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: NESTED_ALT_TEXT_CODE, pageNumber: 1, category: 'alt-text' });
    expect(issues[0].message).toContain('/Span');
    expect(issues[0].message).toContain('/ActualText');
    expect(issues[0].message).toContain('/Link');
    const ids = parseNestedAltElementId(issues[0].element);
    expect(ids?.outer.objectNumber).toBe(b.outer.objectNumber);
    expect(ids?.inner.objectNumber).toBe(b.span.objectNumber);
  });

  it('flags an /Alt inside an element with /Alt, whatever the roles', async () => {
    const b = await buildLinkDoc({ outerRole: 'Figure', spanActualText: undefined, spanAlt: 'inner' });
    const [f] = findNestedAltText(b.doc);
    expect(f).toMatchObject({ outerRole: 'Figure', innerRole: 'Span', innerKeys: ['Alt'] });
  });

  it('flags nothing without an outer /Alt, or with a blank one', async () => {
    expect(await issuesOf((await buildLinkDoc({ alt: undefined })).doc)).toHaveLength(0);
    expect(await issuesOf((await buildLinkDoc({ alt: '  ' })).doc)).toHaveLength(0);
  });

  it('flags nothing when the inner element has no replacement text', async () => {
    expect(await issuesOf((await buildLinkDoc({ spanActualText: undefined })).doc)).toHaveLength(0);
  });

  it('reads the outer role through /RoleMap', async () => {
    const b = await buildLinkDoc({ outerRole: 'TocLink', roleMap: { TocLink: 'Link' } });
    expect(findNestedAltText(b.doc)[0].outerRole).toBe('Link');
  });

  it('round-trips the element id', () => {
    const outer = PDFRef.of(12, 0);
    const inner = PDFRef.of(345, 2);
    const ids = parseNestedAltElementId(nestedAltElementId({ outer, inner }));
    expect(ids?.outer.toString()).toBe(outer.toString());
    expect(ids?.inner.toString()).toBe(inner.toString());
    expect(parseNestedAltElementId('figure_p1_mc2')).toBeNull();
  });
});

describe('fixNestedAltText', () => {
  const issue = async (b: Built) => (await issuesOf(b.doc))[0];

  it('removes the Link /Alt when the annotations and the Link text say the same, keeping the Span /ActualText', async () => {
    const b = await buildLinkDoc({ contents: ['alpha beta', 'Alpha Beta'] });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));

    expect(r.success).toBe(true);
    expect(r.skipped).toBeUndefined();
    expect(hasAlt(b.doc, b.outer)).toBe(false);
    expect(actualTextOf(b.doc, b.span)).toBe('a');
    expect(await issuesOf(b.doc)).toHaveLength(0);
  });

  it('compares the /Alt with the annotations the way text is read: case, spacing and a hyphen at a wrap', async () => {
    const b = await buildLinkDoc({ alt: 'Alpha  Beta', contents: ['al- pha beta'] });
    expect(normalizeReadText('al- pha  Beta')).toBe('alpha beta');
    expect(pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b)).success).toBe(true);
  });

  it('is a no-op for a second issue on a Link whose /Alt is already gone', async () => {
    const b = await buildLinkDoc();
    const first = await issue(b);
    pdfStructureWriterService.fixNestedAltText(b.doc, first);
    const again = pdfStructureWriterService.fixNestedAltText(b.doc, first);
    expect(again).toMatchObject({ success: true, skipped: true });
  });

  it('removes a navigation-label /Alt that hides the Link\'s own text, when the annotations carry the label', async () => {
    const b = await buildLinkDoc({ alt: 'go to page 4', contents: ['go to page 4', 'Go to page 4'], before: 'Sect', after: 'ion one . . . . . 3' });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
    expect(r.success).toBe(true);
    expect(hasAlt(b.doc, b.outer)).toBe(false);
    expect(actualTextOf(b.doc, b.span)).toBe('a');
  });

  it('declines, changing nothing, when the Link text is only leaders and digits', async () => {
    const b = await buildLinkDoc({ alt: 'go to page 4', contents: ['go to page 4'], before: '. . . ', after: ' 4', spanActualText: '.' });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
    expect(r.success).toBe(false);
    expect(r.error).toContain('no letters');
    expect(hasAlt(b.doc, b.outer)).toBe(true);
  });

  it('declines when an annotation /Contents says something else, or is missing', async () => {
    for (const contents of [['alpha beta', 'other'], ['alpha beta', undefined]]) {
      const b = await buildLinkDoc({ contents });
      const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
      expect(r.success).toBe(false);
      expect(r.error).toContain('/Contents');
      expect(hasAlt(b.doc, b.outer)).toBe(true);
    }
  });

  it('declines when the Link has no annotation', async () => {
    const b = await buildLinkDoc({ contents: [] });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
    expect(r.success).toBe(false);
    expect(r.error).toContain('no annotation');
  });

  it('declines for an outer element that is not a Link', async () => {
    const b = await buildLinkDoc({ outerRole: 'Figure' });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
    expect(r.success).toBe(false);
    expect(r.error).toContain('only a Link');
    expect(hasAlt(b.doc, b.outer)).toBe(true);
  });

  it('declines when the inner element has /Alt and no /ActualText', async () => {
    const b = await buildLinkDoc({ spanActualText: undefined, spanAlt: 'a' });
    const r = pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b));
    expect(r.success).toBe(false);
    expect(r.error).toContain('no /ActualText');
  });

  it('fixes a role-mapped Link', async () => {
    const b = await buildLinkDoc({ outerRole: 'TocLink', roleMap: { TocLink: 'Link' } });
    expect(pdfStructureWriterService.fixNestedAltText(b.doc, await issue(b)).success).toBe(true);
  });
});

// dispatchIssue is private; exercised through a cast, as in the other ai-analysis tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const analysis = aiAnalysisService as any;
const CONFIG = { tableFixMode: 'guidance-only', altTextMode: 'apply-to-pdf', listMode: 'auto-resolve-decorative', languageMode: 'apply-to-pdf', colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only', formFieldMode: 'guidance-only', bookmarkMode: 'guidance-only', confidenceThreshold: 0.75, autoApplyHighConfidence: false } as AiRemediationConfig;
const dispatch = (issue: AuditIssue, doc: PDFDocument) =>
  analysis.dispatchIssue(issue, { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: doc } }, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job', 'tenant', 'file.pdf');

describe('the nested alt text suggestion', () => {
  it('applies the fix when it would succeed', async () => {
    const b = await buildLinkDoc();
    const res = await dispatch((await issuesOf(b.doc))[0], b.doc);
    expect(res).toMatchObject({ suggestionType: 'nested-alt-text-fix', applyMode: 'apply-to-pdf', model: 'rule-based' });
    expect(hasAlt(b.doc, b.outer)).toBe(true);
  });

  it('leaves it for review when the fix would decline', async () => {
    const b = await buildLinkDoc({ alt: 'go to page 4', contents: ['something else'] });
    const res = await dispatch((await issuesOf(b.doc))[0], b.doc);
    expect(res).toMatchObject({ suggestionType: 'nested-alt-text-review', applyMode: 'guidance-only', requiresManualReview: true });
  });
});
