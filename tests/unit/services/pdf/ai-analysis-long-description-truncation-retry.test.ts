/**
 * QC cert review, option 2 (rule 3): a real complex-diagram long
 * description (up to 1000 characters, on top of shortAlt/rationale) was a
 * confirmed MAX_TOKENS truncation even at the 2048-token budget every
 * other schema-constrained call in this file uses -- draftComplexImageBaseline
 * now retries once with a request for a SHORTER long description instead
 * of failing outright. Same exercise-through-analyzeAltText convention as
 * ai-analysis-complex-image-regrounding.test.ts. Synthetic labels only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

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

// A single Figure struct element with real overlaid text -- non-empty, so
// option 2 rule 2's vision-label-detection fallback never fires here,
// keeping the analyzeImageWithSchema call sequence focused purely on the
// truncation-retry behavior this file is actually about.
async function docWithOverlaidText(overlaidText: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figureRef] });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  writePageContent(doc, 1, `<</MCID 3>>BDC BT 8 0 0 8 150 342 Tm (${overlaidText}) Tj ET EMC`);
  return doc;
}

describe('draftComplexImageBaseline: retries once with a shorter long description after a likely MAX_TOKENS truncation (option 2, rule 3)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries with a shorter long description request after a truncated first reply, and accepts the retry', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockRejectedValueOnce(new Error('Invalid JSON response: Unterminated string in JSON at position 1850'))
      .mockResolvedValueOnce({
        data: {
          shortAlt: 'Flow diagram: Supplier provides Input to the Process, which produces Output',
          longDescription: 'A short structural summary of the flow.',
          confidence: 0.8,
          rationale: 'second attempt, shortened',
        },
        usage: { promptTokens: 12, completionTokens: 22 },
      } as never);
    const doc = await docWithOverlaidText('Supplier Input Process Output');

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(2);
    const retryPrompt = visionSpy.mock.calls[1][2] as string;
    expect(retryPrompt).toContain('max 400 characters');
    expect(retryPrompt).toContain('Keep this brief');
    const firstPrompt = visionSpy.mock.calls[0][2] as string;
    expect(firstPrompt).toContain('max 1000 characters');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Flow diagram: Supplier provides Input to the Process, which produces Output');
    expect(res.extendedAlt).toBe('A short structural summary of the flow.');
    expect(res.requiresManualReview).toBe(true);
  });

  it('falls back to guidance-only (no infinite loop) when both the full-length and shortened attempts truncate', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    const visionSpy = vi
      .spyOn(geminiService, 'analyzeImageWithSchema')
      .mockRejectedValue(new Error('Invalid JSON response: Unterminated string in JSON at position 1850'));
    const fallbackSpy = vi.spyOn(svc, 'tryGenerateFallbackAltText').mockResolvedValue(null);
    const doc = await docWithOverlaidText('Supplier Input Process Output');

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    // Exactly 2 attempts (full-length, then one shortened retry) -- never a
    // third call, confirming the retry is capped at one, not a loop.
    expect(visionSpy).toHaveBeenCalledTimes(2);
    expect(fallbackSpy).toHaveBeenCalled();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.value).toBeUndefined();
  });
});
