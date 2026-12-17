/**
 * analyzeJob's zero-issue early return prunes stale suggestions, but keeps a
 * pending table review (QC D-24 review): an empty audit doesn't mean the
 * reviewer placed the table's leftover text.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

interface FakeRow { jobId: string; issueId: string; suggestionType: string; requiresManualReview: boolean; manualReviewCompletedAt: Date | null }
let rows: FakeRow[] = [];

interface PruneWhere {
  jobId: string;
  issueId?: { notIn: string[] };
  NOT?: { suggestionType: { in: string[] }; requiresManualReview: boolean; manualReviewCompletedAt: null };
}

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({ id: 'job-1', status: 'COMPLETED', output: { fileName: 'synthetic.pdf', auditReport: { issues: [] } } })),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: {
      deleteMany: vi.fn(async ({ where }: { where: PruneWhere }) => {
        const before = rows.length;
        rows = rows.filter((r) => {
          if (r.jobId !== where.jobId) return true;
          if (where.issueId && where.issueId.notIn.includes(r.issueId)) return true;
          const n = where.NOT;
          if (n && n.suggestionType.in.includes(r.suggestionType) && r.requiresManualReview === n.requiresManualReview && r.manualReviewCompletedAt === null) return true;
          return false;
        });
        return { count: before - rows.length };
      }),
    },
  },
}));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';

describe('analyzeJob with zero issues: stale-row prune', () => {
  beforeEach(() => {
    rows = [
      { jobId: 'job-1', issueId: 'pdf-table-1', suggestionType: 'table-from-layout-fix', requiresManualReview: true, manualReviewCompletedAt: null },
      { jobId: 'job-1', issueId: 'pdf-table-2', suggestionType: 'table-from-layout-fix', requiresManualReview: true, manualReviewCompletedAt: new Date('2026-01-01') },
      { jobId: 'job-1', issueId: 'alt-1', suggestionType: 'alt-text', requiresManualReview: false, manualReviewCompletedAt: null },
      { jobId: 'job-2', issueId: 'alt-9', suggestionType: 'alt-text', requiresManualReview: false, manualReviewCompletedAt: null },
    ];
  });

  it('keeps a pending table review, deletes the job\'s other rows, and leaves other jobs alone', async () => {
    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');
    expect(result.analyzed).toBe(0);
    expect(rows.map(r => `${r.jobId}/${r.issueId}`).sort()).toEqual(['job-1/pdf-table-1', 'job-2/alt-9']);
  });
});
