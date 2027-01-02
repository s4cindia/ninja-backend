/**
 * Tests for the PDF score cap (pdf-score-cap.ts).
 *
 * Real incident (U1): scored 99 with a critical issue (a Figure with no
 * alt, Matterhorn 13-001) and two serious ones (disconnected Figures,
 * 01-005) that fail PAC -- a 99 reads as "nearly done" when the document
 * still fails PDF/UA.
 */
import { describe, it, expect } from 'vitest';
import { applyPdfScoreCap, isPdfUaBlockingIssue, SCORE_CAP_WHEN_BLOCKING } from '../../../../src/services/pdf/pdf-score-cap';
import type { AuditIssue, ScoreBreakdown } from '../../../../src/services/audit/base-audit.service';

function issue(overrides: Partial<AuditIssue>): AuditIssue {
  return {
    id: overrides.id ?? 'issue-1',
    source: 'pdf-structure',
    severity: 'moderate',
    code: 'TEST-CODE',
    message: 'test issue',
    ...overrides,
  };
}

function scoreBreakdown(score: number): ScoreBreakdown {
  return {
    score,
    formula: '100 - (critical × 15) - (serious × 8) - (moderate × 4) - (minor × 1)',
    weights: { critical: 15, serious: 8, moderate: 4, minor: 1 },
    deductions: {
      critical: { count: 0, points: 0 },
      serious: { count: 0, points: 0 },
      moderate: { count: 0, points: 0 },
      minor: { count: 0, points: 0 },
    },
    totalDeduction: 100 - score,
    maxScore: 100,
  };
}

describe('isPdfUaBlockingIssue', () => {
  it('is blocking for any critical issue, checkpoint or not', () => {
    expect(isPdfUaBlockingIssue(issue({ severity: 'critical' }))).toBe(true);
    expect(isPdfUaBlockingIssue(issue({ severity: 'critical', matterhornCheckpoint: '13-001' }))).toBe(true);
  });

  it('is blocking for a serious issue that carries a Matterhorn checkpoint', () => {
    expect(isPdfUaBlockingIssue(issue({ severity: 'serious', matterhornCheckpoint: '01-005' }))).toBe(true);
  });

  it('is not blocking for a serious issue with no Matterhorn checkpoint', () => {
    expect(isPdfUaBlockingIssue(issue({ severity: 'serious' }))).toBe(false);
  });

  // The real reason the cap isn't "any issue with a matterhornCheckpoint":
  // ALT-TEXT-QUALITY is moderate severity but still carries checkpoint
  // 13-004 -- capping on that would cap almost every real document.
  it('is not blocking for a moderate or minor issue even with a Matterhorn checkpoint', () => {
    expect(isPdfUaBlockingIssue(issue({ severity: 'moderate', matterhornCheckpoint: '13-004' }))).toBe(false);
    expect(isPdfUaBlockingIssue(issue({ severity: 'minor', matterhornCheckpoint: '13-004' }))).toBe(false);
  });
});

describe('applyPdfScoreCap', () => {
  it('caps the score at 89 when a critical issue remains, and shows why', () => {
    const issues = [issue({ severity: 'critical', matterhornCheckpoint: '13-001' })];
    const result = applyPdfScoreCap(scoreBreakdown(99), issues);

    expect(result.score).toBe(SCORE_CAP_WHEN_BLOCKING);
    expect(result.capped).toBeDefined();
    expect(result.capped?.at).toBe(89);
    expect(result.capped?.reason).toBe('Capped at 89: 1 critical issue remains');
  });

  it('caps the score when a serious PDF/UA-blocking issue remains, even with no critical issue', () => {
    const issues = [issue({ severity: 'serious', matterhornCheckpoint: '01-005' })];
    const result = applyPdfScoreCap(scoreBreakdown(99), issues);

    expect(result.score).toBe(89);
    expect(result.capped?.reason).toBe('Capped at 89: 1 PDF/UA-blocking serious issue remains');
  });

  it('describes a combined critical + serious-blocking reason (the real U1 case)', () => {
    const issues = [
      issue({ id: 'a', severity: 'critical', matterhornCheckpoint: '13-001' }),
      issue({ id: 'b', severity: 'serious', matterhornCheckpoint: '01-005' }),
      issue({ id: 'c', severity: 'serious', matterhornCheckpoint: '01-005' }),
    ];
    const result = applyPdfScoreCap(scoreBreakdown(99), issues);

    expect(result.score).toBe(89);
    expect(result.capped?.reason).toBe('Capped at 89: 1 critical issue and 2 PDF/UA-blocking serious issues remain');
  });

  it('does not cap, and is not even present, when no blocking issue remains', () => {
    const issues = [
      issue({ severity: 'serious' }),
      issue({ severity: 'moderate', matterhornCheckpoint: '13-004' }),
      issue({ severity: 'minor' }),
    ];
    const result = applyPdfScoreCap(scoreBreakdown(75), issues);

    expect(result.score).toBe(75);
    expect(result.capped).toBeUndefined();
  });

  it('is a no-op (still uncapped, no capped field) on a document with no issues at all', () => {
    const result = applyPdfScoreCap(scoreBreakdown(100), []);

    expect(result.score).toBe(100);
    expect(result.capped).toBeUndefined();
  });

  it('does not raise an already-low score -- the cap is a ceiling, not a floor', () => {
    const issues = [issue({ severity: 'critical' })];
    const result = applyPdfScoreCap(scoreBreakdown(40), issues);

    expect(result.score).toBe(40);
    expect(result.capped?.at).toBe(89);
  });
});
