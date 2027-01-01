import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { artifactSpanKey, findOversizedArtifactSpans } from '../../../../src/services/pdf/pdf-artifact-tagger';
import type { ComplexSpanVisionVerdict } from '../../../../src/services/pdf/complex-vision-carryover';

/**
 * Regression coverage for ARTIFACT-SWALLOWS-CONTENT-COMPLEX's dispatch
 * split: a page whose complex (path-paint-op-containing) oversized Artifact
 * span ALSO has real text interleaved with the decorative drawing gets a
 * deterministic rule-based apply-to-pdf fix -- findRealTextSegmentsInSpan
 * never has to judge the drawing itself, only the text, which is why this
 * doesn't need the AI-assisted confirmation the SIMPLE case's
 * analyzeArtifactSwallowsContent requires. A page with no real text at all
 * routes to Tier 2 (analyzeComplexArtifactAsFigure, an AI vision call per
 * span) -- by construction, every such page reaching this dispatch already
 * passed pdf-structure.validator.ts's own Tier 1 geometric suppression
 * (no curves, or a curve recurring across enough pages), so Tier 2 only
 * ever sees the genuine residual.
 */

// dispatchIssue is private; exercise via cast, same pattern as
// ai-analysis-untagged-content-routing.test.ts.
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

const GRID_LINE = '0 0 m\n100 0 l\nS\n';
const PATH_FILLER = Array.from({ length: 17 }, () => GRID_LINE).join(''); // 17 path-paint ops, zero text

// Tier 2's rendering step needs a genuine (non-degenerate) bounding box --
// GRID_LINE alone is a perfectly horizontal stroke (zero height), so these
// combine a horizontal AND a vertical rule per cell, same as a real table
// grid's own row+column ruling lines.
const GRID_LINE_V = '0 0 m\n0 20 l\nS\n';
const PATH_FILLER_2D = Array.from({ length: 9 }, () => GRID_LINE + GRID_LINE_V).join(''); // 18 path-paint ops, non-zero width AND height

/** What the mocked own-paints render returns: a picture that shows something (not near-uniform). */
const OWN = { base64: 'ZmFrZQ==', nearUniform: false, pixelHash: 'a'.repeat(64) };

function complexArtifactIssue(): AuditIssue {
  return {
    id: 'pdf-structure-1',
    source: 'pdf-structure',
    severity: 'serious',
    code: 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX',
    message: 'Oversized /Artifact span(s) likely swallowing real content, including vector graphics',
    pageNumber: 1,
    location: 'Page 1',
    matterhornCheckpoint: '01-005',
    matterhornHow: 'M',
  } as AuditIssue;
}

/** The issue as the audit writes it now: its `element` lists the reported spans' keys (every path span here). */
function listedIssue(content: string): AuditIssue {
  const keys = findOversizedArtifactSpans(content).filter((s) => s.hasPathOps).map((s) => artifactSpanKey(content, s));
  return { ...complexArtifactIssue(), element: JSON.stringify(keys) };
}

async function buildParsed(content: string): Promise<PdfParseResult> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  writePageContent(doc, 1, content);
  return { isTagged: true, pages: [{}], parsedPdf: { pdfLibDoc: doc } } as unknown as PdfParseResult;
}

