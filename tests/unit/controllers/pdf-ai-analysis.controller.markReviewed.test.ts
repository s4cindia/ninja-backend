/**
 * PdfAiAnalysisController.markReviewed / unmarkReviewed ("Mark reviewed",
 * design approved 2026-12-22): records a human review decision for a
 * guidance-only issue -- one Ninja has no automatic fix for at all --
 * independent of whether it has an AI-generated suggestion, including
 * issues with no AiAnalysis row at all (outside AI dispatch coverage),
 * which get one created purely to carry the decision. Deliberately
 * excludes apply-to-pdf rows even when requiresManualReview is set (see
 * canReviewIssue's own doc comment): those already have a purpose-built
 * completion path of their own.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    user: { findMany: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));

import { Prisma } from '@prisma/client';
import prisma from '../../../src/lib/prisma';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { buildIssueFingerprint } from '../../../src/services/pdf/ai-analysis.service';
import { assertNotLocked } from '../../../src/services/pdf/remediation-cycle-lock.service';
import { AppError } from '../../../src/utils/app-error';

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(overrides: { body?: unknown; issues?: unknown[] } = {}): Request {
  return {
    params: { issueId: 'issue-1' },
    user: { id: 'user-1', tenantId: 'tenant-1' },
    body: overrides.body ?? { decision: 'acknowledged', reason: 'Reviewed, no further action needed' },
    job: {
      id: 'job-1',
      output: {
        auditReport: {
          issues: overrides.issues ?? [{ id: 'issue-1', code: 'ALT-TEXT-MISSING', pageNumber: 3 }],
        },
      },
    },
  } as unknown as Request;
}

const defaultIssueFingerprint = buildIssueFingerprint({ code: 'ALT-TEXT-MISSING', pageNumber: 3 } as any);

describe('PdfAiAnalysisController.markReviewed', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'user-1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
    ] as any);
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue(null);
  });

  it('marks an existing guidance-only row reviewed and resolves reviewedByName', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint, reviewedAt: new Date(), reviewedBy: 'user-1',
      reviewReason: 'Reviewed, no further action needed', reviewDecision: 'acknowledged',
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.findFirst).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', issueFingerprint: defaultIssueFingerprint },
      data: {
        issueId: 'issue-1',
        reviewedAt: expect.any(Date), reviewedBy: 'user-1',
        reviewReason: 'Reviewed, no further action needed', reviewDecision: 'acknowledged',
        updatedAt: expect.any(Date),
      },
    });
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({ reviewedByName: 'Ada Lovelace' }),
    });
  });

  // Frontend-reported bug on PR #1109 before merge (2026-12-22): this row
  // used to be accepted, which let Mark Reviewed record reviewedAt/
  // reviewDecision:'resolved' on a Figure whose apply-to-pdf fix never
  // actually ran. requiresManualReview rows already have their own
  // purpose-built completion path (keepShortAlt / applySuggestion's
  // manualReviewCompleted flag / reject) -- see canReviewIssue's own doc
  // comment for the full reasoning.
  it('rejects with 400 for a requiresManualReview row that is apply-to-pdf -- it has its own completion path, not this one', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: true,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects with 400 when the existing row is not guidance-only (plain apply-to-pdf, no manual review flag either)', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects with 409 (conflict detected at write time) when updateMany matches no row -- the fingerprint changed between the read and the write', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 0 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('rejects with 409 (not a raw 500) when updateMany itself hits a unique-constraint violation', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' })
    );
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('rejects with 409 (not a raw 500) when the create branch itself hits a unique-constraint violation', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.create).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' })
    );
    const res = makeRes();
    const req = makeReq({ issues: [{ id: 'issue-1', code: 'HEADING-IN-PARAGRAPH-MANUAL', pageNumber: 5 }] });

    await pdfAiAnalysisController.markReviewed(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('still reports success with reviewedByName: null when the reviewer-name lookup itself fails -- the review was already saved', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.user.findMany).mockRejectedValue(new Error('DB hiccup'));
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ reviewedByName: null }) });
  });

  it('falls back to a job-wide fingerprint lookup and re-keys the stale row when nothing occupies the current id', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique)
      .mockResolvedValueOnce(null) // existingById: nothing sits at issue-1 this round
      .mockResolvedValueOnce({ id: 'row-real', jobId: 'job-1', issueId: 'issue-1', issueFingerprint: defaultIssueFingerprint } as any); // re-fetch after updateMany
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue({
      id: 'row-real', jobId: 'job-1', issueId: 'issue-99', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.findFirst).toHaveBeenCalledWith({
      where: { jobId: 'job-1', issueFingerprint: defaultIssueFingerprint },
      orderBy: { updatedAt: 'desc' },
    });
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-real', issueFingerprint: defaultIssueFingerprint },
      data: expect.objectContaining({ issueId: 'issue-1', reviewedBy: 'user-1' }),
    });
  });

  it('rejects with 409 when the real finding sits at a stale id while an unrelated row already occupies the current id', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-stale', jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: false,
      issueFingerprint: 'SOME-OTHER-CODE:9:0:0',
    } as any);
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue({
      id: 'row-real', jobId: 'job-1', issueId: 'issue-99', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('rejects with 409 when the row at this id belongs to a different finding and no row for the real finding exists anywhere', async () => {
    // Code outside AI coverage, so canReviewIssue(null, code) -- the null
    // being "no row found for this finding by fingerprint" -- is still
    // eligible, reaching the create-vs-conflict branch below.
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-stale', jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: false,
      issueFingerprint: 'SOME-OTHER-CODE:9:0:0',
    } as any);
    const res = makeRes();
    const req = makeReq({ issues: [{ id: 'issue-1', code: 'HEADING-IN-PARAGRAPH-MANUAL', pageNumber: 5 }] });

    await pdfAiAnalysisController.markReviewed(req, res, next);

    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('creates a new row when none exists and the issue code is outside AI dispatch coverage', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.create).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
    } as any);
    const res = makeRes();
    const req = makeReq({ issues: [{ id: 'issue-1', code: 'HEADING-IN-PARAGRAPH-MANUAL', pageNumber: 5 }] });

    await pdfAiAnalysisController.markReviewed(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
        reviewedBy: 'user-1', reviewDecision: 'acknowledged',
      }),
    });
  });

  it('rejects with 400 when no row exists and the issue code is still within AI dispatch coverage', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('declines with 404 when the issue is not in the current audit report at all', async () => {
    const res = makeRes();
    const req = makeReq({ issues: [] });

    await pdfAiAnalysisController.markReviewed(req, res, next);

    expect(prisma.aiAnalysis.findUnique).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('declines with 400 on an invalid body (missing reason)', async () => {
    const res = makeRes();
    const req = makeReq({ body: { decision: 'acknowledged' } });

    await pdfAiAnalysisController.markReviewed(req, res, next);

    expect(prisma.aiAnalysis.findUnique).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('refuses (409) a review write while Auto Mode holds the job lock', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
      issueFingerprint: defaultIssueFingerprint, reviewedAt: null, reviewedBy: null,
    } as any);
    vi.mocked(assertNotLocked).mockRejectedValueOnce(
      AppError.conflict("Another remediation cycle (source: auto_loop) currently holds this job's lock.", 'REMEDIATION_CYCLE_LOCK_HELD'),
    );
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.create).not.toHaveBeenCalled();
  });
});

describe('PdfAiAnalysisController.unmarkReviewed', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue(null);
  });

  it('clears all four review fields for a reviewed row', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.findFirst).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', issueFingerprint: defaultIssueFingerprint },
      data: { reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null, updatedAt: expect.any(Date) },
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ reviewedByName: null }) });
  });

  it('falls back to a job-wide fingerprint lookup when the row at this id belongs to a different, reassigned finding', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-stale', jobId: 'job-1', issueId: 'issue-1', reviewedAt: null, reviewedBy: null,
      issueFingerprint: 'SOME-OTHER-CODE:9:0:0',
    } as any);
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue({
      id: 'row-real', jobId: 'job-1', issueId: 'issue-99', reviewedAt: new Date(), reviewedBy: 'user-1',
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-real', issueFingerprint: defaultIssueFingerprint },
      data: expect.objectContaining({ reviewedAt: null }),
    });
  });

  // CodeRabbit/claude-review finding on PR #1109: a plain update-by-id here
  // had the same unguarded gap markReviewed's own write already closed --
  // a concurrent analyzeJob pass re-keying or deleting this exact row
  // between the read above and this write must read as a 409, not a raw
  // Prisma "record not found" 500.
  it('rejects with 409 when updateMany matches no row -- the row changed between the read and the write', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 0 } as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('declines with 404 when the row does not exist', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('declines with 400 when the row was never marked reviewed', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', reviewedAt: null,
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('refuses (409) a review write while Auto Mode holds the job lock', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      id: 'row-1', jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
      issueFingerprint: defaultIssueFingerprint,
    } as any);
    vi.mocked(assertNotLocked).mockRejectedValueOnce(
      AppError.conflict("Another remediation cycle (source: auto_loop) currently holds this job's lock.", 'REMEDIATION_CYCLE_LOCK_HELD'),
    );
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
  });
});
