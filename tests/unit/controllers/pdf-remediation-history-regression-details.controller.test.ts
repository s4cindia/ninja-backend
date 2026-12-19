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
import { REGRESSION_DETAILS_CAP } from '../../../src/services/pdf/regression-details';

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
  regressions: [{ code: 'SYNTH-CODE', matterhornCheckpoint: null, page: 3, message: 'Synthetic regression', kind: 'true_regression', before: { message: 'Earlier', page: 3 } }],
  totalRegressions: 1,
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
    const forwarded = { ...reauditComparison, truncated: false };
    for (const [output, expected] of [[{ reauditComparison }, forwarded], [{}, null]] as const) {
      const res = makeRes();
      const next = vi.fn() as unknown as NextFunction;
      await pdfAiAnalysisController.getAutoTagStatus(
        { user: { id: 'user-1' }, job: { id: 'job-1', input: {}, output } } as unknown as Request, res, next,
      );
      expect(next).not.toHaveBeenCalled();
      expect((vi.mocked(res.json).mock.calls[0][0] as any).data.reauditComparison).toEqual(expected);
    }
  });

  it('GET /auto-tag/status caps each comparison list, flags the cut, and drops the full re-audit report', async () => {
    const issues = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ id: `${tag}${i}`, code: 'SYNTH-CODE' }));
    const priors = Array.from({ length: REGRESSION_DETAILS_CAP + 5 }, (_, i) => ({ message: `prior ${i}`, pageNumber: i }));
    const reauditComparison = {
      success: true,
      comparison: {
        resolved: issues(REGRESSION_DETAILS_CAP + 30, 'f'),
        remaining: issues(3, 'm'),
        regressions: issues(REGRESSION_DETAILS_CAP + 5, 'r'),
        trueRegressions: issues(REGRESSION_DETAILS_CAP + 5, 'r'),
        trueRegressionPriors: priors,
      },
      metrics: { resolvedCount: REGRESSION_DETAILS_CAP + 30, regressionCount: REGRESSION_DETAILS_CAP + 5 },
      reauditReport: { issues: issues(500, 'a') },
    };
    const res = makeRes();
    await pdfAiAnalysisController.getAutoTagStatus(
      { user: { id: 'user-1' }, job: { id: 'job-1', input: {}, output: { reauditComparison } } } as unknown as Request, res, vi.fn() as unknown as NextFunction,
    );
    const sent = (vi.mocked(res.json).mock.calls[0][0] as any).data.reauditComparison;
    expect(sent.truncated).toBe(true);
    expect(sent.reauditReport).toBeUndefined();
    expect(sent.comparison.resolved).toHaveLength(REGRESSION_DETAILS_CAP);
    expect(sent.comparison.regressions).toHaveLength(REGRESSION_DETAILS_CAP);
    expect(sent.comparison.remaining).toHaveLength(3);
    expect(sent.comparison.trueRegressionPriors).toEqual(priors.slice(0, REGRESSION_DETAILS_CAP));
    expect(sent.metrics).toEqual(reauditComparison.metrics);
  });
});
