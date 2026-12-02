/**
 * 5a-2: POST /epub/job/:jobId/reaudit queues the re-audit on the worker and
 * waits up to 20 s; a quick one answers as before, a longer one answers 202
 * with its reauditJobId, polled at GET /epub/job/:jobId/reaudit/:reauditJobId.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Response } from 'express';

const svc = vi.hoisted(() => ({ start: vi.fn(), state: vi.fn() }));
vi.mock('../../../src/services/epub/epub-audit-job.service', () => ({
  enqueueEpubAudit: vi.fn(),
  startEpubReaudit: svc.start,
  getEpubReauditState: svc.state,
}));
vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../src/lib/prisma', () => ({ default: {} }));

import { epubController } from '../../../src/controllers/epub.controller';
import type { AuthenticatedRequest } from '../../../src/types/authenticated-request';

const COMPARISON = {
  originalIssues: 5, newIssues: 1, resolved: 4, stillPending: 1, verifiedTasks: [],
  newIssuesFound: [{ code: 'NEW-1', message: 'm', severity: 'minor' }],
  coverage: { totalFiles: 3 }, score: 81, scoreComplete: false, scoreIncompleteReason: 'Ace not run (timeout)',
};

function response() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response;
}
const post = (res: Response, file: unknown = { buffer: Buffer.from('PK'), originalname: 'b.epub' }) =>
  epubController.reauditEpub({ params: { jobId: 'src-1' }, file, user: { id: 'u-1', tenantId: 't-1' } } as unknown as AuthenticatedRequest, res);
const body = (res: Response) => vi.mocked(res.json).mock.calls[0][0] as Record<string, unknown> & { data: Record<string, unknown> };

beforeEach(() => {
  vi.clearAllMocks();
  svc.start.mockResolvedValue({ reauditJobId: 'reaudit-1' });
});
afterEach(() => vi.useRealTimers());

describe('POST /epub/job/:jobId/reaudit', () => {
  it('answers with the same payload as before when the worker finishes within the wait, plus the score and its completeness', async () => {
    svc.state.mockResolvedValueOnce({ status: 'QUEUED' }).mockResolvedValueOnce({ status: 'COMPLETED', result: COMPARISON });
    vi.useFakeTimers();
    const res = response();
    const done = post(res);
    await vi.advanceTimersByTimeAsync(1000);
    await done;

    expect(svc.start).toHaveBeenCalledWith('src-1', { buffer: Buffer.from('PK'), originalname: 'b.epub' });
    expect(res.status).not.toHaveBeenCalled();
    expect(body(res)).toMatchObject({
      success: false, // as before: success means "fully compliant"
      errorCode: 'REMEDIATION_INCOMPLETE',
      data: {
        reauditJobId: 'reaudit-1', status: 'COMPLETED',
        originalIssues: 5, fixedIssues: 4, newIssues: 1, remainingIssues: 1, auditCoverage: { totalFiles: 3 },
        remainingIssuesList: COMPARISON.newIssuesFound,
        score: 81, scoreComplete: false, scoreIncompleteReason: 'Ace not run (timeout)',
      },
    });
  });

  it('answers 202 with the reauditJobId and poll URL after 20 s if the re-audit is still running', async () => {
    svc.state.mockResolvedValue({ status: 'PROCESSING' });
    vi.useFakeTimers();
    const res = response();
    const done = post(res);
    await vi.advanceTimersByTimeAsync(21_000);
    await done;

    expect(res.status).toHaveBeenCalledWith(202);
    expect(body(res).data).toEqual({ reauditJobId: 'reaudit-1', status: 'PROCESSING', pollUrl: '/api/v1/epub/job/src-1/reaudit/reaudit-1' });
  });

  it('reports a failed re-audit, and a missing upload', async () => {
    svc.state.mockResolvedValue({ status: 'FAILED', error: 'Original remediation plan not found' });
    const res = response();
    await post(res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(body(res)).toMatchObject({ success: false, error: 'Original remediation plan not found' });

    const noFile = response();
    await post(noFile, null);
    expect(noFile.status).toHaveBeenCalledWith(400);
    expect(svc.start).toHaveBeenCalledTimes(1);
  });
});

describe('GET /epub/job/:jobId/reaudit/:reauditJobId', () => {
  const get = (res: Response) =>
    epubController.getReauditResult({ params: { jobId: 'src-1', reauditJobId: 'reaudit-1' } } as unknown as AuthenticatedRequest, res);

  it('returns the result once completed, 202 while running, 404 for a re-audit of another job', async () => {
    svc.state.mockResolvedValueOnce({ status: 'COMPLETED', result: { ...COMPARISON, newIssues: 0, newIssuesFound: [] } });
    const done = response();
    await get(done);
    expect(body(done)).toMatchObject({ success: true, data: { status: 'COMPLETED', fixedIssues: 4, remainingIssues: 0 } });
    expect(svc.state).toHaveBeenCalledWith('src-1', 'reaudit-1');

    svc.state.mockResolvedValueOnce({ status: 'QUEUED' });
    const running = response();
    await get(running);
    expect(running.status).toHaveBeenCalledWith(202);

    svc.state.mockResolvedValueOnce(null);
    const missing = response();
    await get(missing);
    expect(missing.status).toHaveBeenCalledWith(404);
  });
});
