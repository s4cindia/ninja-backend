/**
 * Which figures get a long description drafted, what happens when a wanted
 * one comes back missing, and the audit finding a figure's stored type when
 * the figure was drafted under its Figure id rather than its image id.
 * The AI is mocked throughout; every alt, description and label is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { aiAnalysisService, NO_LONG_DESCRIPTION_GUIDANCE } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import {
  ImageClassificationResult,
  wantsLongDescription,
} from '../../../../src/services/pdf/image-type-classifier';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { imageExtractorService } from '../../../../src/services/pdf/image-extractor.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const svc = aiAnalysisService as any;
const validator = pdfAltTextValidator as any;

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 1,
  element: 'img_p1_0_Im0',
};

const IMAGE: ImageInfo = {
  id: 'img_p1_0_Im0',
  pageNumber: 1,
  index: 0,
  position: { x: 50, y: 210, width: 300, height: 150 },
  dimensions: { width: 10, height: 10 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
};

const USAGE = { promptTokens: 10, completionTokens: 5 };

/** Mocks the drafting call, one response per call in order. */
function mockDrafts(...drafts: Array<Record<string, unknown>>) {
  const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
  for (const data of drafts) {
    spy.mockResolvedValueOnce({ data: { isDecorative: false, confidence: 0.9, rationale: 'r', ...data }, usage: USAGE, attempts: 1 } as never);
  }
  return spy;
}

/** One page with one tagged Figure (MCID 5) holding `text` drawn inside its box (50,210 300x150, top-left). */
async function figureWithText(text: string[]): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([440, 660]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  const figure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 5 }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
  const lines = text.map((t, i) => `${i === 0 ? '60 420 Td' : '0 -12 Td'} (${t}) Tj`).join(' ');
  writePageContent(doc, 1, `/Figure <</MCID 5>>BDC q 1 0 0 1 50 300 cm 0 0 300 150 re S Q BT /F1 9 Tf ${lines} ET EMC`);
  return doc;
}

describe('wantsLongDescription', () => {
  it('wants one for a diagram or chart, whatever it prints', () => {
    expect(wantsLongDescription({ type: 'diagram' })).toBe(true);
    expect(wantsLongDescription({ type: 'bar-chart', labelCount: 0 })).toBe(true);
  });

  it('wants one for any other figure with three or more printed labels', () => {
    expect(wantsLongDescription({ type: 'illustration', labelCount: 3 })).toBe(true);
    expect(wantsLongDescription({ type: 'other', labelCount: 7 })).toBe(true);
    expect(wantsLongDescription({ type: 'illustration', labelCount: 2 })).toBe(false);
  });

  it('wants one when the figure prints more text of its own than a short alt holds', () => {
    expect(wantsLongDescription({ type: 'other', labelCount: 0 }, 'x'.repeat(126))).toBe(true);
    expect(wantsLongDescription(null, 'word '.repeat(40))).toBe(true);
    expect(wantsLongDescription({ type: 'photo' }, 'A short caption.')).toBe(false);
  });

  it('never for an equation or circuit, which always go to an expert', () => {
    expect(wantsLongDescription({ type: 'equation', labelCount: 9 }, 'x'.repeat(300))).toBe(false);
    expect(wantsLongDescription({ type: 'circuit', labelCount: 9 })).toBe(false);
  });
});

describe('the classifier label count', () => {
  it('is optional: a response without it, or with a non-number, still classifies', () => {
    expect(ImageClassificationResult.parse({ type: 'photo', complexity: 'simple' }).labelCount).toBeUndefined();
    expect(ImageClassificationResult.parse({ type: 'photo', complexity: 'simple', labelCount: 'many' }).labelCount).toBeUndefined();
    expect(ImageClassificationResult.parse({ type: 'illustration', complexity: 'simple', labelCount: 6 }).labelCount).toBe(6);
  });
});

