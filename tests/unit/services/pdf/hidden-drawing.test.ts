/**
 * Drawings hidden as /Artifact beside tagged labels or inside a Figure (hidden-drawing.ts), the wider
 * findOversizedArtifactSpans (any depth outside MCID content, forms counted by their own paints), and the fix that
 * wraps a drawing with its labels (fixHiddenDrawingAsFigure). Synthetic one-page documents only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFDict, PDFNumber, PDFString } from 'pdf-lib';
import { findHiddenDrawings, hiddenDrawingKey } from '../../../../src/services/pdf/hidden-drawing';
import { findOversizedArtifactSpans, nestedSpanContent, pageFormPaints } from '../../../../src/services/pdf/pdf-artifact-tagger';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { parentTreePageArray } from '../../../../src/services/pdf/struct-parent-tree';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import { pdfStructureValidator, HIDDEN_DRAWING_CODE } from '../../../../src/services/pdf/validators/pdf-structure.validator';
import { aiAnalysisService, buildSuggestionCacheKey, buildIssueFingerprint, type AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';

const BODY = [0, 1, 2, 3, 4, 5].map((i) => `BT /F1 10 Tf 50 ${300 - i * 14} Td (${'A'.repeat(40)}) Tj ET`).join('\n');

/** `n` small curves in a touching row from (x, y): drawing art. */
const curves = (x: number, y: number, n = 25): string =>
  Array.from({ length: n }, (_, i) => `${x + i * 4} ${y} m ${x + i * 4 + 2} ${y + 6} ${x + i * 4 + 4} ${y + 6} ${x + i * 4 + 5} ${y} c S`).join('\n');

type El = { role: string; mcid: number };

/**
 * `pages` pages of the same content; `els` become Document kids in order (per page), each owning one MCID, with a
 * ParentTree entry per page. `refs` are page 1's elements.
 */
async function buildDoc(content: string, els: El[], pages = 1): Promise<{ doc: PDFDocument; refs: PDFRef[]; docRef: PDFRef }> {
  const doc = await PDFDocument.create();
  const all: PDFRef[] = [];
  const nums: unknown[] = [];
  let refs: PDFRef[] = [];
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([600, 800]);
    writePageContent(doc, p + 1, content);
    page.node.set(PDFName.of('StructParents'), PDFNumber.of(p));
    const pageRefs = els.map((e) => doc.context.register(doc.context.obj({ S: PDFName.of(e.role), K: e.mcid, Pg: page.ref }) as PDFDict));
    if (p === 0) refs = pageRefs;
    all.push(...pageRefs);
    const byMcid: PDFRef[] = [];
    els.forEach((e, i) => { byMcid[e.mcid] = pageRefs[i]; });
    nums.push(p, doc.context.obj(byMcid));
  }
  const docRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(all) }));
  for (const r of all) (doc.context.lookup(r) as PDFDict).set(PDFName.of('P'), docRef);
  const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef, ParentTree: doc.context.obj({ Nums: nums as never }) }));
  (doc.context.lookup(docRef) as PDFDict).set(PDFName.of('P'), root);
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  return { doc, refs, docRef };
}

const kidsOf = (doc: PDFDocument, ref: PDFRef): PDFRef[] =>
  ((doc.context.lookup(ref) as PDFDict).get(PDFName.of('K')) as PDFArray).asArray().filter((k): k is PDFRef => k instanceof PDFRef);

// Body prose (MCID 0), a drawing's art as Artifact at y 500, and two short labels tagged P beside it (MCIDs 1, 2).
const LABELLED = [
  `/P <</MCID 0>> BDC\n${BODY}\nEMC`,
  `/Artifact BMC\n${curves(100, 500)}\nEMC`,
  '/P <</MCID 1>> BDC BT /F1 8 Tf 110 512 Td (AB) Tj ET EMC',
  '/P <</MCID 2>> BDC BT /F1 8 Tf 160 512 Td (CD) Tj ET EMC',
].join('\n');
const LABELLED_ELS: El[] = [{ role: 'P', mcid: 0 }, { role: 'P', mcid: 1 }, { role: 'P', mcid: 2 }];

