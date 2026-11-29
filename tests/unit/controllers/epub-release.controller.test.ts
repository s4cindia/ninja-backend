/**
 * B5 release endpoints: the actor passed to the service, status codes, and
 * the 422 problem list passed through.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../../src/types/authenticated-request';
import { AppError } from '../../../src/utils/app-error';

vi.mock('../../../src/services/epub-from-pdf/epub-release.service', () => ({
  getEpubReleaseState: vi.fn(),
  releaseEpub: vi.fn(),
  withdrawEpubRelease: vi.fn(),
}));

import { getEpubReleaseState, releaseEpub, withdrawEpubRelease } from '../../../src/services/epub-from-pdf/epub-release.service';
import { epubReleaseController } from '../../../src/controllers/epub-release.controller';
import { releaseEpubSchema } from '../../../src/schemas/epub-release.schemas';

const CHECKLIST = { aceReportReviewed: true, epubSpotChecked: true, accessibilityMetadataChecked: true, isbnIsEpubEdition: true };

function req(body: unknown = {}): AuthenticatedRequest {
  return { params: { jobId: 'job-1' }, user: { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' }, body } as unknown as AuthenticatedRequest;
}

function res() {
  const r = { status: vi.fn(), json: vi.fn() };
  r.status.mockReturnValue(r);
  r.json.mockReturnValue(r);
  return r as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

beforeEach(() => vi.clearAllMocks());

describe('releaseEpubSchema', () => {
  it('needs all four checklist items, including the EPUB-edition ISBN one', () => {
    expect(releaseEpubSchema.body.safeParse({ checklist: CHECKLIST }).success).toBe(true);
    const threeItems = { aceReportReviewed: true, epubSpotChecked: true, accessibilityMetadataChecked: true };
    expect(releaseEpubSchema.body.safeParse({ checklist: threeItems }).success).toBe(false);
    expect(releaseEpubSchema.body.safeParse({ checklist: { ...CHECKLIST, isbnIsEpubEdition: false } }).success).toBe(false);
  });
});

describe('EpubReleaseController', () => {
  it('GET passes the viewer and returns the state', async () => {
    vi.mocked(getEpubReleaseState).mockResolvedValue({ released: false } as never);
    const r = res();
    await epubReleaseController.getState(req(), r);
    expect(getEpubReleaseState).toHaveBeenCalledWith('job-1', { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' });
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('POST releases with the checklist and notes (201)', async () => {
    vi.mocked(releaseEpub).mockResolvedValue({ released: true } as never);
    const r = res();
    await epubReleaseController.release(req({ checklist: CHECKLIST, notes: 'ok' }), r);
    expect(releaseEpub).toHaveBeenCalledWith('job-1', { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' }, { checklist: CHECKLIST, notes: 'ok' });
    expect(r.status).toHaveBeenCalledWith(201);
  });

  it('POST passes a 422 problem list through', async () => {
    const problems = [{ code: 'EPUB_NOT_BUILT', message: 'No EPUB has been built from the current certification yet.' }];
    vi.mocked(releaseEpub).mockRejectedValue(new AppError('blocked', 422, 'EPUB_RELEASE_BLOCKED', { problems }));
    const r = res();
    await epubReleaseController.release(req({ checklist: CHECKLIST }), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(r.json.mock.calls[0][0].error).toMatchObject({ code: 'EPUB_RELEASE_BLOCKED', details: { problems } });
  });

  it('withdraw passes the reason', async () => {
    vi.mocked(withdrawEpubRelease).mockResolvedValue();
    const r = res();
    await epubReleaseController.withdraw(req({ reason: 'Wrong cover image' }), r);
    expect(withdrawEpubRelease).toHaveBeenCalledWith('job-1', { id: 'leader-1', role: 'USER', tenantId: 'tenant-1' }, 'Wrong cover image');
    expect(r.status).toHaveBeenCalledWith(200);
  });
});
