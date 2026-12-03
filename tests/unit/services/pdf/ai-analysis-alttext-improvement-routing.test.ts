/**
 * Real incident, 2026-11-29: analyzeAltTextImprovement always asked Gemini
 * to "improve" whatever alt text already existed (the schema FORCES a
 * non-empty improvedAltText back every time -- there is no way for the
 * model to say "the existing text is already fine"), and auto-applied that
 * forced rewrite under Full Auto Mode with no check for whether the
 * existing text was already real, publisher-authored content. Confirmed
 * via measure.py's source_alt_lost: ~100 of T3's (T3) 311
 * existing alt texts were lost this way.
 *
 * Fix: only honor the caller's apply-to-pdf mode when the EXISTING alt text
 * is itself empty or a bare generic placeholder (isGenericOrPlaceholderAlt,
 * pdf-modifier.service.ts) -- anything else is forced to guidance-only,
 * with the AI's draft still attached so an operator can review and apply
 * it by hand.
 */
import { describe, it, expect, vi } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';

// dispatchIssue is private; exercise via cast, same pattern as every other
// *-routing.test.ts in this suite.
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

function issueFor(elementId = 'img_p1_0_Im0'): AuditIssue {
  return {
    id: 'pdf-alttext-quality-1',
    source: 'pdf-alttext',
    severity: 'moderate',
    code: 'ALT-TEXT-QUALITY',
    message: 'Image on page 1 has alt text quality issues',
    category: 'alt-text',
    element: elementId,
    pageNumber: 1,
  } as AuditIssue;
}

function buildParsed(): PdfParseResult {
  return { isTagged: true, pages: [{}] } as unknown as PdfParseResult;
}

function imageWith(elementId: string, altText: string | undefined): Map<string, ImageInfo> {
  const map = new Map<string, ImageInfo>();
  map.set(elementId, { altText, base64: 'ZmFrZQ==', mimeType: 'image/png' } as unknown as ImageInfo);
  return map;
}

describe('dispatchIssue: alt-text-improvement (ALT-TEXT-QUALITY) routing', () => {
  it('forces guidance-only (never apply-to-pdf) when the existing alt text is real, even under an apply-to-pdf config', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'A model improved caption', confidence: 0.8, rationale: 'reworded for clarity' },
      usage: { promptTokens: 10, completionTokens: 5 },
    } as never);

    const imageById = imageWith('img_p1_0_Im0', 'A publisher-written description of the chart');
    const res = await svc.dispatchIssue(issueFor(), buildParsed(), CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text-improvement');
    expect(res.applyMode).toBe('guidance-only');
    // The AI's draft is still attached for operator review, per the rule --
    // never silently dropped, just never auto-applied.
    expect(res.guidance).toContain('A model improved caption');
    expect(res.guidance).toContain('A publisher-written description of the chart');
  });

  it('still allows apply-to-pdf when the existing alt text is empty', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'A real description', confidence: 0.9, rationale: 'drafted fresh' },
      usage: { promptTokens: 10, completionTokens: 5 },
    } as never);

    const imageById = imageWith('img_p1_0_Im0', '');
    const res = await svc.dispatchIssue(issueFor(), buildParsed(), CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('A real description');
  });

  it('still allows apply-to-pdf when the existing alt text is a bare generic placeholder', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'A real description', confidence: 0.9, rationale: 'drafted fresh' },
      usage: { promptTokens: 10, completionTokens: 5 },
    } as never);

    const imageById = imageWith('img_p1_0_Im0', 'Image');
    const res = await svc.dispatchIssue(issueFor(), buildParsed(), CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    expect(res.applyMode).toBe('apply-to-pdf');
  });

  it('still forces guidance-only for real existing alt even when the tenant config is already guidance-only (no behavior change there, just confirms the new gate does not fight the old one)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue(null);
    vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { improvedAltText: 'A model improved caption', confidence: 0.8, rationale: 'reworded' },
      usage: { promptTokens: 10, completionTokens: 5 },
    } as never);

    const guidanceOnlyConfig: AiRemediationConfig = { ...CONFIG, altTextMode: 'guidance-only' };
    const imageById = imageWith('img_p1_0_Im0', 'A publisher-written description');
    const res = await svc.dispatchIssue(issueFor(), buildParsed(), guidanceOnlyConfig, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    expect(res.applyMode).toBe('guidance-only');
  });
});