describe('findOversizedArtifactSpans (wider)', () => {
  it('finds an Artifact nested in an MCID-less wrapper, not one inside MCID content', () => {
    const art = `/Artifact BMC\n${curves(100, 500)}\nEMC`;
    expect(findOversizedArtifactSpans(`/PlacedPDF BMC\n${art}\nEMC`)).toHaveLength(1);
    expect(findOversizedArtifactSpans(`/Figure <</MCID 0>> BDC\n${art}\nEMC`)).toHaveLength(0);
    // an Artifact inside an Artifact is part of the outer one
    expect(findOversizedArtifactSpans(`/Artifact BMC\n/Artifact BMC\n${curves(100, 500)}\nEMC\nEMC`)).toHaveLength(1);
  });

  it('counts a form by its own paints', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    const form = doc.context.register(doc.context.stream(curves(0, 0, 20), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 90, 10] }));
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm0: form } }));
    const content = '/Artifact BMC q 1 0 0 1 100 500 cm /Fm0 Do Q EMC';
    expect(findOversizedArtifactSpans(content)).toHaveLength(0);
    const [span] = findOversizedArtifactSpans(content, undefined, pageFormPaints(doc, 1));
    expect(span).toMatchObject({ opCount: 20, hasPathOps: true, hasCurves: true });
  });
});

describe('findHiddenDrawings', () => {
  it('finds art beside labels tagged P (labels-text)', async () => {
    const { doc } = await buildDoc(LABELLED, LABELLED_ELS);
    const [d] = findHiddenDrawings(doc, 1);
    expect(d).toMatchObject({ paints: 25, host: { kind: 'labels-text', mcids: [1, 2] } });
    expect(d.spans).toHaveLength(1);
  });

  it('finds art beside labels that are a text-only Figure (labels-figure)', async () => {
    const content = LABELLED.replace('/P <</MCID 1>>', '/Figure <</MCID 1>>');
    const { doc } = await buildDoc(content, [{ role: 'P', mcid: 0 }, { role: 'Figure', mcid: 1 }, { role: 'P', mcid: 2 }]);
    expect(findHiddenDrawings(doc, 1)[0]?.host).toMatchObject({ kind: 'labels-figure', mcids: [1] });
  });

  it('finds art mostly inside a tagged Figure (figure)', async () => {
    const content = [`/P <</MCID 0>> BDC\n${BODY}\nEMC`, '/Figure <</MCID 1>> BDC q 200 0 0 100 90 460 cm /Im0 Do Q EMC', `/Artifact BMC\n${curves(100, 500)}\nEMC`].join('\n');
    const { doc } = await buildDoc(content, [{ role: 'P', mcid: 0 }, { role: 'Figure', mcid: 1 }]);
    expect(findHiddenDrawings(doc, 1)[0]?.host).toMatchObject({ kind: 'figure', mcids: [1] });
  });

  const STRAIGHT = Array.from({ length: 25 }, (_, i) => `${100 + i * 4} 500 m ${105 + i * 4} 506 l S`).join('\n');

  it('takes straight-line art when its P labels carry a /Figure content tag (a text-only Figure retagged in the tree)', async () => {
    const content = LABELLED.replace(curves(100, 500), STRAIGHT).replace(/\/P <<\/MCID ([12])>>/g, '/Figure <</MCID $1>>');
    const { doc } = await buildDoc(content, LABELLED_ELS);
    expect(findHiddenDrawings(doc, 1)[0]?.host).toMatchObject({ kind: 'labels-text', mcids: [1, 2] });
  });

  it('keeps a Caption over the art from counting as prose', async () => {
    const content = LABELLED + `\n/Caption <</MCID 3>> BDC BT /F1 8 Tf 100 503 Td (${'C'.repeat(40)}) Tj ET EMC`;
    const { doc } = await buildDoc(content, [...LABELLED_ELS, { role: 'Caption', mcid: 3 }]);
    expect(findHiddenDrawings(doc, 1)).toHaveLength(1);
  });

  it('takes a gradient fill inside the art\'s span as part of the drawing', async () => {
    const content = LABELLED.replace(`${curves(100, 500)}\nEMC`, `${curves(100, 500)}\nq 100 500 100 6 re W n /Sh0 sh Q\nEMC`);
    const { doc } = await buildDoc(content, LABELLED_ELS);
    expect(findHiddenDrawings(doc, 1)).toHaveLength(1);
  });

  it('ignores table cells beside the art', async () => {
    const { doc } = await buildDoc(LABELLED, [{ role: 'P', mcid: 0 }, { role: 'TD', mcid: 1 }, { role: 'TD', mcid: 2 }]);
    expect(findHiddenDrawings(doc, 1)).toEqual([]);
  });

  it('finds nothing for too few paths, straight lines only, no labels, prose over the art, or a span painting more', async () => {
    const cases: string[] = [
      LABELLED.replace(curves(100, 500), curves(100, 500, 10)),
      LABELLED.replace(curves(100, 500), Array.from({ length: 25 }, (_, i) => `${100 + i * 4} 500 m ${105 + i * 4} 506 l S`).join('\n')),
      [`/P <</MCID 0>> BDC\n${BODY}\nEMC`, `/Artifact BMC\n${curves(100, 500)}\nEMC`].join('\n'),
      LABELLED.replace('(AB)', `(${'B'.repeat(40)})`),
      LABELLED.replace(`${curves(100, 500)}\nEMC`, `${curves(100, 500)}\nBT /F1 8 Tf 400 700 Td (7) Tj ET\nEMC`),
    ];
    for (const content of cases) {
      const { doc } = await buildDoc(content, LABELLED_ELS);
      expect(findHiddenDrawings(doc, 1)).toEqual([]);
    }
  });
});

