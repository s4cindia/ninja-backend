/**
 * PdfController.getAuditResult -- non-COMPLETED branch
 *
 * Regression for a real production bug: for a FAILED job, this endpoint
 * used to return only { status, message: 'Audit not started' } -- job.error
 * (the actual failure reason, e.g. "PDF file exceeds maximum size of
 * 500MB") was silently dropped, so the frontend could only ever show a
 * generic "Audit failed. Please try again." with nothing to act on
 * (real incident, 2026-09-25).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi } from 'vitest';
import { Request, Response } from 'express';

vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/lib/prisma', () => ({
  default: {
    teamReview: { findMany: vi.fn() },
    aiAnalysis: { findMany: vi.fn().mockResolvedValue([]) },
    // getEffectiveAiRemediationConfig (ai-remediation-tenant-config.service.ts)
    // reads this for the COMPLETED branch's jobOptions block -- an empty
    // settings bucket resolves to DEFAULT_AI_REMEDIATION_CONFIG, same as any
    // tenant that has never touched settings.aiRemediation.
    tenant: { findUnique: vi.fn().mockResolvedValue({ settings: {} }) },
  },
}));

import prisma from '../../../src/lib/prisma';
import { pdfController } from '../../../src/controllers/pdf.controller';

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(job: Record<string, unknown>, user?: Record<string, unknown>): Request {
  return { job, user } as unknown as Request;
}

describe('PdfController.getAuditResult', () => {
  it('surfaces job.error and uses it as the message for a FAILED job', async () => {
    const req = makeReq({ id: 'job-1', status: 'FAILED', error: 'PDF file exceeds maximum size of 500MB' });
    const res = makeRes();

    await pdfController.getAuditResult(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        status: 'FAILED',
        message: 'PDF file exceeds maximum size of 500MB',
        error: 'PDF file exceeds maximum size of 500MB',
      },
    });
  });

  it('falls back to a generic message when a FAILED job has no error recorded', async () => {
    const req = makeReq({ id: 'job-1', status: 'FAILED', error: null });
    const res = makeRes();

    await pdfController.getAuditResult(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        status: 'FAILED',
        message: 'Audit failed',
        error: null,
      },
    });
  });

  it('still reports "Audit in progress" for a PROCESSING job, with error: null', async () => {
    const req = makeReq({ id: 'job-1', status: 'PROCESSING', error: null });
    const res = makeRes();

    await pdfController.getAuditResult(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        status: 'PROCESSING',
        message: 'Audit in progress',
        error: null,
      },
    });
  });

  it('still reports "Audit not started" for a QUEUED job', async () => {
    const req = makeReq({ id: 'job-1', status: 'QUEUED', error: null });
    const res = makeRes();

    await pdfController.getAuditResult(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        status: 'QUEUED',
        message: 'Audit not started',
        error: null,
      },
    });
  });

  describe('COMPLETED branch -- isOwner/teamReviews (RBAC frontend follow-up)', () => {
    const baseJob = {
      id: 'job-1',
      status: 'COMPLETED',
      userId: 'owner-1',
      createdAt: new Date('2026-10-01'),
      completedAt: new Date('2026-10-02'),
      input: { fileName: 'doc.pdf' },
      output: { auditReport: { issues: [] } },
    };

    it('reports isOwner: true and includes teamReviews for the owning user', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([
        { id: 'review-1', jobId: 'job-1', outcome: 'OK', reviewer: { id: 'tl-1', firstName: 'Tess', lastName: 'Lead', email: 'tl@x.com' } },
      ] as any);
      const req = makeReq(baseJob, { id: 'owner-1' });
      const res = makeRes();

      await pdfController.getAuditResult(req, res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.isOwner).toBe(true);
      expect(data.teamReviews).toHaveLength(1);
      expect(prisma.teamReview.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { jobId: 'job-1' } })
      );
    });

    it('reports isOwner: false for a Team Leader/Viewer teammate reading someone else\'s job', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const req = makeReq(baseJob, { id: 'team-leader-1' });
      const res = makeRes();

      await pdfController.getAuditResult(req, res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.isOwner).toBe(false);
      expect(data.teamReviews).toEqual([]);
    });

    it('reports reviewBlocked: true when the most recent (first) teamReviews row is NEEDS_CORRECTION', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([
        { id: 'review-2', jobId: 'job-1', outcome: 'NEEDS_CORRECTION', reviewer: { id: 'tl-1', firstName: 'Tess', lastName: 'Lead', email: 'tl@x.com' } },
        { id: 'review-1', jobId: 'job-1', outcome: 'OK', reviewer: { id: 'tl-1', firstName: 'Tess', lastName: 'Lead', email: 'tl@x.com' } },
      ] as any);
      const req = makeReq(baseJob, { id: 'owner-1' });
      const res = makeRes();

      await pdfController.getAuditResult(req, res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.reviewBlocked).toBe(true);
    });

    it('reports reviewBlocked: false when there are no reviews yet, or the latest is OK', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const req = makeReq(baseJob, { id: 'owner-1' });
      const res = makeRes();

      await pdfController.getAuditResult(req, res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.reviewBlocked).toBe(false);
    });

    // QC brief Theme A (internal 2026-11-23 QC brief):
    // the frontend pairs an AiAnalysis suggestion to its issue purely by
    // issueId, which churns across re-audits -- attaches each issue's own
    // stable fingerprint here so the frontend can pair by fingerprint
    // instead (defense-in-depth on top of the backend's own stale-row
    // clearing).
    it('attaches a stable fingerprint to each issue, matching buildIssueFingerprint\'s own algorithm', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const jobWithIssues = {
        ...baseJob,
        output: {
          auditReport: {
            issues: [
              { id: 'bookmark-1', code: 'BOOKMARK-MISSING-FRONT-MATTER', element: undefined, pageNumber: 1 },
              { id: 'alt-7', code: 'MATTERHORN-13-001', element: 'img_p82_0_Im0', pageNumber: 82 },
            ],
          },
        },
      };
      const req = makeReq(jobWithIssues, { id: 'owner-1' });
      const res = makeRes();

      await pdfController.getAuditResult(req, res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.issues).toEqual([
        { id: 'bookmark-1', code: 'BOOKMARK-MISSING-FRONT-MATTER', element: undefined, pageNumber: 1, fingerprint: 'BOOKMARK-MISSING-FRONT-MATTER:1' },
        { id: 'alt-7', code: 'MATTERHORN-13-001', element: 'img_p82_0_Im0', pageNumber: 82, fingerprint: 'MATTERHORN-13-001:img_p82_0_Im0' },
      ]);
    });

    // PR #1186 round-2 CodeRabbit finding: a job analysed before
    // effectiveAiRemediationModesFirstPass existed as its own field has
    // effectiveAiRemediationModes (its one and only real pass) but no
    // ...FirstPass companion -- jobOptions.contrastAndLinkAutoApply.firstPass
    // must report those stored modes, not null, via the same
    // resolveFirstPassModes fallback as the write-time backfill.
    it('reports the stored effectiveAiRemediationModes as contrastAndLinkAutoApply.firstPass when there is no ...FirstPass companion', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const job = {
        ...baseJob,
        output: {
          ...baseJob.output,
          effectiveAiRemediationModes: { colorContrastMode: 'apply-to-pdf', linkTextMode: 'guidance-only' },
        },
      };
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(job, { id: 'owner-1' }), res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.jobOptions.contrastAndLinkAutoApply).toEqual({
        firstPass: { colorContrastMode: 'apply-to-pdf', linkTextMode: 'guidance-only' },
        lastPass: null,
      });
    });

    it('reports contrastAndLinkAutoApply.firstPass as null for a job with neither effectiveAiRemediationModes nor ...FirstPass recorded', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(baseJob, { id: 'owner-1' }), res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(data.jobOptions.contrastAndLinkAutoApply).toEqual({ firstPass: null, lastPass: null });
    });

    it('reports the alt-text auto-apply threshold from the live rows for a job with no recorded decisions', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValueOnce([
        { issueId: 'a-1', issueFingerprint: 'F:1', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null },
        { issueId: 'a-2', issueFingerprint: 'F:2', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.55, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LOW_CONFIDENCE' },
        { issueId: 'a-3', issueFingerprint: 'F:3', suggestionType: 'alt-text-long-description', model: 'gemini-flash', confidence: 0.8, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LABEL_MISMATCH' },
        { issueId: 'a-4', issueFingerprint: 'F:4', suggestionType: 'alt-text', model: 'rule-based', confidence: 0.9, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null },
      ] as any);
      const job = {
        ...baseJob,
        output: { ...baseJob.output, altTextAutoApply: { threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 1 } },
      };
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(job, { id: 'owner-1' }), res);

      const data = (res.json as any).mock.calls[0][0].data;
      expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ jobId: 'job-1' }),
      }));
      expect(data.altTextAutoApply).toEqual({
        threshold: 'HIGH_MEDIUM',
        cutoff: 0.7,
        lowConfidenceHeld: 1,
        passes: [],
        source: 'live-rows',
        appliedBeforeThresholdChange: 0,
        drafts: [
          { issueId: 'a-1', issueFingerprint: 'F:1', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, decision: 'applied', reviewCause: null, pass: null, earlier: [], status: 'applied' },
          { issueId: 'a-2', issueFingerprint: 'F:2', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.55, decision: 'held', reviewCause: 'LOW_CONFIDENCE', pass: null, earlier: [], status: 'pending' },
          { issueId: 'a-3', issueFingerprint: 'F:3', suggestionType: 'alt-text-long-description', model: 'gemini-flash', confidence: 0.8, decision: 'held-other', reviewCause: 'LABEL_MISMATCH', pass: null, earlier: [], status: 'pending' },
        ],
      });
    });

    it('adds a scored draft\'s confidence breakdown and reason, and nothing to an unscored one', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const signals = {
        version: 1, signals: { grounding: 0, caption: null, labels: null, classifier: 1, quality: 1, model: 1 },
        capsApplied: ['NOT_GROUNDED'], raw: 0.65, score: 0.6, band: 'LOW', modelScore: 1, reason: 'not grounded in nearby text',
      };
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValueOnce([
        { issueId: 'a-1', issueFingerprint: 'F:1', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.6, applyMode: 'guidance-only', status: 'pending', altReviewCause: 'LOW_CONFIDENCE', confidenceSignals: signals },
        { issueId: 'a-2', issueFingerprint: 'F:2', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, applyMode: 'apply-to-pdf', status: 'applied', altReviewCause: null, confidenceSignals: null },
      ] as any);
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(baseJob, { id: 'owner-1' }), res);

      expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith(expect.objectContaining({
        select: expect.objectContaining({ confidenceSignals: true }),
      }));
      const [scored, unscored] = (res.json as any).mock.calls[0][0].data.altTextAutoApply.drafts;
      expect(scored).toMatchObject({ decision: 'held', confidenceSignals: signals, confidenceReason: 'not grounded in nearby text' });
      expect(unscored).not.toHaveProperty('confidenceSignals');
      expect(unscored).not.toHaveProperty('confidenceReason');
    });

    it('carries a recorded draft\'s confidence breakdown and reason through to the report', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValueOnce([]); // its row was pruned
      const signals = {
        version: 1, signals: { grounding: 1, caption: null, labels: null, classifier: 1, quality: 1, model: 1 },
        capsApplied: ['PASSED_ON_RETRY'], raw: 1, score: 0.85, band: 'MEDIUM', modelScore: 1, reason: 'passed on retry',
      };
      const altTextAutoApplyLog = {
        passes: [{ pass: 1, at: '2026-01-01T00:00:00.000Z', threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0, drafts: 1 }],
        drafts: {
          'F:1': {
            fingerprint: 'F:1', issueId: 'a-1', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.85, decision: 'applied',
            reviewCause: null, pass: 1, earlier: [], confidenceSignals: signals, confidenceReason: 'passed on retry',
          },
        },
      };
      const job = { ...baseJob, output: { ...baseJob.output, altTextAutoApplyLog } };
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(job, { id: 'owner-1' }), res);

      const [draft] = (res.json as any).mock.calls[0][0].data.altTextAutoApply.drafts;
      expect(draft).toMatchObject({ issueFingerprint: 'F:1', decision: 'applied', confidenceSignals: signals, confidenceReason: 'passed on retry' });
    });

    it('reports a recorded draft that was applied and then pruned, with the summary of every pass', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValueOnce([]); // its row was pruned
      const altTextAutoApplyLog = {
        passes: [
          { pass: 1, at: '2026-01-01T00:00:00.000Z', threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 1, drafts: 2 },
          { pass: 2, at: '2026-01-01T01:00:00.000Z', threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0, drafts: 0 },
        ],
        drafts: {
          'F:1': { fingerprint: 'F:1', issueId: 'a-1', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, decision: 'applied', reviewCause: null, pass: 1, earlier: [] },
          'F:2': { fingerprint: 'F:2', issueId: 'a-2', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.5, decision: 'held', reviewCause: 'LOW_CONFIDENCE', pass: 1, earlier: [] },
        },
      };
      const job = {
        ...baseJob,
        output: { ...baseJob.output, altTextAutoApply: { threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0 }, altTextAutoApplyLog },
      };
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(job, { id: 'owner-1' }), res);

      const report = (res.json as any).mock.calls[0][0].data.altTextAutoApply;
      expect(report.source).toBe('recorded');
      expect(report.passes.map((p: any) => p.lowConfidenceHeld)).toEqual([1, 0]);
      expect(report.drafts.map((d: any) => [d.issueFingerprint, d.decision, d.pass, d.status])).toEqual([
        ['F:1', 'applied', 1, null],
        ['F:2', 'held', 1, null],
      ]);
    });

    it('reports altTextAutoApply: null for a job with no stored summary and no AI alt drafts', async () => {
      vi.mocked(prisma.teamReview.findMany).mockResolvedValueOnce([]);
      const res = makeRes();

      await pdfController.getAuditResult(makeReq(baseJob, { id: 'owner-1' }), res);

      expect((res.json as any).mock.calls[0][0].data.altTextAutoApply).toBeNull();
    });
  });
});
