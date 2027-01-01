/**
 * Re-grounding retry + caption-overlap grounding follow-up to
 * draftComplexImageBaseline's hasGroundedWordOverlap guard (2026-12-10).
 * Same exercise-through-analyzeAltText convention as
 * ai-analysis-complex-image-baseline.test.ts, since the Caption-echo and
 * overlap checks depend on a real pdf-lib document's struct tree.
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

// Same Figure-bbox-match shape as ai-analysis-complex-image-baseline.test.ts's
// own "real bug regression" test (Tm anchor 150,342 lands inside BBOX once
// flipped to top-left space). overlaidText is optional -- when omitted, no
// Figure struct element is created at all (nothing to re-ground against).
async function docWithFigureAndCaption(overlaidText: string | null, captionText: string | null): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);
  const kids: unknown[] = [];
  let content = '';
  if (overlaidText) {
    const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));
    kids.push(figureRef);
    content += `<</MCID 3>>BDC BT 8 0 0 8 150 342 Tm (${overlaidText}) Tj ET EMC `;
  }
  if (captionText) {
    const captionRef = doc.context.register(doc.context.obj({ S: PDFName.of('Caption'), Pg: page.ref, K: 7 }));
    kids.push(captionRef);
    content += `<</MCID 7>>BDC BT 11 0 0 11 110 385 Tm (${captionText}) Tj ET EMC`;
  }
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: kids });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  if (content) writePageContent(doc, 1, content.trim());
  return doc;
}

describe('draftComplexImageBaseline: re-grounding retry + caption-overlap grounding (2026-12-10)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('accepts a drafted alt that only overlaps the Caption, not the overlaid text -- a caption-overlap rescue', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'Timeline of merger negotiations from initial offer to signing',
        confidence: 0.8,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    // Overlaid text shares no word with shortAlt; the Caption does ("merger negotiations timeline").
    const doc = await docWithFigureAndCaption('Q1 Q2 Q3 Q4 FY24 FY25', 'Figure 5.2: Merger negotiations timeline');

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1); // accepted on the first attempt -- no retry needed
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Timeline of merger negotiations from initial offer to signing');
    expect(res.altTextCaptionOverlapRescued).toBe(true);
    expect(res.altTextRegroundingRescued).toBeUndefined();
    expect(res.altTextGuardRejected).toBeUndefined();
  });

  it('rescues a guard-rejected first draft via the one-shot re-grounding retry', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'AWS architecture diagram showing a VPC with public and private subnets',
          confidence: 0.8,
          rationale: 'first attempt, ungrounded',
        },
        usage: { promptTokens: 10, completionTokens: 20 },
      } as never)
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Diagram of ovary, fallopian tube and uterus during implantation',
          confidence: 0.85,
          rationale: 'second attempt, grounded',
        },
        usage: { promptTokens: 12, completionTokens: 22 },
      } as never);
    const doc = await docWithFigureAndCaption('Ovary Fallopian tube Implantation Uterus', null);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(2);
    // The retry prompt explicitly supplies the overlaid labels and asks the
    // model to name the key ones -- see draftComplexImageBaseline's own
    // regroundingRetry branch.
    const retryPrompt = visionSpy.mock.calls[1][2] as string;
    expect(retryPrompt).toContain('<<<LABELS>>>');
    expect(retryPrompt).toContain('Ovary Fallopian tube Implantation Uterus');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Diagram of ovary, fallopian tube and uterus during implantation');
    expect(res.altTextRegroundingRescued).toBe(true);
    expect(res.altTextGuardRejected).toBeUndefined();
  });

  it('flags manual review with a specific reason and no alt text when both the retry and the fallback describer fail', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    // Same ungrounded shortAlt both times -- the retry doesn't help here.
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'AWS architecture diagram showing a VPC with public and private subnets',
        confidence: 0.8,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    const fallbackSpy = vi.spyOn(svc, 'tryGenerateFallbackAltText').mockResolvedValue(null);
    const doc = await docWithFigureAndCaption('Ovary Fallopian tube Implantation Uterus', null);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(fallbackSpy).toHaveBeenCalled();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    // No blank silent figure: a specific, distinct reason, not the generic
    // "automated alt text would be inaccurate" every other manual-review
    // row gets, and neither field carries the actual rejected alt/grounding
    // text (that's kept separately, out of this row's reason/guidance, in
    // guardRejectedAlt/guardRejectedGroundingText for QC review only).
    expect(res.rationale).toBe('Alt text rejected by grounding check');
    expect(res.value).toBeUndefined();
    expect(res.extendedAlt).toBeUndefined();
    expect(res.guidance).not.toContain('Ovary');
    expect(res.guidance).not.toContain('AWS architecture');
    expect(res.altTextFallbackFailedAfterGuardRejection).toBe(true);
    expect(res.altTextGuardRejected).toBe(true);
    expect(res.reviewCause).toBe('NOT_GROUNDED');
  });

  it('still rejects a genuinely ungrounded hallucination even with both overlaid text and a caption present', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    // Shares no word with the overlaid labels OR the caption, on both the
    // first attempt and the retry.
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: {
        shortAlt: 'AWS architecture diagram showing a VPC with public and private subnets',
        confidence: 0.8,
        rationale: 'r',
      },
      usage: { promptTokens: 10, completionTokens: 20 },
    } as never);
    const fallbackSpy = vi.spyOn(svc, 'tryGenerateFallbackAltText').mockResolvedValue({
      shortAlt: 'A diagram of the female reproductive system',
      extendedAlt: 'A diagram of the female reproductive system',
    });
    const doc = await docWithFigureAndCaption('Ovary Fallopian tube Implantation Uterus', 'Figure 5.2: Reproductive anatomy');

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(fallbackSpy).toHaveBeenCalled();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.altTextGuardRejected).toBe(true);
    expect(res.reviewCause).toBe('NOT_GROUNDED');
    expect(res.altTextCaptionOverlapRescued).toBeUndefined();
    expect(res.altTextRegroundingRescued).toBeUndefined();
    // The fallback DID produce something here (unlike the previous test) --
    // confirms this is a clean "still rejected, but a fallback draft exists"
    // case, distinct from the fallback-also-fails case above.
    expect(res.value).toBe('A diagram of the female reproductive system');
    expect(res.altTextFallbackFailedAfterGuardRejection).toBeUndefined();
  });
});
