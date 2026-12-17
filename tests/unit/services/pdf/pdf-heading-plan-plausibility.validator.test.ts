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
  mockHeadings(levels.map((level) => ({ level, isFromTags: true })));
}

function withHeuristicHeadings(levels: number[]): void {
  mockHeadings(levels.map((level) => ({ level, isFromTags: false })));
}

function mockHeadings(entries: Array<{ level: number; isFromTags: boolean }>): void {
  vi.mocked(structureAnalyzerService.getHeadingsOnly).mockResolvedValue({
    headings: entries.map((e) => ({ id: 'x', level: e.level, text: 'x', pageNumber: 1, isFromTags: e.isFromTags }) as never),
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

  it('does not evaluate when getHeadingsOnly falls back to its font-size/bold heuristic (no real tags yet)', async () => {
    // Shape confirmed on a real corpus title (QC regression tooling,
    // 2026-12-17): getHeadingsOnly's heuristic fallback invented a
    // plausible-looking 2,107-heading census (down to H4, isFromTags: false
    // on every entry) on a document that had no real tagged headings yet --
    // author bylines, repeated "References" footers and run-in bold
    // lead-ins read as "headings" purely from font size/boldness. Measuring
    // the actual job output for that same title afterward (real tags, via
    // an independent struct-tree walk) found a completely different, much
    // smaller real census. The heuristic numbers are not reliable enough to
    // judge plausibility against, so this must not fire on them.
    const levels = [
      ...Array.from({ length: 143 }, () => 1),
      ...Array.from({ length: 282 }, () => 2),
      ...Array.from({ length: 471 }, () => 3),
      ...Array.from({ length: 1211 }, () => 4),
    ];
    withHeuristicHeadings(levels);
    const plan = fakePlan({
      chapterTierDepth: 1,
      openers: Array.from({ length: 45 }, (_, i) => ({ page: i + 1, key: `opener${i}` })),
      outlineEntries: [
        { page: 1, depth: 1, key: 'a', y: 0 },
        { page: 2, depth: 2, key: 'b', y: 0 },
      ],
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.issues).toHaveLength(0);
    expect(result.metadata.fired).toBe(false);
  });

  it('fires on the real tagged census from that same title\'s actual job output', async () => {
    // The real, independently-measured (pikepdf, real tags only) census for
    // the job output behind the heuristic numbers above: h1=10, h2=70,
    // h3=540, h4=1272, h5=34, h6=9 (QC regression tooling, 2026-12-17) --
    // genuinely tagged this time (isFromTags: true), and still reaches far
    // deeper (H6) than the same 45-opener, depth-1-outline plan justifies.
    const levels = [
      ...Array.from({ length: 10 }, () => 1),
      ...Array.from({ length: 70 }, () => 2),
      ...Array.from({ length: 540 }, () => 3),
      ...Array.from({ length: 1272 }, () => 4),
      ...Array.from({ length: 34 }, () => 5),
      ...Array.from({ length: 9 }, () => 6),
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
    expect(result.issues[0].message).toContain('H6');
  });
});