describe('drafting a long description beyond diagrams and charts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks for one, and keeps it, for an illustration with several printed labels', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'illustration', complexity: 'simple', labelCount: 6 });
    const spy = mockDrafts({ altText: 'Six labelled shapes around a central circle.', longDescription: 'Each shape names one colour of the spectrum.' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2] as string).toContain('longDescription');
    expect(res.value).toBe('Six labelled shapes around a central circle.');
    expect(res.extendedAlt).toBe('Each shape names one colour of the spectrum.');
    expect(res.requiresManualReview).toBeUndefined();
    expect(res.applyMode).toBe('apply-to-pdf');
  });

  it('asks for one for a figure whose own tagged text is longer than a short alt, whatever its type', async () => {
    const doc = await figureWithText([
      'Alpha pairs with beta in the first row of tiles',
      'Gamma pairs with delta in the second row of tiles',
      'Epsilon pairs with zeta in the third row of tiles',
    ]);
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'other', complexity: 'simple', labelCount: 0 });
    const spy = mockDrafts({ altText: 'Three rows of paired letters.', longDescription: 'Each row pairs two Greek letters.' });

    const issue = { ...ISSUE, boundingBox: { x: 50, y: 210, width: 300, height: 150 } };
    const res = await svc.analyzeAltText(issue, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(spy.mock.calls[0][2] as string).toContain('longDescription');
    expect(res.extendedAlt).toBe('Each row pairs two Greek letters.');
  });

  it('does not count a paragraph that only passes over the figure, such as a highlight behind one of its words', async () => {
    // A small Figure (a shape behind the first word, MCID 5) inside a long
    // three-line paragraph (P, MCID 1) that is tagged separately.
    const doc = await PDFDocument.create();
    const page = doc.addPage([440, 660]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.node.setFontDictionary(PDFName.of('F1'), font.ref);
    const para = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 1 }));
    const figure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 5 }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure, para] })));
    writePageContent(doc, 1, [
      '/Figure <</MCID 5>>BDC q 0.8 0.9 1 rg 55 415 80 14 re f Q EMC',
      '/P <</MCID 1>>BDC BT /F1 9 Tf 60 420 Td (Alpha is the first of the letters, and the paragraph about it goes on for a while) Tj',
      '0 -12 Td (past the shape, across a second line that names beta, gamma and delta in turn) Tj',
      '0 -12 Td (and a third line that finishes with epsilon, zeta, eta and theta.) Tj ET EMC',
    ].join(' '));
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'other', complexity: 'simple', labelCount: 0 });
    const spy = mockDrafts({ altText: 'A pale blue band.' });

    const issue = { ...ISSUE, boundingBox: { x: 55, y: 231, width: 80, height: 14 } };
    const res = await svc.analyzeAltText(issue, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2] as string).not.toContain('longDescription');
    expect(res.requiresManualReview).toBeUndefined();
  });

  it('still counts separately tagged text lying wholly inside the figure', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([440, 660]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.node.setFontDictionary(PDFName.of('F1'), font.ref);
    const labels = [1, 2, 3].map((m) => doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: m })));
    const figure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 5 }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure, ...labels] })));
    writePageContent(doc, 1, [
      '/Figure <</MCID 5>>BDC q 1 0 0 1 50 300 cm 0 0 300 150 re S Q EMC',
      '/P <</MCID 1>>BDC BT /F1 9 Tf 60 420 Td (Alpha pairs with beta in the first row of tiles) Tj ET EMC',
      '/P <</MCID 2>>BDC BT /F1 9 Tf 60 400 Td (Gamma pairs with delta in the second row of tiles) Tj ET EMC',
      '/P <</MCID 3>>BDC BT /F1 9 Tf 60 380 Td (Epsilon pairs with zeta in the third row of tiles) Tj ET EMC',
    ].join(' '));
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'other', complexity: 'simple', labelCount: 0 });
    const spy = mockDrafts({ altText: 'Three rows of paired letters.', longDescription: 'Each row pairs two Greek letters.' });

    const issue = { ...ISSUE, boundingBox: { x: 50, y: 210, width: 300, height: 150 } };
    const res = await svc.analyzeAltText(issue, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(spy.mock.calls[0][2] as string).toContain('longDescription');
    expect(res.extendedAlt).toBe('Each row pairs two Greek letters.');
  });

  it('keeps a plain photo to one short-alt call (no long description asked, nothing flagged)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple', labelCount: 0 });
    const spy = mockDrafts({ altText: 'A red apple on a table.' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2] as string).not.toContain('longDescription');
    expect(res.requiresManualReview).toBeUndefined();
    expect(res.guidance).toBeUndefined();
  });
});

