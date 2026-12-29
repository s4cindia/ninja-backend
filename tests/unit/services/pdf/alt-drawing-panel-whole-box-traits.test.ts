/**
 * Three alt-text drafting rules. AI mocked, all content invented.
 * - A real drawing (the path-only classifier's many-paths drawing) whose box
 *   lies only over its own panel's text is drafted, not declined. A drawing
 *   over another element's photo, a drawing over text that runs on past its
 *   box (on this page, inside a Form, or onto the next), and a frame (a handful of paths)
 *   over its panel's text are declined.
 * - A Figure whose labels and arrows reach well past its raster is drafted
 *   from its whole region; a photo with a credit line, or a Figure on a
 *   rotated or cropped page, keeps its raster box.
 *   When that crop fails and the raster alone is judged decorative, the
 *   result still goes to review.
 * - A Figure a drawing fragment joined is drafted from a render of the whole
 *   Figure even when the fragment lies wholly over its image; when that
 *   render fails it goes to manual review, never drafted from the image.
 * - Judging an existing alt, one image or a multi-panel group, reads the caption
 *   and nearby page text; drafting prompts with no page text name no trait. With none,
 *   a protected trait the alt states goes to review rather than a rewrite.
 * - Every prompt that describes or judges a picture says never to guess a
 *   person's protected traits unless the page states them.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFNull, PDFBool, degrees, type PDFObject, type PDFRef } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfStructureWriterService, NINJA_FRAGMENT_JOINED } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { classifyPathOnlyFigure } from '../../../../src/services/pdf/path-only-figure-classifier';
import {
  aiAnalysisService,
  figureCropPlan,
  figureOwnCaptionMcids,
  joinedRenderMissing,
  JOINED_FIGURE_RENDER_FAILED_GUIDANCE,
  PATH_ONLY_FIGURE_GUIDANCE,
  PARTIAL_REGION_GUIDANCE,
  PARTIAL_REGION_DECORATIVE_GUIDANCE,
  PARTIAL_REGION_SLIVER_GUIDANCE,
  PROTECTED_TRAITS_RULE,
  PROTECTED_TRAIT_UNCHECKED_GUIDANCE,
  PROTECTED_TRAIT_REWRITE_GUIDANCE,
  protectedTraitsDraftPrompt,
  mentionsProtectedTrait,
} from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

const svc = aiAnalysisService as any;

afterEach(() => vi.restoreAllMocks());

const PAGE_HEIGHT = 800;

/**
 * One 600 x 800 page with an Image XObject Im0 and `content` as its stream: a
 * Figure over `figureMcids`, and `elements` (each a role over its MCIDs) under
 * the Document, all reachable through the page's ParentTree. An element with
 * `nextPage` also holds an MCID of a second page (0, or the number given), as
 * text continued there.
 */
async function pageDoc(content: string, elements: Array<{ role: string; mcids: number[]; nextPage?: boolean | number }> = [], figureMcids: number[] = [0]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, PAGE_HEIGHT]);
  page.node.setXObject(PDFName.of('Im0'), doc.context.register(doc.context.flateStream(new Uint8Array(100), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
  writePageContent(doc, 1, content);
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: figureMcids, Pg: page.ref }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
  (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
  const byMcid: PDFObject[] = [];
  const put = (mcid: number, ref: PDFRef) => {
    while (byMcid.length <= mcid) byMcid.push(PDFNull);
    byMcid[mcid] = ref;
  };
  for (const m of figureMcids) put(m, figureRef);
  const kids: PDFObject[] = [figureRef];
  let nextPage: ReturnType<PDFDocument['addPage']> | undefined;
  for (const el of elements) {
    const elKids: PDFObject[] = el.mcids.map((m) => doc.context.obj(m));
    if (el.nextPage !== undefined && el.nextPage !== false) {
      nextPage ??= doc.addPage([600, PAGE_HEIGHT]);
      elKids.push(doc.context.obj({ Type: PDFName.of('MCR'), Pg: nextPage.ref, MCID: el.nextPage === true ? 0 : el.nextPage }));
    }
    const ref = doc.context.register(doc.context.obj({ S: PDFName.of(el.role), K: elKids, Pg: page.ref, P: documentRef }));
    for (const m of el.mcids) put(m, ref);
    kids.push(ref);
  }
  (doc.context.lookup(documentRef) as PDFDict).set(PDFName.of('K'), doc.context.obj(kids));
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef, ParentTree: doc.context.obj({ Nums: [0, doc.context.obj(byMcid)] }) });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  return { doc, figureRef: figureRef as PDFRef };
}

/** A line of 10 pt text with its own MCID, starting at (x, y). */
const line = (tag: string, mcid: number, x: number, y: number, text: string) =>
  `/${tag} <</MCID ${mcid} >>BDC\nBT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${text})Tj ET\nEMC\n`;

/** Body text far from the art, so the page has a body size the classifier can measure. */
const BODY = '/P <</MCID 7 >>BDC\nBT /F1 10 Tf 1 0 0 1 60 740 Tm (The channel carries water from the upper reservoir down to the mill)Tj 0 -14 Td (and returns it to the river below the lower sluice and the old bridge)Tj 0 -14 Td (where the banks are lined with stone set by hand along the bend)Tj ET\nEMC\n';
const BODY_EL = { role: 'P', mcids: [7] };

/** 45 crossing lines over x 40..355, y 300..520: a drawing of many paths. */
const GRID_PATHS = [
  ...Array.from({ length: 23 }, (_, i) => `40 ${300 + i * 10} m 355 ${300 + i * 10} l S`),
  ...Array.from({ length: 22 }, (_, i) => `${40 + i * 15} 300 m ${40 + i * 15} 520 l S`),
].join('\n');
const DRAWING = `/Figure <</MCID 0 >>BDC\n${GRID_PATHS}\nEMC\n`;
/** A double frame of eight lines around the same box: more than a backdrop, fewer than a drawing's many paths. */
const FRAME = '/Figure <</MCID 0 >>BDC\n' +
  '40 300 m 355 300 l S\n355 300 m 355 520 l S\n355 520 m 40 520 l S\n40 520 m 40 300 l S\n' +
  '44 304 m 351 304 l S\n351 304 m 351 516 l S\n351 516 m 44 516 l S\n44 516 m 44 304 l S\nEMC\n';

/** Two numbered steps set inside the box, each its own list body. */
const STEPS = line('LBody', 1, 60, 480, 'First fold the sheet along the marked line and press it flat') +
  line('LBody', 2, 60, 460, 'Then turn it over and fold the two corners in to meet the centre');
const STEP_ELS = [{ role: 'LBody', mcids: [1] }, { role: 'LBody', mcids: [2] }];
/** One paragraph with two lines inside the box and one far below it. */
const FLOWING = '/P <</MCID 3 >>BDC\nBT /F1 10 Tf 1 0 0 1 60 480 Tm (The paragraph begins inside the drawn box and keeps going)Tj 0 -20 Td (on the next line, which is still inside the same drawn box)Tj ET\nEMC\n' +
  line('P', 4, 60, 200, 'and it ends here, well below the box, in the column of text');
