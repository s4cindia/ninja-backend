/**
 * QC cert review, option 2 (rules 2/3), follow-up to draftComplexImageBaseline's
 * hasGroundedWordOverlap guard: for a complex diagram/chart with several
 * (>=3) distinct overlaid labels, sharing one incidental word with the
 * whole blob of overlaid text is too weak a bar -- the accepted alt must
 * name several of the diagram's own real components (meetsLabelCoverage),
 * not just avoid a bare generic placeholder. Same exercise-through-
 * analyzeAltText convention as ai-analysis-complex-image-regrounding.test.ts,
 * since the per-label coverage check depends on a real pdf-lib struct tree
 * with multiple distinct overlaid-label elements (not one blob of text).
 * Synthetic labels only -- invented, not real book text.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

// analyzeAltText/classifyImageType are private; exercise via cast, same
// pattern as every other *-decorative/*-routing test in this suite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const BBOX = { x: 100, y: 400, width: 200, height: 150, pageWidth: 612, pageHeight: 792 };

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 1,
  element: 'img_p1_0_Im0',
  boundingBox: BBOX,
};

const IMAGE: ImageInfo = {
  id: 'img_p1_0_Im0',
  pageNumber: 1,
  index: 0,
  position: { x: 0, y: 0, width: 10, height: 10 },
  dimensions: { width: 10, height: 10 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
};

// Each label becomes its own /Span struct element at the SAME proven
// overlap position ai-analysis-complex-image-baseline.test.ts's own "real
// bug regression" test already confirms lands inside BBOX once flipped to
// top-left space (Tm anchor 150,342) -- so each one independently counts
// as one of extractFigureOverlaidLabels' own DISTINCT entries, rather than
// one joined blob of text from a single struct element.
async function docWithDistinctLabels(labels: string[]): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);
  const kids: unknown[] = [];
  let content = '';
  labels.forEach((label, i) => {
    const mcid = 10 + i;
    const ref = doc.context.register(doc.context.obj({ S: PDFName.of('Span'), Pg: page.ref, K: mcid }));
    kids.push(ref);
    content += `<</MCID ${mcid}>>BDC BT 8 0 0 8 150 342 Tm (${label}) Tj ET EMC `;
  });
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: kids });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  writePageContent(doc, 1, content.trim());
  return doc;
}

// No struct elements at all -- extractFigureOverlaidLabels finds nothing
// structurally, the case detectVisibleLabelsFromImage (option 2, rule 2's
// vision fallback) exists for.
async function docWithNoStructElements(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [] });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  return doc;
}

describe('draftComplexImageBaseline: vision fallback for a figure with no tagged overlaid labels (option 2, rule 2)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks the image itself for its visible labels, then applies the same coverage check against them', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockResolvedValueOnce({
        data: { labels: ['Supplier', 'Input', 'Process', 'Output', 'Customer'] },
      } as never)
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Diagram showing a Supplier and an Output',
          confidence: 0.6,
          rationale: 'first attempt, under-named',
        },
        usage: { promptTokens: 10, completionTokens: 20 },
      } as never)
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Flow diagram: Supplier provides Input to the Process, which produces Output for the Customer',
          confidence: 0.85,
          rationale: 'second attempt, names the key labels',
        },
        usage: { promptTokens: 12, completionTokens: 22 },
      } as never);
    const doc = await docWithNoStructElements();

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    // Call 0: the label-detection fallback itself. Call 1: first drafting
    // attempt (rejected -- names only 2 of 5). Call 2: the re-grounding
    // retry, now supplying the VISION-DETECTED labels, which succeeds.
    expect(visionSpy).toHaveBeenCalledTimes(3);
    const retryPrompt = visionSpy.mock.calls[2][2] as string;
    expect(retryPrompt).toContain('Supplier');
    expect(retryPrompt).toContain('Customer');
    expect(res.value).toBe('Flow diagram: Supplier provides Input to the Process, which produces Output for the Customer');
    expect(res.altTextRegroundingRescued).toBe(true);
  });

  it('accepts any real alt when the image has no visible labels either -- nothing to check coverage against', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockResolvedValueOnce({ data: { labels: [] } } as never)
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Abstract swirling pattern with no discernible labelled components',
          confidence: 0.7,
          rationale: 'r',
        },
        usage: { promptTokens: 10, completionTokens: 20 },
      } as never);
    const doc = await docWithNoStructElements();

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(2); // no regrounding retry needed -- accepted on the first drafting attempt
    expect(res.value).toBe('Abstract swirling pattern with no discernible labelled components');
    expect(res.altTextGuardRejected).toBeUndefined();
  });
});

describe('draftComplexImageBaseline: per-label coverage for a diagram with several distinct overlaid labels (option 2, rules 2/3)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects a draft naming only 2 of 5 distinct labels, then accepts the re-grounding retry once it names 4', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Diagram showing a Supplier and an Output',
          confidence: 0.6,
          rationale: 'first attempt, under-named',
        },
        usage: { promptTokens: 10, completionTokens: 20 },
      } as never)
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Flow diagram: Supplier provides Input to the Process, which produces Output for the Customer',
          confidence: 0.85,
          rationale: 'second attempt, names the key labels',
        },
        usage: { promptTokens: 12, completionTokens: 22 },
      } as never);
    const doc = await docWithDistinctLabels(['Supplier', 'Input', 'Process', 'Output', 'Customer']);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(2);
    // min(4, 5) = 4 -- the retry prompt asks for exactly that many.
    const retryPrompt = visionSpy.mock.calls[1][2] as string;
    expect(retryPrompt).toContain('at least 4 of the KEY labels');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Flow diagram: Supplier provides Input to the Process, which produces Output for the Customer');
    expect(res.altTextRegroundingRescued).toBe(true);
    expect(res.altTextGuardRejected).toBeUndefined();
  });

  it('accepts a draft naming all of exactly 3 distinct labels on the first attempt (min(4,3) = 3)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'Cycle diagram: Plan leads to Build, which leads to Review, then back to Plan',
        confidence: 0.85,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    const doc = await docWithDistinctLabels(['Plan', 'Build', 'Review']);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Cycle diagram: Plan leads to Build, which leads to Review, then back to Plan');
    expect(res.altTextGuardRejected).toBeUndefined();
  });

  it('rule 3: rejects a generic "Diagram showing..." draft that names none of 4 distinct labels, even though it is not a bare placeholder', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    // Not caught by isGenericAltText (a full sentence, not a bare "a
    // diagram") -- must be caught by the label-coverage check instead.
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'Diagram showing a complex process with several interconnected steps',
        confidence: 0.5,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    const fallbackSpy = vi.spyOn(svc, 'tryGenerateFallbackAltText').mockResolvedValue(null);
    const doc = await docWithDistinctLabels(['Hub', 'NodeAlpha', 'NodeBeta', 'NodeGamma']);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(fallbackSpy).toHaveBeenCalled();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
    expect(res.altTextGuardRejected).toBe(true);
  });

  it('long-description prompt asks for every labelled component and how they connect, for a diagram/chart type', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'Hub-and-spoke diagram connecting Hub to NodeAlpha, NodeBeta and NodeGamma',
        confidence: 0.85,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    const doc = await docWithDistinctLabels(['Hub', 'NodeAlpha', 'NodeBeta']);

    await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    const prompt = spy.mock.calls[0][2] as string;
    expect(prompt).toContain('every labelled component shown and how they connect');
  });
});
