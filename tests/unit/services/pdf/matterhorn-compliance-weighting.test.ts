/**
 * PdfAuditService — Matterhorn compliance density-weighting
 *
 * Each of the 9 implemented checkpoints used to be zero-tolerance: one
 * issue anywhere in a category failed the whole checkpoint identically to
 * a category that's 100% broken, and "Overall Compliance" was just
 * passed/total — a flat count that can't distinguish "almost done" from
 * "barely started". These tests cover the new affectedPageRatio (per
 * checkpoint) and weightedCompliance (headline) calculations, accessed via
 * the service's private methods directly since there's no public seam and
 * a full end-to-end run would require mocking the entire validator stack.
 */
import { describe, it, expect } from 'vitest';
import { pdfAuditService, PdfValidationResult, MatterhornCheckResult } from '../../../../src/services/pdf/pdf-audit.service';
import { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const service = pdfAuditService as unknown as {
  calculateAffectedPageRatio(issues: AuditIssue[], pageCount: number): number;
  generateMatterhornResults(validation: PdfValidationResult, pageCount: number): MatterhornCheckResult[];
  generateMatterhornSummary(results: MatterhornCheckResult[]): {
    totalCheckpoints: number;
    passed: number;
    failed: number;
    notApplicable: number;
    weightedCompliance: number;
    categories: Array<{ checkpoints: Array<{ id: string; status: string; completionRatio: number }> }>;
  };
};

function makeIssue(overrides: Partial<AuditIssue> = {}): AuditIssue {
  return { id: `issue-${Math.random()}`, source: 'test', severity: 'serious', code: 'TEST', message: 'test', ...overrides };
}

function emptyValidation(): PdfValidationResult {
  return {
    issues: [], structureIssues: [], altTextIssues: [], contrastIssues: [], tableIssues: [],
    linkIssues: [], formIssues: [], bookmarkIssues: [], matterhornResults: [], validatorErrors: [],
  };
}

describe('calculateAffectedPageRatio', () => {
  it('is continuous — a page contributes count/(count+3), not a flat 1 per touched page', () => {
    // Page 1 has 2 issues -> 2/5 = 0.4; page 2 has 1 issue -> 1/4 = 0.25.
    const issues = [makeIssue({ pageNumber: 1 }), makeIssue({ pageNumber: 2 }), makeIssue({ pageNumber: 1 })];
    expect(service.calculateAffectedPageRatio(issues, 10)).toBeCloseTo(0.065); // (0.4 + 0.25) / 10
  });

  it('treats issues with no pageNumber as document-level (full document when any exist)', () => {
    const issues = [makeIssue({ pageNumber: undefined })];
    expect(service.calculateAffectedPageRatio(issues, 50)).toBe(1);
  });

  it('returns 0 for an empty issue list', () => {
    expect(service.calculateAffectedPageRatio([], 50)).toBe(0);
  });

  it('clamps at 1 when heavily-affected pages outnumber the given page count', () => {
    // 3 pages each riddled with 50 issues (contribution ~0.9434 each) against
    // a claimed pageCount of 2 — a data-inconsistency edge case the clamp guards.
    const issues = [1, 2, 3].flatMap(page =>
      Array.from({ length: 50 }, (_, i) => makeIssue({ pageNumber: page, id: `p${page}-${i}` }))
    );
    expect(service.calculateAffectedPageRatio(issues, 2)).toBe(1);
  });
});

describe('generateMatterhornResults — per-checkpoint affectedPageRatio', () => {
  it('gives a page-scoped checkpoint (alt text) a partial ratio when only some pages are affected', () => {
    const validation = emptyValidation();
    validation.altTextIssues = [
      makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 1 }),
      makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 2 }),
    ];
    const results = service.generateMatterhornResults(validation, 4);
    const altText = results.find(r => r.checkpointId === '13-001')!;
    expect(altText.passed).toBe(false);
    // Each page has 1 issue -> contributes 0.25; (0.25 + 0.25) / 4 = 0.125
    expect(altText.affectedPageRatio).toBeCloseTo(0.125);
  });

  it('gives a document-level checkpoint (tagged) a full ratio when failed', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'PDF-UNTAGGED', pageNumber: undefined })];
    const results = service.generateMatterhornResults(validation, 50);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    expect(tagged.passed).toBe(false);
    expect(tagged.affectedPageRatio).toBe(1);
  });

  it('counts a TAGGED-CONTENT-INSIDE-ARTIFACT issue toward checkpoint 01 generically via matterhornCheckpoint, not a hardcoded code string', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'TAGGED-CONTENT-INSIDE-ARTIFACT', matterhornCheckpoint: '01-004', pageNumber: 3 })];
    const results = service.generateMatterhornResults(validation, 10);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    expect(tagged.passed).toBe(false);
    expect(tagged.failureCount).toBe(1);
  });

  it('does NOT count a Suspects-flag (MATTERHORN-01-007) issue toward checkpoint 01 -- a suspect tag structure is a warning flag, not evidence the document itself is untagged', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'MATTERHORN-01-007', matterhornCheckpoint: '01-007', pageNumber: 1 })];
    const results = service.generateMatterhornResults(validation, 10);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    expect(tagged.passed).toBe(true);
    expect(tagged.failureCount).toBe(0);
  });

  it('gives every checkpoint a 0 ratio on a fully clean document', () => {
    const results = service.generateMatterhornResults(emptyValidation(), 20);
    expect(results).toHaveLength(9);
    expect(results.every(r => r.passed && r.affectedPageRatio === 0)).toBe(true);
  });
});

