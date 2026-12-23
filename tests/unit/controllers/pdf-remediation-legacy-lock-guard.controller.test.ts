/**
 * PdfRemediationController.executeAutoRemediation / applyQuickFix -- lock guard
 *
 * These two legacy (pre-AI-analysis) remediation endpoints each do their own
 * read-modify-write of job.output on the same job row Auto Mode's own cycle
 * writes to repeatedly while running (progress stats, AI analysis stats,
 * remediated-file save status). Without a guard, a human triggering either
 * endpoint while Auto Mode holds the remediation-cycle lock on the same job
 * can race Auto Mode's own concurrent job.output writes -- whichever
 * read-modify-write commits last silently wins, discarding the other's
 * progress. Both now call assertNotLocked(jobId) before doing any work.
 *
 * (The third legacy endpoint, updateTaskStatus, is deliberately not covered
 * here -- its only write targets a separate BATCH_VALIDATION "plan job" row,
 * never the job row Auto Mode's lock guards, so it has no such race to close.)
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Response } from 'express';
import { pdfRemediationController } from '../../../src/controllers/pdf-remediation.controller';
import { AuthenticatedRequest } from '../../../src/types/authenticated-request';
import prisma from '../../../src/lib/prisma';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(overrides: Partial<AuthenticatedRequest> = {}): AuthenticatedRequest {
  return {
    params: { jobId: 'job-1', issueId: 'issue-1' },
    body: {},
    user: { id: 'user-1', tenantId: 'tenant-1' },
    ...overrides,
  } as unknown as AuthenticatedRequest;
}

/** Simulates Auto Mode's own loop holding the lock on job-1 right now. */
function mockLockHeldByAutoLoop() {
  vi.mocked(prisma.job.findUnique).mockResolvedValue({
    remediationCycleLockedAt: new Date(),
    remediationCycleLockedBy: 'auto-mode',
    remediationCycleSource: 'auto_loop',
  } as any);
}

describe('PdfRemediationController.executeAutoRemediation lock guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.job.findFirst).mockResolvedValue({
      id: 'job-1',
      type: 'PDF_ACCESSIBILITY',
      input: { fileName: 'doc.pdf' },
      output: {},
    } as any);
  });

  it('refuses (409) while Auto Mode holds the job lock, before any write', async () => {
    mockLockHeldByAutoLoop();

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      data: {},
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_LOCK_HELD', details: null }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('still falls through to the pre-existing generic 500 for a non-lock error', async () => {
    // Not an AppError -- confirms the new `instanceof AppError` branch added
    // for the lock guard doesn't swallow or misroute an unrelated failure.
    vi.mocked(prisma.job.findUnique).mockRejectedValue(new Error('db unavailable'));

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });
});

describe('PdfRemediationController.applyQuickFix lock guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.job.findFirst).mockResolvedValue({
      id: 'job-1',
      type: 'PDF_ACCESSIBILITY',
      input: { fileName: 'doc.pdf' },
      output: {},
    } as any);
  });

  it('refuses (409) while Auto Mode holds the job lock, before any write', async () => {
    mockLockHeldByAutoLoop();

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(
      makeReq({ body: { field: 'language', value: 'en-US' } } as any),
      res
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_LOCK_HELD', details: null }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('still falls through to the pre-existing generic 500 for a non-lock error', async () => {
    vi.mocked(prisma.job.findUnique).mockRejectedValue(new Error('db unavailable'));

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(
      makeReq({ body: { field: 'language', value: 'en-US' } } as any),
      res
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ message: 'Failed to apply fix' }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });
});