const FLOWING_EL = [{ role: 'P', mcids: [3, 4] }];
/** Another element's photo under the drawing. */
const PHOTO_UNDER = '/Figure <</MCID 5 >>BDC\nq 150 0 0 150 100 330 cm /Im0 Do Q\nEMC\n';
const PHOTO_EL = { role: 'Figure', mcids: [5] };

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

const issue = (code = 'MATTERHORN-13-001', boundingBox?: AuditIssue['boundingBox']): AuditIssue =>
  ({ id: 'pdf-figure-structtree-1', source: 'pdf-figure-structtree', severity: 'critical', code, message: 'm', category: 'alt-text', pageNumber: 1, element: 'figure_p1_mc0', boundingBox }) as AuditIssue;
const run = async (doc: PDFDocument, code?: string, imageById = new Map<string, ImageInfo>(), boundingBox?: AuditIssue['boundingBox']) => {
  const parsed = { parsedPdf: { pdfLibDoc: doc }, pages: [{}] } as unknown as PdfParseResult;
  return svc.dispatchIssue(issue(code, boundingBox), parsed, CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined, new Map());
};
const drafted = { suggestionType: 'alt-text', value: 'A folding diagram', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };
const draftingMocks = () => {
  const crop = vi.spyOn(svc, 'figureImageFor').mockResolvedValue({ id: 'page_render_p1', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' });
  const analyze = vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
  return { crop, analyze };
};
const expectDeclined = (res: any) => {
  expect(res.value).toBeUndefined();
  expect(res.applyMode).toBe('guidance-only');
  expect(res.requiresManualReview).toBe(true);
  expect(res.guidance).toBe(PATH_ONLY_FIGURE_GUIDANCE);
};

describe('a real drawing over its own panel\'s text is drafted; frames and other content are still declined', () => {
  it('the classifier calls the grid a many-paths drawing, and the frame a drawing without that signal', async () => {
    const grid = await pageDoc(DRAWING + STEPS + BODY, [...STEP_ELS, BODY_EL]);
    const gridVerdict = classifyPathOnlyFigure(grid.doc, grid.figureRef);
    expect(gridVerdict?.decorative).toBe(false);
    expect(gridVerdict?.clusters.some((c) => c.kind === 'drawing' && c.signals.includes('many-paths'))).toBe(true);
    const frame = await pageDoc(FRAME + STEPS + BODY, [...STEP_ELS, BODY_EL]);
    const frameVerdict = classifyPathOnlyFigure(frame.doc, frame.figureRef);
    expect(frameVerdict?.decorative).toBe(false);
    expect(frameVerdict?.clusters.some((c) => c.signals.includes('many-paths'))).toBe(false);
  });

  it('figureOverlap: steps wholly inside the box are the panel\'s text; a paragraph that runs on past it is not', async () => {
    const own = await pageDoc(DRAWING + STEPS + BODY, [...STEP_ELS, BODY_EL]);
    expect(pdfStructureWriterService.figureOverlap(own.doc, 'figure_p1_mc0')).toEqual({ covers: true, coversImage: false, textRuns: 2, textWhollyInside: true });
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(own.doc, 'figure_p1_mc0')).toBe(true);
    const flowing = await pageDoc(DRAWING + FLOWING + BODY, [...FLOWING_EL, BODY_EL]);
    const overlap = pdfStructureWriterService.figureOverlap(flowing.doc, 'figure_p1_mc0');
    expect(overlap?.covers).toBe(true);
    expect(overlap?.textWhollyInside).toBe(false);
  });

  it('a drawing over its own steps: drafted from a crop at the drafting step', async () => {
    const { crop, analyze } = draftingMocks();
    const res = await run((await pageDoc(DRAWING + STEPS + BODY, [...STEP_ELS, BODY_EL])).doc);
    expect(res).toEqual(drafted);
    expect(crop).toHaveBeenCalledTimes(1);
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it('a drawing over its own steps: not declined at the improvement step either', async () => {
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue({ id: 'page_render_p1', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' });
    const improve = vi.spyOn(svc, 'analyzeAltTextImprovement').mockResolvedValue({ suggestionType: 'alt-text-improvement', value: 'A folding diagram', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });
    const res = await run((await pageDoc(DRAWING + STEPS + BODY, [...STEP_ELS, BODY_EL])).doc, 'ALT-TEXT-QUALITY');
    expect(res?.guidance).not.toBe(PATH_ONLY_FIGURE_GUIDANCE);
    expect(improve).toHaveBeenCalledTimes(1);
  });

  it('a drawing over text that runs on past its box: still declined', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run((await pageDoc(DRAWING + FLOWING + BODY, [...FLOWING_EL, BODY_EL])).doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a drawing over panel text where one element goes on inside a Form XObject: declined', async () => {
    // The second step's element also holds MCID 3, whose text sits in a Form below the drawing.
    const FORM_TEXT = '/LBody <</MCID 3 >>BDC\n/Fm0 Do\nEMC\n';
    const { doc } = await pageDoc(DRAWING + STEPS + FORM_TEXT + BODY, [STEP_ELS[0], { role: 'LBody', mcids: [2, 3] }, BODY_EL]);
    const form = doc.context.stream('BT /F1 10 Tf 1 0 0 1 60 200 Tm (and then turn it over)Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, PAGE_HEIGHT] });
    doc.getPage(0).node.setXObject(PDFName.of('Fm0'), doc.context.register(form));
    const overlap = pdfStructureWriterService.figureOverlap(doc, 'figure_p1_mc0');
    expect(overlap?.covers).toBe(true);
    expect(overlap?.textWhollyInside).toBe(false);
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run(doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a drawing over panel text where one element continues onto the next page: declined', async () => {
    const continued = [STEP_ELS[0], { ...STEP_ELS[1], nextPage: true }, BODY_EL];
    const { doc } = await pageDoc(DRAWING + STEPS + BODY, continued);
    const overlap = pdfStructureWriterService.figureOverlap(doc, 'figure_p1_mc0');
    expect(overlap?.covers).toBe(true);
    expect(overlap?.textWhollyInside).toBe(false);
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run(doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a drawing over another element\'s photo, even with its own steps: still declined', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run((await pageDoc(DRAWING + PHOTO_UNDER + STEPS + BODY, [PHOTO_EL, ...STEP_ELS, BODY_EL])).doc));
    expect(analyze).not.toHaveBeenCalled();
  });

  it('a frame of a handful of paths over its panel\'s text: still declined', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    expectDeclined(await run((await pageDoc(FRAME + STEPS + BODY, [...STEP_ELS, BODY_EL])).doc));
    expect(analyze).not.toHaveBeenCalled();
  });
});

/** Device box -> AuditIssue box (top-left page coordinates). */
const topLeft = (minX: number, minY: number, maxX: number, maxY: number): NonNullable<AuditIssue['boundingBox']> =>
  ({ x: minX, y: PAGE_HEIGHT - maxY, width: maxX - minX, height: maxY - minY, pageWidth: 600, pageHeight: PAGE_HEIGHT });

const raster = (box: NonNullable<AuditIssue['boundingBox']>): ImageInfo => ({
  id: 'figure_p1_mc0',
  pageNumber: 1,
  index: 0,
  position: { x: box.x, y: box.y, width: box.width, height: box.height },
  dimensions: { width: 10, height: 10 },
  format: 'png',
  colorSpace: 'DeviceGray',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
});

// A 100 x 70 raster at the centre, with labels and arrows of the same Figure all around it.
const RASTER_BOX = topLeft(250, 400, 350, 470);
const RASTER = '/Figure <</MCID 0 >>BDC\nq 100 0 0 70 250 400 cm /Im0 Do Q\nEMC\n';
const LABELS = '/Figure <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 60 560 Tm (North)Tj 1 0 0 1 480 560 Tm (East)Tj 1 0 0 1 60 300 Tm (South)Tj 1 0 0 1 480 300 Tm (West)Tj ET\nEMC\n';
const ARROWS = '/Figure <</MCID 2 >>BDC\n90 550 m 250 470 l S\n500 550 m 350 470 l S\n90 310 m 250 400 l S\n500 310 m 350 400 l S\nEMC\n';
const DIAGRAM = RASTER + LABELS + ARROWS;

describe('a Figure drawn well past its raster is drafted from its whole region', () => {
  // A 300 x 300 photo with a short credit line of the same Figure just below it.
  const PHOTO_BOX = topLeft(100, 300, 400, 600);
  const PHOTO_WITH_CREDIT = '/Figure <</MCID 0 >>BDC\nq 300 0 0 300 100 300 cm /Im0 Do Q\nEMC\n' +
    '/Figure <</MCID 1 >>BDC\nBT /F1 6 Tf 1 0 0 1 300 292 Tm (Photo: A. Person)Tj ET\nEMC\n';

  it('figureCropPlan: the diagram\'s labels and arrows widen the crop to the whole Figure', async () => {
    const { doc } = await pageDoc(DIAGRAM, [], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(true);
    expect(plan.preferCrop).toBe(true);
    const box = plan.cropIssue.boundingBox!;
    expect(box.x).toBeLessThanOrEqual(60);
    expect(box.x + box.width).toBeGreaterThanOrEqual(480);
    expect(box.y).toBeLessThanOrEqual(PAGE_HEIGHT - 560);
    expect(box.y + box.height).toBeGreaterThanOrEqual(PAGE_HEIGHT - 310);
  });

  it('figureCropPlan: on a rotated page, or one cropped from its MediaBox, the raster box is kept', async () => {
    const rotated = (await pageDoc(DIAGRAM, [], [0, 1, 2])).doc;
    rotated.getPage(0).setRotation(degrees(90));
    const cropped = (await pageDoc(DIAGRAM, [], [0, 1, 2])).doc;
    cropped.getPage(0).setCropBox(20, 20, 560, 760);
    for (const doc of [rotated, cropped]) {
      expect(pdfStructureWriterService.figureOwnRegion(doc, 'figure_p1_mc0')).toBeNull();
      const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
      expect(plan.region).toBeFalsy();
      expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
    }
  });

  it('figureCropPlan: a photo with a credit line keeps its raster box', async () => {
    const { doc } = await pageDoc(PHOTO_WITH_CREDIT, [], [0, 1]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', PHOTO_BOX), raster(PHOTO_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.cropIssue.boundingBox).toEqual(PHOTO_BOX);
  });

  it('figureCropPlan: a Figure with no raster, raised with one MCID\'s box, is cropped to all of its MCIDs', async () => {
    const twoParts = '/Figure <</MCID 0 >>BDC\n60 600 m 160 700 l S\nEMC\n/Figure <</MCID 1 >>BDC\n400 100 m 500 200 l S\nEMC\n';
    const { doc } = await pageDoc(twoParts, [], [0, 1]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', topLeft(60, 600, 160, 700)), undefined, new Map());
    expect(plan.region).toBe(true);
    const box = plan.cropIssue.boundingBox!;
    expect(box.x).toBeLessThanOrEqual(60);
    expect(box.x + box.width).toBeGreaterThanOrEqual(500);
  });

  it('figureCropPlan: a raster Figure with another element\'s paragraph inside its region keeps the raster', async () => {
    // Two lines of a body paragraph set inside the diagram's region, clear of the raster itself.
    const para = '/P <</MCID 3 >>BDC\nBT /F1 10 Tf 1 0 0 1 70 520 Tm (A paragraph of the body set between the labels)Tj 0 -14 Td (and its second line, still inside the region)Tj ET\nEMC\n';
    const { doc } = await pageDoc(DIAGRAM + para, [{ role: 'P', mcids: [3] }], [0, 1, 2]);
    expect(pdfStructureWriterService.figureOverlap(doc, 'figure_p1_mc0')?.textRuns).toBeGreaterThan(0);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    // Not widened: any crop stays the raster's own box (the diagram's own labels
    // still ask for one, figureHasOverlaidContent), never the region with the paragraph.
    expect(plan.region).toBe(false);
    expect(plan.placements).toBe(false);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: one line of another element inside the region is enough to keep the raster', async () => {
    const { doc } = await pageDoc(DIAGRAM + line('P', 3, 70, 520, 'One line of another element'), [{ role: 'P', mcids: [3] }], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: other text outside the region does not stop the whole-region crop', async () => {
    const { doc } = await pageDoc(DIAGRAM + BODY, [BODY_EL], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(true);
  });

  it('figureCropPlan: the Figure\'s own caption inside its region does not stop the whole-region crop', async () => {
    const { doc } = await pageDoc(DIAGRAM + line('Caption', 3, 70, 540, 'Figure 1 The four points'), [{ role: 'Caption', mcids: [3] }], [0, 1, 2]);
    expect(pdfStructureWriterService.figureOverlap(doc, 'figure_p1_mc0')?.textRuns).toBeGreaterThan(0);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(true);
    expect(plan.rasterSliver).toBe(false);
  });

  it('figureCropPlan: its caption is excused, another element\'s line beside it is not', async () => {
    const content = DIAGRAM + line('Caption', 3, 70, 540, 'Figure 1 The four points') + line('P', 4, 70, 520, 'One line of another element');
    const { doc } = await pageDoc(content, [{ role: 'Caption', mcids: [3] }, { role: 'P', mcids: [4] }], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: a caption with content on another page is not excused, so its MCID there cannot excuse this page\'s text', async () => {
    // The Caption holds MCID 3 here and MCID 4 on page 2; this page's MCID 4 is another element's line inside the region.
    const content = DIAGRAM + line('Caption', 3, 70, 540, 'Figure 1 The four points') + line('P', 4, 70, 520, 'One line of another element');
    const { doc } = await pageDoc(content, [{ role: 'Caption', mcids: [3], nextPage: 4 }, { role: 'P', mcids: [4] }], [0, 1, 2]);
    expect(figureOwnCaptionMcids(doc, 1, 'figure_p1_mc0', pdfStructureWriterService.figureOwnRegion(doc, 'figure_p1_mc0')!).has(4)).toBe(false);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.regionRefused).toBe(true);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: a caption set in two Caption elements (label and title) inside the region is excused', async () => {
    const content = DIAGRAM + line('Caption', 3, 70, 540, 'Figure 1') + line('Caption', 4, 120, 540, 'The four points');
    const { doc } = await pageDoc(content, [{ role: 'Caption', mcids: [3] }, { role: 'Caption', mcids: [4] }], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(true);
    expect(plan.regionRefused).toBe(false);
  });

  it('figureCropPlan: no caption of its own, and the only caption in the region is a second drawing\'s: no region crop', async () => {
    // The target's labels are scaled text (10x matrix, line moves): their real positions widen the region
    // around a second drawing (MCID 5) and that drawing's caption (MCID 6) just below it.
    const photo = '/Figure <</MCID 0 >>BDC\nq 100 0 0 70 250 400 cm /Im0 Do Q\nEMC\n';
    const labels = '/Figure <</MCID 1 >>BDC\nBT /F1 1 Tf 10 0 0 10 60 560 Tm (North)Tj 42 0 Td (East)Tj 0 -26 Td (West)Tj ET\nEMC\n';
    const second = '/Figure <</MCID 5 >>BDC\n100 450 m 200 520 l S\nEMC\n' + line('Caption', 6, 100, 440, 'Figure 2 A second drawing');
    const { doc } = await pageDoc(photo + labels + second, [{ role: 'Figure', mcids: [5] }, { role: 'Caption', mcids: [6] }], [0, 1]);
    const region = pdfStructureWriterService.figureOwnRegion(doc, 'figure_p1_mc0')!;
    expect(region.width).toBeGreaterThan(400); // the scaled line moves reach x 480
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.regionRefused).toBe(true);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: a region enlarged around a second Figure\'s raster is refused', async () => {
    // A 100x70 target raster; its scaled labels widen the region to about 420x260, around a second
    // Figure's raster (MCID 5) that has no caption.
    const photo = '/Figure <</MCID 0 >>BDC\nq 100 0 0 70 250 400 cm /Im0 Do Q\nEMC\n';
    const labels = '/Figure <</MCID 1 >>BDC\nBT /F1 1 Tf 10 0 0 10 60 600 Tm (North)Tj 42 0 Td (East)Tj 0 -26 Td (West)Tj ET\nEMC\n';
    const second = '/Figure <</MCID 5 >>BDC\nq 80 0 0 60 100 420 cm /Im0 Do Q\nEMC\n';
    const { doc } = await pageDoc(photo + labels + second, [{ role: 'Figure', mcids: [5] }], [0, 1]);
    const region = pdfStructureWriterService.figureOwnRegion(doc, 'figure_p1_mc0')!;
    expect(region.width).toBeGreaterThan(400);
    expect(region.height).toBeGreaterThan(200);
    expect(pdfStructureWriterService.figureOverlap(doc, 'figure_p1_mc0')?.coversImage).toBe(true);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.regionRefused).toBe(true);
    expect(plan.cropIssue.boundingBox).toEqual(RASTER_BOX);
  });

  it('figureCropPlan: another Figure\'s caption inside the region still blocks the crop', async () => {
    // A small drawn Figure (MCID 5) inside the region, with its own caption (MCID 6) just below it.
    const other = '/Figure <</MCID 5 >>BDC\n380 500 m 440 530 l S\nEMC\n' + line('Caption', 6, 380, 490, 'Figure 2 Another figure');
    const content = DIAGRAM + line('Caption', 3, 70, 540, 'Figure 1 The four points') + other;
    const { doc } = await pageDoc(content, [{ role: 'Caption', mcids: [3] }, { role: 'Figure', mcids: [5] }, { role: 'Caption', mcids: [6] }], [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.regionRefused).toBe(true);
  });

  // A raster sliver of a Figure whose region crop is refused is not drafted from.
  // The diagram's raster is 100 x 70 of a region about 420 x 260: under a quarter of it.
  const SLIVER_PAGE = DIAGRAM + line('P', 3, 70, 520, 'One line of another element');
  const SLIVER_ELS = [{ role: 'P', mcids: [3] }];

  it('figureCropPlan: refused for other text, and the raster under a quarter of the region: a sliver', async () => {
    const { doc } = await pageDoc(SLIVER_PAGE, SLIVER_ELS, [0, 1, 2]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', RASTER_BOX), raster(RASTER_BOX), new Map());
    expect(plan.region).toBe(false);
    expect(plan.rasterSliver).toBe(true);
  });

  it('figureCropPlan: a raster with a side under 36 pt is a sliver even when it covers a fair share', async () => {
    // A 200 x 30 strip with labels just around it: over a quarter of the region, but 30 pt tall.
    const strip = '/Figure <</MCID 0 >>BDC\nq 200 0 0 30 200 400 cm /Im0 Do Q\nEMC\n' +
      '/Figure <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 190 445 Tm (Top)Tj 1 0 0 1 390 385 Tm (End)Tj ET\nEMC\n';
    const box = topLeft(200, 400, 400, 430);
    const { doc } = await pageDoc(strip + line('P', 3, 300, 420, 'One line'), [{ role: 'P', mcids: [3] }], [0, 1]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', box), raster(box), new Map());
    expect(plan.region).toBe(false);
    expect(plan.rasterSliver).toBe(true);
  });

  it('figureCropPlan: refused, but the raster is most of the region: drafted from the raster as before', async () => {
    // A 300 x 300 photo, labels just past its corners, a line of another element in the margin.
    const photo = '/Figure <</MCID 0 >>BDC\nq 300 0 0 300 100 300 cm /Im0 Do Q\nEMC\n' +
      '/Figure <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 40 640 Tm (North)Tj 1 0 0 1 500 280 Tm (South)Tj ET\nEMC\n';
    const box = topLeft(100, 300, 400, 600);
    const { doc } = await pageDoc(photo + line('P', 3, 45, 620, 'One line'), [{ role: 'P', mcids: [3] }], [0, 1]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', box), raster(box), new Map());
    expect(plan.region).toBe(false);
    expect(plan.rasterSliver).toBe(false);
    expect(plan.cropIssue.boundingBox).toEqual(box);
  });

  it('drafting: a sliver gets a partial-region review item and no AI call', async () => {
    const { crop, analyze } = draftingMocks();
    const { doc } = await pageDoc(SLIVER_PAGE, SLIVER_ELS, [0, 1, 2]);
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', raster(RASTER_BOX)]]), RASTER_BOX);
    expect(crop).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(PARTIAL_REGION_SLIVER_GUIDANCE);
  });

  it('drafting: refused, but not a sliver: drafted from the raster and put on the review list', async () => {
    const { analyze } = draftingMocks();
    const photo = '/Figure <</MCID 0 >>BDC\nq 300 0 0 300 100 300 cm /Im0 Do Q\nEMC\n' +
      '/Figure <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 40 640 Tm (North)Tj 1 0 0 1 500 280 Tm (South)Tj ET\nEMC\n';
    const box = topLeft(100, 300, 400, 600);
    const { doc } = await pageDoc(photo + line('P', 3, 45, 620, 'One line'), [{ role: 'P', mcids: [3] }], [0, 1]);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', box), raster(box), new Map());
    expect(plan.regionRefused).toBe(true);
    expect(plan.rasterSliver).toBe(false);
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', raster(box)]]), box);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(res.value).toBe('A folding diagram');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PARTIAL_REGION_GUIDANCE);
  });

  it('judging an existing alt: a sliver gets the same review item, and no AI call', async () => {
    const crop = vi.spyOn(svc, 'figureImageFor');
    const judge = vi.spyOn(svc, 'analyzeAltTextImprovement');
    const { doc } = await pageDoc(SLIVER_PAGE, SLIVER_ELS, [0, 1, 2]);
    const img = { ...raster(RASTER_BOX), altText: 'A diagram' };
    const res = await run(doc, 'ALT-TEXT-QUALITY', new Map([['figure_p1_mc0', img]]), RASTER_BOX);
    expect(crop).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
    expect(res.suggestionType).toBe('alt-text-improvement');
    expect(res.guidance).toBe(PARTIAL_REGION_SLIVER_GUIDANCE);
  });

  it('drafting: the crop sent to the model is the whole diagram, not the raster', async () => {
    const { crop } = draftingMocks();
    const { doc } = await pageDoc(DIAGRAM, [], [0, 1, 2]);
    await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', raster(RASTER_BOX)]]), RASTER_BOX);
    expect(crop).toHaveBeenCalledTimes(1);
    const [, cropIssue, preferCrop] = crop.mock.calls[0] as [unknown, AuditIssue, boolean];
    expect(preferCrop).toBe(true);
    expect(cropIssue.boundingBox!.width).toBeGreaterThan(400);
  });

  it('drafting: when the whole-region crop fails and the raster comes back, the draft goes to review', async () => {
    const img = raster(RASTER_BOX);
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue(img);
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
    const { doc } = await pageDoc(DIAGRAM, [], [0, 1, 2]);
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', img]]), RASTER_BOX);
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PARTIAL_REGION_GUIDANCE);
  });
});

describe('no guessing of protected traits in alt text', () => {
  const PHOTO_ISSUE: AuditIssue = { id: 'alt-1', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001', message: 'm', pageNumber: 4, element: 'img_p4_0_Im0' };
  const PHOTO: ImageInfo = { ...raster(topLeft(100, 300, 400, 600)), id: 'img_p4_0_Im0', pageNumber: 4 };
  const textReply = (json: string) => ({ text: json, usage: { promptTokens: 1, completionTokens: 1 } }) as never;

  it('the rule names the traits and the one exception: the page\'s own words', () => {
    expect(PROTECTED_TRAITS_RULE).toMatch(/race/);
    expect(PROTECTED_TRAITS_RULE).toMatch(/ethnicity/);
    expect(PROTECTED_TRAITS_RULE).toMatch(/religion/);
    expect(PROTECTED_TRAITS_RULE).toMatch(/unless the page's own text states it/);
  });

  it('a photo of a person: the drafting prompt carries the rule', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const spy = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue(textReply('{"isDecorative":false,"altText":"A person smiling at a window","confidence":0.9,"rationale":"r"}'));
    await svc.analyzeAltText(PHOTO_ISSUE, PHOTO, 'apply-to-pdf', 'job-1', 'tenant-1');
    expect(spy.mock.calls[0][2] as string).toContain(PROTECTED_TRAITS_RULE);
  });

  it('a diagram: the drafting prompt carries the rule', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({ data: { shortAlt: 'A diagram of three boxes in a row', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
    await svc.analyzeAltText(PHOTO_ISSUE, PHOTO, 'apply-to-pdf', 'job-1', 'tenant-1');
    expect(spy.mock.calls.some((c) => (c[2] as string).includes(PROTECTED_TRAITS_RULE))).toBe(true);
  });

  it('judging an existing alt with no page text: the rule, and a stated trait is not judged inaccurate for that alone', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({ data: { keepExisting: true, improvedAltText: '', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
    await svc.analyzeAltTextImprovement(PHOTO_ISSUE, { ...PHOTO, altText: 'A person holding a red umbrella' }, 'apply-to-pdf');
    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).toContain(PROTECTED_TRAITS_RULE);
    expect(prompt).toContain('No page text is available');
    expect(prompt).not.toContain('is not accurate');
  });

  it('the decorative-photo redraft and the long description prompts carry the rule', async () => {
    const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({ data: { altText: 'A person smiling at a window', longDescription: 'A person stands at a window in daylight.', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
    vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue(textReply('{"longDescription":"A person stands at a window in daylight.","confidence":0.9,"rationale":"r"}'));
    const decorative = { suggestionType: 'alt-text-decorative', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };
    await svc.describeDecorativePhoto(decorative, PHOTO, PHOTO_ISSUE, undefined, 'apply-to-pdf');
    await svc.draftLongDescriptionOnly(PHOTO_ISSUE, PHOTO, 'A person smiling at a window', 'job-1', undefined);
    const prompts = [...spy.mock.calls.map((c) => c[2] as string), ...(geminiService.analyzeImage as any).mock.calls.map((c: unknown[]) => c[2] as string)];
    expect(prompts.filter((p) => p.includes(PROTECTED_TRAITS_RULE)).length).toBeGreaterThanOrEqual(2);
  });
});

describe('the whole-region crop failed and the raster alone was judged decorative', () => {
  const decorativeVerdict = { suggestionType: 'alt-text-decorative', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };

  it('short labels of its own: the alt grounded on them still goes to review, with the partial-region note', async () => {
    const img = raster(RASTER_BOX);
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue(img);
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(decorativeVerdict);
    const { doc } = await pageDoc(DIAGRAM, [], [0, 1, 2]);
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', img]]), RASTER_BOX);
    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PARTIAL_REGION_GUIDANCE);
  });

  it('no text of its own: not marked decorative and not redrafted from the raster -- a person checks the whole figure', async () => {
    const img = raster(RASTER_BOX);
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue(img);
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(decorativeVerdict);
    const redraft = vi.spyOn(svc, 'redraftDecorativePhoto');
    const { doc } = await pageDoc(RASTER + ARROWS, [], [0, 2]);
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', img]]), RASTER_BOX);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(PARTIAL_REGION_DECORATIVE_GUIDANCE);
    expect(redraft).not.toHaveBeenCalled();
  });
});

describe('judging an existing alt against the page text', () => {
  // A 300 x 300 photo, with page text just below it.
  const BOX = topLeft(100, 300, 400, 600);
  const PHOTO = '/Figure <</MCID 0 >>BDC\nq 300 0 0 300 100 300 cm /Im0 Do Q\nEMC\n';
  const CAPTION = line('Caption', 1, 100, 285, 'A Norwegian farmer mends a fence in the hills above the fjord');
  const NEARBY = line('P', 2, 100, 270, 'Fences in the high pastures are mended every spring after the snow melts away');
  const image = (altText: string): ImageInfo => ({ ...raster(BOX), altText });
  const ask = (doc: PDFDocument | undefined, altText: string) =>
    svc.analyzeAltTextImprovement(issue('ALT-TEXT-QUALITY', BOX), image(altText), 'apply-to-pdf', undefined, false, undefined, doc);
  const answer = (data: Record<string, unknown>) => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    return vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({ data: { confidence: 0.9, rationale: 'r', ...data }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
  };

  it('the caption names the trait: the prompt carries the caption, and the alt is kept', async () => {
    const spy = answer({ keepExisting: true });
    const { doc } = await pageDoc(PHOTO + CAPTION + NEARBY, [{ role: 'Caption', mcids: [1] }, { role: 'P', mcids: [2] }]);
    const res = await ask(doc, 'A Norwegian farmer mending a wooden fence');
    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).toContain('Caption: A Norwegian farmer mends a fence');
    expect(prompt).toContain('is not accurate');
    expect(res.value).toBeUndefined();
    expect(res.guidance).toContain('was judged to describe the image already');
    expect(res.guidance).not.toBe(PROTECTED_TRAIT_UNCHECKED_GUIDANCE);
  });

  it('no caption, and the alt guesses a trait the page text never states: inaccurate for that alone, so a review item with the replacement', async () => {
    const spy = answer({ keepExisting: false, improvedAltText: 'A farmer mending a wooden fence', onlyProtectedTrait: true });
    const { doc } = await pageDoc(PHOTO + NEARBY, [{ role: 'P', mcids: [2] }]);
    const res = await ask(doc, 'A Norwegian farmer mending a wooden fence');
    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).not.toContain('Caption:');
    expect(prompt).toContain('Nearby text: Fences in the high pastures');
    expect(prompt).toContain('is not accurate');
    expect(prompt).toContain('"onlyProtectedTrait"');
    expect(res.value).toBe('A farmer mending a wooden fence');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PROTECTED_TRAIT_REWRITE_GUIDANCE);
  });

  it('the flag is missing, but the reason names ethnicity: still a review item with the replacement', async () => {
    answer({ keepExisting: false, improvedAltText: 'A farmer mending a wooden fence', rationale: 'The alt text guesses the ethnicity of the farmer.' });
    const { doc } = await pageDoc(PHOTO + NEARBY, [{ role: 'P', mcids: [2] }]);
    const res = await ask(doc, 'A Norwegian farmer mending a wooden fence');
    expect(res.value).toBe('A farmer mending a wooden fence');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PROTECTED_TRAIT_REWRITE_GUIDANCE);
  });

  it('mentionsProtectedTrait: whole trait-category words in any text, any case', () => {
    expect(mentionsProtectedTrait('Guesses the ETHNICITY of the farmer')).toBe(true);
    expect(mentionsProtectedTrait(undefined, 'A person with a visible disability')).toBe(true);
    expect(mentionsProtectedTrait('names a skin color')).toBe(true);
    expect(mentionsProtectedTrait('names the religious dress', undefined)).toBe(true);
    expect(mentionsProtectedTrait('The fence is wooden, not metal', 'A farmer painting a barn door')).toBe(false);
    expect(mentionsProtectedTrait('Misses the gracefully curved roof')).toBe(false);
  });

  it('inaccurate on other grounds: the replacement is offered as before, not as a trait review', async () => {
    answer({ keepExisting: false, improvedAltText: 'A farmer mending a wooden fence', onlyProtectedTrait: false });
    const { doc } = await pageDoc(PHOTO + NEARBY, [{ role: 'P', mcids: [2] }]);
    const res = await ask(doc, 'A farmer painting a barn door');
    expect(res.value).toBe('A farmer mending a wooden fence');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBeUndefined();
    expect(res.guidance).toContain('was not replaced automatically');
    expect(res.guidance).not.toContain(PROTECTED_TRAIT_REWRITE_GUIDANCE);
  });

  it('no page text at all: a stated trait goes to review, not a rewrite', async () => {
    const spy = answer({ keepExisting: false, improvedAltText: 'A farmer mending a wooden fence', statesProtectedTrait: true });
    const res = await ask(undefined, 'A Norwegian farmer mending a wooden fence');
    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).toContain('No page text is available');
    expect(prompt).not.toContain('is not accurate');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(PROTECTED_TRAIT_UNCHECKED_GUIDANCE);
  });

  // Two panels sharing one alt: the left and right halves of the same box.
  const panel = (label: string, x0: number, x1: number): ImageInfo =>
    ({ ...raster(topLeft(x0, 300, x1, 600)), id: `img_${label}`, multiPanelGroup: { panelLabel: label, groupCaptionText: '' } });
  const PANELS = [panel('A', 100, 250), panel('B', 250, 400)];
  const askGroup = (doc: PDFDocument | undefined, altText: string) =>
    svc.analyzeGroupAltTextImprovement(issue('ALT-TEXT-QUALITY', BOX), { ...PANELS[0], altText }, PANELS, undefined, doc);
  const answerGroup = (data: Record<string, unknown>) =>
    vi.spyOn(geminiService, 'analyzeImagesWithSchema').mockResolvedValue({ data: { confidence: 0.9, rationale: 'r', ...data }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
  const NEARBY_TRAIT = line('P', 2, 100, 270, 'Two Norwegian farmers mend the fences in the high pastures every spring');

  it('a group whose nearby text names the trait: the prompt carries that text, and the shared alt is kept', async () => {
    const spy = answerGroup({ keepExisting: true });
    const { doc } = await pageDoc(PHOTO + NEARBY_TRAIT, [{ role: 'P', mcids: [2] }]);
    const res = await askGroup(doc, 'Two Norwegian farmers mending a fence');
    const prompt = spy.mock.calls[0][1] as string;
    expect(prompt).toContain('Nearby text: Two Norwegian farmers mend the fences');
    expect(prompt).toContain('is not accurate');
    expect(res.value).toBeUndefined();
    expect(res.requiresManualReview).toBe(false);
    expect(res.guidance).toContain('was judged to describe the whole 2-panel figure already');
  });

  it('separated panels: text beside the other panel is found, around the whole group', async () => {
    const spy = answerGroup({ keepExisting: true });
    const apart = [panel('A', 50, 150), panel('B', 400, 500)];
    const { doc } = await pageDoc(PHOTO + line('P', 2, 400, 285, 'Two Norwegian farmers mend the fences each spring'), [{ role: 'P', mcids: [2] }]);
    // The issue's box is panel A's alone, far from that text.
    await svc.analyzeGroupAltTextImprovement(issue('ALT-TEXT-QUALITY', topLeft(50, 300, 150, 600)), { ...apart[0], altText: 'Two Norwegian farmers mending a fence' }, apart, undefined, doc);
    expect(spy.mock.calls[0][1] as string).toContain('Nearby text: Two Norwegian farmers mend the fences');
  });

  it('a group judged inaccurate for a trait alone: a review item with the replacement', async () => {
    answerGroup({ keepExisting: false, improvedAltText: 'Two farmers mending a fence', onlyProtectedTrait: true });
    const { doc } = await pageDoc(PHOTO + NEARBY, [{ role: 'P', mcids: [2] }]);
    const res = await askGroup(doc, 'Two Norwegian farmers mending a fence');
    expect(res.value).toBe('Two farmers mending a fence');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(PROTECTED_TRAIT_REWRITE_GUIDANCE);
  });

  it('a group with no page text: a stated trait goes to review, not a rewrite', async () => {
    const spy = answerGroup({ keepExisting: false, improvedAltText: 'Two farmers mending a fence', statesProtectedTrait: true });
    const res = await askGroup(undefined, 'Two Norwegian farmers mending a fence');
    const prompt = spy.mock.calls[0][1] as string;
    expect(prompt).toContain('No page text is available');
    expect(prompt).not.toContain('is not accurate');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(PROTECTED_TRAIT_UNCHECKED_GUIDANCE);
  });
});

describe('drafting prompts state the traits rule against the page text they carry', () => {
  it('with page text: the rule and its exception; with none: name no trait', () => {
    expect(protectedTraitsDraftPrompt(true).trim()).toBe(PROTECTED_TRAITS_RULE);
    expect(protectedTraitsDraftPrompt(false)).toContain(PROTECTED_TRAITS_RULE);
    expect(protectedTraitsDraftPrompt(false)).toContain('No page text is given here, so name none of these traits.');
  });

  it('a long description, drafted with no page text, is told to name no trait', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({ data: { longDescription: 'd', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never);
    await svc.draftLongDescriptionOnly(issue('ALT-TEXT-QUALITY'), raster(topLeft(100, 300, 400, 600)), 'A short alt', 'job-1');
    expect(spy.mock.calls[0][2] as string).toContain('No page text is given here, so name none of these traits.');
  });
});

describe('a Figure a drawing fragment joined is drafted from its whole render', () => {
  // A 300 x 300 photo (MCID 0) and a fragment of drawing joined to the same Figure (MCID 1), lying wholly over it.
  const PHOTO_BOX = topLeft(100, 300, 400, 600);
  const PHOTO_AND_FRAGMENT = '/Figure <</MCID 0 >>BDC\nq 300 0 0 300 100 300 cm /Im0 Do Q\nEMC\n' +
    '/Figure <</MCID 1 >>BDC\n150 350 m 350 550 l S\n150 550 m 350 350 l S\nEMC\n';
  const joinedDoc = async (marked = true) => {
    const { doc, figureRef } = await pageDoc(PHOTO_AND_FRAGMENT, [], [0, 1]);
    if (marked) (doc.context.lookup(figureRef) as PDFDict).set(NINJA_FRAGMENT_JOINED, PDFBool.True);
    return doc;
  };

  it('figureCropPlan: the joined Figure is cropped to its whole region, though that is no larger than its image', async () => {
    const unmarked = figureCropPlan(await joinedDoc(false), issue('MATTERHORN-13-001', PHOTO_BOX), raster(PHOTO_BOX), new Map());
    expect(unmarked).toMatchObject({ joined: false, preferCrop: false, region: false });

    const plan = figureCropPlan(await joinedDoc(), issue('MATTERHORN-13-001', PHOTO_BOX), raster(PHOTO_BOX), new Map());
    expect(plan.joined).toBe(true);
    expect(plan.preferCrop).toBe(true);
    const box = plan.cropIssue.boundingBox!;
    expect(box.x).toBeLessThanOrEqual(PHOTO_BOX.x);
    expect(box.x + box.width).toBeGreaterThanOrEqual(PHOTO_BOX.x + PHOTO_BOX.width);
  });

  it('drafting: the joined Figure is drafted from the render', async () => {
    const { crop, analyze } = draftingMocks();
    const res = await run(await joinedDoc(), 'MATTERHORN-13-001', new Map([['figure_p1_mc0', raster(PHOTO_BOX)]]), PHOTO_BOX);
    expect(crop.mock.calls[0][2]).toBe(true);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect((analyze.mock.calls[0] as unknown[])[1]).toMatchObject({ id: 'page_render_p1' });
    expect(res.value).toBe(drafted.value);
  });

  it('drafting: when the render fails and the image comes back, nothing is drafted and the Figure goes to manual review', async () => {
    const img = raster(PHOTO_BOX);
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue(img);
    const analyze = vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
    const res = await run(await joinedDoc(), 'MATTERHORN-13-001', new Map([['figure_p1_mc0', img]]), PHOTO_BOX);
    expect(analyze).not.toHaveBeenCalled();
    expect(res).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
    expect(res.value).toBeUndefined();
  });

  it('judging an existing alt on a joined Figure whose render fails goes to manual review too', async () => {
    const img = { ...raster(PHOTO_BOX), altText: 'An old description of the photo' };
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue(img);
    const improve = vi.spyOn(svc, 'analyzeAltTextImprovement');
    const res = await run(await joinedDoc(), 'ALT-TEXT-QUALITY', new Map([['figure_p1_mc0', img]]), PHOTO_BOX);
    expect(improve).not.toHaveBeenCalled();
    expect(res).toMatchObject({ suggestionType: 'alt-text-improvement', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
  });

  /** The joined Figure, with another element's image (MCID 5) placed at `at` (x, y of its lower left, 150 x 150). */
  const joinedWithOtherImage = async (x: number, y: number) => {
    const other = `/Figure <</MCID 5 >>BDC\nq 150 0 0 150 ${x} ${y} cm /Im0 Do Q\nEMC\n`;
    const { doc, figureRef } = await pageDoc(PHOTO_AND_FRAGMENT + other, [{ role: 'Figure', mcids: [5] }], [0, 1]);
    (doc.context.lookup(figureRef) as PDFDict).set(NINJA_FRAGMENT_JOINED, PDFBool.True);
    return doc;
  };

  it('a joined region over its own image still renders: its own image, and another element\'s image away from it, never refuse it', async () => {
    const plan = figureCropPlan(await joinedWithOtherImage(420, 50), issue('MATTERHORN-13-001', PHOTO_BOX), raster(PHOTO_BOX), new Map());
    expect(plan).toMatchObject({ joined: true, preferCrop: true, regionRefused: false, rasterSliver: false });
    expect(plan.cropIssue.boundingBox).toBeDefined();
  });

  it('a joined region over another element\'s image is refused: no box, and the Figure goes to manual review', async () => {
    const doc = await joinedWithOtherImage(150, 350);
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', PHOTO_BOX), raster(PHOTO_BOX), new Map());
    expect(plan.joined).toBe(true);
    expect(plan.cropIssue.boundingBox).toBeUndefined();

    // Even with a render to hand, nothing is drafted: a crop would show the other image.
    const { analyze } = draftingMocks();
    const res = await run(doc, 'MATTERHORN-13-001', new Map([['figure_p1_mc0', raster(PHOTO_BOX)]]), PHOTO_BOX);
    expect(analyze).not.toHaveBeenCalled();
    expect(res).toMatchObject({ applyMode: 'guidance-only', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
  });

  it('a joined Figure with no image of its own still renders and is drafted from that render', async () => {
    const doc = await joinedDoc();
    const plan = figureCropPlan(doc, issue('MATTERHORN-13-001', PHOTO_BOX), undefined, new Map());
    expect(plan).toMatchObject({ joined: true, preferCrop: true });
    expect(plan.cropIssue.boundingBox).toBeDefined();

    const { analyze } = draftingMocks();
    const res = await run(doc, 'MATTERHORN-13-001', new Map(), PHOTO_BOX);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect((analyze.mock.calls[0] as unknown[])[1]).toMatchObject({ id: 'page_render_p1' });
    expect(res.value).toBe(drafted.value);
  });

  describe('no raster data and a failed crop: the whole page is never used in place of the crop', () => {
    // An image the extractor could not decode (no base64), and a whole-region crop that fails: the page renders, the crop does not.
    const noData = (altText?: string): ImageInfo => ({ ...raster(PHOTO_BOX), base64: undefined, altText } as ImageInfo);
    const failedCrop = () => {
      vi.spyOn(svc, 'renderClippedRegionToBase64').mockResolvedValue(null);
      vi.spyOn(svc, 'renderPageToBase64').mockResolvedValue('cGFnZQ==');
      vi.spyOn(svc, 'cropBase64Region').mockResolvedValue(null);
    };

    it('figureImageFor: a required crop that fails gives no image, while an unjoined Figure still gets the page', async () => {
      failedCrop();
      const parsed = { parsedPdf: { pdfLibDoc: await joinedDoc() }, pages: [{}] } as unknown as PdfParseResult;
      const cropIssue = issue('MATTERHORN-13-001', PHOTO_BOX);
      expect(await svc.figureImageFor(noData(), cropIssue, true, parsed, new Map(), true)).toBeNull();
      expect(await svc.figureImageFor(noData(), cropIssue, true, parsed, new Map())).toMatchObject({ base64: 'cGFnZQ==' });
    });

    it('drafting: nothing is drafted and the Figure goes to manual review', async () => {
      failedCrop();
      const analyze = vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
      const res = await run(await joinedDoc(), 'MATTERHORN-13-001', new Map([['figure_p1_mc0', noData()]]), PHOTO_BOX);
      expect(analyze).not.toHaveBeenCalled();
      expect(res).toMatchObject({ suggestionType: 'alt-text', applyMode: 'guidance-only', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
      expect(res.value).toBeUndefined();
    });

    it('judging an existing alt: not judged against the page, and the Figure goes to manual review', async () => {
      failedCrop();
      const improve = vi.spyOn(svc, 'analyzeAltTextImprovement');
      const res = await run(await joinedDoc(), 'ALT-TEXT-QUALITY', new Map([['figure_p1_mc0', noData('An old description of the photo')]]), PHOTO_BOX);
      expect(improve).not.toHaveBeenCalled();
      expect(res).toMatchObject({ suggestionType: 'alt-text-improvement', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
    });
  });

  describe('a multi-panel group with a joined member goes to manual review', () => {
    const member = (id: string, x0: number, x1: number, altText?: string): ImageInfo =>
      ({ ...raster(topLeft(x0, 300, x1, 600)), id, altText, figureGroupKey: 'g', multiPanelGroup: { panelLabel: id, groupCaptionText: '' } } as ImageInfo);
    const dispatchGroup = async (code: string, members: ImageInfo[]) => {
      const doc = await joinedDoc();
      // The issue names the first member, which is not the joined Figure: only another member is.
      const groupIssue = { ...issue(code, PHOTO_BOX), element: members[0].id };
      const parsed = { parsedPdf: { pdfLibDoc: doc }, pages: [{}] } as unknown as PdfParseResult;
      return svc.dispatchIssue(groupIssue, parsed, CONFIG, new Map([[members[0].id, members[0]]]), new Map(), new Map(), new Map(),
        'job-1', 'tenant-1', 'original.pdf', async () => undefined, new Map([['1:g', members]]));
    };

    it('drafting: the joined panel is not the representative, and nothing is drafted from the panels\' images', async () => {
      const vision = vi.spyOn(geminiService, 'analyzeImagesWithSchema');
      const res = await dispatchGroup('MATTERHORN-13-001', [member('img_A', 100, 250), member('figure_p1_mc0', 250, 400)]);
      expect(vision).not.toHaveBeenCalled();
      expect(res).toMatchObject({ suggestionType: 'alt-text', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
    });

    it('judging the shared alt: the group goes to manual review too', async () => {
      const vision = vi.spyOn(geminiService, 'analyzeImagesWithSchema');
      const res = await dispatchGroup('ALT-TEXT-QUALITY', [member('img_A', 100, 250, 'Two panels'), member('figure_p1_mc0', 250, 400, 'Two panels')]);
      expect(vision).not.toHaveBeenCalled();
      expect(res).toMatchObject({ suggestionType: 'alt-text-improvement', requiresManualReview: true, guidance: JOINED_FIGURE_RENDER_FAILED_GUIDANCE });
    });
  });

  it('joinedRenderMissing: only a joined plan, and only with no render, no region, or the image back', () => {
    const img = raster(PHOTO_BOX);
    const render = { ...img, id: 'page_render_p1' };
    const withBox = { joined: true, cropIssue: issue('MATTERHORN-13-001', PHOTO_BOX) };
    expect(joinedRenderMissing({ ...withBox, joined: false }, img, img)).toBe(false);
    expect(joinedRenderMissing(withBox, img, render)).toBe(false);
    expect(joinedRenderMissing(withBox, img, img)).toBe(true);
    expect(joinedRenderMissing(withBox, img, null)).toBe(true);
    expect(joinedRenderMissing({ joined: true, cropIssue: issue('MATTERHORN-13-001') }, img, render)).toBe(true);
  });
});
