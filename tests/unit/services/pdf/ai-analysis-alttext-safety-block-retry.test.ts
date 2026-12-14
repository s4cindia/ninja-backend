import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { GeminiBlockedResponseError } from '../../../../src/services/ai/gemini-errors';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

// QC finding (2026-12-13): a legitimate clinical/educational image can
// trip Gemini's own safety filter with no way to override it directly --
// analyzeAltText now retries once with the document's own /Title and
// /Subject added as context before giving up. analyzeAltText is private;
// exercise via cast, same convention as ai-analysis-alttext-decorative.test.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 150,
  element: 'img_p150_0_Im0',
};

const IMAGE: ImageInfo = {
  id: 'img_p150_0_Im0',
  pageNumber: 150,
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

const SAFETY_BLOCK = new GeminiBlockedResponseError('Candidate was blocked due to SAFETY', 'SAFETY');

describe('analyzeAltText — Gemini safety-block retry with document subject context', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries once with the document Title/Subject and recovers a real suggestion', async () => {
    const doc = await PDFDocument.create();
    doc.setTitle('Clinical Anatomy Atlas');
    doc.setSubject('Medical education');

    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImage')
      .mockRejectedValueOnce(SAFETY_BLOCK)
      .mockResolvedValueOnce({
        text: '{"isDecorative":false,"altText":"Anterior view of the heart","confidence":0.85,"rationale":"Clinical diagram"}',
        usage: { promptTokens: 20, completionTokens: 10 },
      } as never);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(res.suggestionType).toBe('alt-text');
    expect(res.value).toBe('Anterior view of the heart');
    expect(res.altTextSafetyBlockedAfterRetry).toBeUndefined();
    expect(geminiService.analyzeImage).toHaveBeenCalledTimes(2);

    // The retry's own prompt carries the document's real title/subject --
    // confirms the retry axis actually reaches the model, not just that a
    // second call happened.
    const secondCallPrompt = vi.mocked(geminiService.analyzeImage).mock.calls[1][2];
    expect(secondCallPrompt).toContain('Clinical Anatomy Atlas');
    expect(secondCallPrompt).toContain('Medical education');
  });

  it('flags manual review honestly (not silently) when still blocked after the retry', async () => {
    const doc = await PDFDocument.create();
    doc.setTitle('Clinical Anatomy Atlas');

    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(SAFETY_BLOCK);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text');
    expect(res.requiresManualReview).toBe(true);
    expect(res.altTextSafetyBlockedAfterRetry).toBe(true);
    expect(res.guidance).toContain('content safety filter');
    expect(geminiService.analyzeImage).toHaveBeenCalledTimes(2);
  });

  it('does not attempt a retry at all for a document with no Title or Subject', async () => {
    const doc = await PDFDocument.create();

    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(SAFETY_BLOCK);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(res.altTextSafetyBlockedAfterRetry).toBe(true);
    // Nothing to add to the prompt -- the retry branch is skipped entirely
    // rather than burning a second, identical call.
    expect(geminiService.analyzeImage).toHaveBeenCalledTimes(1);
  });

  it('never attempts a retry when no PDFDocument is passed at all', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(SAFETY_BLOCK);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', undefined);

    expect(res.altTextSafetyBlockedAfterRetry).toBe(true);
    expect(geminiService.analyzeImage).toHaveBeenCalledTimes(1);
  });
});
