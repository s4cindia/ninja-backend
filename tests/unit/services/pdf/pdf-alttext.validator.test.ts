/**
 * Tests for PDF Alt Text Validator
 *
 * Tests validation of alternative text for images in PDF documents.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { imageExtractorService, DocumentImages, ImageInfo } from '../../../../src/services/pdf/image-extractor.service';
import { pdfParserService, ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { GeminiBlockedResponseError } from '../../../../src/services/ai/gemini-errors';

// Mock dependencies
vi.mock('../../../../src/services/pdf/image-extractor.service');
vi.mock('../../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../../src/services/ai/gemini.service');

describe('PDFAltTextValidator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('validateFromFile', () => {
    it('should validate a PDF with all images having good alt text', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'A detailed chart showing sales growth over time', false),
        createMockImage(1, 1, 'Company logo', false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.issues).toHaveLength(0);
      expect(result.metadata.totalImages).toBe(2);
      expect(result.metadata.imagesWithAltText).toBe(2);
      expect(result.metadata.imagesWithoutAltText).toBe(0);
    });

    it('should identify critical issue for image with no alt text', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false), // No alt text
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.summary.critical).toBe(1);

      const noAltTextIssue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(noAltTextIssue).toBeDefined();
      expect(noAltTextIssue?.severity).toBe('critical');
      expect(noAltTextIssue?.message).toContain('no alternative text');
      expect(noAltTextIssue?.wcagCriteria).toContain('1.1.1');
    });

    it('should identify serious issue for generic alt text', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'image', false), // Generic alt text
        createMockImage(2, 0, 'photo', false), // Generic alt text
        createMockImage(3, 0, 'figure', false), // Generic alt text
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.serious).toBe(3);

      const genericIssues = result.issues.filter(i => i.code === 'MATTERHORN-13-004');
      expect(genericIssues).toHaveLength(3);
      expect(genericIssues[0].message).toContain('generic alt text');
    });

    it('should skip decorative images', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, true), // Decorative, no alt text - should be skipped
        createMockImage(1, 1, 'Important chart', false), // Not decorative
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      // Should only check the non-decorative image
      expect(result.issues).toHaveLength(0);
      expect(result.metadata.decorativeImages).toBe(1);
    });

    it('should not re-flag an image with an explicitly empty alt text ("") as missing alt text', async () => {
      // Regression: an empty /Alt is the PDF/UA-compliant way to mark an image
      // decorative (e.g. after applying the alt-text-decorative AI suggestion),
      // distinct from no /Alt entry at all (altText === undefined). Before this
      // fix, `!image.altText` treated both the same, so the re-audit kept
      // flagging MATTERHORN-13-001 even after a correct empty-alt fix was applied.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, '', false), // Explicitly empty alt text, not decorative-flagged
        createMockImage(1, 1, 'Important chart', false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.issues.find(i => i.code === 'MATTERHORN-13-001')).toBeUndefined();
    });

    it('should identify moderate issue for alt text that is too short', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'ab', false), // Too short (less than 3 chars)
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.moderate).toBe(1);

      const qualityIssue = result.issues.find(i => i.code === 'ALT-TEXT-QUALITY');
      expect(qualityIssue).toBeDefined();
      expect(qualityIssue?.message).toContain('too short');
    });

    it('should identify moderate issue for alt text that is too long', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const longAltText = 'A'.repeat(151); // Over 150 characters
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, longAltText, false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.moderate).toBe(1);

      const qualityIssue = result.issues.find(i => i.code === 'ALT-TEXT-QUALITY');
      expect(qualityIssue).toBeDefined();
      expect(qualityIssue?.message).toContain('too long');
    });

    it('should identify minor issue for redundant prefix', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'image of a sunset over mountains', false),
        createMockImage(2, 0, 'picture of a dog playing', false),
        createMockImage(3, 0, 'photo of the team', false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.minor).toBe(3);

      const prefixIssues = result.issues.filter(i => i.code === 'ALT-TEXT-REDUNDANT-PREFIX');
      expect(prefixIssues).toHaveLength(3);
      expect(prefixIssues[0].message).toContain('redundant prefix');
    });
  });

  describe('AI integration', () => {
    it('should use AI to generate alt text suggestions for images without alt text', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockResolvedValue({
        data: { isDecorative: false, altText: 'A colorful bar chart showing quarterly revenue growth', confidence: 0.9 },
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        attempts: 1,
      });

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(geminiService.analyzeImageWithSchema).toHaveBeenCalled();
      expect(result.issues[0].suggestion).toContain('AI-generated alt text');
      expect(result.issues[0].suggestion).toContain('bar chart');
    });

    it('should use AI to assess alt text quality', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, 'A chart', false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockResolvedValue({
        data: {
          matchesContent: false,
          suggestedAltText: 'Bar chart showing quarterly revenue growth from Q1 to Q4 2024',
        },
        usage: { promptTokens: 150, completionTokens: 30, totalTokens: 180 },
        attempts: 1,
      });

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(geminiService.analyzeImageWithSchema).toHaveBeenCalled();
      // Regression: quality-assessment calls also need the same 2048-token
      // budget (was 300, then 600, then 1000 — see the classification test above for why).
      expect(geminiService.analyzeImageWithSchema).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({ maxOutputTokens: 2048 }),
        expect.any(Object)
      );
      expect(result.summary.moderate).toBeGreaterThan(0);

      const qualityIssue = result.issues.find(i => i.code === 'ALT-TEXT-QUALITY');
      expect(qualityIssue).toBeDefined();
      expect(qualityIssue?.suggestion).toContain('quarterly revenue growth');
    });

    it('processes images concurrently and preserves document order in the output regardless of completion order (real incident fix, 2026-10-17)', async () => {
      // Real incident: validate() used to await one image at a time --
      // with 506 (X1.pdf) or 5934 (X4.pdf) images,
      // real per-image Gemini latency alone added up past the 15-minute
      // audit timeout even though nothing was actually broken. This proves
      // the fix: multiple images are in flight at once (all 4 Gemini calls
      // start before any of them resolves), and the output still comes back
      // in document order even when the SLOWEST-TO-START image is the
      // FIRST to resolve.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64-0', 'image/jpeg'),
        createMockImageWithBase64(1, 1, undefined, false, 'base64-1', 'image/jpeg'),
        createMockImageWithBase64(1, 2, undefined, false, 'base64-2', 'image/jpeg'),
        createMockImageWithBase64(1, 3, undefined, false, 'base64-3', 'image/jpeg'),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const callOrder: string[] = [];
      const pending: Array<(value: unknown) => void> = [];
      vi.mocked(geminiService.analyzeImageWithSchema).mockImplementation((base64) => {
        callOrder.push(base64 as string);
        return new Promise(resolve => {
          pending.push(resolve);
        });
      });

      const validatePromise = pdfAltTextValidator.validate(mockParsedPdf, true);

      // All 4 images' Gemini calls must start before any of them resolves --
      // proves the loop no longer awaits one image fully before starting
      // the next.
      await vi.waitFor(() => expect(callOrder).toHaveLength(4));

      // Resolve in REVERSE call order: the image that started LAST finishes
      // FIRST. If the output followed completion order instead of document
      // order, issues[0..3] would come back scrambled.
      [...pending].reverse().forEach((resolve, i) => {
        const base64 = callOrder[callOrder.length - 1 - i];
        resolve({
          data: { isDecorative: false, altText: `alt text for ${base64}`, confidence: 0.9 },
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          attempts: 1,
        });
      });

      const result = await validatePromise;

      expect(result.issues).toHaveLength(4);
      expect(result.issues[0].suggestion).toContain('base64-0');
      expect(result.issues[1].suggestion).toContain('base64-1');
      expect(result.issues[2].suggestion).toContain('base64-2');
      expect(result.issues[3].suggestion).toContain('base64-3');
    });

    it('should handle AI service failures gracefully', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const longAltText = 'This is a very long alt text that exceeds the recommended maximum length of 125 characters and should be flagged as a quality issue even without AI analysis';
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, longAltText, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      // Represents every retry attempt inside analyzeImageWithSchema being exhausted.
      vi.mocked(geminiService.analyzeImageWithSchema).mockRejectedValue(new Error('API error'));

      // Should not throw, but continue validation without AI
      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(result).toBeDefined();
      // Should still identify quality issues without AI (length-based checks)
      expect(result.summary.moderate).toBeGreaterThan(0);
    });

    it('requests structured JSON output (responseSchema) from Gemini for classification', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockResolvedValue({
        data: { isDecorative: false, altText: 'A chart', confidence: 0.9 },
        attempts: 1,
      });

      await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(geminiService.analyzeImageWithSchema).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({ responseSchema: expect.any(Object) }),
        expect.any(Object)
      );
    });

    it('requests a 2048-token budget for classification (regression: 300, 600, and 1000 were all too tight)', async () => {
      // A real trial showed the model frequently prefixing responses with an
      // unwanted preamble ("Here is the analysis...") that, combined with a
      // 300-token budget, truncated the JSON mid-string — and since retries
      // reuse the same budget, the same truncation recurred on every attempt.
      // A later real trial (2026-09-25, a 3843-image document) hit the same
      // finishReason:"MAX_TOKENS" truncation again at 600, so the budget was
      // raised further to 1000. A later trial still (2026-10-13, Williams_PDF,
      // job 3YW_ih7LyBAy7pfzZuMdx) hit it again even at 1000, so the budget
      // was raised to 2048 to match ai-analysis.service.ts's own converged
      // value for this same model + response shape.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockResolvedValue({
        data: { isDecorative: false, altText: 'A chart', confidence: 0.9 },
        attempts: 1,
      });

      await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(geminiService.analyzeImageWithSchema).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({ maxOutputTokens: 2048 }),
        expect.any(Object)
      );
    });

    it('falls back to a safe default when analyzeImageWithSchema exhausts its retries', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      // Simulates every retry inside analyzeImageWithSchema still failing schema
      // validation (e.g. the model kept returning non-JSON text) — the real
      // schema-rejection behavior is exercised at the gemini.service.ts level;
      // here we only need the validator to fall back safely rather than crash.
      vi.mocked(geminiService.analyzeImageWithSchema).mockRejectedValue(
        new Error('Invalid JSON response: Unexpected token \'H\', "Here is th"... is not valid JSON')
      );

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(result).toBeDefined();
      // No crash — schema validation rejects the mistyped fields and the
      // classifier falls back to its safe default (isDecorative: false,
      // altText: '', confidence: 0.5) rather than silently coercing bad
      // types (e.g. a truthy non-boolean string) or throwing.
      const noAltTextIssue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(noAltTextIssue).toBeDefined();
      expect(noAltTextIssue?.suggestion).toBe('AI-generated alt text: ""');
      expect(noAltTextIssue?.triage?.confidence).toBe(0.5);
    });

    it('flags a missing-alt-text image as manual review (not a fake AI-drafted result) when Gemini blocks the classification request', async () => {
      // Regression for a real, worse-than-silent gap: before this fix, ANY
      // failure here (including a genuine safety-filter block) fell back to
      // a fabricated "successful" classification (isDecorative: false,
      // altText: ''), which the caller presented as the misleading
      // suggestion 'AI-generated alt text: ""'. A GeminiBlockedResponseError
      // specifically should now be surfaced honestly instead.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImageWithBase64(1, 0, undefined, false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockRejectedValue(
        new GeminiBlockedResponseError('Candidate was blocked due to SAFETY', 'SAFETY')
      );

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      const noAltTextIssue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(noAltTextIssue).toBeDefined();
      expect(noAltTextIssue?.suggestion).not.toBe('AI-generated alt text: ""');
      expect(noAltTextIssue?.suggestion).toContain('safety filter');
      expect(noAltTextIssue?.triage?.disposition).toBe('manual');
      expect(noAltTextIssue?.triage?.confidence).toBe(0);
      expect(noAltTextIssue?.triage?.autoFix).toBeUndefined();
    });

    it('flags an existing-alt-text image for manual review when Gemini blocks the quality-assessment request (instead of silently passing through)', async () => {
      // Regression: before this fix, a blocked AI quality check silently
      // continued -- if the pre-existing alt text otherwise passed the
      // basic heuristic checks, NO issue was raised at all, so the operator
      // never learned this image's alt text couldn't be verified.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        // Long enough / non-generic enough to pass every heuristic check on
        // its own, so without this fix no issue would be raised at all.
        createMockImageWithBase64(1, 0, 'A detailed chart showing sales growth over time', false, 'base64data', 'image/jpeg'),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);
      vi.mocked(geminiService.analyzeImageWithSchema).mockRejectedValue(
        new GeminiBlockedResponseError('Candidate was blocked due to SAFETY', 'SAFETY')
      );

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      const qualityIssue = result.issues.find(i => i.code === 'ALT-TEXT-QUALITY');
      expect(qualityIssue).toBeDefined();
      expect(qualityIssue?.message).toContain('safety filter');
      expect(qualityIssue?.suggestion).toContain('Manual review required');
    });
  });

  describe('onProgress callback', () => {
    // Real incident (2026-09-25): a 3843-image document ran validate()'s
    // image loop for 20+ minutes with no signal to the caller at all -- the
    // only progress report available is per-VALIDATOR (before/after this
    // entire loop), never per-image within it. A new stale-job watchdog that
    // fails anything with no DB update for 20+ minutes then killed the job
    // as "orphaned" even though it was still genuinely working. onProgress
    // exists so the caller can touch Job.updatedAt periodically during a
    // long image-heavy run.
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('always calls onProgress on the final image, even with zero elapsed time', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'Fine alt text here', false),
        createMockImage(1, 1, 'Also fine alt text', false),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const onProgress = vi.fn();
      await pdfAltTextValidator.validate(mockParsedPdf, false, onProgress);

      expect(onProgress).toHaveBeenCalledWith(2, 2);
    });

    it('calls onProgress with the total up front, before any image completes', async () => {
      // Real gap this closes: a job that dies during image validation (a
      // crash, a timeout, a stale-job watchdog false-positive) before ANY
      // image finishes previously left no record of the document's total
      // image count at all -- losing a real data point for later
      // audit-time-estimation work, not just a progress-UI nicety.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'Fine alt text here', false),
        createMockImage(1, 1, 'Also fine alt text', false),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const onProgress = vi.fn();
      await pdfAltTextValidator.validate(mockParsedPdf, false, onProgress);

      expect(onProgress.mock.calls[0]).toEqual([0, 2]);
    });

    it('throttles to at most one call per 30s while still-in-progress, independent of image count', async () => {
      const mockParsedPdf = createMockParsedPdf();
      // Three non-final images -- if onProgress fired per-image regardless of
      // elapsed time, this would be 3 more calls before the final (4th) image.
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'Fine alt text here', false),
        createMockImage(1, 1, 'Fine alt text here', false),
        createMockImage(1, 2, 'Fine alt text here', false),
        createMockImage(1, 3, 'Fine alt text here', false),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const onProgress = vi.fn();
      const validatePromise = pdfAltTextValidator.validate(mockParsedPdf, false, onProgress);
      // No time advance between images 1-3 -- still within the 30s window.
      await validatePromise;

      // The upfront total call, plus only the final-image flush -- the three
      // earlier images were all throttled since no wall-clock time passed
      // between them.
      expect(onProgress).toHaveBeenCalledTimes(2);
      expect(onProgress).toHaveBeenCalledWith(4, 4);
    });

    it('is optional -- validate() still works with no onProgress argument', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'Fine alt text here', false),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      await expect(pdfAltTextValidator.validate(mockParsedPdf, false)).resolves.toBeDefined();
    });

    it('awaits an async onProgress before resolving (CodeRabbit catch, PR #621)', async () => {
      // Without awaiting the final-image call, validate() could resolve --
      // and the caller's own onValidatorComplete could start its own
      // read-modify-write of the same Job.input JSON blob -- while
      // onProgress's write was still in flight, silently clobbering
      // whichever field lost the race.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'Fine alt text here', false),
      ]);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      let progressResolved = false;
      const onProgress = vi.fn().mockImplementation(() => Promise.resolve().then(() => {
        progressResolved = true;
      }));

      await pdfAltTextValidator.validate(mockParsedPdf, false, onProgress);

      expect(progressResolved).toBe(true);
    });
  });

  describe('severity classification', () => {
    it('should classify no alt text as critical', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.critical).toBe(1);
      expect(result.issues[0].severity).toBe('critical');
    });

    it('should classify generic alt text as serious', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'image', false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.serious).toBe(1);
      expect(result.issues[0].severity).toBe('serious');
    });

    it('should classify quality issues as moderate', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'ab', false), // Too short
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.moderate).toBe(1);
      expect(result.issues[0].severity).toBe('moderate');
    });

    it('should classify redundant prefix as minor', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, 'image of a sunset', false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.minor).toBe(1);
      expect(result.issues[0].severity).toBe('minor');
    });
  });

  describe('WCAG and Matterhorn mapping', () => {
    it('should map all issues to WCAG 1.1.1', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false), // No alt text
        createMockImage(2, 0, 'image', false), // Generic
        createMockImage(3, 0, 'ab', false), // Too short
        createMockImage(4, 0, 'image of a tree', false), // Redundant prefix
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      // All issues should have WCAG 1.1.1
      for (const issue of result.issues) {
        expect(issue.wcagCriteria).toContain('1.1.1');
      }
    });

    it('should use correct Matterhorn checkpoints', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false), // MATTERHORN-13-001
        createMockImage(2, 0, 'image', false), // MATTERHORN-13-004
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      const noAltIssue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(noAltIssue).toBeDefined();

      const genericIssue = result.issues.find(i => i.code === 'MATTERHORN-13-004');
      expect(genericIssue).toBeDefined();
    });
  });

  describe('summary calculation', () => {
    it('should correctly calculate issue summary', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false), // Critical
        createMockImage(2, 0, 'image', false), // Serious
        createMockImage(3, 0, 'ab', false), // Moderate
        createMockImage(4, 0, 'image of a tree', false), // Minor
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      expect(result.summary.critical).toBe(1);
      expect(result.summary.serious).toBe(1);
      expect(result.summary.moderate).toBe(1);
      expect(result.summary.minor).toBe(1);
      expect(result.summary.total).toBe(4);
    });
  });

  describe('issue location (certification finding F-22)', () => {
    it('reports each distinct image\'s own real position on the page, not image.index + 1', async () => {
      // Three DIFFERENT-named XObjects on one page each have their own
      // occurrence index 0 (first/only invocation of their own name) --
      // image.index + 1 would report "Image 1" for all three. Confirmed
      // real: three distinct images on one page all citing the same wrong
      // location in a certification report.
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(74, 0, undefined, false),
        createMockImage(74, 0, undefined, false),
        createMockImage(74, 0, undefined, false),
      ].map((img, i) => ({ ...img, id: `img_p74_0_Im${i}` })));

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      const locations = result.issues
        .filter(i => i.code === 'MATTERHORN-13-001')
        .map(i => i.location);
      expect(locations).toEqual(['Page 74, Image 1', 'Page 74, Image 2', 'Page 74, Image 3']);
    });
  });

  describe('write-target-unresolved flag (certification finding F-22)', () => {
    it('flags a no-alt issue as manual, not AI-draftable, when the image\'s Figure was only found via the detection-only fallback', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        { ...createMockImage(72, 0, undefined, false), writeTargetUnresolved: true },
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      const issue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(issue).toBeDefined();
      expect(issue?.triage?.disposition).toBe('manual');
      expect(issue?.suggestion).toContain('manually');
    });

    it('does not set the manual flag for an ordinary no-alt image (fallback not needed)', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        createMockImage(1, 0, undefined, false),
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', false);

      const issue = result.issues.find(i => i.code === 'MATTERHORN-13-001');
      expect(issue).toBeDefined();
      expect(issue?.triage).toBeUndefined();
    });

    it('flags a fallback-resolved image\'s GENERIC alt text as manual too (not just the no-alt-text case)', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        { ...createMockImage(72, 0, 'image', false), writeTargetUnresolved: true },
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      const issue = result.issues.find(i => i.code === 'MATTERHORN-13-004');
      expect(issue).toBeDefined();
      expect(issue?.triage?.disposition).toBe('manual');
      expect(issue?.suggestion).toContain('fallback check');
    });

    it('flags a fallback-resolved image\'s quality issue as manual with NO AI-drafted replacement text, and skips the AI call entirely', async () => {
      const mockParsedPdf = createMockParsedPdf();
      const mockDocImages = createMockDocumentImages([
        { ...createMockImageWithBase64(72, 0, 'ab', false, 'base64data', 'image/jpeg'), writeTargetUnresolved: true },
      ]);

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue(mockDocImages);

      // useAI=true -- without the writeTargetUnresolved guard, "too short"
      // alt text with base64 present would reach assessAltTextWithAI
      // (geminiService.analyzeImageWithSchema) and populate
      // quality.suggestedAltText. Confirms both that it's skipped and that
      // the issue still carries no drafted replacement.
      const result = await pdfAltTextValidator.validateFromFile('/path/to/test.pdf', true);

      expect(geminiService.analyzeImageWithSchema).not.toHaveBeenCalled();

      const issue = result.issues.find(i => i.code === 'ALT-TEXT-QUALITY');
      expect(issue).toBeDefined();
      expect(issue?.triage?.disposition).toBe('manual');
      expect(issue?.suggestion).toContain('fallback check');
      expect(issue?.suggestion).not.toMatch(/AI suggestion/i);
    });
  });
});

// Helper functions to create mock data

function createMockParsedPdf(): ParsedPDF {
  return {
    filePath: '/test/document.pdf',
    fileSize: 1024000,
    structure: {
      pageCount: 10,
      metadata: {
        isTagged: true,
        language: 'en',
        title: 'Test Document',
        suspect: false,
        hasAcroForm: false,
      },
      outline: [],
      pages: Array.from({ length: 10 }, (_, i) => ({
        pageNumber: i + 1,
        width: 612,
        height: 792,
        tags: [],
        images: [],
        links: [],
        annotations: [],
      })),
    },
    pdfLibDoc: {} as ParsedPDF['pdfLibDoc'],
    pdfjsDoc: {} as ParsedPDF['pdfjsDoc'],
  };
}

function createMockImage(
  pageNumber: number,
  index: number,
  altText: string | undefined,
  isDecorative: boolean
): ImageInfo {
  return {
    id: `img_p${pageNumber}_${index}`,
    pageNumber,
    index,
    position: { x: 50, y: 100, width: 200, height: 150 },
    dimensions: { width: 200, height: 150 },
    format: 'jpeg',
    colorSpace: 'DeviceRGB',
    bitsPerComponent: 8,
    hasAlpha: false,
    fileSizeBytes: 12345,
    altText,
    isDecorative,
    mimeType: 'image/jpeg',
  };
}

function createMockImageWithBase64(
  pageNumber: number,
  index: number,
  altText: string | undefined,
  isDecorative: boolean,
  base64: string,
  mimeType: string
): ImageInfo {
  return {
    ...createMockImage(pageNumber, index, altText, isDecorative),
    base64,
    mimeType,
  };
}

function createMockDocumentImages(images: ImageInfo[]): DocumentImages {
  const pageMap = new Map<number, ImageInfo[]>();

  for (const image of images) {
    if (!pageMap.has(image.pageNumber)) {
      pageMap.set(image.pageNumber, []);
    }
    pageMap.get(image.pageNumber)!.push(image);
  }

  const pages = Array.from(pageMap.entries()).map(([pageNumber, pageImages]) => ({
    pageNumber,
    images: pageImages,
    totalImages: pageImages.length,
  }));

  const imagesWithAltText = images.filter(img => !img.isDecorative && img.altText).length;
  const imagesWithoutAltText = images.filter(img => !img.isDecorative && !img.altText).length;
  const decorativeImages = images.filter(img => img.isDecorative).length;

  return {
    pages,
    totalImages: images.length,
    imageFormats: { jpeg: images.length },
    imagesWithAltText,
    imagesWithoutAltText,
    decorativeImages,
  };
}
