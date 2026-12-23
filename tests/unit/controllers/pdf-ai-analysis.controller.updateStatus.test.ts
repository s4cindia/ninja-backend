/**
 * PdfAiAnalysisController.updateStatus -- covers the value-editing addition
 * only (letting an operator override an AI-drafted suggestion's value
 * before approving it, e.g. for the Tier 1 link-text/form-field-label/
 * bookmark-title manual-fix writers). This controller otherwise has no
 * existing unit test coverage; not attempting to backfill the rest here.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));

import prisma from '../../../src/lib/prisma';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { assertNotLocked } from '../../../src/services/pdf/remediation-cycle-lock.service';
import { AppError } from '../../../src/utils/app-error';

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(body: Record<string, unknown>): Request {
  return {
    params: { issueId: 'issue-1' },
    body,
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1' },
  } as unknown as Request;
}

describe('PdfAiAnalysisController.updateStatus', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1',
      issueId: 'issue-1',
      status: 'pending',
      value: 'AI-drafted text',
      approvedBy: null,
    } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({} as any);
  });

  it('persists an operator-edited value alongside approval', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(
      makeReq({ status: 'approved', value: 'Operator-edited text' }),
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: {
        status: 'approved',
        approvedBy: 'operator',
        value: 'Operator-edited text',
        updatedAt: expect.any(Date),
      },
    });
  });

  it('leaves value untouched when not provided', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'approved' }), res, next);

    expect(next).not.toHaveBeenCalled();
    const call = vi.mocked(prisma.aiAnalysis.update).mock.calls[0][0];
    expect(call.data).not.toHaveProperty('value');
  });

  it('rejects an empty-string value', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'approved', value: '' }), res, next);

    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  // QC brief Theme B (internal 2026-11-23 QC brief): an
  // explicit human dismiss/reject ("Dismiss" in the UI maps to this same
  // 'rejected' status -- there's no separate action) is one of only two
  // things that clear appliedButUnresolved, the other being a later audit
  // no longer detecting the finding.
  it('clears appliedButUnresolved when a human dismisses/rejects the suggestion', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), res, next);

    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: {
        status: 'rejected',
        approvedBy: null,
        appliedButUnresolved: false,
        updatedAt: expect.any(Date),
      },
    });
  });

  it('does not touch appliedButUnresolved on a plain approve (only reject/dismiss clears it, not re-apply or re-approve)', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'approved' }), res, next);

    const call = vi.mocked(prisma.aiAnalysis.update).mock.calls[0][0];
    expect(call.data).not.toHaveProperty('appliedButUnresolved');
  });

  // QC brief Theme B3 (internal 2026-11-23 QC brief):
  // rejecting a requiresManualReview row is one of the three ways a human
  // completes that review (accepts the gap) -- the other two are their own
  // dedicated actions ("Approve & apply long description",
  // "Keep short alt").
  it('sets manualReviewCompletedAt when a human rejects a row that requires manual review', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1',
      issueId: 'issue-1',
      status: 'applied',
      value: 'Quadrant diagram comparing cost and value',
      approvedBy: null,
      requiresManualReview: true,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), res, next);

    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: {
        status: 'rejected',
        approvedBy: null,
        appliedButUnresolved: false,
        manualReviewCompletedAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    });
  });

  it('does not set manualReviewCompletedAt when rejecting a row that does NOT require manual review', async () => {
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), res, next);

    const call = vi.mocked(prisma.aiAnalysis.update).mock.calls[0][0];
    expect(call.data).not.toHaveProperty('manualReviewCompletedAt');
  });

  it('refuses (409) a review write while Auto Mode holds the job lock', async () => {
    vi.mocked(assertNotLocked).mockRejectedValueOnce(
      AppError.conflict("Another remediation cycle (source: auto_loop) currently holds this job's lock.", 'REMEDIATION_CYCLE_LOCK_HELD'),
    );
    const res = makeRes();

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'approved' }), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
    expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
  });
});
