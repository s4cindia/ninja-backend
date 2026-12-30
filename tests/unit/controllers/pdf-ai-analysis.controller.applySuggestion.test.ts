/**
 * PdfAiAnalysisController.applySuggestion -- covers only the new behavior
 * added to support a per-issue Retry on an already-'failed' suggestion: a
 * fresh apply attempt that fails again must call aiAnalysisService's
 * recordApplyFailure (incrementing failedAttempts, refreshing
 * lastErrorReason) instead of leaving the row's failure text stale, the
 * same way applyApprovedSuggestions' own bulk path already does. This
 * controller otherwise has no existing unit test coverage; not attempting
 * to backfill the rest here.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findUnique: vi.fn(), update: vi.fn() },
    job: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  remediationCycleLockService: {
    acquireLock: vi.fn().mockResolvedValue({ acquired: true, cycleNumber: 1 }),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn().mockRejectedValue(new Error('no remediated file')),
    getFile: vi.fn().mockResolvedValue(Buffer.from('fake-pdf-bytes')),
    saveRemediatedFile: vi.fn(),
  },
}));
vi.mock('../../../src/services/pdf/pdf-modifier.service', () => ({
  pdfModifierService: {
    loadPDF: vi.fn().mockResolvedValue({} as any),
    savePDF: vi.fn(),
    setAltText: vi.fn(),
  },
}));
vi.mock('../../../src/services/pdf/pdf-structure-writer.service', () => ({
  pdfStructureWriterService: {
    fixHeadingHierarchy: vi.fn(),
    retagDecorativeFigureAsArtifact: vi.fn(),
  },
  isDecorativeFigureHasText: (e: string | undefined) => e?.startsWith('Figure has text of its own') ?? false,
  isDecorativeFigurePlacedPdfOrigin: (e: string | undefined) => e?.startsWith('Figure came from a /PlacedPDF span') ?? false,
  isLinkFixDeclined: (e: string | undefined) => e?.startsWith('Link fix declined, left as guidance') ?? false,
}));
vi.mock('../../../src/services/pdf/ai-analysis.service', () => ({
  aiAnalysisService: {
    linkAutoSwitchOffReasonNow: vi.fn().mockResolvedValue(null),
    recordApplyFailure: vi.fn().mockResolvedValue(undefined),
    ensureFigureForImages: vi.fn().mockResolvedValue(new Set()),
  },
  CONTRAST_CODES: new Set(),
  // Stand-in: a finding's identity is its code and element.
  buildIssueFingerprint: (i: { code?: string; element?: string }) => `${i.code}|${i.element}`,
  NOT_APPLICABLE_STATUS: 'not-applicable',
  ALREADY_TAGGED_REASON: 'Not applicable: the image is already inside tagged content',
  isDeclinedExistingOverwrite: (reason: string | undefined) => reason?.includes('declining to overwrite automatically') ?? false,
  isFontToUnicodeExtendNoOp: (reason: string | undefined) => reason?.includes('no font had a /ToUnicode CMap needing extension') ?? false,
  FONT_TOUNICODE_EXTEND_NO_OP_MARKER: 'no font had a /ToUnicode CMap needing extension',
  isLinkAutoSwitchOffDecline: () => false,
  otherGroupPanelIds: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../src/services/pdf/figure-image-classification-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/pdf/figure-image-classification-store')>()),
  recordFigureReviewDecision: vi.fn().mockResolvedValue(true),
  loadFigureReviewStates: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../src/services/pdf/table-struct-check', () => ({
  applyTableStructHeaders: vi.fn(),
  applyTableStructSummary: vi.fn().mockReturnValue({ success: true, before: 'None', after: 'reviewed summary' }),
}));

import prisma from '../../../src/lib/prisma';
import { aiAnalysisService, otherGroupPanelIds } from '../../../src/services/pdf/ai-analysis.service';
import { pdfStructureWriterService } from '../../../src/services/pdf/pdf-structure-writer.service';
import { pdfModifierService } from '../../../src/services/pdf/pdf-modifier.service';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { applyTableStructSummary } from '../../../src/services/pdf/table-struct-check';
import { loadFigureReviewStates, recordFigureReviewDecision } from '../../../src/services/pdf/figure-image-classification-store';

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(body: Record<string, unknown> = {}): Request {
  return {
    params: { issueId: 'issue-1' },
    body,
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1', output: {} },
  } as unknown as Request;
}

describe('PdfAiAnalysisController.applySuggestion -- retry-on-failure bookkeeping', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1',
      issueId: 'issue-1',
      suggestionType: 'heading-fix',
      applyMode: 'apply-to-pdf',
      status: 'failed',
      failedAttempts: 3,
      value: null,
    } as any);
  });

  it('records a fresh failure (refreshing failedAttempts/lastErrorReason) when a retry on an already-failed suggestion fails again', async () => {
    vi.mocked(pdfStructureWriterService.fixHeadingHierarchy).mockReturnValue([
      { issueId: 'issue-1', success: false, before: 'unknown', after: 'unknown', error: 'still ambiguous' },
    ]);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

    expect(aiAnalysisService.recordApplyFailure).toHaveBeenCalledWith('job-1', 'issue-1', 3, 'still ambiguous', undefined);
    expect(next).toHaveBeenCalledTimes(1);
    expect((next as any).mock.calls[0][0].message).toContain('still ambiguous');
    expect(res.json).not.toHaveBeenCalled();
  });

  it('does not call recordApplyFailure when the retry succeeds', async () => {
    vi.mocked(pdfStructureWriterService.fixHeadingHierarchy).mockReturnValue([
      { issueId: 'issue-1', success: true, before: 'unknown', after: 'fixed', error: undefined },
    ]);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({ status: 'applied' } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

    expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalled();
  });
});

// QC brief Theme B3 (internal 2026-11-23 QC brief):
// "Approve & apply long description" is this SAME endpoint, called with
// { value: <edited long description>, manualReviewCompleted: true } --
// reuses the whole apply flow rather than a parallel one.
describe('PdfAiAnalysisController.applySuggestion -- manualReviewCompleted (Theme B3)', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'applied' } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({ status: 'applied' } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
  });

  it('sets manualReviewCompletedAt when manualReviewCompleted is true and the row requires manual review', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1',
      issueId: 'issue-1',
      suggestionType: 'alt-text',
      applyMode: 'apply-to-pdf',
      status: 'applied',
      failedAttempts: 0,
      value: 'short baseline',
      requiresManualReview: true,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(
      makeReq({ value: 'A fuller structural description of the diagram', manualReviewCompleted: true }),
      res,
      next
    );

    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: {
        status: 'applied',
        appliedAt: expect.any(Date),
        manualReviewCompletedAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    });
  });

  it('does NOT set manualReviewCompletedAt when the row does not require manual review, even if the caller passes manualReviewCompleted: true', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1',
      issueId: 'issue-1',
      suggestionType: 'alt-text',
      applyMode: 'apply-to-pdf',
      status: 'pending',
      failedAttempts: 0,
      value: 'A red apple',
      requiresManualReview: false,
    } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq({ manualReviewCompleted: true }), res, next);

    const call = vi.mocked(prisma.aiAnalysis.update).mock.calls[0][0];
    expect(call.data).not.toHaveProperty('manualReviewCompletedAt');
  });
});

// D7: "Approve & apply" of a held alt-text draft also decides the figure's
// persistent review, so ALT-TEXT-REVIEW-PENDING clears at the next audit.
describe('PdfAiAnalysisController.applySuggestion -- decides the figure review (D7)', () => {
  let next: NextFunction;
  const heldRow = {
    jobId: 'job-1',
    issueId: 'issue-1',
    suggestionType: 'alt-text',
    applyMode: 'apply-to-pdf',
    status: 'pending',
    failedAttempts: 0,
    value: 'Synthetic held draft of two shapes',
    requiresManualReview: true,
    altReviewCause: 'PARTIAL_REGION',
    issueFingerprint: null,
  };
  const reqWithFigure = (body: Record<string, unknown>) => {
    const req = makeReq(body) as any;
    req.job.output = { auditReport: { issues: [{ id: 'issue-1', code: 'ALT-TEXT-QUALITY', element: 'img_p3_1', pageNumber: 3 }] } };
    return req as Request;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'applied' } as any);
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({ status: 'applied' } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    vi.mocked(recordFigureReviewDecision).mockResolvedValue(true);
    vi.mocked(loadFigureReviewStates).mockResolvedValue([]);
    vi.mocked(otherGroupPanelIds).mockResolvedValue([]);
  });

  it("records 'applied' when the held draft is applied as is", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(reqWithFigure({ manualReviewCompleted: true }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'applied', 'user-1');
    expect(res.json).toHaveBeenCalled();
  });

  it("records 'applied' on both panels of a 2-panel group", async () => {
    const open = { reviewCause: 'PARTIAL_REGION', reviewOpenedAt: null, reviewDecision: null, reviewDecidedAt: null, reviewDecidedBy: null };
    vi.mocked(loadFigureReviewStates).mockResolvedValue([
      { imageId: 'img_p3_1', ...open }, { imageId: 'img_p3_2', ...open },
    ] as any);
    vi.mocked(otherGroupPanelIds).mockResolvedValue(['img_p3_2']);
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow as any);

    await pdfAiAnalysisController.applySuggestion(reqWithFigure({ manualReviewCompleted: true }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'applied', 'user-1');
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_2', 'applied', 'user-1');
  });

  it("records 'edited' when the person changed the draft", async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow as any);

    await pdfAiAnalysisController.applySuggestion(
      reqWithFigure({ value: 'Synthetic edited description of two shapes', manualReviewCompleted: true }),
      makeRes(),
      next,
    );

    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'img_p3_1', 'edited', 'user-1');
  });

  it('records nothing on an ordinary apply, without manualReviewCompleted', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow as any);

    await pdfAiAnalysisController.applySuggestion(reqWithFigure({}), makeRes(), next);

    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });

  it('still returns the applied row when the decision cannot be recorded', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(heldRow as any);
    vi.mocked(recordFigureReviewDecision).mockRejectedValue(new Error('DB hiccup'));
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(reqWithFigure({ manualReviewCompleted: true }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});


// QC Theme E (#922 review finding): an AI-drafted table summary is stored
// guidance-only so Auto Mode never writes it unreviewed, but an operator who
// has reviewed (and possibly edited) it must be able to apply it here.
describe('PdfAiAnalysisController.applySuggestion -- reviewed table-summary drafts', () => {
  let next: NextFunction;
  const draftRow = (overrides: Record<string, unknown> = {}) => ({
    jobId: 'job-1',
    issueId: 'issue-1',
    suggestionType: 'table-struct-summary-fix',
    applyMode: 'guidance-only',
    status: 'pending',
    failedAttempts: 0,
    value: 'AI draft',
    requiresManualReview: true,
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({ status: 'applied' } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
  });

  it('applies the operator-edited value once review is confirmed, and records the review', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(draftRow() as any);
    const res = makeRes();
    await pdfAiAnalysisController.applySuggestion(makeReq({ value: 'Edited summary', manualReviewCompleted: true }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(applyTableStructSummary).toHaveBeenCalledWith(expect.anything(), 'issue-1', 'Edited summary');
    expect(vi.mocked(prisma.aiAnalysis.update).mock.calls[0][0].data).toHaveProperty('manualReviewCompletedAt');
  });

  it('still rejects the draft without a review confirmation', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(draftRow() as any);
    await pdfAiAnalysisController.applySuggestion(makeReq({ value: 'Edited summary' }), makeRes(), next);
    expect((next as any).mock.calls[0][0].message).toContain('guidance-only');
    expect(applyTableStructSummary).not.toHaveBeenCalled();
  });

  it('does not open other guidance-only suggestion types', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(draftRow({ suggestionType: 'link-text' }) as any);
    await pdfAiAnalysisController.applySuggestion(makeReq({ value: 'x', manualReviewCompleted: true }), makeRes(), next);
    expect((next as any).mock.calls[0][0].message).toContain('guidance-only');
  });
});

describe('PdfAiAnalysisController.applySuggestion -- image already inside tagged content (QC Theme E item 7)', () => {
  let next: NextFunction;

  const row = (suggestionType: string) => ({
    jobId: 'job-1', issueId: 'issue-1', suggestionType, applyMode: 'apply-to-pdf',
    status: 'approved', failedAttempts: 1, value: 'A chart', element: 'img_p74_0_Im0',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(aiAnalysisService.ensureFigureForImages).mockResolvedValue(new Set(['issue-1']));
  });

  for (const suggestionType of ['alt-text', 'alt-text-decorative']) {
    it(`answers a ${suggestionType} apply as not-applicable: terminal status with the reason, no PDF write, no failure recorded`, async () => {
      vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(row(suggestionType) as any);
      vi.mocked(prisma.aiAnalysis.update).mockImplementation((async (args: any) => ({ ...row(suggestionType), ...args.data })) as any);
      const res = makeRes();

      await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        data: expect.objectContaining({ status: 'not-applicable', modification: expect.objectContaining({ success: true, skipped: true }) }),
      }));
      expect(prisma.aiAnalysis.update).toHaveBeenCalledTimes(1);
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: { status: 'not-applicable', lastErrorReason: expect.stringContaining('already inside tagged content'), updatedAt: expect.any(Date) },
      });
      expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
      expect(pdfStructureWriterService.retagDecorativeFigureAsArtifact).not.toHaveBeenCalled();
      expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
      expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
    });
  }
});

describe('PdfAiAnalysisController.applySuggestion -- declined existing-content overwrite (never silently replace real alt/link-description)', () => {
  let next: NextFunction;

  const row = (suggestionType: string) => ({
    jobId: 'job-1', issueId: 'issue-1', suggestionType, applyMode: 'apply-to-pdf',
    status: 'approved', failedAttempts: 1, value: 'AI-guessed replacement', element: 'img_p74_0_Im0',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(aiAnalysisService.ensureFigureForImages).mockResolvedValue(new Set());
  });

  it('answers a declined alt-text-improvement apply as not-applicable: terminal status with the reason, no PDF write, no failedAttempts bump', async () => {
    const declinedReason = 'Figure (img_p74_0_Im0) already has non-empty alt text ("A publisher-written description") -- declining to overwrite automatically; needs operator review';
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(row('alt-text-improvement') as any);
    vi.mocked(prisma.aiAnalysis.update).mockImplementation((async (args: any) => ({ ...row('alt-text-improvement'), ...args.data })) as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: declinedReason } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ status: 'not-applicable', modification: expect.objectContaining({ success: false, error: declinedReason }) }),
    }));
    expect(prisma.aiAnalysis.update).toHaveBeenCalledTimes(1);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: { status: 'not-applicable', lastErrorReason: declinedReason, updatedAt: expect.any(Date) },
    });
    expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
    expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
  });

  it('a decorative retag refused because the Figure has text of its own ends not-applicable, with no empty /Alt written', async () => {
    const reason = 'Figure has text of its own (MCID 3 on page 74), so it is kept tagged (declining to overwrite automatically)';
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(row('alt-text-decorative') as any);
    vi.mocked(prisma.aiAnalysis.update).mockImplementation((async (args: any) => ({ ...row('alt-text-decorative'), ...args.data })) as any);
    vi.mocked(pdfStructureWriterService.retagDecorativeFigureAsArtifact).mockReturnValue({ issueId: 'issue-1', success: false, before: 'unknown', after: 'unknown', error: reason } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: { status: 'not-applicable', lastErrorReason: reason, updatedAt: expect.any(Date) },
    });
    expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
    expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
  });

  it('a decorative retag refused because the Figure came from a /PlacedPDF span ends not-applicable, with no empty /Alt written', async () => {
    const reason = 'Figure came from a /PlacedPDF span (retagPlacedPdfAsFigure), with no image XObject for a decorative verdict to have actually judged, so it is kept tagged for manual alt-text review (declining to overwrite automatically)';
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(row('alt-text-decorative') as any);
    vi.mocked(prisma.aiAnalysis.update).mockImplementation((async (args: any) => ({ ...row('alt-text-decorative'), ...args.data })) as any);
    vi.mocked(pdfStructureWriterService.retagDecorativeFigureAsArtifact).mockReturnValue({ issueId: 'issue-1', success: false, before: 'unknown', after: 'unknown', error: reason } as any);
    const res = makeRes();

    await pdfAiAnalysisController.applySuggestion(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: { status: 'not-applicable', lastErrorReason: reason, updatedAt: expect.any(Date) },
    });
    expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
    expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
  });

  it('a real failure (not a decline) still throws and records the attempt normally, unaffected by the decline handling', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(row('alt-text-improvement') as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'PDF has no structure tree' } as any);

    await pdfAiAnalysisController.applySuggestion(makeReq(), makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(aiAnalysisService.recordApplyFailure).toHaveBeenCalledWith('job-1', 'issue-1', 1, 'PDF has no structure tree', undefined);
  });
});

// A text-only Figure's alt text, grounded in its own text (used as-is, or
// AI-drafted from it): the Figure is already in the structure tree, so no
// Figure is built first, and existing alt text is never replaced.
describe('PdfAiAnalysisController.applySuggestion -- text-grounded alt text', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.update).mockResolvedValue({ status: 'applied' } as any);
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
  });

  it.each(['alt-text-grounded-text-only', 'alt-text-grounded-text-only-literal'])('applies the %s suggestion to the existing Figure', async (suggestionType) => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue({
      jobId: 'job-1', issueId: 'issue-1', suggestionType, applyMode: 'apply-to-pdf',
      status: 'approved', failedAttempts: 0, value: 'Alpha leads to beta',
    } as any);

    await pdfAiAnalysisController.applySuggestion(makeReq(), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(aiAnalysisService.ensureFigureForImages).not.toHaveBeenCalled();
    expect(pdfModifierService.setAltText).toHaveBeenCalledWith(expect.anything(), 'issue-1', 'Alpha leads to beta', { allowReplaceExisting: false });
  });

  /** A request whose job's current audit has these findings. */
  const reqWithAudit = (issues: Array<{ id: string; code: string; element: string }>) => {
    const req = makeReq() as any;
    req.job = { id: 'job-1', output: { auditReport: { issues } } };
    return req as Request;
  };
  const groundedRow = {
    jobId: 'job-1', issueId: 'issue-1', suggestionType: 'alt-text-grounded-text-only', applyMode: 'apply-to-pdf',
    status: 'approved', failedAttempts: 0, value: 'Alpha leads to beta',
    issueFingerprint: 'MATTERHORN-13-001|figure_p4_mc2',
  };

  it('writes to the Figure the suggestion was made for when a re-audit has moved it to another issue id', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(groundedRow as any);
    const req = reqWithAudit([
      { id: 'issue-1', code: 'MATTERHORN-13-001', element: 'figure_p9_mc7' }, // a different Figure now holds this id
      { id: 'issue-5', code: 'MATTERHORN-13-001', element: 'figure_p4_mc2' },
    ]);

    await pdfAiAnalysisController.applySuggestion(req, makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(1);
    expect(pdfModifierService.setAltText).toHaveBeenCalledWith(expect.anything(), 'figure_p4_mc2', 'Alpha leads to beta', { allowReplaceExisting: false });
  });

  it('writes nothing when the issue id now names a different Figure and the one it was made for is gone', async () => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(groundedRow as any);
    const req = reqWithAudit([{ id: 'issue-1', code: 'MATTERHORN-13-001', element: 'figure_p9_mc7' }]);

    await pdfAiAnalysisController.applySuggestion(req, makeRes(), next);

    expect((next as any).mock.calls[0][0].statusCode).toBe(409);
    expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
    expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
    expect(aiAnalysisService.recordApplyFailure).not.toHaveBeenCalled();
  });
});
