/**
 * QC brief Theme B2 (internal 2026-11-23 QC brief):
 * dispatchIssue's gate in front of buildFormulaTranscript. Real incident --
 * buildFormulaTranscript's own only refusal is a Do/sh/EI operator in the
 * span, so a vector-drawn diagram (fill/line ops only, several widely-
 * spaced text-run labels, no embedded image) sailed through it and was
 * misread as inline math notation (Fig 7.1's axis labels "5"/"10" became
 * "subscript"/"superscript"). This gate adds a bbox-size check
 * (pdfConfig.formulaTranscriptMax{Height,Width}Pt) and a shape check
 * (getFormulaTranscriptShapeSignals' own yRange, against
 * pdfConfig.formulaTranscriptMaxYRangePt) before accepting a transcript.
 *
 * decodePageContent is mocked to return a controlled raw content string
 * directly (same strings pdf-structure-writer-build-formula-transcript.
 * test.ts already exercises) -- this isolates the GATE decision from
 * needing a real pdf-lib document with a real content stream.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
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

const INLINE_FORMULA_CONTENT = `/Figure <</MCID 5 >>BDC
BT
11 0 0 11 283.84 686.71 Tm
(P)Tj
2.406 2.023 Td
(XL)Tj
ET
EMC
`;

const VECTOR_DIAGRAM_CONTENT = `/Figure <</MCID 5 >>BDC
BT
11 0 0 11 100 700 Tm
(Have to 10)Tj
0 -40 Td
(Able to 5)Tj
0 -40 Td
(Want to 10)Tj
ET
EMC
`;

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

function buildParsed(): PdfParseResult {
  return { parsedPdf: { pdfLibDoc: {} }, pages: [{}] } as unknown as PdfParseResult;
}

describe('dispatchIssue: formula-transcript size/shape gate (Theme B2)', () => {
  afterEach(() => vi.clearAllMocks());

  it('accepts a small, single-baseline inline expression -- takes the formula-transcript path', async () => {
    vi.mocked(decodePageContent).mockReturnValue(INLINE_FORMULA_CONTENT);
    vi.mocked(geminiService.generateWithSchema).mockResolvedValue({
      data: { altText: 'X subscript i, n', confidence: 0.9, rationale: 'r' },
      usage: { promptTokens: 1, completionTokens: 1 },
    } as never);
    const issue = figureIssue({ boundingBox: { x: 0, y: 0, width: 50, height: 15, pageWidth: 600, pageHeight: 800 } });

    const res = await svc.dispatchIssue(issue, buildParsed(), CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text-formula-transcript');
  });

  it('refuses a large bbox even with a small-looking yRange -- falls through, not the formula-transcript path', async () => {
    vi.mocked(decodePageContent).mockReturnValue(INLINE_FORMULA_CONTENT);
    const issue = figureIssue({ boundingBox: { x: 0, y: 0, width: 400, height: 15, pageWidth: 600, pageHeight: 800 } });

    const res = await svc.dispatchIssue(issue, buildParsed(), CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    // Falls through from the formula-transcript path (confirmed below: its
    // own AI call never fires) to Rule 2's grounded-text-only gate --
    // INLINE_FORMULA_CONTENT has no image/vector content, just the short
    // text "P" and "XL", so it's grounded literally rather than falling all
    // the way through to a vision guess. "XL" is moved two text units up and
    // forward past "P", which the grounding reads as a separate word.
    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(res.value).toBe('P XL');
    expect(geminiService.generateWithSchema).not.toHaveBeenCalled();
  });

  it('refuses a small bbox whose text runs are widely spaced (a diagram\'s axis/quadrant labels, not one inline expression)', async () => {
    vi.mocked(decodePageContent).mockReturnValue(VECTOR_DIAGRAM_CONTENT);
    const issue = figureIssue({ boundingBox: { x: 0, y: 0, width: 50, height: 20, pageWidth: 600, pageHeight: 800 } });

    const res = await svc.dispatchIssue(issue, buildParsed(), CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    // Same fall-through as above -- grounded in the region's own (short)
    // text via Rule 2, not the formula-transcript path.
    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(geminiService.generateWithSchema).not.toHaveBeenCalled();
  });

  it('declines (falls through) rather than guesses when the issue has no boundingBox at all', async () => {
    vi.mocked(decodePageContent).mockReturnValue(INLINE_FORMULA_CONTENT);
    const issue = figureIssue(); // no boundingBox

    const res = await svc.dispatchIssue(issue, buildParsed(), CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);

    // Same fall-through as the first test above (same content, no bbox at
    // all this time) -- declines the formula-transcript path specifically,
    // but Rule 2 still grounds it in the region's own text rather than
    // falling all the way through to a vision guess.
    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('alt-text-grounded-text-only-literal');
    expect(geminiService.generateWithSchema).not.toHaveBeenCalled();
  });
});
