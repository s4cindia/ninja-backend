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
 * This is a conservative, exact-match-only check: one issue lacking a
 * fingerprint-matching AiAnalysis row is enough to return null, and the
 * caller (auto-remediation-loop.service.ts) falls back to a real analyzeJob
 * call whenever that happens.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    tenant: { findUnique: vi.fn() },
    aiAnalysis: { findMany: vi.fn() },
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

const issues = [
  { id: 'issue-1', code: 'FIGURE-NO-ALT', element: 'fig-1', pageNumber: 1 },
  { id: 'issue-2', code: 'FIGURE-NO-ALT', element: 'fig-2', pageNumber: 2 },
];

function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    status: 'COMPLETED',
    output: { fileName: 'doc.pdf', auditReport: { issues } },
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
      { issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      { issueFingerprint: 'FIGURE-NO-ALT:fig-2' },
    ] as any);
    vi.mocked(prisma.job.update).mockResolvedValue({} as any);
  });

  it('returns the reused result and zeroes aiAnalysisStats when every current issue already has a fresh suggestion', async () => {
    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toEqual({
      analyzed: 2,
      skipped: 0,
      colorContrastMode: expect.any(String),
      altTextMode: expect.any(String),
      linkTextMode: expect.any(String),
      bookmarkMode: expect.any(String),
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

  it('returns null when one current issue has no matching AiAnalysis row -- one gap disqualifies the whole round', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueFingerprint: 'FIGURE-NO-ALT:fig-1' },
      // fig-2's own row is missing entirely.
    ] as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
    expect(prisma.job.update).not.toHaveBeenCalled();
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
  });

  it('returns null (falls back to a real analyzeJob call) when the lightweight parse itself throws', async () => {
    vi.mocked(pdfParserService.parseBuffer).mockRejectedValue(new Error('parse failed'));

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result).toBeNull();
  });

  it('downgrades altTextMode to guidance-only for an untagged PDF, same as analyzeJob itself would', async () => {
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);

    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1');

    expect(result?.altTextMode).toBe('guidance-only');
  });

  it('respects session overrides the same way analyzeJob does', async () => {
    const result = await aiAnalysisService.tryReuseFreshAnalysis('job-1', 'tenant-1', { colorContrastMode: 'disabled' });

    expect(result?.colorContrastMode).toBe('disabled');
  });
});
