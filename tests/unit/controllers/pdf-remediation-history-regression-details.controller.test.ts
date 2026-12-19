/**
 * R02-F01: a re-audit cycle event's regressionDetailsJson reaches the
 * client through GET /remediation/history, and the last manual re-audit's
 * comparison through GET /auto-tag/status. Synthetic data only.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';
import { pdfRemediationController } from '../../../src/controllers/pdf-remediation.controller';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { AuthenticatedRequest } from '../../../src/types/authenticated-request';
import prisma from '../../../src/lib/prisma';
import { remediationCycleHistoryService } from '../../../src/services/pdf/remediation-cycle-history.service';
import { remediationCycleLockService } from '../../../src/services/pdf/remediation-cycle-lock.service';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { findFirst: vi.fn() },
    comparisonTrial: { findFirst: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-history.service', () => ({
  remediationCycleHistoryService: { listForJob: vi.fn(), logEvent: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  remediationCycleLockService: { getLockStatus: vi.fn() },
}));

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

const details = {
  items: [{ code: 'SYNTH-CODE', matterhornCheckpoint: null, page: 3, message: 'Synthetic regression', kind: 'true_regression', before: { message: 'Earlier', page: 3 } }],
  totalCount: 1,
  truncated: false,
};

describe('regression detail on the read endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(remediationCycleLockService.getLockStatus).mockResolvedValue({ inProgress: false } as any);
    vi.mocked(prisma.comparisonTrial.findFirst).mockResolvedValue(null);
  });

  it('GET /remediation/history returns each re-audit event with its regressionDetailsJson', async () => {
    vi.mocked(prisma.job.findFirst).mockResolvedValue({ id: 'job-1' } as any);
    vi.mocked(remediationCycleHistoryService.listForJob).mockResolvedValue([
      { id: 'e1', cycleNumber: 1, action: 'reaudit', status: 'completed', regressionDetailsJson: details } as any,
    ]);
    const res = makeRes();
    await pdfRemediationController.getRemediationHistory(
      { params: { jobId: 'job-1' }, user: { id: 'user-1', tenantId: 'tenant-1' } } as unknown as AuthenticatedRequest, res,
    );
    const body = vi.mocked(res.json).mock.calls[0][0] as any;
    expect(body.data.runs[0].events[0].regressionDetailsJson).toEqual(details);
  });

  it('GET /auto-tag/status forwards the stored manual re-audit comparison, or null', async () => {
    const reauditComparison = { success: true, comparison: { regressions: [{ id: 'r1', code: 'SYNTH-CODE' }] }, metrics: { regressionCount: 1 } };
    for (const [output, expected] of [[{ reauditComparison }, reauditComparison], [{}, null]] as const) {
      const res = makeRes();
      const next = vi.fn() as unknown as NextFunction;
      await pdfAiAnalysisController.getAutoTagStatus(
        { user: { id: 'user-1' }, job: { id: 'job-1', input: {}, output } } as unknown as Request, res, next,
      );
      expect(next).not.toHaveBeenCalled();
      expect((vi.mocked(res.json).mock.calls[0][0] as any).data.reauditComparison).toEqual(expected);
    }
  });
});