describe('generateMatterhornResults — checkpoint 01 vs 01-006 split (real-corpus certification finding)', () => {
  // Certification finding: the summary labeled checkpoint "01" as "failed: 1
  // custom tag mapping(s) resolve to a semantically inappropriate structure
  // type" when the only real issue present was a HEADING-STYLE-MISMATCH (real
  // identity 01-006, not a RoleMap tag-mapping problem at all) -- PAC's own
  // RoleMap check passed clean on the same file. Checkpoint 01 must only ever
  // count untagged-content issues; 01-006 issues get their own bucket.
  it('does not count a HEADING-STYLE-MISMATCH (01-006) issue toward checkpoint 01', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'HEADING-STYLE-MISMATCH', matterhornCheckpoint: '01-006', pageNumber: 3 })];
    const results = service.generateMatterhornResults(validation, 10);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    expect(tagged.passed).toBe(true);
    expect(tagged.failureCount).toBe(0);
  });

  it('counts a HEADING-STYLE-MISMATCH issue under its own 01-006 bucket, with a description describing a structure-type problem, not a tag mapping', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'HEADING-STYLE-MISMATCH', matterhornCheckpoint: '01-006', pageNumber: 3 })];
    const results = service.generateMatterhornResults(validation, 10);
    const semantic = results.find(r => r.checkpointId === '01-006')!;
    expect(semantic.passed).toBe(false);
    expect(semantic.failureCount).toBe(1);
    expect(semantic.description).not.toMatch(/tag mapping/i);
  });

  it('still fails checkpoint 01 on genuine untagged content, independent of 01-006', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'PDF-UNTAGGED', pageNumber: 1 })];
    const results = service.generateMatterhornResults(validation, 10);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    const semantic = results.find(r => r.checkpointId === '01-006')!;
    expect(tagged.passed).toBe(false);
    expect(tagged.failureCount).toBe(1);
    expect(semantic.passed).toBe(true);
    expect(semantic.failureCount).toBe(0);
  });

  it('counts a genuine ROLEMAP-*-FLATTENED issue under 01-006, not checkpoint 01', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ code: 'ROLEMAP-HEADING-FLATTENED', matterhornCheckpoint: '01-006', pageNumber: 2 })];
    const results = service.generateMatterhornResults(validation, 10);
    const tagged = results.find(r => r.checkpointId === '01-001')!;
    const semantic = results.find(r => r.checkpointId === '01-006')!;
    expect(tagged.passed).toBe(true);
    expect(semantic.passed).toBe(false);
    expect(semantic.failureCount).toBe(1);
  });

  it('does not double-count a HEADING-IN-PARAGRAPH issue under both 06 and 01-006, even though it carries matterhornCheckpoint 01-006', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ category: 'headings', code: 'HEADING-IN-PARAGRAPH', matterhornCheckpoint: '01-006', pageNumber: 7 })];
    const results = service.generateMatterhornResults(validation, 10);
    const headings = results.find(r => r.checkpointId === '06-001')!;
    const semantic = results.find(r => r.checkpointId === '01-006')!;
    expect(headings.failureCount).toBe(1);
    expect(semantic.failureCount).toBe(0);
  });
});

