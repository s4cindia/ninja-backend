/**
 * B4 endpoints: GET returns the gate; POST (retry/regenerate) answers 202
 * started, 422 EPUB_GENERATION_BLOCKED (not requested / not certified), or
 * 501 EPUB_CONVERTER_NOT_AVAILABLE (Phase 0). Certifying requests a build.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../../src/types/authenticated-request';

vi.mock('../../../src/services/epub-from-pdf/epub-generation.service', () => ({
  getEpubGenerationState: vi.fn(),
  requestEpubGeneration: vi.fn(),
  requestEpubGenerationSafely: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/certification/certification.service', () => ({
  certifyJob: vi.fn(),
  revokeCertification: vi.fn(),
  getCertificationState: vi.fn(),
}));

import {
  getEpubGenerationState,
  requestEpubGeneration,
  requestEpubGenerationSafely,
  type EpubGenerationState,
} from '../../../src/services/epub-from-pdf/epub-generation.service';
import { certifyJob } from '../../../src/services/certification/certification.service';
import { epubGenerationController } from '../../../src/controllers/epub-generation.controller';
import { certificationController } from '../../../src/controllers/certification.controller';

const NO_CONVERTER = { code: 'CONVERTER_NOT_AVAILABLE', message: 'EPUB generation is not available yet.' } as const;
const NOT_CERTIFIED = { code: 'NOT_CERTIFIED', message: 'Certify the remediated PDF first.' } as const;

function state(blockers: EpubGenerationState['blockers']): EpubGenerationState {
  return { requested: true, certificationId: 'cert-1', converterAvailable: false, canGenerate: blockers.length === 0, blockers };
}

function req(body: unknown = {}): AuthenticatedRequest {
  return { params: { jobId: 'job-1' }, user: { id: 'user-1', tenantId: 'tenant-1' }, body } as unknown as AuthenticatedRequest;
}

function res() {
  const r = { status: vi.fn(), json: vi.fn() };
  r.status.mockReturnValue(r);
  r.json.mockReturnValue(r);
  return r as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

beforeEach(() => vi.clearAllMocks());

describe('EpubGenerationController', () => {
  it('GET returns the gate state', async () => {
    vi.mocked(getEpubGenerationState).mockResolvedValue(state([NO_CONVERTER]));
    const r = res();
    await epubGenerationController.getState(req(), r);
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ success: true, data: state([NO_CONVERTER]) });
  });

  it('POST answers 202 when a build started', async () => {
    vi.mocked(requestEpubGeneration).mockResolvedValue({ started: true, state: state([]) });
    const r = res();
    await epubGenerationController.generate(req(), r);
    expect(requestEpubGeneration).toHaveBeenCalledWith('job-1', 'manual', 'user-1');
    expect(r.status).toHaveBeenCalledWith(202);
  });

  it('POST answers 422 with the gate blockers when not requested or not certified', async () => {
    vi.mocked(requestEpubGeneration).mockResolvedValue({ started: false, state: state([NOT_CERTIFIED, NO_CONVERTER]) });
    const r = res();
    await epubGenerationController.generate(req(), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(r.json.mock.calls[0][0].error).toMatchObject({ code: 'EPUB_GENERATION_BLOCKED', details: { blockers: [NOT_CERTIFIED] } });
  });

  it('POST answers 501 when only the converter is missing (Phase 0)', async () => {
    vi.mocked(requestEpubGeneration).mockResolvedValue({ started: false, state: state([NO_CONVERTER]) });
    const r = res();
    await epubGenerationController.generate(req(), r);
    expect(r.status).toHaveBeenCalledWith(501);
    expect(r.json.mock.calls[0][0].error.code).toBe('EPUB_CONVERTER_NOT_AVAILABLE');
  });
});

describe('certify requests an EPUB build', () => {
  const body = {
    attestations: { allAcrobatChecksRun: true, altTextReviewedEveryFigure: true, readingOrderSpotChecked: true, bookmarksAndTitleChecked: true },
    acrobatWaivers: [], pacPdfUaErrors: 0, pacWaivers: [],
  };

  it('after a successful certification', async () => {
    vi.mocked(certifyJob).mockResolvedValue({ id: 'cert-1' } as never);
    const r = res();
    await certificationController.certify(req(body), r);
    expect(r.status).toHaveBeenCalledWith(201);
    expect(requestEpubGenerationSafely).toHaveBeenCalledWith('job-1', 'certification', 'user-1');
  });

  it('not when certification fails', async () => {
    vi.mocked(certifyJob).mockRejectedValue(new Error('boom'));
    await certificationController.certify(req(body), res());
    expect(requestEpubGenerationSafely).not.toHaveBeenCalled();
  });
});