describe('fixHiddenDrawingAsFigure', () => {
  const issueFor = (doc: PDFDocument): AuditIssue => ({
    id: 'hd-1', source: 'pdf-structure', severity: 'serious', code: 'ARTIFACT-HIDES-DRAWING', message: 'm', pageNumber: 1,
    element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)),
  } as AuditIssue);

  it('wraps the art and its P labels into one Figure where the first label was', async () => {
    const { doc, refs, docRef } = await buildDoc(LABELLED, LABELLED_ELS);
    const issue = issueFor(doc);

    const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null);

    expect(r.success).toBe(true);
    const content = decodePageContent(doc, 1)!;
    expect(content).toContain('/Figure <</MCID 3>> BDC');
    expect(content).not.toContain('/Artifact BMC');
    const kids = kidsOf(doc, docRef);
    expect(kids.map((k) => k.objectNumber)).not.toContain(refs[1].objectNumber);
    expect(kids.map((k) => k.objectNumber)).not.toContain(refs[2].objectNumber);
    const fig = doc.context.lookup(kids[1]) as PDFDict;
    expect((fig.get(PDFName.of('S')) as PDFName).decodeText()).toBe('Figure');
    expect((fig.get(PDFName.of('K')) as PDFArray).asArray().map((k) => (k as PDFNumber).asNumber())).toEqual([3, 1, 2]);
    const arr = parentTreePageArray(doc, 1)!;
    for (const m of [1, 2, 3]) expect((arr.get(m) as PDFRef).objectNumber).toBe(kids[1].objectNumber);
    // run again: nothing left to wrap
    expect(findHiddenDrawings(doc, 1)).toEqual([]);
  });

  it('wraps two drawings that share their labels into one Figure', async () => {
    // two clusters 10 pt apart (x 100-201 and 211-312), the labels between them within both clusters' padding
    const content = [
      `/P <</MCID 0>> BDC\n${BODY}\nEMC`,
      `/Artifact BMC\n${curves(100, 500)}\nEMC`,
      `/Artifact BMC\n${curves(211, 500)}\nEMC`,
      '/P <</MCID 1>> BDC BT /F1 8 Tf 204 512 Td (AB) Tj ET EMC',
      '/P <</MCID 2>> BDC BT /F1 8 Tf 204 490 Td (CD) Tj ET EMC',
    ].join('\n');
    const { doc, docRef } = await buildDoc(content, LABELLED_ELS);
    expect(findHiddenDrawings(doc, 1)).toHaveLength(2);
    const issue = issueFor(doc);

    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(true);
    const kids = kidsOf(doc, docRef);
    expect(kids).toHaveLength(2);
    const fig = doc.context.lookup(kids[1]) as PDFDict;
    expect((fig.get(PDFName.of('K')) as PDFArray).asArray().map((k) => (k as PDFNumber).asNumber())).toEqual([3, 4, 1, 2]);
    expect(findHiddenDrawings(doc, 1)).toEqual([]);
  });

  it('adds the art to the labels\' text-only Figure', async () => {
    const content = LABELLED.replace('/P <</MCID 1>>', '/Figure <</MCID 1>>');
    const { doc, refs } = await buildDoc(content, [{ role: 'P', mcid: 0 }, { role: 'Figure', mcid: 1 }, { role: 'P', mcid: 2 }]);
    const issue = issueFor(doc);

    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(true);
    const k = (doc.context.lookup(refs[1]) as PDFDict).get(PDFName.of('K')) as PDFArray;
    expect(k.asArray().map((x) => (x as PDFNumber).asNumber())).toEqual([1, 3]);
    expect((parentTreePageArray(doc, 1)!.get(3) as PDFRef).objectNumber).toBe(refs[1].objectNumber);
  });

  it('declines, changing nothing, when a label element holds more than marked content', async () => {
    const { doc, refs } = await buildDoc(LABELLED, LABELLED_ELS);
    const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link' }));
    (doc.context.lookup(refs[1]) as PDFDict).set(PDFName.of('K'), doc.context.obj([PDFNumber.of(1), doc.context.obj({ Type: 'OBJR', Obj: annot })]));
    const issue = issueFor(doc);
    const before = decodePageContent(doc, 1);

    const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null);

    expect(r.success).toBe(false);
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('declines when the drawing no longer matches', async () => {
    const { doc } = await buildDoc(LABELLED, LABELLED_ELS);
    const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issueFor(doc), JSON.stringify([{ box: [0, 0, 1, 1], paints: 25 }]));
    expect(r.success).toBe(false);
  });
});

