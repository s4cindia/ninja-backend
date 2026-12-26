/**
 * The path-only decline uses either test: the Figure's own content, or the
 * path-only classifier's 'drawing' verdict. AI mocked, all content invented.
 * - drawing art inside a nested Artifact (the classifier reads it, the own
 *   content test leaves it out) over another element's photo: declined at
 *   the improvement step; standing alone, not;
 * - a Figure whose own content paints nothing is dropped as empty, unless the
 *   classifier reads the art in its nested Artifact as a drawing: then it is
 *   kept and goes to a person. A nested-Artifact icon is dropped as before;
 * - pattern-filled shapes, and a Figure whose child carries /Alt (both no
 *   verdict from the classifier): handled as before, by the own content test.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFNull, PDFString, type PDFObject, type PDFRef } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { isPathOnly } from '../../../../src/services/pdf/figure-own-content';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { classifyPathOnlyFigure } from '../../../../src/services/pdf/path-only-figure-classifier';
import { aiAnalysisService, PATH_ONLY_FIGURE_GUIDANCE, NESTED_ARTIFACT_DRAWING_GUIDANCE } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

const svc = aiAnalysisService as any;

afterEach(() => vi.restoreAllMocks());

/**
 * One page with an Image XObject Im0, `content` as its stream, and a Figure
 * over MCID 0 (with `childAlt`, plus a child element carrying that /Alt
 * over MCID 2). `elements` tags other MCIDs (MCID -> role) under the
 * Document, reachable through a ParentTree as the classifier reads them.
 */
async function pageDoc(content: string, options: { childAlt?: string; elements?: Record<number, string> } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.node.setXObject(PDFName.of('Im0'), doc.context.register(doc.context.flateStream(new Uint8Array(100), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
  writePageContent(doc, 1, content);
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: [0], Pg: page.ref }));
  const figure = doc.context.lookup(figureRef) as PDFDict;
  if (options.childAlt !== undefined) {
    const childRef = doc.context.register(doc.context.obj({ S: PDFName.of('Span'), K: [2], Pg: page.ref, P: figureRef, Alt: PDFString.of(options.childAlt) }));
    figure.set(PDFName.of('K'), doc.context.obj([0, childRef]));
  }
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
  figure.set(PDFName.of('P'), documentRef);
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef });
  if (options.elements) {
    const byMcid: PDFObject[] = [figureRef];
    const kids: PDFObject[] = [figureRef];
    for (const [mcid, role] of Object.entries(options.elements)) {
      const ref = doc.context.register(doc.context.obj({ S: PDFName.of(role), K: [Number(mcid)], Pg: page.ref, P: documentRef }));
      while (byMcid.length <= Number(mcid)) byMcid.push(PDFNull);
      byMcid[Number(mcid)] = ref;
      kids.push(ref);
    }
    (doc.context.lookup(documentRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(kids));
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    root.set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, doc.context.obj(byMcid)] }));
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  return { doc, figureRef: figureRef as PDFRef };
}

/** A grid of 25 crossing lines from (10,10) to (300,300): more paths than a frame, so the classifier calls it a drawing. */
const GRID = [
  ...Array.from({ length: 13 }, (_, i) => `10 ${10 + i * 24} m 300 ${10 + i * 24} l S`),
  ...Array.from({ length: 12 }, (_, i) => `${10 + i * 26} 10 m ${10 + i * 26} 300 l S`),
].join('\n');
const NESTED_ARTIFACT_DRAWING = `/Figure <</MCID 0 >>BDC\n/Artifact BMC\n${GRID}\nEMC\nEMC\n`;
const PHOTO_UNDER = '/Figure <</MCID 1 >>BDC\nq 270 0 0 270 20 20 cm /Im0 Do Q\nEMC\n';
const PATTERN_SHAPES = '/Figure <</MCID 0 >>BDC\n/Pattern cs /P0 scn 10 10 290 290 re f\nEMC\n';
const FRAME = '/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l 300 300 l 10 300 l s\nEMC\n';
/** The child's own mark: a short stroke inside the frame. */
const CHILD_MARK = '/Span <</MCID 2 >>BDC\n150 150 m 160 160 l S\nEMC\n';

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

