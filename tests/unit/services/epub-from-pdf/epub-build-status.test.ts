import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ build: vi.fn(), job: vi.fn(), loadFile: vi.fn(), readFile: vi.fn() }));
vi.mock('../../../../src/lib/prisma', () => ({
  default: { epubBuild: { findFirst: db.build }, job: { findUnique: db.job } },
}));
vi.mock('../../../../src/services/epub/epub-audit-job.service', () => ({ loadEpubAuditFile: db.loadFile, readFileBuffer: db.readFile }));
import { createHash } from 'crypto';
const EPUB_BYTES = Buffer.from('PK audited epub');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

import { checksVerdict, epubBuildStatusProvider } from '../../../../src/services/epub-from-pdf/epub-build-status';

const passing = {
  auditedFileSha256: sha(EPUB_BYTES),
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

  it('treats an audit that does not record the bytes it checked as stale (re-audit)', () => {
    const stale: Record<string, unknown> = { ...passing };
    delete stale.auditedFileSha256;
    expect(checksVerdict('COMPLETED', stale)).toEqual({
      checksPassed: false, problem: { code: 'EPUB_CHANGED_SINCE_AUDIT', message: 'EPUB changed since audit; re-audit it before release.' },
    });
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
    db.job.mockResolvedValue({ id: 'epub-job-1', status: 'COMPLETED', output: passing, input: { fileId: 'file-1' } });

    expect(await epubBuildStatusProvider.getBuildStatus('pdf-1', 'cert-1')).toEqual({ checksPassed: true });
    expect(db.build).toHaveBeenCalledWith({
      where: { pdfJobId: 'pdf-1', certificationId: 'cert-1', status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
      select: { epubJobId: true },
    });
    expect(db.job).toHaveBeenCalledWith({ where: { id: 'epub-job-1' }, select: { id: true, status: true, output: true, input: true } });
  });

  it('answers "not built" when no build for that certification succeeded', async () => {
    db.build.mockResolvedValue(null);
    expect(await epubBuildStatusProvider.getBuildStatus('pdf-1', 'cert-1')).toBeNull();
  });
});

describe('epubBuildStatusProvider.loadReleasableEpub', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.build.mockResolvedValue({ epubJobId: 'epub-job-1' });
    db.job.mockResolvedValue({ id: 'epub-job-1', status: 'COMPLETED', output: passing, input: { fileId: 'file-1' } });
    db.loadFile.mockResolvedValue({ id: 'file-1', originalName: 'Book.epub', storageType: 'S3', storagePath: 'uploads/t/1-Book.epub', path: null });
    db.readFile.mockResolvedValue(EPUB_BYTES);
  });

  it('returns the stored EPUB when its bytes are the ones the audit checked', async () => {
    expect(await epubBuildStatusProvider.loadReleasableEpub!('pdf-1', 'cert-1')).toEqual({
      epub: { bytes: EPUB_BYTES, fileName: 'Book.epub', epubJobId: 'epub-job-1', sourceFileId: 'file-1' },
    });
    expect(db.loadFile).toHaveBeenCalledWith('file-1');
  });

  it('refuses a stored file that changed since the audit', async () => {
    db.readFile.mockResolvedValue(Buffer.from('PK edited after the audit'));
    expect(await epubBuildStatusProvider.loadReleasableEpub!('pdf-1', 'cert-1'))
      .toEqual({ problem: { code: 'EPUB_CHANGED_SINCE_AUDIT', message: 'EPUB changed since audit; re-audit it before release.' } });
  });

  it('passes on the problem from the checks, and "not built" when nothing was built', async () => {
    db.job.mockResolvedValue({ id: 'epub-job-1', status: 'COMPLETED', output: { ...passing, aceRun: { status: 'not-run', reason: 'timeout' } }, input: { fileId: 'file-1' } });
    expect(await epubBuildStatusProvider.loadReleasableEpub!('pdf-1', 'cert-1')).toMatchObject({ problem: { code: 'ACE_NOT_RUN' } });
    expect(db.readFile).not.toHaveBeenCalled();

    db.build.mockResolvedValue(null);
    expect(await epubBuildStatusProvider.loadReleasableEpub!('pdf-1', 'cert-1')).toMatchObject({ problem: { code: 'EPUB_NOT_BUILT' } });
  });
});