// Private validator steps, exercised directly (validateFromFile needs the whole parser mocked).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const validator = pdfStructureValidator as any;

describe('validator: ARTIFACT-HIDES-DRAWING', () => {
  it('reports the drawing once, with its key, and not again as an oversized complex span', async () => {
    const { doc } = await buildDoc(LABELLED, LABELLED_ELS);
    const hidden = validator.validateHiddenDrawings({ pdfLibDoc: doc });

    expect(hidden.issues).toHaveLength(1);
    expect(hidden.issues[0]).toMatchObject({ code: HIDDEN_DRAWING_CODE, pageNumber: 1, matterhornCheckpoint: '01-002' });
    expect(JSON.parse(hidden.issues[0].element)).toEqual(findHiddenDrawings(doc, 1).map(hiddenDrawingKey));
    expect(validator.validateArtifactSwallowsContent({ pdfLibDoc: doc })).toHaveLength(1);
    expect(validator.validateArtifactSwallowsContent({ pdfLibDoc: doc }, hidden.spanStartsByPage)).toHaveLength(0);
  });

  it('leaves out the same drawing recurring on three pages', async () => {
    const twice = await buildDoc(LABELLED, LABELLED_ELS, 2);
    expect(validator.validateHiddenDrawings({ pdfLibDoc: twice.doc }).issues).toHaveLength(2);
    const thrice = await buildDoc(LABELLED, LABELLED_ELS, 3);
    expect(validator.validateHiddenDrawings({ pdfLibDoc: thrice.doc }).issues).toHaveLength(0);
  });
});

describe('analysis: ARTIFACT-HIDES-DRAWING routing', () => {
  afterEach(() => vi.restoreAllMocks());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = aiAnalysisService as any;
  const CONFIG = { confidenceThreshold: 0.75, autoApplyHighConfidence: false } as AiRemediationConfig;

  async function routed(meaningful: boolean) {
    const { doc } = await buildDoc(LABELLED, LABELLED_ELS);
    const [issue] = validator.validateHiddenDrawings({ pdfLibDoc: doc }).issues;
    vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue('ZmFrZQ==');
    const vision = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { isMeaningfulDiagram: meaningful, description: 'a shape', confidence: 0.9 },
    } as never);
    const parsed = { isTagged: true, pages: [{}], parsedPdf: { pdfLibDoc: doc } };
    const res = await svc.dispatchIssue(issue, parsed, CONFIG, new Map(), new Map(), new Map());
    return { res, issue, vision, doc };
  }

  it('a confirmed drawing becomes hidden-drawing-figure-fix whose value the writer applies', async () => {
    const { res, issue, vision, doc } = await routed(true);

    expect(vision).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ suggestionType: 'hidden-drawing-figure-fix', applyMode: 'apply-to-pdf', requiresManualReview: true });
    expect(res.confidence).toBeLessThanOrEqual(0.7);
    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, res.value).success).toBe(true);
  });

  it('a decorative verdict goes to manual review, nothing to apply', async () => {
    const { res } = await routed(false);
    expect(res).toMatchObject({ suggestionType: 'artifact-unwrap-review', applyMode: 'guidance-only' });
  });
});

