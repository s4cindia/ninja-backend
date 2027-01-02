/**
 * aiAnalysisService.tryReuseFreshAnalysis
 *
 * T6 incident fix (run-corpus.ts's own 2026-11-30 finding): round 1 of a
 * freshly-started Auto Mode run calls this BEFORE analyzeJob. analyzeJob has
 * no "skip if already fresh" optimization of its own -- every issue's
 * suggestion is unconditionally regenerated, a real AI call each time -- so
 * round 1, which runs immediately after the job's own upload-time analysis
 * already analyzed the exact same issue set, would otherwise re-pay for and
 * recompute the exact same suggestions seconds after they were produced.
 *
 * Whole-job checks (status, file, parse, modes, threshold, scoring version)
 * still refuse everything (null). Per issue, a row is reused only under the
 * same issue id with the same fingerprint; when only some issues have one,
 * this returns a partial reuse and the caller (auto-remediation-loop.
 * service.ts) has analyzeJob analyse only the rest.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    tenant: { findUnique: vi.fn() },
    aiAnalysis: { findMany: vi.fn() },
    $executeRaw: vi.fn(),
  },
}));
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import prisma from '../../../../src/lib/prisma';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { ALT_CONFIDENCE_SCORING_VERSION } from '../../../../src/services/pdf/alt-confidence-score';

const issues = [
  { id: 'issue-1', code: 'FIGURE-NO-ALT', element: 'fig-1', pageNumber: 1 },
  { id: 'issue-2', code: 'FIGURE-NO-ALT', element: 'fig-2', pageNumber: 2 },
];

// Matches DEFAULT_CONFIG exactly (no tenant settings, no session overrides,
// a tagged PDF -- the untagged downgrade doesn't apply) -- i.e. the modes
// an upload-time analyzeJob call would have stored for this same job under
// jobRow()'s own default mocks below.
const DEFAULT_MODES = {
  colorContrastMode: 'guidance-only',
  altTextMode: 'apply-to-pdf',
  linkTextMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  tableFixMode: 'summaries-to-pdf-headers-as-guidance',
  altConfidenceScoringVersion: ALT_CONFIDENCE_SCORING_VERSION,
};

function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    status: 'COMPLETED',
    output: { fileName: 'doc.pdf', auditReport: { issues }, effectiveAiRemediationModes: DEFAULT_MODES },
    ...overrides,
  };
}

describe('aiAnalysisService.tryReuseFreshAnalysis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow() as any);
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(null as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(null);
    vi.mocked(fileStorageService.getFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      { issueId: 'issue-2', issueFingerprint: 'FIGURE-NO-ALT:fig-2' },
    ] as any);
    vi.mocked(prisma.job.update).mockResolvedValue({} as any);
    vi.mocked(prisma.$executeRaw).mockResolvedValue(1 as any);
  });

  /** The Job.output.analysisReuse record this call wrote, or undefined. */
  function recordedReuse(): Record<string, unknown> | undefined {
    const call = vi.mocked(prisma.$executeRaw).mock.calls.find((c) => (c as unknown[]).includes('{analysisReuse}'));
    if (!call) return undefined;
    const json = (call as unknown[]).find((v) => typeof v === 'string' && v.startsWith('{"round"')) as string;
    return JSON.parse(json);
  }

  it('returns the reused result and zeroes aiAnalysisStats when every current issue already has a fresh suggestion', async () => {
    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({
      analyzed: 2,
      skipped: 0,
      colorContrastMode: expect.any(String),
      altTextMode: expect.any(String),
      linkTextMode: expect.any(String),
      bookmarkMode: expect.any(String),
      tableFixMode: expect.any(String),
      // The threshold the reused rows were decided under (no tenant setting, no job override).
      altTextAutoApplyThreshold: 'OFF',
    });
    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: {
        output: expect.objectContaining({
          aiAnalysisStats: expect.objectContaining({ totalCostUsd: 0, totalTokens: 0, reusedFromUploadTimeAnalysis: true }),
        }),
      },
    });
  });

  it('preserves the cumulative altTextGuardRejections total when zeroing stats, rather than resetting it', async () => {
    vi.mocked(prisma.job.findUnique)
      .mockResolvedValueOnce(jobRow() as any) // the initial job load
      .mockResolvedValueOnce({ output: { aiAnalysisStats: { altTextGuardRejections: 7 } } } as any); // the stats re-read before zeroing

    await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { output: expect.objectContaining({ aiAnalysisStats: expect.objectContaining({ altTextGuardRejections: 7 }) }) },
    });
  });

  // Review finding on PR #951: "Confirm the job's total cost still includes
  // the upload analysis after aiAnalysisStats is zeroed." totalCostUsd is
  // correctly zeroed (this round genuinely spent $0), but cumulativeCostUsd
  // -- what comparison-study.service.ts's getTrialReport actually reports
  // as the job's own AI cost -- must carry the upload-time analysis's own
  // already-incurred real cost forward unchanged, same preservation
  // pattern as altTextGuardRejections above.
  it('preserves cumulativeCostUsd (the job\'s total AI cost) when zeroing totalCostUsd for a reused round', async () => {
    vi.mocked(prisma.job.findUnique)
      .mockResolvedValueOnce(jobRow() as any) // the initial job load
      .mockResolvedValueOnce({ output: { aiAnalysisStats: { cumulativeCostUsd: 0.08 } } } as any); // the stats re-read before zeroing

    await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: {
        output: expect.objectContaining({
          aiAnalysisStats: expect.objectContaining({ totalCostUsd: 0, cumulativeCostUsd: 0.08 }),
        }),
      },
    });
  });

  it('records a full reuse: every issue reused, none analysed', async () => {
    await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(recordedReuse()).toEqual(expect.objectContaining({ round: 1, total: 2, reused: 2, analysed: 0, refusedReason: null }));
  });

  it('returns a partial reuse when one current issue has no matching row: only that issue is left to analyse', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      // fig-2's own row is missing entirely.
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({ kind: 'partial-reuse', reuseIssueIds: new Set(['issue-1']), total: 2 });
    // Costs are left to analyzeJob, which analyses the rest and records the counts.
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(recordedReuse()).toBeUndefined();
  });

  it('does not reuse a row stored under another issue id, even with the same fingerprint', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      { issueId: 'issue-9', issueFingerprint: 'FIGURE-NO-ALT:fig-2' },
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({ kind: 'partial-reuse', reuseIssueIds: new Set(['issue-1']), total: 2 });
  });

  it('does not reuse a row whose fingerprint no longer matches the issue at that id', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      { issueId: 'issue-2', issueFingerprint: 'FIGURE-NO-ALT:fig-7' },
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({ kind: 'partial-reuse', reuseIssueIds: new Set(['issue-1']), total: 2 });
  });

  it('returns null and records why when no issue has a usable row', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(recordedReuse()).toEqual(expect.objectContaining({ total: 2, reused: 0, analysed: 2, refusedReason: 'no-reusable-rows' }));
  });

  // CodeRabbit finding on PR #1109: without checking suggestionType, a
  // manual-review-only placeholder (created solely to preserve a review
  // across a round where dispatch returned null for an otherwise AI-covered
  // code -- see carryForwardReviewOnlyRow) looked identical to a real,
  // completed suggestion to this fingerprint-only check, so Auto Mode never
  // retried generating the real suggestion.
  it('leaves a covered code\'s manual-review-only placeholder to be analysed again, reusing the rest', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', issueFingerprint: 'FIGURE-NO-ALT:fig-1', suggestionType: 'manual-review-only' },
      { issueId: 'issue-2', issueFingerprint: 'FIGURE-NO-ALT:fig-2', suggestionType: 'add-alt-text' },
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({ kind: 'partial-reuse', reuseIssueIds: new Set(['issue-2']), total: 2 });
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('still reuses when a permanently-uncovered code\'s row is manual-review-only -- that is its correct terminal state, not a stalled generation', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
      output: {
        fileName: 'doc.pdf',
        auditReport: { issues: [{ id: 'issue-3', code: 'HEADING-IN-PARAGRAPH-MANUAL', element: 'h1_r9', pageNumber: 5 }] },
        effectiveAiRemediationModes: DEFAULT_MODES,
      },
    }) as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-3', issueFingerprint: 'HEADING-IN-PARAGRAPH-MANUAL:h1_r9', suggestionType: 'manual-review-only' },
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).not.toBeNull();
  });

  it('returns null when the job has no issues at all (lets analyzeJob\'s own cheap zero-issues path run instead)', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({ output: { fileName: 'doc.pdf', auditReport: { issues: [] } } }) as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
  });

  it('returns null when the job is not COMPLETED', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({ status: 'PROCESSING' }) as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
  });

  it('returns null when the PDF buffer cannot be loaded', async () => {
    vi.mocked(fileStorageService.getFile).mockResolvedValue(null);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
    expect(recordedReuse()).toEqual(expect.objectContaining({ reused: 0, analysed: 2, refusedReason: 'file-missing' }));
  });

  it('returns null (falls back to a real analyzeJob call) when the lightweight parse itself throws', async () => {
    vi.mocked(pdfParserService.parseBuffer).mockRejectedValue(new Error('parse failed'));

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
  });

  it('downgrades altTextMode to guidance-only for an untagged PDF, same as analyzeJob itself would', async () => {
    // The upload-time analysis saw the SAME untagged PDF, so it stored the
    // SAME downgraded modes -- this is the realistic case (a PDF's
    // isTagged status doesn't change between the upload-time pass and
    // Auto Mode's own round 1 start moments later).
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
      output: {
        fileName: 'doc.pdf', auditReport: { issues },
        effectiveAiRemediationModes: { ...DEFAULT_MODES, altTextMode: 'guidance-only', tableFixMode: 'guidance-only' },
      },
    }) as any);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result?.altTextMode).toBe('guidance-only');
  });

  it('respects a session override when it matches the mode the upload-time analysis actually stored', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
      output: {
        fileName: 'doc.pdf', auditReport: { issues },
        effectiveAiRemediationModes: { ...DEFAULT_MODES, colorContrastMode: 'disabled' },
      },
    }) as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1', { colorContrastMode: 'disabled' });

    expect(result?.colorContrastMode).toBe('disabled');
  });

  // Review finding on PR #951: a fingerprint match alone (above) only
  // confirms the ISSUE is unchanged -- it says nothing about whether the
  // stored suggestion was produced under the SAME effective mode round 1
  // would run under right now. Without this check, reuse would silently
  // hand back e.g. a guidance-only contrast suggestion as if it were an
  // apply-to-pdf fix (or vice versa) whenever a session override or
  // tenant-config change shifted the effective mode between the
  // upload-time pass and this Auto Mode start.
  describe('effective-mode mismatch (colorContrast/altText/linkText/bookmark/tableFix)', () => {
    it('returns null when a session override makes round 1\'s effective colorContrastMode differ from what the upload-time analysis stored', async () => {
      // jobRow()'s default effectiveAiRemediationModes.colorContrastMode is
      // 'guidance-only' (DEFAULT_MODES) -- this override asks for a
      // genuinely different mode.
      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1', { colorContrastMode: 'apply-to-pdf' });
      // Refused for the whole job, whatever rows exist, and the setting is named.
      expect(recordedReuse()).toEqual(expect.objectContaining({ reused: 0, analysed: 2, refusedReason: 'mode-mismatch:colorContrastMode' }));

      expect(result).toBeNull();
      expect(prisma.job.update).not.toHaveBeenCalled();
    });

    it('returns null when round 1\'s effective tableFixMode differs from the stored upload-time tableFixMode', async () => {
      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1', { tableFixMode: 'apply-to-pdf' });

      expect(result).toBeNull();
    });

    it('returns null when effectiveAiRemediationModes was never stored at all (a job predating this field, or no prior analyzeJob call)', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
        output: { fileName: 'doc.pdf', auditReport: { issues } }, // no effectiveAiRemediationModes
      }) as any);

      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).toBeNull();
    });

    it('returns null when the tenant alt-text auto-apply threshold differs from the one the stored rows were drafted under', async () => {
      // DEFAULT_MODES predates the threshold: it reads as OFF.
      vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH' } } } as any);

      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).toBeNull();
    });

    it('returns null when the rows were scored by another confidence version, or before scoring existed', async () => {
      const unscored: Record<string, unknown> = { ...DEFAULT_MODES };
      delete unscored.altConfidenceScoringVersion;
      for (const modes of [unscored, { ...DEFAULT_MODES, altConfidenceScoringVersion: ALT_CONFIDENCE_SCORING_VERSION - 1 }]) {
        vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
          output: { fileName: 'doc.pdf', auditReport: { issues }, effectiveAiRemediationModes: modes },
        }) as any);
        expect(await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1')).toBeNull();
      }
    });

    it('still reuses when the stored and current auto-apply thresholds match', async () => {
      vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH' } } } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
        output: { fileName: 'doc.pdf', auditReport: { issues }, effectiveAiRemediationModes: { ...DEFAULT_MODES, altTextAutoApplyThreshold: 'HIGH' } },
      }) as any);

      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).not.toBeNull();
      expect(result?.altTextAutoApplyThreshold).toBe('HIGH');
    });

    it("returns null when the job's own threshold override differs from the one the stored rows were drafted under", async () => {
      // Tenant OFF, as stored; the job was since set to NEVER.
      vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
        altTextAutoApplyThreshold: 'NEVER',
        output: { fileName: 'doc.pdf', auditReport: { issues }, effectiveAiRemediationModes: DEFAULT_MODES },
      }) as any);

      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).toBeNull();
    });

    it("still reuses when the job's own override matches the stored threshold, whatever the tenant's", async () => {
      vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH' } } } as any);
      vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow({
        altTextAutoApplyThreshold: 'HIGH_MEDIUM',
        output: { fileName: 'doc.pdf', auditReport: { issues }, effectiveAiRemediationModes: { ...DEFAULT_MODES, altTextAutoApplyThreshold: 'HIGH_MEDIUM' } },
      }) as any);

      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).not.toBeNull();
      expect(result?.altTextAutoApplyThreshold).toBe('HIGH_MEDIUM');
    });

    it('still reuses when every mode matches exactly, including tableFixMode', async () => {
      const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

      expect(result).not.toBeNull();
      expect(result?.tableFixMode).toBe(DEFAULT_MODES.tableFixMode);
    });
  });
});
