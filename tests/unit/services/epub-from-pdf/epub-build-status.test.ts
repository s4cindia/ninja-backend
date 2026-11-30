import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ build: vi.fn(), job: vi.fn() }));
vi.mock('../../../../src/lib/prisma', () => ({
  default: { epubBuild: { findFirst: db.build }, job: { findUnique: db.job } },
}));

import { checksVerdict, epubBuildStatusProvider } from '../../../../src/services/epub-from-pdf/epub-build-status';

const passing = {
  aceRun: { status: 'ran', durationMs: 900 },
  aceResult: { violations: [{ impact: 'moderate' }, { impact: 'minor' }] },
  epubCheckResult: { errors: [], fatalErrors: [], warnings: [{}] },
};

describe('checksVerdict', () => {
  it('passes a completed audit where Ace ran, EPUBCheck is clean and Ace has nothing serious', () => {
    expect(checksVerdict('COMPLETED', passing)).toEqual({ checksPassed: true });
  });

  it.each([
    ['service-error'], ['timeout'], ['not-configured'], ['unreachable'],
  ])('never passes when Ace did not run (%s), whatever else says', (reason) => {
    const verdict = checksVerdict('COMPLETED', { ...passing, aceRun: { status: 'not-run', reason }, aceResult: null });
    expect(verdict).toMatchObject({ checksPassed: false, problem: { code: 'ACE_NOT_RUN' } });
    expect(verdict.problem!.message).toContain(reason);
  });

  it('never passes an audit from before Ace outcomes were recorded', () => {
    const legacy: Record<string, unknown> = { ...passing };
    delete legacy.aceRun;
    expect(checksVerdict('COMPLETED', legacy)).toMatchObject({ checksPassed: false, problem: { code: 'ACE_NOT_RUN' } });
  });

  it('blocks on EPUBCheck errors or fatal errors', () => {
    expect(checksVerdict('COMPLETED', { ...passing, epubCheckResult: { errors: [{}], fatalErrors: [{}] } }))
      .toMatchObject({ checksPassed: false, problem: { code: 'EPUBCHECK_ERRORS', message: expect.stringContaining('2 error') } });
  });

  it('blocks on critical or serious Ace violations', () => {
    expect(checksVerdict('COMPLETED', { ...passing, aceResult: { violations: [{ impact: 'serious' }, { impact: 'critical' }, { impact: 'minor' }] } }))
      .toMatchObject({ checksPassed: false, problem: { code: 'ACE_VIOLATIONS', message: expect.stringContaining('2 critical or serious') } });
  });

  it('waits for an unfinished audit and flags a failed one', () => {
    expect(checksVerdict('PROCESSING', null)).toMatchObject({ checksPassed: false, problem: { code: 'EPUB_AUDIT_PENDING' } });
    expect(checksVerdict('FAILED', null)).toMatchObject({ checksPassed: false, problem: { code: 'EPUB_AUDIT_FAILED' } });
  });
});

describe('epubBuildStatusProvider', () => {
  beforeEach(() => vi.clearAllMocks());

  it('judges the EPUB job of the latest successful build for that certification', async () => {
    db.build.mockResolvedValue({ epubJobId: 'epub-job-1' });
    db.job.mockResolvedValue({ status: 'COMPLETED', output: passing });

    expect(await epubBuildStatusProvider.getBuildStatus('pdf-1', 'cert-1')).toEqual({ checksPassed: true });
    expect(db.build).toHaveBeenCalledWith({
      where: { pdfJobId: 'pdf-1', certificationId: 'cert-1', status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
      select: { epubJobId: true },
    });
    expect(db.job).toHaveBeenCalledWith({ where: { id: 'epub-job-1' }, select: { status: true, output: true } });
  });

  it('answers "not built" when no build for that certification succeeded', async () => {
    db.build.mockResolvedValue(null);
    expect(await epubBuildStatusProvider.getBuildStatus('pdf-1', 'cert-1')).toBeNull();
  });
});
