/**
 * PdfRemediationController.executeAutoRemediation / applyQuickFix -- lock guard
 *
 * These two legacy (pre-AI-analysis) remediation endpoints each do their own
 * job.output read-modify-write (and, for applyQuickFix, a storage write plus
 * a RemediationChange log entry) on the same job row Auto Mode's own cycle
 * writes to repeatedly while running. An earlier version of this guard only
 * checked the lock (assertNotLocked) rather than holding it; both Codex and
 * claude-review's automated PR review found that left two real gaps: (1) a
 * point-in-time check can't see a full acquire-write-release cycle that
 * completes entirely inside this handler's own runtime, so a stale
 * job.output snapshot could still clobber Auto Mode's progress, and (2) in
 * applyQuickFix specifically, the file write and change-log entry happened
 * before the check, so a 409 could still leave a fix persisted and logged as
 * applied even though the task stayed PENDING. Both handlers now acquire and
 * hold the remediation-cycle lock (remediationCycleLockService.acquireLock /
 * startHeartbeat / releaseLock, same pattern as runReauditCycle below in
 * this file) for their entire duration, released in a finally block.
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
import { fileStorageService } from '../../../src/services/storage/file-storage.service';
import { pdfAutoRemediationService } from '../../../src/services/pdf/pdf-auto-remediation.service';
import { pdfModifierService } from '../../../src/services/pdf/pdf-modifier.service';

const { logChangeMock } = vi.hoisted(() => ({ logChangeMock: vi.fn() }));

vi.mock('../../../src/lib/prisma', () => {
  const prismaMock: any = {
    job: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  prismaMock.$transaction = vi.fn((cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock));
  return { default: prismaMock };
});
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getFile: vi.fn(),
    getRemediatedFile: vi.fn(),
    downloadFile: vi.fn(),
    saveRemediatedFile: vi.fn(),
  },
}));
vi.mock('../../../src/services/pdf/pdf-auto-remediation.service', () => ({
  pdfAutoRemediationService: { runAutoRemediation: vi.fn() },
}));
vi.mock('../../../src/services/pdf/pdf-modifier.service', () => ({
  pdfModifierService: {
    loadPDF: vi.fn(),
    savePDF: vi.fn(),
    addLanguage: vi.fn(),
    addTitle: vi.fn(),
    addMetadata: vi.fn(),
    addCreator: vi.fn(),
  },
}));
vi.mock('../../../src/services/comparison', () => ({
  // A regular function, not an arrow, because the real call site does
  // `new ComparisonService(prisma)` -- arrow functions can't be used as
  // constructors at all, regardless of what they return.
  ComparisonService: vi.fn().mockImplementation(function ComparisonServiceMock() {
    return { logChange: logChangeMock };
  }),
  mapFixTypeToChangeType: vi.fn().mockReturnValue('METADATA'),
  extractWcagCriteria: vi.fn().mockReturnValue('1.1.1'),
  extractWcagLevel: vi.fn().mockReturnValue('A'),
  extractSeverity: vi.fn().mockReturnValue('moderate'),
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
    body: { field: 'language', value: 'en-US' },
    user: { id: 'user-1', tenantId: 'tenant-1', email: 'u@example.com' },
    ...overrides,
  } as unknown as AuthenticatedRequest;
}

/** Lock row shape returned by acquireLock's own readback after a successful
 * compare-and-swap, and by this handler's own fresh job.output re-read right
 * before its final write -- same row, read twice for different reasons. */
function lockRow(source: string, output: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    output,
    remediationCycleCounter: 1,
    remediationCycleLockedAt: new Date(),
    remediationCycleLockedBy: 'user-1',
    remediationCycleSource: source,
  };
}

function mockLockAcquired(source: string, output: Record<string, unknown> = {}) {
  vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 1 } as any);
  vi.mocked(prisma.job.findUnique).mockResolvedValue(lockRow(source, output) as any);
}

/** Simulates the compare-and-swap losing the race -- either Auto Mode's own
 * loop, or a second concurrent call to this same endpoint, already holds it. */
function mockLockHeldBy(lockedBy: string, source: string) {
  vi.mocked(prisma.job.updateMany).mockResolvedValue({ count: 0 } as any);
  vi.mocked(prisma.job.findUnique).mockResolvedValue({
    remediationCycleLockedAt: new Date(),
    remediationCycleLockedBy: lockedBy,
    remediationCycleSource: source,
  } as any);
}

/** Asserts the lock was released exactly once after being acquired --
 * acquireLock's own updateMany (the CAS) is the first call, releaseLock's
 * updateMany (clearing the lock columns) is the second. */