describe('generateMatterhornResults — checkpoint 06 heading-hierarchy bucket excludes non-hierarchy "headings"-categorized issues', () => {
  // Real-corpus F-27 finding: HEADING-STYLE-MISMATCH (real identity Matterhorn
  // 01-006 -- a /P styled like a heading, not a hierarchy defect) shares
  // category:'headings' and a code containing "HEADING" with genuine
  // heading-hierarchy issues, so a loose category/substring filter swept it
  // into checkpoint 06's count even though it's correctly listed elsewhere
  // under its own real checkpoint -- a summary count with no matching listed
  // issue of that kind.
  it('does not count a lone HEADING-STYLE-MISMATCH issue toward checkpoint 06', () => {
    const validation = emptyValidation();
    validation.structureIssues = [makeIssue({ category: 'headings', code: 'HEADING-STYLE-MISMATCH', matterhornCheckpoint: '01-006', pageNumber: 3 })];
    const results = service.generateMatterhornResults(validation, 10);
    const headings = results.find(r => r.checkpointId === '06-001')!;
    expect(headings.passed).toBe(true);
    expect(headings.failureCount).toBe(0);
  });

  it('counts only the real heading-hierarchy issue when a HEADING-STYLE-MISMATCH is also present -- summary count matches listed issues', () => {
    const validation = emptyValidation();
    validation.structureIssues = [
      makeIssue({ category: 'headings', code: 'HEADING-SKIP', matterhornCheckpoint: '14-003', pageNumber: 5 }),
      makeIssue({ category: 'headings', code: 'HEADING-STYLE-MISMATCH', matterhornCheckpoint: '01-006', pageNumber: 3 }),
    ];
    const results = service.generateMatterhornResults(validation, 10);
    const headings = results.find(r => r.checkpointId === '06-001')!;
    expect(headings.passed).toBe(false);
    expect(headings.failureCount).toBe(1);
  });

  it('still counts every real heading-hierarchy code', () => {
    const realCodes = [
      'HEADING-MISSING-H1', 'HEADING-SKIP', 'HEADING-MULTIPLE-H1', 'HEADING-NESTING',
      'HEADING-FIRST-NOT-H1', 'HEADING-MULTIPLE-IN-NODE', 'HEADING-MIXED-TAG-TYPES', 'HEADING-ISSUE',
      'HEADING-IN-PARAGRAPH', 'HEADING-IN-PARAGRAPH-MANUAL',
    ];
    for (const code of realCodes) {
      const validation = emptyValidation();
      validation.structureIssues = [makeIssue({ category: 'headings', code, pageNumber: 1 })];
      const results = service.generateMatterhornResults(validation, 10);
      const headings = results.find(r => r.checkpointId === '06-001')!;
      expect(headings.failureCount).toBe(1);
    }
  });

  // A heading nested inside a /P (pdf-heading-in-paragraph.validator.ts) is a
  // genuine heading-structure defect, unlike HEADING-STYLE-MISMATCH -- both
  // were swept in by the old loose filter, but only one belongs here.
  it('counts a HEADING-IN-PARAGRAPH issue toward checkpoint 06 while still excluding a HEADING-STYLE-MISMATCH in the same fixture', () => {
    const validation = emptyValidation();
    validation.structureIssues = [
      makeIssue({ category: 'headings', code: 'HEADING-IN-PARAGRAPH', matterhornCheckpoint: '14-003', pageNumber: 7 }),
      makeIssue({ category: 'headings', code: 'HEADING-STYLE-MISMATCH', matterhornCheckpoint: '01-006', pageNumber: 3 }),
    ];
    const results = service.generateMatterhornResults(validation, 10);
    const headings = results.find(r => r.checkpointId === '06-001')!;
    expect(headings.passed).toBe(false);
    expect(headings.failureCount).toBe(1);
  });
});

