/**
 * carryForwardReviewOnlyRow -- the "Mark reviewed" companion to
 * clearStaleRowForReusedId (see ai-analysis-clear-stale-row.test.ts). Called
 * from analyzeJob's dispatchIssue `!suggestion` branch, the one path that
 * never reaches the main upsert's own resolveCarriedReviewFields carry-
 * forward, so a human review recorded on an issue outside AI dispatch
 * coverage would otherwise be silently dropped the moment a re-audit
 * reassigns that finding's issue.id.
 *
 * reviewedRowsByFingerprint is a snapshot taken ONCE before analyzeJob's
 * concurrent dispatch loop starts (CodeRabbit/Codex findings on PR #1109: a
 * live per-issue query would race against a sibling issue's own
 * clearStaleRowForReusedId call deleting this exact row first). snapshotFrom
 * below mimics exactly what analyzeJob builds from one findMany call.
 *
 * findUnique/create are faked against a small in-memory row array (not just
 * inspected as call args), same "prove real behavior" reasoning as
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

/** Exactly what analyzeJob builds from its one pre-loop findMany call. */
function snapshotFrom(source: FakeRow[]): Map<string, Pick<FakeRow, 'reviewedAt' | 'reviewedBy' | 'reviewReason' | 'reviewDecision'>> {
  const map = new Map<string, Pick<FakeRow, 'reviewedAt' | 'reviewedBy' | 'reviewReason' | 'reviewDecision'>>();
  for (const r of source) {
    if (r.reviewedAt && r.issueFingerprint) {
      map.set(r.issueFingerprint, { reviewedAt: r.reviewedAt, reviewedBy: r.reviewedBy, reviewReason: r.reviewReason, reviewDecision: r.reviewDecision });
    }
  }
  return map;
}

describe('carryForwardReviewOnlyRow', () => {
  beforeEach(() => {
    rows = [];
    nextId = 1;
  });

  it('no-ops for a covered code with no existing review (nothing to carry forward)', async () => {
    const issue = { id: 'issue-7', code: 'ALT-TEXT-MISSING', element: undefined, pageNumber: 3, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue, snapshotFrom(rows));

    expect(rows).toHaveLength(0);
  });

  it('re-keys a review on an otherwise AI-covered code when dispatch returns null this round (CodeRabbit finding on PR #1109: tenant mode disabling LINK-GENERIC-TEXT must not drop its review)', async () => {
    // LINK-GENERIC-TEXT is normally dispatched for a real suggestion -- NOT
    // in AI_DISPATCH_UNCOVERED_CODES -- but linkTextMode: 'disabled' makes
    // dispatchIssue return null for it this round, same `!suggestion`
    // branch a permanently-uncovered code takes.
    rows = [{
      id: 'row-old', jobId: 'job-1', issueId: 'link-2',
      issueFingerprint: 'LINK-GENERIC-TEXT:link_r3',
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Confirmed descriptive enough', reviewDecision: 'resolved',
    }];
    const snapshot = snapshotFrom(rows);
    // Same finding (identical fingerprint), reassigned to link-1 this round.
    const issue = { id: 'link-1', code: 'LINK-GENERIC-TEXT', element: 'link_r3', pageNumber: 2, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue, snapshot);

    const atNewId = rows.find((r) => r.issueId === 'link-1');
    expect(atNewId).toBeDefined();
    expect(atNewId).toMatchObject({
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Confirmed descriptive enough', reviewDecision: 'resolved',
    });
  });

  it('no-ops when the row already sits correctly at the current id (fingerprint matches)', async () => {
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };
    rows = [{
      id: 'row-1', jobId: 'job-1', issueId: 'issue-7',
      issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9',
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
    }];

    await carryForwardReviewOnlyRow('job-1', issue, snapshotFrom(rows));

    expect(rows).toHaveLength(1);
  });

  it('no-ops when nothing was ever reviewed for this finding', async () => {
    const issue = { id: 'issue-7', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };

    await carryForwardReviewOnlyRow('job-1', issue, snapshotFrom(rows));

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

    await carryForwardReviewOnlyRow('job-1', issue, snapshotFrom(rows));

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

    await carryForwardReviewOnlyRow('job-1', issue, snapshotFrom(rows));

    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === 'row-unrelated')).toMatchObject({ reviewedAt: null });
  });

  it('still carries forward from the pre-loop snapshot even if a sibling issue already deleted the live row (the concurrent-dispatch race CodeRabbit/Codex flagged)', async () => {
    // Finding B, reviewed under its old id "issue-2".
    rows = [{
      id: 'row-b', jobId: 'job-1', issueId: 'issue-2',
      issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9',
      reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat', reviewDecision: 'resolved',
    }];
    // Snapshot taken BEFORE the dispatch loop starts -- the one and only
    // read of "what's reviewed right now" for this whole round.
    const snapshot = snapshotFrom(rows);

    // Finding C's own callback (processed concurrently, elsewhere in the
    // SAME Promise.all) reassigned to "issue-2" this round and its
    // clearStaleRowForReusedId call deletes B's row at that id (mismatched
    // fingerprint) -- simulated here directly, no live query to race against.
    rows = rows.filter((r) => r.id !== 'row-b');

    // B's own callback, now running with B reassigned to "issue-1" --
    // still using the EARLIER snapshot, not a fresh (now-empty) live query.
    const issueB = { id: 'issue-1', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5, boundingBox: undefined };
    await carryForwardReviewOnlyRow('job-1', issueB, snapshot);

    const atNewId = rows.find((r) => r.issueId === 'issue-1');
    expect(atNewId).toBeDefined();
    expect(atNewId).toMatchObject({ reviewedAt: REVIEWED_AT, reviewedBy: 'user-1', reviewDecision: 'resolved' });
  });
});