function expectLockReleased() {
  expect(prisma.job.updateMany).toHaveBeenCalledTimes(2);
  expect(prisma.job.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({ remediationCycleLockedAt: null }),
  }));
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

  it('refuses (409) while Auto Mode holds the job lock, before reading storage or writing', async () => {
    mockLockHeldBy('auto-mode', 'auto_loop');

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      data: {},
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_IN_PROGRESS' }),
    }));
    expect(fileStorageService.getFile).not.toHaveBeenCalled();
    expect(pdfAutoRemediationService.runAutoRemediation).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('refuses (409) for a second concurrent auto-fix while the first holds the lock', async () => {
    mockLockHeldBy('user-2', 'execute_auto_remediation');

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_IN_PROGRESS' }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('completes successfully and releases the lock', async () => {
    mockLockAcquired('execute_auto_remediation');
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('original-bytes'));
    vi.mocked(pdfAutoRemediationService.runAutoRemediation).mockResolvedValue({
      success: true,
      jobId: 'job-1',
      fileName: 'doc.pdf',
      totalTasks: 1,
      completedTasks: 1,
      failedTasks: 0,
      skippedTasks: 0,
      modifications: [],
      remediatedPdfBuffer: Buffer.from('remediated-bytes'),
    } as any);
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://fake/doc_remediated.pdf');

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        output: expect.objectContaining({ remediatedFileUrl: 's3://fake/doc_remediated.pdf' }),
      }),
    }));
    expectLockReleased();
  });

  it('releases the lock even when the auto-remediation step throws', async () => {
    mockLockAcquired('execute_auto_remediation');
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('original-bytes'));
    vi.mocked(pdfAutoRemediationService.runAutoRemediation).mockRejectedValue(new Error('boom'));

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(prisma.job.update).not.toHaveBeenCalled();
    expectLockReleased();
  });

  it('releases the lock on an early 400 return (no PDF file found), not just on throw', async () => {
    mockLockAcquired('execute_auto_remediation');
    vi.mocked(fileStorageService.getFile).mockResolvedValue(null as any);
    vi.mocked(fileStorageService.downloadFile).mockResolvedValue(null as any);

    const res = makeRes();
    await pdfRemediationController.executeAutoRemediation(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'MISSING_FILE' }),
    }));
    expect(pdfAutoRemediationService.runAutoRemediation).not.toHaveBeenCalled();
    expectLockReleased();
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
    logChangeMock.mockResolvedValue({});
  });

  /** Routes tx.job.findUnique/$queryRaw calls by id: 'job-1' for the lock
   * readback and the fresh pre-write re-read, 'plan-job-1' for the
   * BATCH_VALIDATION plan job the transaction looks up by raw SQL. */
  function mockPlanJobWithTask() {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: 'plan-job-1' }] as any);
    vi.mocked(prisma.job.findUnique).mockImplementation(async ({ where }: any) => {
      if (where.id === 'plan-job-1') {
        return {
          id: 'plan-job-1',
          output: { tasks: [{ id: 'task-1', issueId: 'issue-1', status: 'PENDING', type: 'QUICK_FIX' }] },
        } as any;
      }
      if (where.id === 'job-1') {
        return lockRow('apply_quick_fix') as any;
      }
      return null;
    });
  }

  it('refuses (409) while Auto Mode holds the job lock, before any storage write, log entry, or DB write', async () => {
    mockLockHeldBy('auto-mode', 'auto_loop');

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_IN_PROGRESS' }),
    }));
    expect(fileStorageService.getRemediatedFile).not.toHaveBeenCalled();
    expect(fileStorageService.saveRemediatedFile).not.toHaveBeenCalled();
    expect(logChangeMock).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('refuses (409) for a second concurrent quick-fix while the first holds the lock', async () => {
    mockLockHeldBy('user-2', 'apply_quick_fix');

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'REMEDIATION_CYCLE_IN_PROGRESS' }),
    }));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('completes successfully and releases the lock', async () => {
    mockLockAcquired('apply_quick_fix');
    mockPlanJobWithTask();
    vi.mocked(fileStorageService.getRemediatedFile).mockRejectedValue(new Error('no remediated file'));
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('original-bytes'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({ fake: 'doc' } as any);
    vi.mocked(pdfModifierService.addLanguage).mockResolvedValue({
      success: true, description: 'Added language', before: 'Not set', after: 'en-US',
    } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-bytes'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://fake/doc_remediated.pdf');

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(makeReq(), res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ remediatedFileUrl: 's3://fake/doc_remediated.pdf' }),
    }));
    expect(logChangeMock).toHaveBeenCalledTimes(1);
    expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        output: expect.objectContaining({ remediatedFileUrl: 's3://fake/doc_remediated.pdf' }),
      }),
    }));
    expectLockReleased();
  });

  it('releases the lock even when applying the fix throws', async () => {
    mockLockAcquired('apply_quick_fix');
    vi.mocked(fileStorageService.getRemediatedFile).mockRejectedValue(new Error('no remediated file'));
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('original-bytes'));
    vi.mocked(pdfModifierService.loadPDF).mockRejectedValue(new Error('corrupt pdf'));

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(logChangeMock).not.toHaveBeenCalled();
    expectLockReleased();
  });

  it('releases the lock on an early 400 return (empty title value), not just on throw', async () => {
    mockLockAcquired('apply_quick_fix');
    vi.mocked(fileStorageService.getRemediatedFile).mockRejectedValue(new Error('no remediated file'));
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('original-bytes'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({ fake: 'doc' } as any);

    const res = makeRes();
    await pdfRemediationController.applyQuickFix(
      makeReq({ body: { field: 'title', value: '  ' } } as any),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(pdfModifierService.addTitle).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expectLockReleased();
  });
});