describe('dispatchIssue: ARTIFACT-SWALLOWS-CONTENT-COMPLEX routing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns a deterministic rule-based apply-to-pdf fix when real text is interleaved with decorative drawing', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}(Term A)Tj\n${GRID_LINE}(Term B)Tj\nEMC\n`;
    const parsed = await buildParsed(content);

    const res = await svc.dispatchIssue(complexArtifactIssue(), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('artifact-unwrap-complex-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.model).toBe('rule-based');
    expect(res.confidence).toBe(1.0);
  });

  it('Tier 2: routes a purely decorative complex span (AI vision says "no") to guidance-only manual review, enriched with the model\'s own reasoning', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const parsed = await buildParsed(content);
    vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
    vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
      text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
    } as never);

    const res = await svc.dispatchIssue(listedIssue(content), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('artifact-unwrap-review');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.confidence).toBeLessThan(CONFIG.confidenceThreshold);
    expect(res.guidance).toContain('a grid of ruling lines');
    expect(res.model).toBe('gemini-flash');
  });

  it('Tier 2: retags as a real /Figure when AI vision confirms a meaningful diagram', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const parsed = await buildParsed(content);
    vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
    vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
      text: '{"isMeaningfulDiagram": true, "description": "a labeled bar chart", "confidence": 0.8}',
    } as never);

    const res = await svc.dispatchIssue(listedIssue(content), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('artifact-complex-figure-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBe(true);
    expect(res.confidence).toBeLessThanOrEqual(0.7); // probabilistic AI judgment, never 1.0
    expect(res.guidance).toContain('a labeled bar chart');
    const confirmed = JSON.parse(res.value);
    expect(confirmed).toHaveLength(1);
  });

  it('Tier 2: falls back to guidance-only (not a rejected promise) when the vision call itself fails', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const parsed = await buildParsed(content);
    vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
    vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(new Error('429 rate limit'));

    const res = await svc.dispatchIssue(listedIssue(content), parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('artifact-unwrap-review');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.model).toBe('rule-based');
  });

  it('falls back to guidance-only when the issue has no pageNumber, without attempting any vision call', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}(Term A)Tj\nEMC\n`;
    const parsed = await buildParsed(content);
    const issue = { ...complexArtifactIssue(), pageNumber: undefined };
    const visionSpy = vi.spyOn(geminiService, 'analyzeImage');

    const res = await svc.dispatchIssue(issue, parsed, CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('artifact-unwrap-review');
    expect(res.applyMode).toBe('guidance-only');
    expect(visionSpy).not.toHaveBeenCalled();
  });

  describe('which spans Tier 2 judges', () => {
    const CURVE = '0 0 m\n10 10 20 20 30 30 c\nf\n';
    const curved = `/Artifact BMC\n${PATH_FILLER_2D}${CURVE}EMC\n`;
    const straight = `/Artifact BMC\n${PATH_FILLER_2D.replace(/0 20 l/g, '0 30 l')}EMC\n`;
    const confirm = () => {
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      return vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": true, "description": "a diagram", "confidence": 0.8}',
      } as never);
    };
    const signature = (content: string, i: number) => {
      const sp = findOversizedArtifactSpans(content).filter((s) => s.hasPathOps)[i];
      return content.slice(sp.contentStart, sp.closeOpStart).replace(/\s+/g, ' ').trim();
    };

    it('judges only the spans the issue lists, not the page\'s other oversized spans', async () => {
      const content = curved + straight;
      const parsed = await buildParsed(content);
      const vision = confirm();
      const span = findOversizedArtifactSpans(content).filter((s) => s.hasPathOps)[1];
      const issue = { ...complexArtifactIssue(), element: JSON.stringify([artifactSpanKey(content, span)]) };

      const res = await svc.dispatchIssue(issue, parsed, CONFIG, new Map(), new Map(), new Map());

      expect(vision).toHaveBeenCalledTimes(1);
      expect(JSON.parse(res.value)).toEqual([signature(content, 1)]);
    });

    it('judges only curved spans for an issue that lists none (saved before spans were listed)', async () => {
      const content = straight + curved;
      const parsed = await buildParsed(content);
      const vision = confirm();

      const res = await svc.dispatchIssue(complexArtifactIssue(), parsed, CONFIG, new Map(), new Map(), new Map());

      expect(vision).toHaveBeenCalledTimes(1);
      expect(JSON.parse(res.value)).toEqual([signature(content, 1)]);
    });
  });
  describe('a span that could not be judged is not reported as judged', () => {
    // These record verdicts, so carry-over (off by default) is switched on for them.
    beforeEach(() => vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'true'));
    afterEach(() => vi.unstubAllEnvs());
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n/Artifact BMC\n${PATH_FILLER_2D.replace(/100 0 l/g, '120 0 l')}EMC\n`;

    it('reports a failed render apart from a decorative answer, and records only the answer', async () => {
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValueOnce(OWN).mockResolvedValueOnce(null);
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      const res = await svc.dispatchIssue(listedIssue(content), parsed, CONFIG, new Map(), new Map(), new Map());

      expect(vision).toHaveBeenCalledTimes(1);
      expect(res.suggestionType).toBe('artifact-unwrap-review');
      expect(res.guidance).toContain('a grid of ruling lines');
      expect(res.guidance).toContain('1 span(s) could not be judged (one span could not be rendered to an image)');
      expect(res.visionVerdicts).toHaveLength(1);
      expect(res.visionVerdicts[0]).toMatchObject({ page: 1, decorative: true, confidence: 0.9 });
    });

    it('records nothing when every call failed', async () => {
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      vi.spyOn(geminiService, 'analyzeImage').mockRejectedValue(new Error('429 rate limit'));

      const res = await svc.dispatchIssue(listedIssue(content), parsed, CONFIG, new Map(), new Map(), new Map());

      expect(res.model).toBe('rule-based');
      expect(res.guidance).toContain('2 span(s) could not be judged');
      expect(res.guidance).not.toContain('AI vision assessment');
      expect(res.visionVerdicts).toEqual([]);
    });

    it('does not record a decorative answer below the carry threshold', async () => {
      const parsed = await buildParsed(`/Artifact BMC\n${PATH_FILLER_2D}EMC\n`);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "unclear", "confidence": 0.6}',
      } as never);

      const res = await svc.dispatchIssue(listedIssue(`/Artifact BMC\n${PATH_FILLER_2D}EMC\n`), parsed, CONFIG, new Map(), new Map(), new Map());

      expect(res.visionVerdicts).toEqual([]);
    });
  });

  describe('carrying a decorative verdict to a later round (flag on)', () => {
    beforeEach(() => vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'true'));
    afterEach(() => vi.unstubAllEnvs());
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const priorRound = async (): Promise<ComplexSpanVisionVerdict[]> => {
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);
      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, []);
      vi.restoreAllMocks();
      return res.visionVerdicts;
    };

    it('skips the repeat call for the identical span, and the issue still goes to manual review', async () => {
      const prior = await priorRound();
      const parsed = await buildParsed(content);
      // The span is still drawn (its picture is part of its identity); only the vision call is skipped.
      const render = vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      const vision = vi.spyOn(geminiService, 'analyzeImage');

      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);

      expect(render).toHaveBeenCalledTimes(1);
      expect(vision).not.toHaveBeenCalled();
      expect(res.suggestionType).toBe('artifact-unwrap-review');
      expect(res.applyMode).toBe('guidance-only');
      expect(res.requiresManualReview).toBe(true);
      expect(res.guidance).toContain('judged decorative by AI vision in an earlier round');
      expect(res.visionVerdicts).toEqual(prior);
    });

    it('asks vision again when its own-paints picture differs, though nothing else the identity holds changed', async () => {
      const prior = await priorRound();
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue({ ...OWN, pixelHash: 'b'.repeat(64) });
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);

      expect(vision).toHaveBeenCalledTimes(1);
    });

    it('never reuses a verdict recorded without a picture hash', async () => {
      const prior = (await priorRound()).map(({ imageHash: _drop, ...v }) => v) as unknown as ComplexSpanVisionVerdict[];
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);

      expect(vision).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['its content changed', content.replace('0 20 l', '0 21 l')],
      ['an inherited colour changed', `1 0 0 RG\n${content}`],
      ['it moved', `q 1 0 0 1 5 0 cm\n${content}Q\n`],
      ['a clip set before it is in effect, though nothing the identity holds changed', `q 0 0 40 40 re W n\n${content}Q\n`],
      ['text before it is in a clipping render mode, though nothing the identity holds changed', `BT 7 Tr /F1 10 Tf 0 0 Td (I) Tj ET\n${content}`],
      ['an ExtGState is in effect at it, though nothing the identity holds changed', `/GS0 gs\n${content}`],
    ])('asks vision again when %s', async (_label, next) => {
      const prior = await priorRound();
      const parsed = await buildParsed(next);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue('ZmFrZQ==');
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      await svc.analyzeComplexArtifactAsFigure(listedIssue(next), parsed.parsedPdf, prior);

      expect(vision).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['under a clip set before the span', `q 0 0 40 40 re W n\n${content}Q\n`],
      ['after text in a clipping render mode', `BT 7 Tr /F1 10 Tf 0 0 Td (I) Tj ET\n${content}`],
      ['under an ExtGState', `/GS0 gs\n${content}`],
    ])('%s: vision is asked as usual, and its decorative answer is not recorded', async (_label, clippedContent) => {
      const parsed = await buildParsed(clippedContent);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue('ZmFrZQ==');
      vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(clippedContent), parsed.parsedPdf, []);

      expect(geminiService.analyzeImage).toHaveBeenCalledTimes(1);
      expect(res.requiresManualReview).toBe(true);
      expect(res.visionVerdicts).toEqual([]);
    });

    it('never matches a verdict from another page', async () => {
      const prior = (await priorRound()).map((v) => ({ ...v, page: 2 }));
      const parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);

      await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);

      expect(vision).toHaveBeenCalledTimes(1);
    });
  });

  describe('carry-over is off by default', () => {
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const decorativeAnswer = () => vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
      text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
    } as never);

    it('a matching verdict from an earlier round is ignored: the span gets a fresh vision call, and nothing is recorded', async () => {
      vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'true');
      let parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      decorativeAnswer();
      const prior = (await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, [])).visionVerdicts;
      expect(prior).toHaveLength(1);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();

      parsed = await buildParsed(content);
      vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue(OWN);
      const vision = decorativeAnswer();
      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);

      expect(vision).toHaveBeenCalledTimes(1);
      expect(res.guidance).not.toContain('earlier round');
      expect(res.requiresManualReview).toBe(true);
      expect(res.visionVerdicts).toEqual([]);
    });
  });

  describe('the span\'s own-paints render is used only when it is faithful', () => {
    const content = `/Artifact BMC\n${PATH_FILLER_2D}EMC\n`;
    const judge = async (pageContent: string, withOcProperties = false) => {
      const parsed = await buildParsed(pageContent);
      if (withOcProperties) {
        const doc = parsed.parsedPdf!.pdfLibDoc;
        doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [], D: { OFF: [] } }));
      }
      const ownPaints = vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue({ base64: 'b3du', nearUniform: false });
      const regionRender = vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue('cGFnZQ==');
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);
      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(pageContent), parsed.parsedPdf, []);
      return { res, ownPaints, regionRender, vision };
    };

    it('a plain span: its own paints, with the own-paints prompt', async () => {
      const { ownPaints, regionRender, vision } = await judge(content);
      expect(ownPaints).toHaveBeenCalledTimes(1);
      expect(regionRender).not.toHaveBeenCalled();
      expect(vision.mock.calls[0][0]).toBe('b3du');
      expect(String(vision.mock.calls[0][2])).toContain('drawn on its own');
    });

    it.each([
      ['text before it in a clipping render mode', `BT 7 Tr /F1 10 Tf 0 0 Td (I) Tj ET\n${content}`, false],
      ['an ExtGState in effect at it', `/GS0 gs\n${content}`, false],
      ['optional content named in the page stream', `/OC /MC0 BDC EMC\n${content}`, false],
      ['optional content in the document', content, true],
    ])('%s: the normal region render, with its own prompt, never the own-paints picture', async (_label, pageContent, oc) => {
      const { res, ownPaints, regionRender, vision } = await judge(pageContent, oc);
      expect(ownPaints).not.toHaveBeenCalled();
      expect(regionRender).toHaveBeenCalledTimes(1);
      expect(vision).toHaveBeenCalledTimes(1);
      expect(vision.mock.calls[0][0]).toBe('cGFnZQ==');
      expect(String(vision.mock.calls[0][2])).toContain('cropped from a PDF page');
      expect(res.requiresManualReview).toBe(true);
    });

    it('when the normal region render fails too, the span is reported as not judged, with no vision call', async () => {
      const parsed = await buildParsed(`/GS0 gs\n${content}`);
      const ownPaints = vi.spyOn(svc, 'renderSpanOwnPaintsToBase64').mockResolvedValue({ base64: 'b3du', nearUniform: false });
      vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue(null);
      const vision = vi.spyOn(geminiService, 'analyzeImage');
      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(`/GS0 gs\n${content}`), parsed.parsedPdf, []);
      expect(ownPaints).not.toHaveBeenCalled();
      expect(vision).not.toHaveBeenCalled();
      expect(res.guidance).toContain('could not be rendered to an image');
    });
  });

  describe('a blank or near-uniform own-paints picture falls back to the normal render', () => {
    // The span's art sits at (200, 300) with 3 pt strokes, so the real render has something to show.
    const span = (colour: string) => `q 1 0 0 1 200 300 cm 3 w\n/Artifact BMC\n${colour}\n${PATH_FILLER_2D}EMC\nQ\n`;
    const judge = async (pageContent: string) => {
      const parsed = await buildParsed(pageContent);
      const ownPaints = vi.spyOn(svc, 'renderSpanOwnPaintsToBase64'); // the real render
      const regionRender = vi.spyOn(svc, 'renderRegionToBase64').mockResolvedValue('cGFnZQ==');
      const vision = vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
        text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
      } as never);
      const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(pageContent), parsed.parsedPdf, []);
      return { res, ownPaints, regionRender, vision };
    };

    it('white strokes over a black background outside the span: the region render and its prompt are used', async () => {
      const { ownPaints, regionRender, vision } = await judge(`0 0 0 rg 0 0 612 792 re f\n${span('1 1 1 RG')}`);
      expect(ownPaints).toHaveBeenCalledTimes(1);
      expect(await ownPaints.mock.results[0].value).toMatchObject({ nearUniform: true });
      expect(regionRender).toHaveBeenCalledTimes(1);
      expect(vision).toHaveBeenCalledTimes(1);
      expect(vision.mock.calls[0][0]).toBe('cGFnZQ==');
      expect(String(vision.mock.calls[0][2])).toContain('cropped from a PDF page');
    });

    it('a plain span whose strokes show: its own-paints picture and prompt, no region render', async () => {
      const { ownPaints, regionRender, vision } = await judge(span('0 0 0 RG'));
      const own = await ownPaints.mock.results[0].value;
      expect(own).toMatchObject({ nearUniform: false });
      expect(regionRender).not.toHaveBeenCalled();
      expect(vision.mock.calls[0][0]).toBe(own.base64);
      expect(String(vision.mock.calls[0][2])).toContain('drawn on its own');
    });
  });
});

describe('carry-over identity: the picture vision judged, drawn for real (flag on)', () => {
  beforeEach(() => vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'true'));
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  // The span's art sits at (200, 300) with 3 pt black strokes, and draws the form /X0 inside its own box.
  const FORM_A = '10 5 20 10 re f\n';
  const FORM_B = '60 5 20 10 re f\n';
  const span = (state = '') => `q 1 0 0 1 200 300 cm 3 w ${state}\n/Artifact BMC\n0 0 0 RG 0 0 0 rg\n${PATH_FILLER_2D}/X0 Do\nEMC\nQ\n`;

  async function page(content: string, form = FORM_A, annot?: [number, number, number, number]): Promise<PdfParseResult> {
    const doc = await PDFDocument.create();
    const p = doc.addPage([612, 792]);
    const ctx = doc.context;
    const formRef = ctx.register(ctx.stream(form, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 20] }));
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { X0: formRef } }));
    if (annot) p.node.set(PDFName.of('Annots'), ctx.obj([ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: annot })]));
    writePageContent(doc, 1, content);
    return { isTagged: true, pages: [{}], parsedPdf: { pdfLibDoc: doc } } as unknown as PdfParseResult;
  }
  const decorative = () => vi.spyOn(geminiService, 'analyzeImage').mockResolvedValue({
    text: '{"isMeaningfulDiagram": false, "description": "a grid of ruling lines", "confidence": 0.9}',
  } as never);
  async function round(parsed: PdfParseResult, content: string, prior: ComplexSpanVisionVerdict[]) {
    const vision = decorative();
    const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(content), parsed.parsedPdf, prior);
    const calls = vision.mock.calls.length;
    vi.restoreAllMocks();
    return { res, calls };
  }
  async function firstRound(): Promise<ComplexSpanVisionVerdict[]> {
    const { res, calls } = await round(await page(span()), span(), []);
    expect(calls).toBe(1);
    expect(res.visionVerdicts).toHaveLength(1);
    expect(res.visionVerdicts[0].imageHash).toMatch(/^[0-9a-f]{64}$/);
    return res.visionVerdicts;
  }

  it('with the flag off, the same as before carry-over: an identical page with a matching verdict gets its vision call, nothing is recorded, and no picture hash is worked out', async () => {
    const prior = await firstRound();
    vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'false');
    const parsed = await page(span());
    const render = vi.spyOn(svc, 'renderSpanOwnPaintsToBase64');
    const vision = decorative();

    const res = await svc.analyzeComplexArtifactAsFigure(listedIssue(span()), parsed.parsedPdf, prior);

    expect(vision).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0][4]).toBe(false);
    expect(await render.mock.results[0].value).toMatchObject({ nearUniform: false, pixelHash: null });
    expect(res.guidance).not.toContain('earlier round');
    expect(res.visionVerdicts).toEqual([]);
  });

  it('an identical page carries the verdict: no repeat call', async () => {
    const prior = await firstRound();
    const { calls, res } = await round(await page(span()), span(), prior);
    expect(calls).toBe(0);
    expect(res.visionVerdicts).toEqual(prior);
  });

  it('an annotation away from the span does not stop the carry', async () => {
    const prior = await firstRound();
    expect((await round(await page(span(), FORM_A, [10, 10, 30, 30]), span(), prior)).calls).toBe(0);
  });

  it.each([
    ['an inherited line width', span().replace(' 3 w ', ' 6 w ')],
    ['an inherited dash pattern', span('[4 3] 0 d')],
    ['an inherited line cap and join', span('2 J 1 j')],
  ])('%s changed: vision is asked again', async (_label, next) => {
    const prior = await firstRound();
    expect((await round(await page(next), next, prior)).calls).toBe(1);
  });

  it('the form it draws by name was replaced under the same name: vision is asked again', async () => {
    const prior = await firstRound();
    expect((await round(await page(span(), FORM_B), span(), prior)).calls).toBe(1);
  });

  it('an annotation now lies over the span (the picture leaves annotations out): vision is asked again', async () => {
    const prior = await firstRound();
    expect((await round(await page(span(), FORM_A, [220, 305, 260, 315]), span(), prior)).calls).toBe(1);
  });
});
