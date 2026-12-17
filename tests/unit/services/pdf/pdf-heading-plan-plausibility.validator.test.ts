import { describe, it, expect, vi } from 'vitest';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';
import { CHAPTER_LEVEL } from '../../../../src/services/pdf/heading-plan';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

vi.mock('../../../../src/services/pdf/structure-analyzer.service', () => ({
  structureAnalyzerService: { getHeadingsOnly: vi.fn() },
}));

import { structureAnalyzerService } from '../../../../src/services/pdf/structure-analyzer.service';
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
  vi.mocked(structureAnalyzerService.getHeadingsOnly).mockResolvedValue({
    headings: levels.map((level) => ({ id: 'x', level, text: 'x', pageNumber: 1 }) as never),
    hasProperHierarchy: true,
    hasH1: true,
    multipleH1: false,
    skippedLevels: [],
    issues: [],
  } as never);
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

  it('still fires on a large, deep real-document-shaped census -- getHeadingsOnly, not collectHeadingStyleData, must be what feeds the counts', async () => {
    // Shape confirmed on a real corpus title (QC regression tooling,
    // 2026-12-17): thousands of real headings down to H4, 45 chapter
    // openers, an outline only one level deeper than the chapter tier
    // (maxAllowedLevel = chapterLevel + 1 = 2) -- collectHeadingStyleData's
    // struct-tree walk found zero existing headings on that real document,
    // which would have made this never fire no matter how deep the real
    // structure actually went.
    const levels = [
      ...Array.from({ length: 143 }, () => 1),
      ...Array.from({ length: 282 }, () => 2),
      ...Array.from({ length: 471 }, () => 3),
      ...Array.from({ length: 1211 }, () => 4),
    ];
    withExistingHeadings(levels);
    const plan = fakePlan({
      chapterTierDepth: 1,
      openers: Array.from({ length: 45 }, (_, i) => ({ page: i + 1, key: `opener${i}` })),
      outlineEntries: [
        { page: 1, depth: 1, key: 'a', y: 0 },
        { page: 2, depth: 2, key: 'b', y: 0 },
      ],
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.metadata.fired).toBe(true);
    expect(result.issues[0].code).toBe('HEADING-PLAN-IMPLAUSIBLE');
    // headingsPerOpener here (2107/45 ~= 46.8) stays under the volume
    // threshold -- depth overflow alone is what should fire this case,
    // same as the real document's own split between the two checks.
    expect(result.issues[0].message).toContain('H4');
    expect(result.issues[0].message).not.toContain('headings per chapter opener');
  });
});
