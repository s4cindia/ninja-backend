/**
 * The alt-text audit's AI verdict reads a complex figure's short alt as a
 * summary: a dense diagram's correct short alt cannot list every label, and
 * judged as a full description it was marked inaccurate. The AI is mocked;
 * every alt is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { EMPTY_FIGURE_ALT_CONTEXT, type FigureAltContext } from '../../../../src/services/pdf/figure-image-classification-store';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const validator = pdfAltTextValidator as any;

const IMAGE: ImageInfo = {
  id: 'img_p4_0_Im0',
  pageNumber: 4,
  index: 0,
  position: { x: 60, y: 100, width: 90, height: 120 },
  dimensions: { width: 90, height: 120 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
  altText: 'Cycle of four shapes, each leading to the next.',
};

const context = (over: Partial<FigureAltContext>): FigureAltContext => ({ ...EMPTY_FIGURE_ALT_CONTEXT, ...over });

/** The prompt the verdict sent for `image`, with the AI answering "accurate". */
async function verdictPrompt(image: ImageInfo, ctx: FigureAltContext): Promise<string> {
  const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
    data: { matchesContent: true, suggestedAltText: 'Four shapes in a loop.' }, usage: { promptTokens: 1, completionTokens: 1 }, attempts: 1,
  } as never);
  const quality = await validator.assessAltTextQuality(image, true, ctx);
  expect(quality.issues).toEqual([]);
  expect(spy).toHaveBeenCalledTimes(1);
  return spy.mock.calls[0][2] as string;
}

afterEach(() => vi.restoreAllMocks());

describe('the AI verdict on a complex figure\'s alt text', () => {
  it('judges a stored diagram\'s short alt as a summary, not a full description', async () => {
    const prompt = await verdictPrompt(IMAGE, context({ typeByImageId: new Map([[IMAGE.id, 'diagram']]) }));

    expect(prompt).toContain('This image is a diagram.');
    expect(prompt).toContain('not expected to list every label, value, step or panel');
    expect(prompt).toContain('Answer no only when it names the wrong kind of figure or subject');
  });

  it('finds the type stored under the Figure\'s own id', async () => {
    const image = { ...IMAGE, figureElementId: 'figure_p4_mc3' };
    const prompt = await verdictPrompt(image, context({ typeByImageId: new Map([['figure_p4_mc3', 'bar-chart']]) }));

    expect(prompt).toContain('This image is a bar chart.');
    expect(prompt).toContain('short summary');
  });

  it('judges a multi-panel figure\'s alt as a summary too', async () => {
    const image: ImageInfo = { ...IMAGE, multiPanelGroup: { panelLabel: '(a)', groupCaptionText: 'Figure 1. Shapes in red and blue.' } };
    const prompt = await verdictPrompt(image, EMPTY_FIGURE_ALT_CONTEXT);

    expect(prompt).toContain('This image is a multi panel figure.');
    expect(prompt).toContain('short summary');
  });

  it('judges a stored long description on what it says, without requiring every detail', async () => {
    const long = 'Square, circle, triangle and star in a loop, each joined to the next by an arrow, the star leading back to the square.';
    const prompt = await verdictPrompt({ ...IMAGE, altText: long }, context({ longDescriptions: new Set([long]) }));

    expect(prompt).toContain('The alt text is its long description');
    expect(prompt).not.toContain('short summary');
  });

  it('leaves the verdict for an ordinary image as it was (guard)', async () => {
    const prompt = await verdictPrompt(IMAGE, context({ typeByImageId: new Map([[IMAGE.id, 'photo']]) }));

    expect(prompt).not.toContain('This image is a');
    expect(prompt).toContain('Determine if the alt text accurately describes the image content');
  });
});
