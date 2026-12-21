/**
 * PdfAiAnalysisController.markReviewed / unmarkReviewed ("Mark reviewed",
 * design approved 2026-12-22): records a human review decision for a
 * guidance-only or requiresManualReview issue, independent of whether it
 * has an AI-generated suggestion -- including issues with no AiAnalysis
 * row at all (outside AI dispatch coverage), which get one created purely
 * to carry the decision.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    user: { findMany: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import prisma from '../../../src/lib/prisma';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';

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

describe('PdfAiAnalysisController.markReviewed', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'user-1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
    ] as any);
  });

  it('marks an existing guidance-only row reviewed and resolves reviewedByName', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', applyMode: 'guidance-only', requiresManualReview: false,
    } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
      reviewReason: 'Reviewed, no further action needed', reviewDecision: 'acknowledged',
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: {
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

  it('marks an existing requiresManualReview row reviewed even if apply-to-pdf', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: true,
    } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({} as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalled();
  });

  it('rejects with 400 when the existing row is neither guidance-only nor requiresManualReview', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', applyMode: 'apply-to-pdf', requiresManualReview: false,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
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
});

describe('PdfAiAnalysisController.unmarkReviewed', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
  });

  it('clears all four review fields for a reviewed row', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', reviewedAt: new Date(), reviewedBy: 'user-1',
    } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({} as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: { reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null, updatedAt: expect.any(Date) },
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ reviewedByName: null }) });
  });

  it('declines with 404 when the row does not exist', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('declines with 400 when the row was never marked reviewed', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', reviewedAt: null,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), res, next);

    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });
});
