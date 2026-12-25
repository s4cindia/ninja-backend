/**
 * dispatchIssue keeps a production slug or a photo credit out of a Figure's
 * alt text, grounds a text-only Figure on all of its MCIDs, and drafts a
 * Figure's text as math only when the transcript shows math. Before this, a
 * Figure whose first MCID held a slug got the slug as its alt, a credit
 * drawn with a "decorative" photo became the photo's alt, and a label set in
 * two type sizes was drafted as an expression with a "subscript" in it. All
 * text here is invented.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  aiAnalysisService,
  CREDIT_ONLY_FIGURE_GUIDANCE,
  DECORATIVE_CREDIT_ONLY_GUIDANCE,
} from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

vi.mock('../../../../src/services/pdf/pdf-content-stream-io', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/services/pdf/pdf-content-stream-io')>(
    '../../../../src/services/pdf/pdf-content-stream-io'
  );
  return { ...actual, decodePageContent: vi.fn() };
});
vi.mock('../../../../src/services/ai/gemini.service', () => ({
  geminiService: { generateWithSchema: vi.fn() },
}));

import { decodePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';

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

const SLUG = 'Q1234/Writer/AB CD.02/556677/final/R3';
const spaced = (s: string) => s.split('').filter((c) => c !== ' ').join(' ');

const textMcid = (mcid: number, text: string) => `/Figure <</MCID ${mcid} >>BDC\nBT\n(${text})Tj\nET\nEMC\n`;

function figureIssue(overrides: Partial<AuditIssue> = {}): AuditIssue {
  return {
    id: 'pdf-figure-structtree-1',
    source: 'pdf-figure-structtree',
    severity: 'critical',
    code: 'MATTERHORN-13-001',
    message: 'Figure "figure_p1_mc5" on page 1 has no alternative text',
    category: 'alt-text',
    pageNumber: 1,
    element: 'figure_p1_mc5',
    ...overrides,
  } as AuditIssue;
}

const buildParsed = () => ({ parsedPdf: { pdfLibDoc: {} }, pages: [{}] }) as unknown as PdfParseResult;
const dispatch = (issue: AuditIssue, imageById = new Map()) =>
  svc.dispatchIssue(issue, buildParsed(), CONFIG, imageById, new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

describe('dispatchIssue: a text-only Figure holding a slug or a credit', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retags a Figure whose only text is a production slug, never using it as alt text', async () => {
    vi.mocked(decodePageContent).mockReturnValue(textMcid(5, SLUG));

    const res = await dispatch(figureIssue());

    expect(res.suggestionType).toBe('drop-empty-figure-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.guidance).toContain('production slug');
    expect(geminiService.generateWithSchema).not.toHaveBeenCalled();
  });

  it('sends a Figure whose only text is a photo credit to a person, with no alt written', async () => {
    vi.mocked(decodePageContent).mockReturnValue(textMcid(5, 'Photo by Sam Lee'));

    const res = await dispatch(figureIssue());

    expect(res.suggestionType).toBe('alt-text');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(CREDIT_ONLY_FIGURE_GUIDANCE);
  });

  it('grounds on all of the Figure\'s MCIDs, leaving out the slug its first MCID holds', async () => {
    vi.mocked(decodePageContent).mockReturnValue(textMcid(5, SLUG) + textMcid(6, 'Source Tributary Main channel'));
    vi.spyOn(pdfStructureWriterService, 'figureLeafMcids').mockReturnValue([5, 6]);

    const res = await dispatch(figureIssue());

    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.value).toBe('Source Tributary Main channel');
  });

  it('is not text-only when another of the Figure\'s MCIDs holds an image: the image is drafted instead', async () => {
    vi.mocked(decodePageContent).mockReturnValue(textMcid(5, 'Source Tributary') + '/Figure <</MCID 6 >>BDC\n/Im0 Do\nEMC\n');
    vi.spyOn(pdfStructureWriterService, 'figureLeafMcids').mockReturnValue([5, 6]);
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue({ id: 'page_render_p1', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' });
    const drafted = { suggestionType: 'alt-text', value: 'A map of a river and its delta', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };
    const analyze = vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);

    const res = await dispatch(figureIssue());

    expect(analyze).toHaveBeenCalled();
    expect(res.value).toBe('A map of a river and its delta');
  });

  it('falls back to the issue\'s own MCID when the Figure cannot be resolved', async () => {
    vi.mocked(decodePageContent).mockReturnValue(textMcid(5, 'Source Tributary Main channel'));
    vi.spyOn(pdfStructureWriterService, 'figureLeafMcids').mockReturnValue(null);

    const res = await dispatch(figureIssue());

    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.value).toBe('Source Tributary Main channel');
  });
});

describe('dispatchIssue: a decorative verdict whose only own text is a credit or a slug', () => {
  afterEach(() => vi.restoreAllMocks());

  const imageIssue = () => figureIssue({ id: 'alt-img-1', element: 'img_p1_0_Im0', boundingBox: undefined });
  const images = () => new Map([['img_p1_0_Im0', { id: 'img_p1_0_Im0', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' }]]);
  const decorative = { suggestionType: 'alt-text-decorative', confidence: 0.9, rationale: 'ornamental', model: 'gemini-flash', applyMode: 'apply-to-pdf' };

  it('keeps a letter-spaced credit out of the alt and asks a person to check the image', async () => {
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(decorative);
    const credit = spaced('Jane Doe/Studio/Shutterstock');
    vi.spyOn(pdfStructureWriterService, 'figureOwnText').mockReturnValue({ hasText: true, text: credit, pieces: [credit] });

    const res = await dispatch(imageIssue(), images());

    expect(res.suggestionType).toBe('alt-text-decorative');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(DECORATIVE_CREDIT_ONLY_GUIDANCE);
  });

  it('does the same for a slug', async () => {
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(decorative);
    vi.spyOn(pdfStructureWriterService, 'figureOwnText').mockReturnValue({ hasText: true, text: SLUG, pieces: [SLUG] });

    const res = await dispatch(imageIssue(), images());

    expect(res.applyMode).toBe('guidance-only');
    expect(res.guidance).toBe(DECORATIVE_CREDIT_ONLY_GUIDANCE);
  });

  it('grounds the alt on the labels drawn with the image, leaving the credit out', async () => {
    vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(decorative);
    vi.spyOn(pdfStructureWriterService, 'figureOwnText').mockReturnValue({
      hasText: true,
      text: 'Photo by Sam Lee Source Tributary',
      pieces: ['Photo by Sam Lee', 'Source Tributary'],
    });

    const res = await dispatch(imageIssue(), images());

    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.value).toBe('Source Tributary');
  });
});

describe('dispatchIssue: the inline-math step needs a sign of math', () => {
  afterEach(() => vi.clearAllMocks());

  // A label in two type sizes: the second run's smaller Tm scale reads as
  // "smaller-script", with no symbol, operator or short script piece.
  const TWO_SIZE_LABEL = `/Figure <</MCID 5 >>BDC
BT
11 0 0 11 100 700 Tm
(River basin )Tj
8 0 0 8 100 690 Tm
(upper and lower reaches)Tj
ET
EMC
`;

  it('does not draft ordinary words as math: they are grounded as the Figure\'s text instead', async () => {
    vi.mocked(decodePageContent).mockReturnValue(TWO_SIZE_LABEL);
    vi.mocked(geminiService.generateWithSchema).mockResolvedValue({
      data: { altText: 'River basin subscript upper and lower reaches', confidence: 0.9, rationale: 'r' },
      usage: { promptTokens: 1, completionTokens: 1 },
    } as never);
    const issue = figureIssue({ boundingBox: { x: 0, y: 0, width: 120, height: 20, pageWidth: 600, pageHeight: 800 } });

    const res = await dispatch(issue);

    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.value).toBe('River basin upper and lower reaches');
    expect(geminiService.generateWithSchema).not.toHaveBeenCalled();
  });
});