describe('generateMatterhornResults — checkpoint 13 (alt text) counts only MATTERHORN-13-001', () => {
  // Real-corpus F-27 finding: validation.altTextIssues mixes MATTERHORN-13-001
  // (no alt text at all) with quality-only codes (MATTERHORN-13-004,
  // ALT-TEXT-QUALITY, ALT-TEXT-REDUNDANT-PREFIX) that describe alt text that
  // EXISTS but has a quality problem -- counting the whole array inflated
  // "Images missing alternative text" with issues about images that aren't
  // missing alt text at all.
  it('counts only the real missing-alt-text issue when a quality issue is also present', () => {
    const validation = emptyValidation();
    validation.altTextIssues = [
      makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 2 }),
      makeIssue({ code: 'ALT-TEXT-QUALITY', pageNumber: 5 }),
    ];
    const results = service.generateMatterhornResults(validation, 10);
    const altText = results.find(r => r.checkpointId === '13-001')!;
    expect(altText.passed).toBe(false);
    expect(altText.failureCount).toBe(1);
  });

  it('does not count a lone quality/generic/redundant-prefix alt-text issue toward checkpoint 13', () => {
    for (const code of ['MATTERHORN-13-004', 'ALT-TEXT-QUALITY', 'ALT-TEXT-REDUNDANT-PREFIX']) {
      const validation = emptyValidation();
      validation.altTextIssues = [makeIssue({ code, pageNumber: 2 })];
      const results = service.generateMatterhornResults(validation, 10);
      const altText = results.find(r => r.checkpointId === '13-001')!;
      expect(altText.passed).toBe(true);
      expect(altText.failureCount).toBe(0);
    }
  });
});

describe('generateMatterhornSummary — checkpoint display id', () => {
  // The display id used to be the checkpoint's position within its category
  // ("${categoryId}-${position}", zero-padded to 3 digits), not its real
  // checkpointId -- so a 2nd result under category '01' displayed as
  // "01-002", which is itself a real, differently-meaning Matterhorn id
  // ("real content is marked as artifact"), regardless of what that 2nd
  // result actually was. The display id must be the real checkpointId.
  it('shows the real checkpointId for each result, not its position in the category', () => {
    const results: MatterhornCheckResult[] = [
      { checkpointId: '01-001', passed: false, failureCount: 1, description: 'untagged content' },
      { checkpointId: '01-006', passed: false, failureCount: 1, description: 'semantically inappropriate structure type' },
    ];
    const summary = service.generateMatterhornSummary(results);
    const ids = summary.categories.flatMap(c => c.checkpoints.map(cp => cp.id));
    expect(ids).toEqual(['01-001', '01-006']);
  });

  // Regression guard for the fix at the source (generateMatterhornResults):
  // every one of the 9 real checkpoints it produces must carry a full id,
  // not just the new 01-006 bucket -- otherwise the other 8 collide with
  // real, differently-meaning Matterhorn ids the same way 01-006 did.
  it('shows all nine real checkpoint ids for a full synthetic audit, not category-only values', () => {
    const results = service.generateMatterhornResults(emptyValidation(), 20);
    const summary = service.generateMatterhornSummary(results);
    const ids = summary.categories.flatMap(c => c.checkpoints.map(cp => cp.id));
    expect([...ids].sort()).toEqual(
      ['01-001', '01-006', '04-001', '06-001', '07-001', '09-001', '11-001', '13-001', '16-001'].sort()
    );
  });
});