describe('a wanted long description that comes back missing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('still checks the language of the short alt it applies', async () => {
    // Applied, though flagged for review because its long description is missing.
    const flagged = { suggestionType: 'alt-text', value: 'A loop of four shapes.', applyMode: 'apply-to-pdf', requiresManualReview: true };
    vi.spyOn(svc, 'isInTargetLanguage').mockResolvedValue(false);
    const generate = vi.fn().mockResolvedValue(flagged);

    const res = await svc.generateWithLanguageEnforcement('de', generate);

    expect(generate).toHaveBeenCalledTimes(2); // redrafted once with the stronger instruction
    expect(res.applyMode).toBe('guidance-only');
    expect(res.altTextLanguageRejected).toBe(true);
    expect(res.value).toBeUndefined();
  });

  it('leaves a review-only draft that is not applied unchecked, as before', async () => {
    const reviewOnly = { suggestionType: 'alt-text', value: 'A loop of four shapes.', applyMode: 'guidance-only', requiresManualReview: true };
    const detect = vi.spyOn(svc, 'isInTargetLanguage').mockResolvedValue(false);
    const generate = vi.fn().mockResolvedValue(reviewOnly);

    expect(await svc.generateWithLanguageEnforcement('de', generate)).toBe(reviewOnly);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(detect).not.toHaveBeenCalled();
  });

  it('asks once more, saying it is required, and keeps the retry when it has one', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple', usage: { promptTokens: 2, completionTokens: 1 } });
    const spy = mockDrafts(
      { altText: 'A loop of four shapes.' },
      { altText: 'A four-step loop of shapes.', longDescription: 'Square, circle, triangle and star, then back to square.' },
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][2] as string).toContain('"longDescription" is required');
    expect(res.value).toBe('A four-step loop of shapes.');
    expect(res.extendedAlt).toBe('Square, circle, triangle and star, then back to square.');
    expect(res.requiresManualReview).toBeUndefined();
    // Both drafting calls counted, the classification once.
    expect(res.usage).toEqual({ promptTokens: 2 + 10 + 10, completionTokens: 1 + 5 + 5 });
  });

  it('a retry that fails keeps the first draft, applied, with the figure on the manual-review list', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const spy = mockDrafts({ altText: 'A loop of four shapes.' });
    spy.mockRejectedValueOnce(new Error('request timed out'));

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(spy).toHaveBeenCalledTimes(2);
    expect(res.value).toBe('A loop of four shapes.');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(NO_LONG_DESCRIPTION_GUIDANCE);
    expect(res.usage).toEqual(USAGE);
  });

  it('still none: applies the short alt and puts the figure on the manual-review list', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
    const spy = mockDrafts({ altText: 'A loop of four shapes.' }, { altText: 'Four shapes in a loop.' });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(spy).toHaveBeenCalledTimes(2);
    expect(res.value).toBe('A loop of four shapes.');
    expect(res.extendedAlt).toBeUndefined();
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(NO_LONG_DESCRIPTION_GUIDANCE);
  });

  it('says so on a complex diagram whose accepted baseline has no long description', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'complex' });
    vi.spyOn(svc, 'draftComplexImageBaseline').mockResolvedValue({
      accepted: true, shortAlt: 'A grid of nine coloured tiles.', confidence: 0.8, rationale: 'r',
    });

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');

    expect(res.value).toBe('A grid of nine coloured tiles.');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toContain(NO_LONG_DESCRIPTION_GUIDANCE);
  });
});

describe('the audit reads the type stored under the Figure id', () => {
  const longAlt = 'Four labelled steps joined by arrows in a loop. '.repeat(8).trim();
  const ctx = { typeByImageId: new Map([['figure_p1_mc5', 'diagram']]), longDescriptions: new Set<string>() };

  it('accepts a diagram-length /Alt when the type was stored under the image\'s Figure id', async () => {
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: longAlt, figureElementId: 'figure_p1_mc5' }, false, ctx);
    expect(quality.issues).toEqual([]);
  });

  it('still holds an image with no stored type, under either id, to the short-alt limit', async () => {
    const quality = await validator.assessAltTextQuality({ ...IMAGE, altText: longAlt, figureElementId: 'figure_p1_mc9' }, false, ctx);
    expect(quality.issues).toEqual(['too long (over 125 characters)']);
  });
});

describe('the image extractor gives each image its Figure id', () => {
  // 1x1 PNG
  const PNG = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
    (c) => c.charCodeAt(0),
  );

  async function imagesOf(k: (pageRef: unknown, doc: PDFDocument) => unknown) {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawImage(await src.embedPng(PNG), { x: 50, y: 400, width: 100, height: 80 });
    const doc = await PDFDocument.load(await src.save());
    const content = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `/Figure <</MCID 4>>BDC ${content} EMC`);
    const pageRef = doc.getPage(0).ref;
    const figure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: pageRef, K: k(pageRef, doc) as never }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
    const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()));
    try {
      const result = await imageExtractorService.extractImages(parsed, { minWidth: 1, minHeight: 1 });
      return result.pages.flatMap((p) => p.images);
    } finally {
      await pdfParserService.close(parsed);
    }
  }

  it('from a bare MCID in the Figure\'s /K', async () => {
    const images = await imagesOf(() => 4);
    expect(images.map((i) => i.figureElementId)).toEqual(['figure_p1_mc4']);
  });

  it('from a marked-content reference in the Figure\'s /K', async () => {
    const images = await imagesOf((pageRef, doc) => [doc.context.obj({ Type: PDFName.of('MCR'), Pg: pageRef as never, MCID: 4 })]);
    expect(images.map((i) => i.figureElementId)).toEqual(['figure_p1_mc4']);
  });
});
