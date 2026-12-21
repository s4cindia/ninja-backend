/**
 * carryForwardReviewOnlyRow -- the "Mark reviewed" companion to
 * clearStaleRowForReusedId (see ai-analysis-clear-stale-row.test.ts). Called
 * from analyzeJob's dispatchIssue `!suggestion` branch, the one path that
 * never reaches the main upsert's own resolveCarriedReviewFields carry-
 * forward, so a human review recorded on an issue outside AI dispatch
 * coverage would otherwise be silently dropped the moment a re-audit
 * reassigns that finding's issue.id.
 *
 * findUnique/findFirst/create are faked against a small in-memory row array
 * (not just inspected as call args), same "prove real behavior" reasoning as
 * ai-analysis-clear-stale-row.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

interface FakeRow {
  id: string;
  jobId: string;
  issueId: string;
  issueFingerprint: string | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  reviewReason: string | null;
  reviewDecision: string | null;
}
let rows: FakeRow[] = [];
let nextId = 1;

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: {
      findUnique: vi.fn(async ({ where }: { where: { jobId_issueId: { jobId: string; issueId: string } } }) => {
        const { jobId, issueId } = where.jobId_issueId;
        return rows.find((r) => r.jobId === jobId && r.issueId === issueId) ?? null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { jobId: string; issueFingerprint: string; reviewedAt: { not: null } } }) => {
        return rows.find((r) => r.jobId === where.jobId && r.issueFingerprint === where.issueFingerprint && r.reviewedAt !== null) ?? null;
      }),
      create: vi.fn(async ({ data }: { data: Omit<FakeRow, 'id'> }) => {
        const row: FakeRow = { id: `row-${nextId++}`, ...data };
        rows.push(row);
        return row;
      }),
    },
  },
}));

import { carryForwardReviewOnlyRow } from '../../../../src/services/pdf/ai-analysis.service';

const REVIEWED_AT = new Date('2026-12-22T10:00:00Z');

describe('carryForwardReviewOnlyRow', () => {
  beforeEach(() => {
    rows = [];
    nextId = 1;
  });

  it('no-ops for a code AI dispatch actually covers -- a transient dispatch failure must not get a manual-review-only placeholder', async () => {
    const issue = { id: 'issue-7', code: 'ALT-TEXT-MISSING', element: undefined, pageNumber: 3, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue);

    expect(rows).toHaveLength(0);
  });

  it('no-ops when the row already sits correctly at the current id (fingerprint matches)', async () => {
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };
    rows = [{
      id: 'row-1', jobId: 'job-1', issueId: 'issue-7',
      issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9',
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
    }];

    await carryForwardReviewOnlyRow('job-1', issue);

    expect(rows).toHaveLength(1);
  });

  it('no-ops when nothing was ever reviewed for this finding', async () => {
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue);

    expect(rows).toHaveLength(0);
  });

  it('re-keys a review-only row onto the CURRENT id when the finding (same fingerprint) was reassigned a new id', async () => {
    // Same finding, reviewed under its old id "issue-42" last round.
    rows = [{
      id: 'row-old', jobId: 'job-1', issueId: 'issue-42',
      issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9',
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
    }];
    // This round, the same finding (identical fingerprint) is now issue-7 --
    // dispatchIssue still returns null for it (outside AI coverage).
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue);

    const atNewId = rows.find((r) => r.issueId === 'issue-7');
    expect(atNewId).toBeDefined();
    expect(atNewId).toMatchObject({
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
    });
    // Old row is left for the main dispatch loop's own stale-id prune to clean up.
    expect(rows.find((r) => r.issueId === 'issue-42')).toBeDefined();
  });

  it('leaves an unrelated row alone when it already occupies the current id (narrow same-round reassignment race)', async () => {
    rows = [
      {
        id: 'row-old', jobId: 'job-1', issueId: 'issue-42',
        issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9',
        reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
      },
      {
        id: 'row-unrelated', jobId: 'job-1', issueId: 'issue-7',
        issueFingerprint: 'SOME-OTHER-CODE:x',
        reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null,
      },
    ];
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue);

    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === 'row-unrelated')).toMatchObject({ reviewedAt: null });
  });
});
