import { describe, it, expect, vi } from 'vitest';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';
import { CHAPTER_LEVEL } from '../../../../src/services/pdf/heading-plan';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

vi.mock('../../../../src/services/pdf/heading-style-classifier', () => ({
  collectHeadingStyleData: vi.fn(),
}));

import { collectHeadingStyleData } from '../../../../src/services/pdf/heading-style-classifier';
import { pdfHeadingPlanPlausibilityValidator } from '../../../../src/services/pdf/validators/pdf-heading-plan-plausibility.validator';

function fakePlan(over: Partial<HeadingPlan> = {}): HeadingPlan {
  return {
    version: 1,
    source: 'outline',
    chapterLevel: CHAPTER_LEVEL,
    bodyFontSize: 10,
    openerFontSize: 20,
    openers: [],
    labels: [],
    sourceHeadings: [],
    sizeLevels: [],
    ...over,
  };
}

function withExistingHeadings(levels: number[]): void {
  vi.mocked(collectHeadingStyleData).mockResolvedValue({
    allCandidates: [],
    totalCandidateCount: 0,
    existingHeadingFontSizes: [],
    existingHeadings: levels.map((level) => ({ pageNumber: 1, level, fontSize: 10, text: 'x' }) as never),
    bodyMedianFontSize: 10,
  });
}

const fakeParsedPdf = {} as ParsedPDF;

describe('PdfHeadingPlanPlausibilityValidator', () => {
  it('raises nothing when there is no stored plan to compare against', async () => {
    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, null);
    expect(result.issues).toHaveLength(0);
    expect(result.metadata.fired).toBe(false);
  });

  it('raises nothing when the actual tagged headings stay within plausible bounds', async () => {
    withExistingHeadings([1, 2, 2, 1, 2]);
    const plan = fakePlan({ openers: [{ page: 1, key: 'a' }, { page: 10, key: 'b' }] });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.issues).toHaveLength(0);
    expect(result.metadata.fired).toBe(false);
  });

  it('raises HEADING-PLAN-IMPLAUSIBLE with manual disposition when depth overflows the outline', async () => {
    withExistingHeadings([1, 2, 3, 4]);
    const plan = fakePlan({
      openers: [{ page: 1, key: 'a' }, { page: 10, key: 'b' }, { page: 20, key: 'c' }],
      outlineEntries: [
        { page: 1, depth: 0, key: 'a', y: 0 },
        { page: 10, depth: 0, key: 'b', y: 0 },
        { page: 20, depth: 0, key: 'c', y: 0 },
      ],
      chapterTierDepth: 0,
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.metadata.fired).toBe(true);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      code: 'HEADING-PLAN-IMPLAUSIBLE',
      triage: { disposition: 'manual' },
    });
    expect(result.issues[0].message).toContain('H4');
  });

  it('raises HEADING-PLAN-IMPLAUSIBLE when headings per chapter opener exceed the threshold', async () => {
    withExistingHeadings(Array.from({ length: 200 }, () => 2));
    const plan = fakePlan({ openers: [{ page: 1, key: 'a' }, { page: 10, key: 'b' }] });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.metadata.fired).toBe(true);
    expect(result.issues[0].code).toBe('HEADING-PLAN-IMPLAUSIBLE');
    expect(result.issues[0].message).toContain('headings per chapter opener');
  });
});