describe('generateMatterhornSummary — weightedCompliance', () => {
  it('is 100 when every checkpoint passed', () => {
    const results = service.generateMatterhornResults(emptyValidation(), 20);
    const summary = service.generateMatterhornSummary(results);
    expect(summary.weightedCompliance).toBe(100);
    expect(summary.passed).toBe(9);
    expect(summary.failed).toBe(0);
  });

  it('matches the old passed/total ratio when checkpoints are either fully clean or fully broken', () => {
    const validation = emptyValidation();
    // Fail exactly 4 of 9 checkpoints completely (document-level, no pageNumber -> ratio 1).
    validation.structureIssues = [
      makeIssue({ code: 'PDF-UNTAGGED' }),           // checkpoint 01
      makeIssue({ code: 'PDF-NO-TITLE' }),            // checkpoint 07
      makeIssue({ code: 'PDF-NO-LANGUAGE' }),          // checkpoint 16
      makeIssue({ category: 'headings', code: 'HEADING-SKIP' }), // checkpoint 06
    ];
    const results = service.generateMatterhornResults(validation, 20);
    const summary = service.generateMatterhornSummary(results);
    expect(summary.passed).toBe(5);
    expect(summary.failed).toBe(4);
    expect(summary.weightedCompliance).toBe(56); // same as the old passed/total (5/9) in this all-or-nothing case
  });

  it('moves above the old passed/total floor when a failed checkpoint is only partially affected', () => {
    const validation = emptyValidation();
    // Alt-text fails, but only 1 of 20 pages has a single issue — mostly clean, not "barely started".
    validation.altTextIssues = [makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 1 })];
    const results = service.generateMatterhornResults(validation, 20);
    const summary = service.generateMatterhornSummary(results);

    expect(summary.passed).toBe(8);
    expect(summary.failed).toBe(1);
    // Old-style compliance would report 7/8 = 87.5% -> 88; weighted should be higher
    // since the one failed checkpoint is ~99% clean, not 0% clean.
    const oldStyleCompliance = Math.round((summary.passed / summary.totalCheckpoints) * 100);
    expect(summary.weightedCompliance).toBeGreaterThan(oldStyleCompliance);

    const altTextCategory = summary.categories.find(c => c.checkpoints.some(cp => cp.status === 'failed'))!;
    const altTextCheckpoint = altTextCategory.checkpoints.find(cp => cp.status === 'failed')!;
    // 1 issue -> contributes 1/(1+3) = 0.25; ratio = 0.25/20 = 0.0125 -> 98.75% -> rounds to 99
    expect(altTextCheckpoint.completionRatio).toBe(99);
  });

  it('gives visibly less credit for a lightly-affected page than a heavily-affected one, even with the same passed/failed counts', () => {
    const lightlyAffected = emptyValidation();
    lightlyAffected.altTextIssues = [makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 1 })];

    const heavilyAffected = emptyValidation();
    // 50 (not 15) -- with a 9th always-clean checkpoint now diluting any
    // one partial-credit checkpoint's visible effect, 15 issues no longer
    // pushes the rounded headline far enough below the lightly-affected
    // case's rounded headline to keep this assertion meaningful.
    heavilyAffected.altTextIssues = Array.from({ length: 50 }, (_, i) =>
      makeIssue({ code: 'MATTERHORN-13-001', pageNumber: 1, id: `alt-${i}` })
    );

    const lightSummary = service.generateMatterhornSummary(service.generateMatterhornResults(lightlyAffected, 20));
    const heavySummary = service.generateMatterhornSummary(service.generateMatterhornResults(heavilyAffected, 20));

    // Same single page affected, same passed/failed split either way —
    // a binary "page touched?" measure would score these identically.
    expect(lightSummary.passed).toBe(heavySummary.passed);
    expect(lightSummary.failed).toBe(heavySummary.failed);
    expect(lightSummary.weightedCompliance).toBeGreaterThan(heavySummary.weightedCompliance);
  });
});
