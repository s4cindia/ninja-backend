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

type HeadingFixture = number | { level: number; page?: number; text?: string };

function withExistingHeadings(entries: HeadingFixture[]): void {
  mockHeadings(entries.map((e) => (typeof e === 'number' ? { level: e, isFromTags: true } : { ...e, isFromTags: true })));
}

function withHeuristicHeadings(levels: number[]): void {
  mockHeadings(levels.map((level) => ({ level, isFromTags: false })));
}

function mockHeadings(entries: Array<{ level: number; isFromTags: boolean; page?: number; text?: string }>): void {
  vi.mocked(structureAnalyzerService.getHeadingsOnly).mockResolvedValue({
    headings: entries.map(
      (e) => ({ id: 'x', level: e.level, text: e.text ?? 'x', pageNumber: e.page ?? 1, isFromTags: e.isFromTags }) as never,
    ),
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

  it('raises HEADING-PLAN-IMPLAUSIBLE with manual disposition when a heading contradicts its own matched outline entry', async () => {
    withExistingHeadings([
      { level: 1, page: 1, text: 'a' },
      { level: 1, page: 10, text: 'b' },
      // page 20's bookmark is depth 0 (implied level = chapterLevel = H1),
      // but the document's own tag for that same item is H4 -- the outline
      // and the real structure disagree about this exact bookmarked item.
      { level: 4, page: 20, text: 'c' },
    ]);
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
    expect(result.issues[0].message).toContain('page 20');
  });

  it('does not fire merely because real headings nest deeper than the outline bothers to bookmark', async () => {
    // Same two-tier outline shape as the contradiction case above, but the
    // deeper heading (H4) sits on a page/title the outline never bookmarks
    // at all -- extra nesting, not a conflict with anything the outline
    // actually claims.
    withExistingHeadings([
      { level: 1, page: 1, text: 'a' },
      { level: 1, page: 10, text: 'b' },
      { level: 4, page: 30, text: 'unbookmarked-subsection' },
    ]);
    const plan = fakePlan({
      openers: [{ page: 1, key: 'a' }, { page: 10, key: 'b' }],
      outlineEntries: [
        { page: 1, depth: 0, key: 'a', y: 0 },
        { page: 10, depth: 0, key: 'b', y: 0 },
      ],
      chapterTierDepth: 0,
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.issues).toHaveLength(0);
    expect(result.metadata.fired).toBe(false);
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
    // getHeadingsOnly's heuristic fallback (isFromTags: false on every
    // entry) can invent a plausible-looking, even large and deep, heading
    // census purely from font size/boldness on a document with no real
    // tagged headings yet -- not reliable enough to judge plausibility
    // against, so this must not fire regardless of how it looks.
    const levels = [
      ...Array.from({ length: 50 }, () => 1),
      ...Array.from({ length: 80 }, () => 2),
      ...Array.from({ length: 120 }, () => 3),
      ...Array.from({ length: 200 }, () => 4),
    ];
    withHeuristicHeadings(levels);
    const plan = fakePlan({
      chapterTierDepth: 1,
      openers: Array.from({ length: 10 }, (_, i) => ({ page: i + 1, key: `opener${i}` })),
      outlineEntries: [
        { page: 1, depth: 1, key: 'a', y: 0 },
        { page: 2, depth: 2, key: 'b', y: 0 },
      ],
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.issues).toHaveLength(0);
    expect(result.metadata.fired).toBe(false);
  });

  it('fires on a real tagged heading that contradicts a deep outline entry\'s own implied level', async () => {
    // Genuinely tagged (isFromTags: true) census across a 10-opener,
    // depth-1-outline plan. Most headings sit on pages/titles the outline
    // never bookmarks (not a contradiction, however deep) -- but page 2's
    // own bookmark (depth 2, relative to chapterTierDepth 1: implied level
    // chapterLevel(1) + 1 = H2) is tagged H6 for that exact item instead.
    const levels = [
      ...Array.from({ length: 6 }, () => 1),
      ...Array.from({ length: 12 }, () => 2),
      ...Array.from({ length: 18 }, () => 3),
      ...Array.from({ length: 24 }, () => 4),
      ...Array.from({ length: 4 }, () => 5),
    ];
    withExistingHeadings([
      // Page 100 is nowhere in the outline -- any level there is extra
      // nesting, never a contradiction.
      ...levels.map((level) => ({ level, page: 100, text: `h${level}` })),
      { level: 6, page: 2, text: 'b' },
    ]);
    const plan = fakePlan({
      chapterTierDepth: 1,
      openers: Array.from({ length: 10 }, (_, i) => ({ page: i + 1, key: `opener${i}` })),
      outlineEntries: [
        { page: 1, depth: 1, key: 'a', y: 0 },
        { page: 2, depth: 2, key: 'b', y: 0 },
      ],
    });

    const result = await pdfHeadingPlanPlausibilityValidator.validate(fakeParsedPdf, plan);
    expect(result.metadata.fired).toBe(true);
    expect(result.issues[0].code).toBe('HEADING-PLAN-IMPLAUSIBLE');
    expect(result.issues[0].message).toContain('page 2');
  });
});
