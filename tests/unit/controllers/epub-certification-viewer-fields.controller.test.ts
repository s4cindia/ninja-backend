/**
 * The viewer fields the certification UI (EPUB-from-PDF F3) reads:
 *   - GET /pdf/:jobId/certification adds currentRemediatedSha256 and
 *     viewerCanAct;
 *   - GET /pdf/:jobId/acrobat-report adds currentRemediatedSha256 to a
 *     report (and stays null when none is attached).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../../src/types/authenticated-request';

vi.mock('../../../src/services/certification/certification.service', () => ({
  certifyJob: vi.fn(),
  revokeCertification: vi.fn(),
  getCertificationState: vi.fn(),
}));
vi.mock('../../../src/services/certification/job-acrobat-report.service', () => ({
  getJobAcrobatReportUploadUrl: vi.fn(),
  confirmJobAcrobatReportUpload: vi.fn(),
  getJobAcrobatReport: vi.fn(),
  deleteJobAcrobatReport: vi.fn(),
}));
vi.mock('../../../src/services/certification/remediated-file-hash', () => ({
  getCurrentRemediatedFileHash: vi.fn(),
}));
vi.mock('../../../src/utils/authorization', () => ({
  canTakeTeamLeaderAction: vi.fn(),
}));

import { getCertificationState } from '../../../src/services/certification/certification.service';
import { getJobAcrobatReport } from '../../../src/services/certification/job-acrobat-report.service';
import { getCurrentRemediatedFileHash } from '../../../src/services/certification/remediated-file-hash';
import { canTakeTeamLeaderAction } from '../../../src/utils/authorization';
import { certificationController } from '../../../src/controllers/certification.controller';
import { acrobatReportController } from '../../../src/controllers/acrobat-report.controller';

const SHA = 'c'.repeat(64);

function req(): AuthenticatedRequest {
  return {
    params: { jobId: 'job-1' },
    user: { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' },
  } as unknown as AuthenticatedRequest;
}

function res() {
  const r = { status: vi.fn(), json: vi.fn() };
  r.status.mockReturnValue(r);
  r.json.mockReturnValue(r);
  return r as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

beforeEach(() => vi.clearAllMocks());

describe('GET certification viewer fields', () => {
  it('adds the current remediated hash and whether the viewer can act', async () => {
    vi.mocked(getCertificationState).mockResolvedValue({ active: null, history: [] });
    vi.mocked(getCurrentRemediatedFileHash).mockResolvedValue({ sha256: SHA, fileRef: 'k' } as never);
    vi.mocked(canTakeTeamLeaderAction).mockResolvedValue(true);
    const r = res();

    await certificationController.get(req(), r);

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({
      success: true,
      data: { active: null, history: [], currentRemediatedSha256: SHA, viewerCanAct: true },
    });
    expect(canTakeTeamLeaderAction).toHaveBeenCalledWith('job-1', { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' });
  });

  it('reports a null hash when the job has no remediated PDF, and a view-only viewer', async () => {
    vi.mocked(getCertificationState).mockResolvedValue({ active: null, history: [] });
    vi.mocked(getCurrentRemediatedFileHash).mockResolvedValue(null as never);
    vi.mocked(canTakeTeamLeaderAction).mockResolvedValue(false);
    const r = res();

    await certificationController.get(req(), r);

    expect(r.json.mock.calls[0][0].data).toMatchObject({ currentRemediatedSha256: null, viewerCanAct: false });
  });
});

describe('GET acrobat-report currentRemediatedSha256', () => {
  it('adds the current hash to an attached report', async () => {
    vi.mocked(getJobAcrobatReport).mockResolvedValue({ id: 'r-1', remediatedSha256: 'a'.repeat(64), downloadUrl: 'u' } as never);
    vi.mocked(getCurrentRemediatedFileHash).mockResolvedValue({ sha256: SHA, fileRef: 'k' } as never);
    const r = res();

    await acrobatReportController.getReport(req(), r);

    expect(r.json.mock.calls[0][0]).toEqual({
      success: true,
      data: { id: 'r-1', remediatedSha256: 'a'.repeat(64), downloadUrl: 'u', currentRemediatedSha256: SHA },
    });
  });

  it('stays null, without hashing, when no report is attached', async () => {
    vi.mocked(getJobAcrobatReport).mockResolvedValue(null);
    const r = res();

    await acrobatReportController.getReport(req(), r);

    expect(r.json).toHaveBeenCalledWith({ success: true, data: null });
    expect(getCurrentRemediatedFileHash).not.toHaveBeenCalled();
  });
});
