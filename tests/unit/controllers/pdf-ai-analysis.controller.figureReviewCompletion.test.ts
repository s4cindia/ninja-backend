/**
 * PdfAiAnalysisController: the existing review-completion paths on a held
 * alt-text row (keep short alt, reject) also decide the figure's persistent
 * review (D7), so both audits stop raising ALT-TEXT-REVIEW-PENDING. The
 * figure is the row's audit finding's element, found by issue id and
 * fingerprint. Recording it is best effort: a failure leaves the review open
 * and the request still succeeds. For a multi-panel group every panel's
 * review is decided, and undoing Mark reviewed reopens them.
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
  remediationCycleLockService: { acquireLock: vi.fn(), releaseLock: vi.fn() },
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/pdf/figure-image-classification-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/pdf/figure-image-classification-store')>()),
  recordFigureReviewDecision: vi.fn().mockResolvedValue(true),
  reopenFigureReview: vi.fn().mockResolvedValue(true),
  loadFigureReviewStates: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../src/services/pdf/ai-analysis.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/pdf/ai-analysis.service')>()),
  otherGroupPanelIds: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn().mockResolvedValue(Buffer.from('synthetic-pdf-bytes')),
    getFile: vi.fn().mockResolvedValue(null),
  },
}));

import prisma from '../../../src/lib/prisma';
import { logger } from '../../../src/lib/logger';
import {
  loadFigureReviewStates,
  recordFigureReviewDecision,
  reopenFigureReview,
  type FigureReviewState,
} from '../../../src/services/pdf/figure-image-classification-store';
import { buildIssueFingerprint, otherGroupPanelIds } from '../../../src/services/pdf/ai-analysis.service';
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
    vi.mocked(loadFigureReviewStates).mockResolvedValue([]);
    vi.mocked(otherGroupPanelIds).mockResolvedValue([]);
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

// A synthetic 2-panel group on page 3: img_p3_1 is the held item's own
// figure, img_p3_2 the other panel; both had a review opened for the item.
const reviewState = (imageId: string, overrides: Partial<FigureReviewState> = {}): FigureReviewState => ({
  imageId,
  reviewCause: 'PARTIAL_REGION' as FigureReviewState['reviewCause'],
  reviewOpenedAt: new Date('2026-01-01T00:00:00Z'),
  reviewDecision: null,
  reviewDecidedAt: null,
  reviewDecidedBy: null,
  ...overrides,
});

const PENDING_ISSUE = {
  id: 'issue-1', code: 'ALT-TEXT-REVIEW-PENDING', element: 'img_p3_1', pageNumber: 3,
  message: 'Synthetic finding', severity: 'minor', source: 'pdf-alttext',
} as unknown as AuditIssue;

const reviewBody = { decision: 'acknowledged', reason: 'Synthetic review note' };

describe('a 2-panel group: every completion path decides both panels', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({} as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
    vi.mocked(recordFigureReviewDecision).mockResolvedValue(true);
    vi.mocked(loadFigureReviewStates).mockResolvedValue([reviewState('img_p3_1'), reviewState('img_p3_2')]);
    vi.mocked(otherGroupPanelIds).mockResolvedValue(['img_p3_2']);
  });

  it("keep short alt decides both panels 'kept'", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ suggestionType: 'alt-text-group' }) as any);

    await pdfAiAnalysisController.keepShortAlt(makeReq(), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(2);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_2', 'kept', 'user-1');
  });

  it("rejecting the held draft decides both panels 'kept'", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(
      heldRow({ suggestionType: 'alt-text-group', status: 'pending' }) as any,
    );

    await pdfAiAnalysisController.updateStatus(makeReq({ status: 'rejected' }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_2', 'kept', 'user-1');
  });

  it("Mark reviewed on the pending issue decides both panels 'kept'", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.create).mockResolvedValue({ id: 'row-1' } as any);
    const res = makeRes();

    await pdfAiAnalysisController.markReviewed(makeReq(reviewBody, [PENDING_ISSUE]), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1', { onlyIfOpen: true });
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_2', 'kept', 'user-1', { onlyIfOpen: true });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('leaves a same-page figure outside the group open', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([
      reviewState('img_p3_1'), reviewState('img_p3_2'), reviewState('img_p3_3'),
    ]);
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ suggestionType: 'alt-text-group' }) as any);

    await pdfAiAnalysisController.keepShortAlt(makeReq(), makeRes(), next);

    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(2);
    expect(recordFigureReviewDecision).not.toHaveBeenCalledWith('job-1', 'img_p3_3', 'kept', 'user-1');
  });

  it('reads no PDF when no other figure on the page has a review open', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([
      reviewState('img_p3_1'), reviewState('img_p3_2', { reviewDecision: 'edited' }), reviewState('img_p8_2'),
    ]);
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow() as any);

    await pdfAiAnalysisController.keepShortAlt(makeReq(), makeRes(), next);

    expect(otherGroupPanelIds).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(1);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
  });

  it('still decides the held figure when the group cannot be re-derived', async () => {
    vi.mocked(otherGroupPanelIds).mockRejectedValue(new Error('synthetic parse failure'));
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow({ suggestionType: 'alt-text-group' }) as any);
    const res = makeRes();

    await pdfAiAnalysisController.keepShortAlt(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(1);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'kept', 'user-1');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not find the group panels'));
    expect(res.json).toHaveBeenCalledWith({ success: true, data: {} });
  });
});

describe('undoing Mark reviewed reopens the figure review', () => {
  let next: NextFunction;
  const reviewedRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'row-1',
    jobId: 'job-1',
    issueId: 'issue-1',
    suggestionType: 'manual-review-only',
    issueFingerprint: buildIssueFingerprint(PENDING_ISSUE),
    reviewedAt: new Date('2026-01-02T00:00:00Z'),
    reviewedBy: 'user-1',
    reviewReason: 'Synthetic review note',
    reviewDecision: 'acknowledged',
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(reopenFigureReview).mockResolvedValue(true);
    vi.mocked(loadFigureReviewStates).mockResolvedValue([]);
    vi.mocked(otherGroupPanelIds).mockResolvedValue([]);
  });

  it("reopens the pending issue's figure, so ALT-TEXT-REVIEW-PENDING comes back", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(reviewedRow() as any);
    const res = makeRes();

    await pdfAiAnalysisController.unmarkReviewed(makeReq({}, [PENDING_ISSUE]), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(reopenFigureReview).toHaveBeenCalledWith('job-1', 'img_p3_1');
    expect(prisma.aiAnalysis.updateMany).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it("reopens it from the row's fingerprint once a re-audit has dropped the issue", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(reviewedRow() as any);

    await pdfAiAnalysisController.unmarkReviewed(makeReq({}, []), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(reopenFigureReview).toHaveBeenCalledWith('job-1', 'img_p3_1');
  });

  it("reopens the group's other panel that Mark reviewed decided 'kept'", async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([
      reviewState('img_p3_1', { reviewDecision: 'kept' }), reviewState('img_p3_2', { reviewDecision: 'kept' }),
    ]);
    vi.mocked(otherGroupPanelIds).mockResolvedValue(['img_p3_2']);
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(reviewedRow() as any);

    await pdfAiAnalysisController.unmarkReviewed(makeReq({}, [PENDING_ISSUE]), makeRes(), next);

    expect(reopenFigureReview).toHaveBeenCalledTimes(2);
    expect(reopenFigureReview).toHaveBeenCalledWith('job-1', 'img_p3_1');
    expect(reopenFigureReview).toHaveBeenCalledWith('job-1', 'img_p3_2');
  });

  it('reopens nothing when the reviewed issue is not a pending figure review', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(
      reviewedRow({ issueFingerprint: buildIssueFingerprint(FIGURE_ISSUE) }) as any,
    );

    await pdfAiAnalysisController.unmarkReviewed(makeReq({}, [FIGURE_ISSUE]), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(reopenFigureReview).not.toHaveBeenCalled();
  });

  it('leaves the row reviewed when the review cannot be reopened', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(reviewedRow() as any);
    vi.mocked(reopenFigureReview).mockRejectedValue(new Error('DB hiccup'));

    await pdfAiAnalysisController.unmarkReviewed(makeReq({}, [PENDING_ISSUE]), makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(prisma.aiAnalysis.updateMany).not.toHaveBeenCalled();
  });
});
