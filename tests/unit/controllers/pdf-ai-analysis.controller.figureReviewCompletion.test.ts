/**
 * PdfAiAnalysisController: the existing review-completion paths on a held
 * alt-text row (keep short alt, reject) also decide the figure's persistent
 * review (D7), so both audits stop raising ALT-TEXT-REVIEW-PENDING. The
 * figure is the row's audit finding's element, found by issue id and
 * fingerprint. Recording it is best effort: a failure leaves the review open
 * and the request still succeeds.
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
  remediationCycleLockService: { acquireLock: vi.fn(), releaseLock: vi.fn() },
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/pdf/figure-image-classification-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/pdf/figure-image-classification-store')>()),
  recordFigureReviewDecision: vi.fn().mockResolvedValue(true),
}));

import prisma from '../../../src/lib/prisma';
import { logger } from '../../../src/lib/logger';
import { recordFigureReviewDecision } from '../../../src/services/pdf/figure-image-classification-store';
import { buildIssueFingerprint } from '../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../src/services/audit/base-audit.service';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';

const FIGURE_ISSUE = {
  id: 'issue-1', code: 'ALT-TEXT-QUALITY', element: 'img_p3_1', pageNumber: 3,
  message: 'Synthetic finding', severity: 'minor', source: 'pdf-alttext',
} as unknown as AuditIssue;

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(body: Record<string, unknown> = {}, issues: AuditIssue[] = [FIGURE_ISSUE]): Request {
  return {
    params: { issueId: 'issue-1' },
    body,
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1', output: { auditReport: { issues } } },
  } as unknown as Request;
}

const heldRow = (overrides: Record<string, unknown> = {}) => ({
  jobId: 'job-1',
  issueId: 'issue-1',
  suggestionType: 'alt-text',
  status: 'applied',
  requiresManualReview: true,
  manualReviewCompletedAt: null,
  altReviewCause: 'PARTIAL_REGION',
  issueFingerprint: null,
  approvedBy: null,
  ...overrides,
});

describe('review-completion paths decide the figure review (D7)', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({} as any);
    vi.mocked(recordFigureReviewDecision).mockResolvedValue(true);
  });

  describe('keepShortAlt', () => {
    it("decides the figure's review 'kept'", async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow() as any);
      const res = makeRes();

      await pdfAiAnalysisController.keepShortAlt(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
      expect(res.json).toHaveBeenCalledWith({ success: true, data: {} });
    });

    it('finds the figure by fingerprint when the issue id now names another finding', async () => {
      const other = { ...FIGURE_ISSUE, element: 'img_p8_2', code: 'OTHER-CODE' } as AuditIssue;
      const moved = { ...FIGURE_ISSUE, id: 'issue-7' } as AuditIssue;
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(
        heldRow({ issueFingerprint: buildIssueFingerprint(FIGURE_ISSUE) }) as any,
      );

      await pdfAiAnalysisController.keepShortAlt(makeReq({}, [other, moved]), makeRes(), next);

      expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
    });

    it('records nothing for a row held without a review cause', async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ altReviewCause: null }) as any);

      await pdfAiAnalysisController.keepShortAlt(makeReq(), makeRes(), next);

      expect(recordFigureReviewDecision).not.toHaveBeenCalled();
    });

    it('still succeeds, leaving the review open, when the decision cannot be recorded', async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow() as any);
      vi.mocked(recordFigureReviewDecision).mockRejectedValue(new Error('DB hiccup'));
      const res = makeRes();

      await pdfAiAnalysisController.keepShortAlt(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ success: true, data: {} });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not record'));
    });
  });

  describe('updateStatus', () => {
    it("decides the figure's review 'kept' when a held draft is rejected", async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ status: 'pending' }) as any);
      const res = makeRes();

      await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
    });

    it('records nothing on approve: that is not a completed review', async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ status: 'pending' }) as any);

      await pdfAiAnalysisController.updateStatus(makeReq({ status: 'approved' }), makeRes(), next);

      expect(recordFigureReviewDecision).not.toHaveBeenCalled();
    });

    it('records nothing when a row that needs no manual review is rejected', async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(
        heldRow({ status: 'pending', requiresManualReview: false }) as any,
      );

      await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), makeRes(), next);

      expect(recordFigureReviewDecision).not.toHaveBeenCalled();
    });
  });
});