const issue = (code = 'MATTERHORN-13-001'): AuditIssue =>
  ({ id: 'pdf-figure-structtree-1', source: 'pdf-figure-structtree', severity: 'critical', code, message: 'm', category: 'alt-text', pageNumber: 1, element: 'figure_p1_mc0', boundingBox: { x: 10, y: 500, width: 290, height: 290 } }) as AuditIssue;
const run = async (doc: PDFDocument, code?: string) => {
  const parsed = { parsedPdf: { pdfLibDoc: doc }, pages: [{}] } as unknown as PdfParseResult;
  return svc.dispatchIssue(issue(code), parsed, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);
};
const drafted = { suggestionType: 'alt-text', value: 'A grid of crossing lines', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };
const draftingMocks = () => {
  vi.spyOn(svc, 'figureImageFor').mockResolvedValue({ id: 'page_render_p1', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' });
  return vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
};
const expectDeclined = (res: any) => {
  expect(res.value).toBeUndefined();
  expect(res.applyMode).toBe('guidance-only');
  expect(res.requiresManualReview).toBe(true);
  expect(res.guidance).toBe(PATH_ONLY_FIGURE_GUIDANCE);
};

describe('a drawing inside a nested Artifact: path-only by the classifier, not by the own content test', () => {
  it('the two tests disagree on it, as the hook expects', async () => {
    const { doc, figureRef } = await pageDoc(NESTED_ARTIFACT_DRAWING + PHOTO_UNDER);
    expect(isPathOnly(pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0'))).toBe(false);
    const verdict = classifyPathOnlyFigure(doc, figureRef);
    expect(verdict?.decorative).toBe(false);
    expect(verdict?.kind).toBe('drawing');
  });

  it('the drafting step keeps it (not dropped as empty) and sends it to a person, with no crop drafted', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    const crop = vi.spyOn(svc, 'figureImageFor');
    const res = await run((await pageDoc(NESTED_ARTIFACT_DRAWING + PHOTO_UNDER)).doc);
    expect(res.suggestionType).toBe('alt-text');
    expect(res.guidance).toBe(NESTED_ARTIFACT_DRAWING_GUIDANCE);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.value).toBeUndefined();
    expect(analyze).not.toHaveBeenCalled();
    expect(crop).not.toHaveBeenCalled();
  });

  it('over another element\'s photo, the improvement step declines it, with no crop drafted', async () => {
    const crop = vi.spyOn(svc, 'figureImageFor');
    const improve = vi.spyOn(svc, 'analyzeAltTextImprovement');
    const res = await run((await pageDoc(NESTED_ARTIFACT_DRAWING + PHOTO_UNDER)).doc, 'ALT-TEXT-QUALITY');
    expect(res.suggestionType).toBe('alt-text-improvement');
    expectDeclined(res);
    expect(improve).not.toHaveBeenCalled();
    expect(crop).not.toHaveBeenCalled();
  });

  it('standing alone, the improvement step does not decline it', async () => {
    const res = await run((await pageDoc(NESTED_ARTIFACT_DRAWING)).doc, 'ALT-TEXT-QUALITY');
    expect(res?.guidance).not.toBe(PATH_ONLY_FIGURE_GUIDANCE);
  });
});

describe('no classifier verdict: handled by the own content test, as before', () => {
  it('pattern-filled shapes over another element\'s photo: still declined', async () => {
    const { doc } = await pageDoc(PATTERN_SHAPES + PHOTO_UNDER);
    expect(isPathOnly(pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0'))).toBe(true);
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run(doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a frame whose child element carries /Alt, over another element\'s photo: still declined', async () => {
    const { doc, figureRef } = await pageDoc(FRAME + CHILD_MARK + PHOTO_UNDER, { childAlt: 'Outline of a square' });
    expect(isPathOnly(pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0'))).toBe(true);
    expect(classifyPathOnlyFigure(doc, figureRef)).toBeNull();
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run(doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('each standing alone: drafted as before', async () => {
    const analyze = draftingMocks();
    await run((await pageDoc(PATTERN_SHAPES)).doc);
    await run((await pageDoc(FRAME + CHILD_MARK, { childAlt: 'Outline of a square' })).doc);
    expect(analyze).toHaveBeenCalledTimes(2);
  });
});

/** Body text far from the art, so the page has a body size the classifier can measure. */
const BODY = '/P <</MCID 7 >>BDC\nBT /F1 10 Tf 1 0 0 1 60 700 Tm (The channel carries water from the upper reservoir down to the mill)Tj 0 -14 Td (and returns it to the river below the lower sluice and the old bridge)Tj 0 -14 Td (where the banks are lined with stone set by hand along the bend)Tj ET\nEMC\n';

describe('the empty-Figure drop: a nested-Artifact drawing is kept, a nested-Artifact icon is not', () => {
  // Six lines boxing two labels of another element: a labelled drawing.
  const LABELLED = '/Figure <</MCID 0 >>BDC\n/Artifact BMC\n' +
    '40 300 m 260 300 l S\n40 400 m 260 400 l S\n40 300 m 40 400 l S\n260 300 m 260 400 l S\n150 300 m 150 400 l S\n40 350 m 260 350 l S\n' +
    'EMC\nEMC\n' +
    '/P <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 60 370 Tm (Intake)Tj 1 0 0 1 170 320 Tm (Outflow)Tj ET\nEMC\n';
  // A 10 pt square beside a 16 pt heading.
  const ICON = '/Figure <</MCID 0 >>BDC\n/Artifact BMC\n40 500 10 10 re f\nEMC\nEMC\n' +
    '/H1 <</MCID 1 >>BDC\nBT /F1 16 Tf 1 0 0 1 56 500 Tm (Water rights)Tj ET\nEMC\n';

  // The labels and the body text are P elements; the heading beside the icon is an H1.
  const LABEL_TAGS = { elements: { 1: 'P', 7: 'P' } };
  const ICON_TAGS = { elements: { 1: 'H1', 7: 'P' } };

  it('the classifier calls one a drawing and the other decorative', async () => {
    const labelled = await pageDoc(LABELLED + BODY, LABEL_TAGS);
    const labelledVerdict = classifyPathOnlyFigure(labelled.doc, labelled.figureRef);
    expect(labelledVerdict?.decorative).toBe(false);
    expect(labelledVerdict?.kind).toBe('drawing');
    const icon = await pageDoc(ICON + BODY, ICON_TAGS);
    expect(classifyPathOnlyFigure(icon.doc, icon.figureRef)?.decorative).toBe(true);
  });

  it('a nested-Artifact labelled drawing: kept and sent to a person', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    const res = await run((await pageDoc(LABELLED + BODY, LABEL_TAGS)).doc);
    expect(res.suggestionType).toBe('alt-text');
    expect(res.guidance).toBe(NESTED_ARTIFACT_DRAWING_GUIDANCE);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a nested-Artifact icon: dropped as empty, as before', async () => {
    const res = await run((await pageDoc(ICON + BODY, ICON_TAGS)).doc);
    expect(res.suggestionType).toBe('drop-empty-figure-fix');
  });

  it('a Figure with nothing at all inside: dropped as before', async () => {
    const res = await run((await pageDoc('/Figure <</MCID 0 >>BDC\nEMC\n' + BODY)).doc);
    expect(res.suggestionType).toBe('drop-empty-figure-fix');
  });
});
