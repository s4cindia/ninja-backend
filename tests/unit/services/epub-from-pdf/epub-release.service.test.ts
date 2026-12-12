/**
 * B5 Team Leader release: who may release (owner's Team Leader or ADMIN,
 * never the certifier), what it needs (requested, certified, ISBN, a built
 * and checked EPUB, the checklist), when a recorded release stops
 * holding (certification no longer active, ISBN changed), and the
 * JobEpubReleaseEvent history written with every release and withdrawal.
 * Synthetic data only; ISBNs are synthetic checksum-valid ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    jobEpubReleaseEvent: { create: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));
vi.mock('../../../../src/utils/team-roster', () => ({ isTeamLeaderOfExecutive: vi.fn() }));
vi.mock('../../../../src/utils/authorization', () => ({ canTakeTeamLeaderAction: vi.fn() }));
vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(),
}));
vi.mock('../../../../src/services/certification/certification.service', () => ({
  getCertificationState: vi.fn(),
}));
// 5b-3: the claim stamp, EPUBCheck on the stamped file, and storing it.
vi.mock('../../../../src/services/epub-from-pdf/epub-accessibility-stamp', async (orig) => {
  const actual = await orig<typeof import('../../../../src/services/epub-from-pdf/epub-accessibility-stamp')>();
  return {
    ...actual,
    stampAccessibilityClaim: vi.fn(async () => Buffer.from('PK stamped epub')),
    // PR G: the cover image in the audited EPUB.
    coverImageSha256: vi.fn(async () => 'cover-sha'),
  };
});
// PR G: the confirmed cover, and whether it is the built one.
vi.mock('../../../../src/services/epub-from-pdf/epub-cover.service', () => ({
  coverBuildProblem: vi.fn(async () => null),
  storedCover: vi.fn(async () => ({ fileId: 'cover-file-1', sha256: 'cover-sha' })),
}));
vi.mock('../../../../src/services/epub/epub-audit.service', () => ({
  epubAuditService: { checkEpubFile: vi.fn() },
}));
// PR F: Ace re-runs on the stamped file.
vi.mock('../../../../src/services/epub/ace-client.service', () => ({ runAce: vi.fn() }));
vi.mock('../../../../src/services/epub-from-pdf/epub-build.service', () => ({
  storeEpubFile: vi.fn(async () => ({ id: 'released-file-1' })),
}));

import prisma from '../../../../src/lib/prisma';
import { isTeamLeaderOfExecutive } from '../../../../src/utils/team-roster';
import { canTakeTeamLeaderAction } from '../../../../src/utils/authorization';
import { getEffectiveAiRemediationConfig } from '../../../../src/services/pdf/ai-remediation-tenant-config.service';
import { getCertificationState } from '../../../../src/services/certification/certification.service';
import { coverImageSha256, stampAccessibilityClaim, EpubStampError } from '../../../../src/services/epub-from-pdf/epub-accessibility-stamp';
import { coverBuildProblem } from '../../../../src/services/epub-from-pdf/epub-cover.service';
import { epubAuditService } from '../../../../src/services/epub/epub-audit.service';
import { storeEpubFile } from '../../../../src/services/epub-from-pdf/epub-build.service';
import { runAce } from '../../../../src/services/epub/ace-client.service';
import { createHash } from 'crypto';
import {
  getEpubReleaseState,
  releaseEpub,
  setEpubBuildStatusProvider,
  withdrawEpubRelease,
} from '../../../../src/services/epub-from-pdf/epub-release.service';

const ISBN = '9780306406157';
const OTHER_ISBN = '9781861972712';
const LEADER = { id: 'leader-1' };
const CHECKLIST = { aceReportReviewed: true, epubSpotChecked: true, accessibilityMetadataChecked: true, isbnIsEpubEdition: true };

const findJob = vi.mocked(prisma.job.findUnique);
const updateJob = vi.mocked(prisma.job.update);
const createEvent = vi.mocked(prisma.jobEpubReleaseEvent.create);
const findEvents = vi.mocked(prisma.jobEpubReleaseEvent.findMany);

function job(over: Record<string, unknown> = {}) {
  return {
    id: 'job-1', type: 'PDF_ACCESSIBILITY', tenantId: 'tenant-1', userId: 'exec-1',
    produceAccessibleEpub: true, epubIsbn: ISBN,
    epubReleasedById: null, epubReleasedAt: null, epubReleaseCertificationId: null, epubReleasedIsbn: null,
    epubReleaseChecklist: null,
    epubPublicationConfirmedAt: new Date(0), epubHazardsConfirmedAt: new Date(0),
    epubCoverConfirmedAt: new Date(0), epubCoverFileId: 'cover-file-1',
    epubCreators: ['Ada Example'], epubPublisher: 'Example Press', epubAccessibilityHazards: ['none'], epubAccessibilitySummary: null,
    ...over,
  };
}

const AUDITED_EPUB = { bytes: Buffer.from('PK audited epub'), fileName: 'Book.epub', epubJobId: 'epub-job-1', sourceFileId: 'file-1' };
const STAMPED_SHA = createHash('sha256').update(Buffer.from('PK stamped epub')).digest('hex');

function given({
  jobOver = {} as Record<string, unknown>,
  certifiedById = 'exec-1' as string | null,
  built = { checksPassed: true } as { checksPassed: boolean; problem?: { code: string; message: string } } | null,
  releaseRequired = true,
  organisation = 'Example Certifiers Ltd' as string | null,
  credential = null as string | null,
  releasable = { epub: AUDITED_EPUB } as Record<string, unknown>,
} = {}) {
  findJob.mockResolvedValue(job(jobOver) as never);
  vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({
    epubFromPdfDefault: false, epubTlReleaseRequired: releaseRequired,
    epubCertifyingOrganisation: organisation, epubCertifierCredential: credential,
  } as never);
  vi.mocked(getCertificationState).mockResolvedValue({
    active: certifiedById ? { id: 'cert-1', certifiedById } : null, history: [],
  } as never);
  setEpubBuildStatusProvider({
    getBuildStatus: vi.fn().mockResolvedValue(built),
    loadReleasableEpub: vi.fn().mockResolvedValue(releasable),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isTeamLeaderOfExecutive).mockImplementation(async (leader, exec) => leader === 'leader-1' && exec === 'exec-1');
  updateJob.mockResolvedValue({} as never);
  createEvent.mockResolvedValue({} as never);
  findEvents.mockResolvedValue([] as never);
  vi.mocked(epubAuditService.checkEpubFile).mockResolvedValue({ isValid: true, epubVersion: '3.3', errors: [], warnings: [], fatalErrors: [] } as never);
  vi.mocked(runAce).mockResolvedValue({ status: 'ran', durationMs: 5, result: { score: 100, violations: [], metadata: {}, outlines: {} } } as never);
});
afterEach(() => setEpubBuildStatusProvider(null));

const codes = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e) => e);
  return (err?.details?.problems ?? []).map((x: { code: string }) => x.code);
};

describe('releaseEpub', () => {
  it("records the owner's Team Leader's release against the certification and ISBN", async () => {
    given();
    await releaseEpub('job-1', LEADER, { checklist: CHECKLIST, notes: ' Spot-checked ch. 1-3 ' });

    expect(updateJob).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        epubReleasedById: 'leader-1',
        epubReleaseCertificationId: 'cert-1',
        epubReleasedIsbn: ISBN,
        epubReleaseChecklist: { ...CHECKLIST, notes: 'Spot-checked ch. 1-3' },
        epubReleasedFileId: 'released-file-1',
        epubReleasedSha256: STAMPED_SHA,
      }),
    });
    // ...and the same release, in the history, in one transaction.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(createEvent).toHaveBeenCalledWith({
      data: {
        jobId: 'job-1', type: 'released', userId: 'leader-1', at: expect.any(Date),
        certificationId: 'cert-1', isbn: ISBN, checklist: { ...CHECKLIST, notes: 'Spot-checked ch. 1-3' },
        releasedFileId: 'released-file-1', releasedSha256: STAMPED_SHA,
      },
    });
  });

  it('stamps the audited EPUB with the claim and certifying organisation, re-checks it and stores it (5b-3)', async () => {
    given({ credential: 'Cert #42' });
    await releaseEpub('job-1', LEADER, { checklist: CHECKLIST });

    expect(stampAccessibilityClaim).toHaveBeenCalledWith(AUDITED_EPUB.bytes, {
      conformsTo: 'EPUB Accessibility 1.1 - WCAG 2.2 Level AA',
      certifiedBy: 'Example Certifiers Ltd',
      certifierCredential: 'Cert #42',
      modified: expect.any(Date),
    }, { creators: ['Ada Example'], publisher: 'Example Press', hazards: ['none'], summaryOverride: null });
    // PR F: Ace on the stamped bytes.
    expect(runAce).toHaveBeenCalledWith(Buffer.from('PK stamped epub'), 'Book.epub');
    expect(epubAuditService.checkEpubFile).toHaveBeenCalledWith(expect.stringMatching(/released\.epub$/));
    expect(storeEpubFile).toHaveBeenCalledWith('tenant-1', 'Book.epub', Buffer.from('PK stamped epub'), {
      sourcePdfJobId: 'job-1', epubJobId: 'epub-job-1', sourceFileId: 'file-1', releasedById: 'leader-1',
    });
  });

  it('is blocked until an admin sets the certifying organisation', async () => {
    given({ organisation: null });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['CERTIFYING_ORGANISATION_MISSING']);
    given({ organisation: '   ' });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['CERTIFYING_ORGANISATION_MISSING']);
    expect(stampAccessibilityClaim).not.toHaveBeenCalled();
  });

  it('is blocked when the EPUB changed since its audit, and stamps nothing', async () => {
    given({ releasable: { problem: { code: 'EPUB_CHANGED_SINCE_AUDIT', message: 'EPUB changed since audit; re-audit it before release.' } } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_CHANGED_SINCE_AUDIT']);
    expect(stampAccessibilityClaim).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it('is blocked, and records nothing, when EPUBCheck finds errors in the stamped EPUB', async () => {
    given();
    vi.mocked(epubAuditService.checkEpubFile).mockResolvedValue({
      isValid: false, epubVersion: '3.3', warnings: [], fatalErrors: [],
      errors: [{ severity: 'error', message: 'RSC-005: Error while parsing file' }],
    } as never);
    const error = await releaseEpub('job-1', LEADER, { checklist: CHECKLIST }).catch((e) => e);
    expect(error.details.problems).toEqual([{ code: 'RELEASED_EPUB_INVALID', message: expect.stringContaining('RSC-005') }]);
    expect(storeEpubFile).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it('is blocked, and records nothing, when Ace fails or finds serious violations in the stamped EPUB (PR F)', async () => {
    given();
    vi.mocked(runAce).mockResolvedValueOnce({ status: 'not-run', reason: 'timeout', message: 'timed out', durationMs: 1 } as never);
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['RELEASED_EPUB_ACE_NOT_RUN']);
    vi.mocked(runAce).mockResolvedValueOnce({
      status: 'ran', durationMs: 1,
      result: { score: 50, violations: [{ rule: 'metadata-accessmode', impact: 'serious' }, { rule: 'x', impact: 'minor' }], metadata: {}, outlines: {} },
    } as never);
    const error = await releaseEpub('job-1', LEADER, { checklist: CHECKLIST }).catch((e) => e);
    expect(error.details.problems).toEqual([{ code: 'RELEASED_EPUB_ACE_VIOLATIONS', message: expect.stringContaining('1 critical or serious violation(s)') }]);
    expect(storeEpubFile).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it('passes the operator\'s summary as typed, and refuses hazards confirmed as "unknown" (PR F)', async () => {
    given({ jobOver: { epubAccessibilitySummary: '  An invented summary.  ' } });
    await releaseEpub('job-1', LEADER, { checklist: CHECKLIST });
    expect(vi.mocked(stampAccessibilityClaim).mock.calls[0][2]).toMatchObject({ summaryOverride: 'An invented summary.' });
    given({ jobOver: { epubAccessibilityHazards: ['unknown'] } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['HAZARDS_UNKNOWN']);
  });

  it('is blocked when the claim cannot be written', async () => {
    given();
    vi.mocked(stampAccessibilityClaim).mockRejectedValueOnce(new EpubStampError('OPF_NOT_FOUND', 'The EPUB has no package document.'));
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_STAMP_FAILED']);
  });

  it('cannot release without a provider that loads the audited EPUB', async () => {
    given();
    setEpubBuildStatusProvider({ getBuildStatus: vi.fn().mockResolvedValue({ checksPassed: true }) });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_NOT_BUILT']);
  });

  it('requires the ISBN item of the checklist', async () => {
    given();
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: { ...CHECKLIST, isbnIsEpubEdition: false } })))
      .toEqual(['CHECKLIST_INCOMPLETE']);
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('lets an ADMIN release', async () => {
    given();
    await releaseEpub('job-1', { id: 'admin-1', role: 'ADMIN' }, { checklist: CHECKLIST });
    expect(updateJob).toHaveBeenCalled();
  });

  it('refuses the certifier, ADMIN included', async () => {
    given({ certifiedById: 'admin-1' });
    expect(await codes(releaseEpub('job-1', { id: 'admin-1', role: 'ADMIN' }, { checklist: CHECKLIST }))).toEqual(['SAME_AS_CERTIFIER']);
    expect(updateJob).not.toHaveBeenCalled();
    expect(createEvent).not.toHaveBeenCalled();
  });

  it("refuses the job owner and another team's leader (not the owner's Team Leader)", async () => {
    given({ certifiedById: 'leader-1' });
    expect(await codes(releaseEpub('job-1', { id: 'exec-1' }, { checklist: CHECKLIST }))).toEqual(['NOT_TEAM_LEADER']);
    expect(await codes(releaseEpub('job-1', { id: 'leader-2' }, { checklist: CHECKLIST }))).toEqual(['NOT_TEAM_LEADER']);
  });

  it('reports every unmet rule together', async () => {
    given({ jobOver: { produceAccessibleEpub: false, epubIsbn: null }, certifiedById: null });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: { ...CHECKLIST, epubSpotChecked: false } })))
      .toEqual(['NOT_REQUESTED', 'NOT_CERTIFIED', 'ISBN_MISSING', 'CHECKLIST_INCOMPLETE']);
  });

  it('needs the creators/publisher and the hazards confirmed (PR E)', async () => {
    given({ jobOver: { epubPublicationConfirmedAt: null, epubHazardsConfirmedAt: null } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['PUBLICATION_NOT_CONFIRMED', 'HAZARDS_NOT_CONFIRMED']);
    given({ jobOver: { epubHazardsConfirmedAt: null } });
    expect((await getEpubReleaseState('job-1', LEADER)).blockers.map((b) => b.code)).toEqual(['HAZARDS_NOT_CONFIRMED']);
  });

  it('needs the cover confirmed, and the confirmed cover in the built EPUB (PR G)', async () => {
    given({ jobOver: { epubCoverConfirmedAt: null } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['COVER_NOT_CONFIRMED']);

    given();
    vi.mocked(coverBuildProblem).mockResolvedValueOnce({ code: 'COVER_NOT_IN_BUILD', message: 'rebuild' });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['COVER_NOT_IN_BUILD']);
    expect(vi.mocked(coverBuildProblem).mock.calls[0][1]).toBe('cert-1');

    // The build's record agrees, but the audited EPUB's own cover image doesn't: nothing is stamped.
    given();
    vi.mocked(coverImageSha256).mockResolvedValueOnce('another-sha');
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['COVER_NOT_IN_BUILD']);
    vi.mocked(coverImageSha256).mockResolvedValueOnce(null);
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['COVER_NOT_IN_BUILD']);
    expect(stampAccessibilityClaim).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it('needs a built EPUB whose checks passed (none exists in Phase 0)', async () => {
    given({ built: null });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_NOT_BUILT']);

    setEpubBuildStatusProvider(null);
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_NOT_BUILT']);

    given({ built: { checksPassed: false } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['EPUB_CHECKS_NOT_PASSED']);
  });

  it('shows the build-status provider reason, e.g. Ace not run (5b-2)', async () => {
    given({ built: { checksPassed: false, problem: { code: 'ACE_NOT_RUN', message: 'Ace did not run on the EPUB (timeout).' } } });
    expect(await codes(releaseEpub('job-1', LEADER, { checklist: CHECKLIST }))).toEqual(['ACE_NOT_RUN']);
  });

  it('asks the build-status seam about the active certification', async () => {
    given();
    const getBuildStatus = vi.fn().mockResolvedValue({ checksPassed: true });
    const loadReleasableEpub = vi.fn().mockResolvedValue({ epub: AUDITED_EPUB });
    setEpubBuildStatusProvider({ getBuildStatus, loadReleasableEpub });
    await releaseEpub('job-1', LEADER, { checklist: CHECKLIST });
    expect(getBuildStatus).toHaveBeenCalledWith('job-1', 'cert-1');
    expect(loadReleasableEpub).toHaveBeenCalledWith('job-1', 'cert-1');
  });

  it('refuses a second release while one still holds, but replaces one that no longer does', async () => {
    const released = { epubReleasedById: 'leader-1', epubReleasedAt: new Date(), epubReleaseCertificationId: 'cert-1', epubReleasedIsbn: ISBN };
    given({ jobOver: released });
    await expect(releaseEpub('job-1', LEADER, { checklist: CHECKLIST })).rejects.toMatchObject({ code: 'ALREADY_RELEASED' });

    given({ jobOver: { ...released, epubReleaseCertificationId: 'cert-0' } });
    await releaseEpub('job-1', LEADER, { checklist: CHECKLIST });
    expect(updateJob).toHaveBeenCalled();
  });

  it('refuses a non-PDF job', async () => {
    given({ jobOver: { type: 'EPUB_ACCESSIBILITY' } });
    await expect(releaseEpub('job-1', LEADER, { checklist: CHECKLIST })).rejects.toMatchObject({ code: 'NOT_A_PDF_JOB' });
  });
});

describe('getEpubReleaseState', () => {
  const released = { epubReleasedById: 'leader-1', epubReleasedAt: new Date('2026-11-29T10:00:00Z'), epubReleaseCertificationId: 'cert-1', epubReleasedIsbn: ISBN };

  it('reports a holding release, with the released file and its hash, and the tenant setting', async () => {
    given({ jobOver: { ...released, epubReleasedFileId: 'released-file-1', epubReleasedSha256: STAMPED_SHA }, releaseRequired: false });
    await expect(getEpubReleaseState('job-1', LEADER)).resolves.toMatchObject({
      required: false, released: true, invalidReason: null, viewerCanRelease: false, blockers: [],
      release: { releasedById: 'leader-1', certificationId: 'cert-1', isbn: ISBN, fileId: 'released-file-1', sha256: STAMPED_SHA },
    });
  });

  it('lists the missing certifying organisation among the blockers', async () => {
    given({ organisation: null });
    const state = await getEpubReleaseState('job-1', LEADER);
    expect(state.blockers.map((b) => b.code)).toContain('CERTIFYING_ORGANISATION_MISSING');
    expect(state.viewerCanRelease).toBe(false);
  });

  it('marks a release invalid once its certification is no longer active (the PDF changed)', async () => {
    given({ jobOver: { ...released, epubReleaseCertificationId: 'cert-0' } });
    const state = await getEpubReleaseState('job-1', LEADER);
    expect(state.released).toBe(false);
    expect(state.invalidReason).toMatch(/no longer active/);
  });

  it('marks a release invalid once the ISBN changed', async () => {
    given({ jobOver: { ...released, epubIsbn: OTHER_ISBN } });
    const state = await getEpubReleaseState('job-1', LEADER);
    expect(state.released).toBe(false);
    expect(state.invalidReason).toMatch(/ISBN changed/);
  });

  it("says what stops this viewer: Phase 0 has no built EPUB", async () => {
    given({ built: null });
    const state = await getEpubReleaseState('job-1', LEADER);
    expect(state.viewerCanRelease).toBe(false);
    expect(state.blockers.map((b) => b.code)).toEqual(['EPUB_NOT_BUILT']);
  });

  it('returns the release history, newest first', async () => {
    given({ jobOver: released });
    const events = [
      { type: 'released', userId: 'leader-1', at: new Date('2026-11-29T10:00:00Z'), certificationId: 'cert-1', isbn: ISBN, checklist: CHECKLIST, reason: null },
      { type: 'withdrawn', userId: 'leader-1', at: new Date('2026-11-29T09:00:00Z'), certificationId: 'cert-0', isbn: OTHER_ISBN, checklist: null, reason: 'Wrong ISBN' },
    ];
    findEvents.mockResolvedValue(events as never);

    const state = await getEpubReleaseState('job-1', LEADER);

    expect(findEvents).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: 'job-1' }, orderBy: { at: 'desc' } }));
    expect(state.history).toEqual(events);
  });

  it('lets a viewer who passes the withdraw rule withdraw a recorded release, valid or not', async () => {
    vi.mocked(canTakeTeamLeaderAction).mockResolvedValue(true);
    given({ jobOver: released });
    await expect(getEpubReleaseState('job-1', { id: 'exec-1', tenantId: 'tenant-1' })).resolves.toMatchObject({ viewerCanWithdraw: true });
    expect(canTakeTeamLeaderAction).toHaveBeenCalledWith('job-1', { id: 'exec-1', tenantId: 'tenant-1' });

    given({ jobOver: { ...released, epubReleaseCertificationId: 'cert-0' } });
    await expect(getEpubReleaseState('job-1', LEADER)).resolves.toMatchObject({ released: false, viewerCanWithdraw: true });
  });

  it('does not let a viewer the withdraw route refuses withdraw', async () => {
    vi.mocked(canTakeTeamLeaderAction).mockResolvedValue(false);
    given({ jobOver: released });
    await expect(getEpubReleaseState('job-1', { id: 'viewer-1', tenantId: 'tenant-1' })).resolves.toMatchObject({ viewerCanWithdraw: false });
  });

  it('offers no withdraw when nothing is released', async () => {
    vi.mocked(canTakeTeamLeaderAction).mockResolvedValue(true);
    given();
    await expect(getEpubReleaseState('job-1', LEADER)).resolves.toMatchObject({ viewerCanWithdraw: false });
    expect(canTakeTeamLeaderAction).not.toHaveBeenCalled();
  });

  it('lets the viewer release once everything holds', async () => {
    given();
    await expect(getEpubReleaseState('job-1', LEADER)).resolves.toMatchObject({ viewerCanRelease: true, blockers: [] });
  });
});

describe('withdrawEpubRelease', () => {
  it('clears the recorded release', async () => {
    given({ jobOver: { epubReleasedById: 'leader-1', epubReleasedAt: new Date(), epubReleaseCertificationId: 'cert-1', epubReleasedIsbn: ISBN } });
    await withdrawEpubRelease('job-1', LEADER, 'Wrong cover image');
    expect(updateJob.mock.calls[0][0].data).toMatchObject({
      epubReleasedById: null, epubReleasedAt: null, epubReleaseCertificationId: null, epubReleasedIsbn: null,
      epubReleasedFileId: null, epubReleasedSha256: null,
    });
    // The reason is kept, with what was withdrawn.
    expect(createEvent).toHaveBeenCalledWith({
      data: {
        jobId: 'job-1', type: 'withdrawn', userId: 'leader-1',
        certificationId: 'cert-1', isbn: ISBN, reason: 'Wrong cover image',
      },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('is a 404 when nothing was released', async () => {
    given();
    await expect(withdrawEpubRelease('job-1', LEADER, 'Nothing here')).rejects.toMatchObject({ code: 'NOT_RELEASED', statusCode: 404 });
    expect(createEvent).not.toHaveBeenCalled();
  });
});
