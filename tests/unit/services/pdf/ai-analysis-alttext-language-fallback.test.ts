/**
 * Item 5 follow-up (2026-12-03): the original fix (ai-analysis-alttext-
 * language.test.ts) only ever read the document's catalog /Lang -- a real
 * title with NO /Lang at all (T6's exact failure mode) got nothing out of
 * it. Covers the three pieces added to close that gap:
 *   1. resolveEffectiveDocumentLanguage -- catalog /Lang, else detected
 *      from the document's own text (same detector as #2 below).
 *   2. resolveEffectiveLanguageForIssue -- a Figure's own inherited /Lang
 *      overrides the document default when the struct tree declares one.
 *   3. generateWithLanguageEnforcement -- validates a drafted response
 *      actually came back in the target language, redrafts once with a
 *      stronger instruction, then rejects (no alt applied) rather than
 *      ever applying the wrong language.
 * Plus an end-to-end dispatchIssue scenario for a German synthetic
 * document with no /Lang anywhere, per the user's own test request.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { aiAnalysisService, type AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfModifierService } from '../../../../src/services/pdf/pdf-modifier.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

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

describe('generateWithLanguageEnforcement', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the first attempt unchanged when targetLanguage is unset -- no detection call at all', async () => {
    const detectSpy = vi.spyOn(svc, 'detectLanguageFromText');
    const generate = vi.fn().mockResolvedValue({ suggestionType: 'alt-text', value: 'A red apple', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });

    const res = await svc.generateWithLanguageEnforcement(undefined, generate);

    expect(res.value).toBe('A red apple');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(false);
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it('returns the first attempt unchanged when it already validates as the target language', async () => {
    vi.spyOn(svc, 'detectLanguageFromText').mockResolvedValue({ languageCode: 'de-DE', confidence: 0.9, rationale: 'r' });
    const generate = vi.fn().mockResolvedValue({ suggestionType: 'alt-text', value: 'Ein roter Apfel', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });

    const res = await svc.generateWithLanguageEnforcement('de-DE', generate);

    expect(res.value).toBe('Ein roter Apfel');
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('skips enforcement entirely for a requiresManualReview suggestion -- the separate standalone generator is out of scope', async () => {
    const detectSpy = vi.spyOn(svc, 'detectLanguageFromText');
    const generate = vi.fn().mockResolvedValue({
      suggestionType: 'alt-text', value: 'A red apple', confidence: 0, rationale: 'r', model: 'gemini-flash', applyMode: 'guidance-only', requiresManualReview: true,
    });

    const res = await svc.generateWithLanguageEnforcement('de-DE', generate);

    expect(res.value).toBe('A red apple');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it('redrafts once with forceStrong=true when the first attempt is in the wrong language, and accepts a corrected retry', async () => {
    const detectSpy = vi.spyOn(svc, 'detectLanguageFromText')
      .mockResolvedValueOnce({ languageCode: 'en-US', confidence: 0.9, rationale: 'r' })
      .mockResolvedValueOnce({ languageCode: 'de-DE', confidence: 0.9, rationale: 'r' });
    const generate = vi.fn()
      .mockResolvedValueOnce({ suggestionType: 'alt-text', value: 'A red apple', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' })
      .mockResolvedValueOnce({ suggestionType: 'alt-text', value: 'Ein roter Apfel', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });

    const res = await svc.generateWithLanguageEnforcement('de-DE', generate);

    expect(res.value).toBe('Ein roter Apfel');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenNthCalledWith(2, true);
    expect(detectSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects (no value applied) when both the first attempt and the stronger retry are still in the wrong language', async () => {
    vi.spyOn(svc, 'detectLanguageFromText').mockResolvedValue({ languageCode: 'en-US', confidence: 0.9, rationale: 'r' });
    const generate = vi.fn()
      .mockResolvedValueOnce({ suggestionType: 'alt-text', value: 'A red apple', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' })
      .mockResolvedValueOnce({ suggestionType: 'alt-text', value: 'Still English', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });

    const res = await svc.generateWithLanguageEnforcement('de-DE', generate);

    expect(res.altTextLanguageRejected).toBe(true);
    expect(res.languageRejectedAlt).toBe('Still English');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('fails open (accepts the result) when the detector itself fails, rather than blocking a real suggestion over a detector hiccup', async () => {
    vi.spyOn(svc, 'detectLanguageFromText').mockResolvedValue(null);
    const generate = vi.fn().mockResolvedValue({ suggestionType: 'alt-text', value: 'A red apple', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' });

    const res = await svc.generateWithLanguageEnforcement('de-DE', generate);

    expect(res.value).toBe('A red apple');
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe('resolveEffectiveDocumentLanguage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the catalog /Lang directly when present, with no detection call', async () => {
    const detectSpy = vi.spyOn(geminiService, 'generateWithSchema');
    const parsed = { parsedPdf: { structure: { metadata: { language: 'fr-FR' } } }, pages: [] } as unknown as PdfParseResult;

    const res = await svc.resolveEffectiveDocumentLanguage(parsed);

    expect(res).toEqual({ languageCode: 'fr-FR', source: 'catalog' });
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("detects from the document's own text sample when the catalog has no /Lang at all -- T6's exact failure mode", async () => {
    vi.spyOn(geminiService, 'generateWithSchema').mockResolvedValue({
      data: { languageCode: 'de-DE', confidence: 0.92, rationale: 'German prose throughout' },
      usage: { promptTokens: 5, completionTokens: 5 },
    } as never);
    const parsed = {
      parsedPdf: { structure: { metadata: {} } },
      pages: [{ content: [{ text: 'Ein deutsches Dokument ohne erklärte Sprache.' }] }],
    } as unknown as PdfParseResult;

    const res = await svc.resolveEffectiveDocumentLanguage(parsed);

    expect(res).toMatchObject({ languageCode: 'de-DE', source: 'detected', confidence: 0.92 });
  });

  it('returns undefined when there is no catalog /Lang AND no text to sample', async () => {
    const detectSpy = vi.spyOn(geminiService, 'generateWithSchema');
    const parsed = { parsedPdf: { structure: { metadata: {} } }, pages: [{ content: [] }] } as unknown as PdfParseResult;

    const res = await svc.resolveEffectiveDocumentLanguage(parsed);

    expect(res).toBeUndefined();
    expect(detectSpy).not.toHaveBeenCalled();
  });
});

describe('resolveEffectiveLanguageForIssue', () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses the Figure's own inherited /Lang when the struct tree declares one, without ever calling the document-level resolver", async () => {
    vi.spyOn(pdfModifierService, 'resolveInheritedLang').mockReturnValue('ja-JP');
    const getDocumentLanguageResolution = vi.fn().mockResolvedValue({ languageCode: 'de-DE', source: 'catalog' });
    const issue = { id: 'i1', source: 'pdf', severity: 'serious', code: 'X', message: '', element: 'img_p1_0_Im0' } as AuditIssue;
    const parsed = { parsedPdf: { pdfLibDoc: {} } } as unknown as PdfParseResult;

    const res = await svc.resolveEffectiveLanguageForIssue(issue, parsed, getDocumentLanguageResolution);

    expect(res).toBe('ja-JP');
    expect(getDocumentLanguageResolution).not.toHaveBeenCalled();
  });

  it("falls back to the document's own effective language when the Figure declares no override", async () => {
    vi.spyOn(pdfModifierService, 'resolveInheritedLang').mockReturnValue(undefined);
    const getDocumentLanguageResolution = vi.fn().mockResolvedValue({ languageCode: 'de-DE', source: 'detected' });
    const issue = { id: 'i1', source: 'pdf', severity: 'serious', code: 'X', message: '', element: 'img_p1_0_Im0' } as AuditIssue;
    const parsed = { parsedPdf: { pdfLibDoc: {} } } as unknown as PdfParseResult;

    const res = await svc.resolveEffectiveLanguageForIssue(issue, parsed, getDocumentLanguageResolution);

    expect(res).toBe('de-DE');
  });
});

describe('End-to-end via dispatchIssue: a German synthetic document with no /Lang at all (T6\'s exact failure mode)', () => {
  afterEach(() => vi.restoreAllMocks());

  function germanIssue(id: string): AuditIssue {
    return { id, source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001', message: 'Image has no alt text', pageNumber: 1, element: 'img_p1_0_Im0' };
  }

  function germanParsed(): PdfParseResult {
    return {
      parsedPdf: { structure: { metadata: {} }, pdfLibDoc: {} },
      pages: [{ content: [{ text: 'Dieses Dokument ist vollstandig auf Deutsch geschrieben und erklart keine Sprache im Katalog.' }] }],
    } as unknown as PdfParseResult;
  }

  it('detects German from the text sample and drafts alt text with a German instruction, with no retry needed when the draft is already German', async () => {
    const detectSpy = vi.spyOn(geminiService, 'generateWithSchema').mockResolvedValue({
      data: { languageCode: 'de-DE', confidence: 0.93, rationale: 'German prose throughout' },
      usage: { promptTokens: 5, completionTokens: 5 },
    } as never);
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
      text: '{"isDecorative":false,"altText":"Ein roter Apfel auf einem Tisch","confidence":0.9,"rationale":"r"}',
      usage: { promptTokens: 1, completionTokens: 1 },
    } as never);

    const issue = germanIssue('alt-de-1');
    const imageById = new Map([['img_p1_0_Im0', IMAGE]]);
    const parsed = germanParsed();

    const res = await svc.dispatchIssue(
      issue, parsed, CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'german.pdf',
      () => svc.resolveEffectiveDocumentLanguage(parsed)
    );

    expect(detectSpy).toHaveBeenCalled(); // the document-language fallback detection really ran
    const visionPrompt = visionSpy.mock.calls[0][2] as string;
    expect(visionPrompt).toContain("document's own declared language");
    expect(visionPrompt).toContain('de-DE');
    expect(res?.value).toBe('Ein roter Apfel auf einem Tisch');
    expect(res?.altTextLanguageRejected).toBeUndefined();
  });

  it('redrafts once with a stronger instruction when the first vision draft comes back in English, and accepts the corrected retry', async () => {
    vi.spyOn(geminiService, 'generateWithSchema')
      .mockResolvedValueOnce({ data: { languageCode: 'de-DE', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never) // document detection
      .mockResolvedValueOnce({ data: { languageCode: 'en-US', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never) // validate 1st draft: wrong
      .mockResolvedValueOnce({ data: { languageCode: 'de-DE', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never); // validate retry: correct
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImage')
      .mockResolvedValueOnce({ text: '{"isDecorative":false,"altText":"A red apple","confidence":0.9,"rationale":"r"}', usage: { promptTokens: 1, completionTokens: 1 } } as never)
      .mockResolvedValueOnce({ text: '{"isDecorative":false,"altText":"Ein roter Apfel","confidence":0.9,"rationale":"r"}', usage: { promptTokens: 1, completionTokens: 1 } } as never);

    const issue = germanIssue('alt-de-2');
    const imageById = new Map([['img_p1_0_Im0', IMAGE]]);
    const parsed = germanParsed();

    const res = await svc.dispatchIssue(
      issue, parsed, CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'german.pdf',
      () => svc.resolveEffectiveDocumentLanguage(parsed)
    );

    expect(visionSpy).toHaveBeenCalledTimes(2);
    expect(visionSpy.mock.calls[1][2]).toContain('IMPORTANT');
    expect(res?.value).toBe('Ein roter Apfel');
    expect(res?.altTextLanguageRejected).toBeUndefined();
  });

  it('rejects rather than applying wrong-language alt text when even the stronger retry still comes back in English', async () => {
    vi.spyOn(geminiService, 'generateWithSchema')
      .mockResolvedValueOnce({ data: { languageCode: 'de-DE', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never) // document detection
      .mockResolvedValue({ data: { languageCode: 'en-US', confidence: 0.9, rationale: 'r' }, usage: { promptTokens: 1, completionTokens: 1 } } as never); // every validation: still English
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
      text: '{"isDecorative":false,"altText":"A red apple","confidence":0.9,"rationale":"r"}',
      usage: { promptTokens: 1, completionTokens: 1 },
    } as never);

    const issue = germanIssue('alt-de-3');
    const imageById = new Map([['img_p1_0_Im0', IMAGE]]);
    const parsed = germanParsed();

    const res = await svc.dispatchIssue(
      issue, parsed, CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'german.pdf',
      () => svc.resolveEffectiveDocumentLanguage(parsed)
    );

    expect(visionSpy).toHaveBeenCalledTimes(2); // first attempt + one retry, never more
    expect(res?.altTextLanguageRejected).toBe(true);
    expect(res?.languageRejectedAlt).toBe('A red apple');
    expect(res?.value).toBeUndefined();
    expect(res?.applyMode).toBe('guidance-only');
  });
});