describe('review follow-ups', () => {
  /** A paths-only form drawing `n` curves, named Fm0 on page 1. */
  const addForm = (doc: PDFDocument, body = curves(0, 0, 25)): void => {
    const form = doc.context.register(doc.context.stream(body, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 110, 10] }));
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm0: form } }));
  };

  it('finds a drawing packaged in a form, counted by the form\'s own paints', async () => {
    const content = LABELLED.replace(curves(100, 500), 'q 1 0 0 1 100 500 cm /Fm0 Do Q');
    const { doc } = await buildDoc(content, LABELLED_ELS);
    addForm(doc);
    expect(findHiddenDrawings(doc, 1)[0]).toMatchObject({ paints: 25, host: { kind: 'labels-text' } });
  });

  it('does not count an inline image\'s bytes inside a form as paints', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    addForm(doc, `BI /W 34 /H 1 /BPC 8 /CS /G ID ${'S '.repeat(16)}c  EI`);
    expect(pageFormPaints(doc, 1)('Fm0')).toMatchObject({ paints: 0, curves: false });
  });

  it('resolves a named-property sequence\'s MCID before excluding the Artifact inside it', () => {
    const c = `/Figure /Pr0 BDC\n/Artifact BMC\n${curves(100, 500)}\nEMC\nEMC`;
    expect(findOversizedArtifactSpans(c)).toHaveLength(0); // unresolved: may carry an MCID
    expect(findOversizedArtifactSpans(c, undefined, undefined, new Map([['Pr0', 4]]))).toHaveLength(0);
    expect(findOversizedArtifactSpans(c, undefined, undefined, new Map([['Pr0', null]]))).toHaveLength(1);
  });

  it('reports what a span nests', () => {
    const c = `/Artifact BMC /Span BMC BT (x) Tj ET EMC /Artifact BMC 0 0 m 1 1 l S EMC EMC`;
    const [span] = findOversizedArtifactSpans(c, -1);
    expect(nestedSpanContent(c, span)).toEqual({ artifact: true, text: true });
    const flat = `/Artifact BMC BT (x) Tj ET EMC`;
    expect(nestedSpanContent(flat, findOversizedArtifactSpans(flat, -1)[0])).toEqual({ artifact: false, text: false });
  });

  it('declines art under a nested Artifact (the inner one would stay)', async () => {
    const content = LABELLED.replace(`/Artifact BMC\n${curves(100, 500)}\nEMC`, `/Artifact BMC\n/Artifact BMC\n${curves(100, 500)}\nEMC\nEMC`);
    const { doc } = await buildDoc(content, LABELLED_ELS);
    expect(findHiddenDrawings(doc, 1)).toEqual([]);
  });

  it('ignores art far off the page without looping on huge coordinates', async () => {
    const content = LABELLED.replace(curves(100, 500), curves(1e20, 500));
    const { doc } = await buildDoc(content, LABELLED_ELS);
    expect(findHiddenDrawings(doc, 1)).toEqual([]);
  });

  it('gives one span to one drawing when two clusters share it', async () => {
    // two clusters 10 pt apart in ONE Artifact span, labels between them
    const content = [
      `/P <</MCID 0>> BDC\n${BODY}\nEMC`,
      `/Artifact BMC\n${curves(100, 500)}\n${curves(211, 500)}\nEMC`,
      '/P <</MCID 1>> BDC BT /F1 8 Tf 204 512 Td (AB) Tj ET EMC',
      '/P <</MCID 2>> BDC BT /F1 8 Tf 204 490 Td (CD) Tj ET EMC',
    ].join('\n');
    const { doc } = await buildDoc(content, LABELLED_ELS);
    const found = findHiddenDrawings(doc, 1);
    expect(found).toHaveLength(1);
    expect(found[0].paints).toBe(50);
    const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(found.map(hiddenDrawingKey)) } as AuditIssue;
    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(true);
    expect(decodePageContent(doc, 1)!.match(/\/Figure <</g)).toHaveLength(1);
  });

  it('declines a label element whose bare MCIDs belong to another page', async () => {
    const { doc, refs } = await buildDoc(LABELLED, LABELLED_ELS);
    const other = doc.addPage([600, 800]);
    (doc.context.lookup(refs[1]) as PDFDict).set(PDFName.of('Pg'), other.ref);
    const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)) } as AuditIssue;
    const before = decodePageContent(doc, 1);
    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(false);
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('adds art to a Figure on another page as MCRs for this page, keeping an indirect /K array', async () => {
    const content = [`/P <</MCID 0>> BDC\n${BODY}\nEMC`, '/Figure <</MCID 1>> BDC q 200 0 0 100 90 460 cm /Im0 Do Q EMC', `/Artifact BMC\n${curves(100, 500)}\nEMC`].join('\n');
    const { doc, refs } = await buildDoc(content, [{ role: 'P', mcid: 0 }, { role: 'Figure', mcid: 1 }]);
    const other = doc.addPage([600, 800]);
    const fig = doc.context.lookup(refs[1]) as PDFDict;
    const page1 = doc.getPage(0).ref;
    fig.set(PDFName.of('Pg'), other.ref);
    const kArr = doc.context.obj([doc.context.obj({ Type: 'MCR', Pg: page1, MCID: 1 })]);
    fig.set(PDFName.of('K'), doc.context.register(kArr));
    const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)) } as AuditIssue;

    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(true);
    expect(fig.get(PDFName.of('K'))).toBeInstanceOf(PDFRef);
    expect(kArr.size()).toBe(2);
    const added = kArr.get(1) as PDFDict;
    expect((added.get(PDFName.of('Pg')) as PDFRef).objectNumber).toBe(page1.objectNumber);
    expect((added.get(PDFName.of('MCID')) as PDFNumber).asNumber()).toBe(2);
  });

  it('declines a label element carrying replacement text, or owning an MCID it would not move', async () => {
    for (const shape of ['actualtext', 'unplaced'] as const) {
      const { doc, refs } = await buildDoc(LABELLED, LABELLED_ELS);
      const el = doc.context.lookup(refs[1]) as PDFDict;
      if (shape === 'actualtext') el.set(PDFName.of('ActualText'), PDFString.of('x'));
      else el.set(PDFName.of('K'), doc.context.obj([PDFNumber.of(1), PDFNumber.of(7)]));
      const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)) } as AuditIssue;
      const before = decodePageContent(doc, 1);
      const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null);
      expect(r.success, shape).toBe(false);
      expect(decodePageContent(doc, 1)).toBe(before);
      expect(el.get(PDFName.of('P'))).toBeDefined();
    }
  });

  it('declines when an ancestor of a label carries replacement text', async () => {
    const { doc, docRef } = await buildDoc(LABELLED, LABELLED_ELS);
    (doc.context.lookup(docRef) as PDFDict).set(PDFName.of('ActualText'), PDFString.of('x'));
    const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)) } as AuditIssue;
    const before = decodePageContent(doc, 1);
    expect(pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null).success).toBe(false);
    expect(decodePageContent(doc, 1)).toBe(before);
  });

  it('declines a page whose content is only partly decodable (the rewrite would drop the rest)', async () => {
    const { doc } = await buildDoc(LABELLED, LABELLED_ELS);
    const issue = { id: 'x', code: HIDDEN_DRAWING_CODE, pageNumber: 1, element: JSON.stringify(findHiddenDrawings(doc, 1).map(hiddenDrawingKey)) } as AuditIssue;
    const node = doc.getPage(0).node;
    node.set(PDFName.of('Contents'), doc.context.obj([node.get(PDFName.of('Contents')) as PDFRef, PDFRef.of(99999, 0)]));
    const r = pdfStructureWriterService.fixHiddenDrawingAsFigure(doc, issue, issue.element ?? null);
    expect(r.success).toBe(false);
    expect(r.error).toContain('partly decodable');
  });

  it('sees a nested Artifact after a comment', () => {
    const c = `/Artifact BMC % note\n/Artifact BMC 0 0 m 1 1 l S EMC EMC`;
    expect(nestedSpanContent(c, findOversizedArtifactSpans(c, -1)[0]).artifact).toBe(true);
  });

  it('keys the same drawing geometry on two pages apart', () => {
    const a = { id: 'a', code: HIDDEN_DRAWING_CODE, element: '[{"box":[1,2,3,4],"paints":25}]', pageNumber: 3 } as AuditIssue;
    const b = { ...a, id: 'b', pageNumber: 4 };
    expect(buildSuggestionCacheKey(a)).not.toBe(buildSuggestionCacheKey(b));
    expect(buildIssueFingerprint(a)).not.toBe(buildIssueFingerprint(b));
    expect(buildIssueFingerprint(a)).toContain('_p3');
  });
});
