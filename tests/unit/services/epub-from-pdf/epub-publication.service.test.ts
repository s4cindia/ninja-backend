/**
 * Phase 2, PRs E and G: the EPUB's publication settings (creators,
 * publisher, hazards, summary, cover, print ISBN), their prefills and
 * confirmations, and the build history. Synthetic data only; the ISBNs
 * are synthetic checksum-valid ones.
 */
import { SYNTHETIC_ISBN_A, SYNTHETIC_ISBN_B, SYNTHETIC_ISBN_B_HYPHENATED } from '../../fixtures/synthetic-isbn';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    epubBuild: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    file: { findUnique: vi.fn() },
  },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn(async () => 'https://signed.example/cover') }));
vi.mock('../../../../src/utils/team-roster', () => ({ isTeamLeaderOfExecutive: vi.fn() }));
vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(),
}));

import prisma from '../../../../src/lib/prisma';
import { isTeamLeaderOfExecutive } from '../../../../src/utils/team-roster';
import { getEffectiveAiRemediationConfig } from '../../../../src/services/pdf/ai-remediation-tenant-config.service';
import {
  buildFeatures,
  claimedAccessibilityOf,
  contentFactsOf,
  getEpubBuildState,
  getEpubMetadata,
  hazardListProblem,
  normaliseCreators,
  publicationReleaseProblems,
  updateEpubMetadata,
} from '../../../../src/services/epub-from-pdf/epub-publication.service';

const ISBN = SYNTHETIC_ISBN_A;
const PRINT_ISBN = SYNTHETIC_ISBN_B;
const LEADER = { id: 'leader-1' };
const OWNER = { id: 'exec-1' };
const ADMIN = { id: 'admin-1', role: 'ADMIN' };

const findJob = vi.mocked(prisma.job.findUnique);
const updateJob = vi.mocked(prisma.job.update);
const findBuilds = vi.mocked(prisma.epubBuild.findMany);
const findLatestBuild = vi.mocked(prisma.epubBuild.findFirst);
const findFile = vi.mocked(prisma.file.findUnique);

function job(over: Record<string, unknown> = {}) {
  return {
    id: 'job-1', type: 'PDF_ACCESSIBILITY', tenantId: 'tenant-1', userId: 'exec-1', epubIsbn: ISBN, printIsbn: null,
    product: null,
    epubCreators: null, epubPublisher: null, epubPublicationConfirmedById: null, epubPublicationConfirmedAt: null,
    epubCoverFileId: null, epubCoverSource: null, epubCoverConfirmedById: null, epubCoverConfirmedAt: null,
    epubAccessibilityHazards: null, epubHazardsConfirmedById: null, epubHazardsConfirmedAt: null,
    epubAccessibilitySummary: null,
    ...over,
  };
}

/** The job row; update() merges into it, like the database would. */
let row: Record<string, unknown>;

function given({ jobOver = {} as Record<string, unknown>, tenantPublisher = null as string | null, xmpCreators = null as string[] | null } = {}) {
  row = job(jobOver);
  findJob.mockImplementation(async () => ({ ...row }) as never);
  updateJob.mockImplementation((async ({ data }: { data: Record<string, unknown> }) => {
    for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) ? null : v;
    return { ...row };
  }) as never);
  vi.mocked(getEffectiveAiRemediationConfig).mockResolvedValue({ epubDefaultPublisher: tenantPublisher } as never);
  findBuilds.mockResolvedValue((xmpCreators ? [{ stats: { source: { xmpCreators } } }] : []) as never);
  findLatestBuild.mockResolvedValue(null as never);
  findFile.mockResolvedValue(null as never);
}

/** The latest successful build, with the cover it used (PR G). */
const builtCover = (source: 'upload' | 'pdf-page', fileId: string, sha256: string) =>
  findLatestBuild.mockResolvedValue({
    id: 'build-1', stats: { cover: { source, fileId, sha256, mediaType: 'image/png', width: 1000, height: 1600, bytes: 10 } },
  } as never);

/** Stored cover Files by id. */
const files = (byId: Record<string, string>) =>
  findFile.mockImplementation((async ({ where }: { where: { id: string } }) => byId[where.id]
    ? { id: where.id, mimeType: 'image/png', metadata: { sha256: byId[where.id], width: 1000, height: 1600 }, storagePath: `k/${where.id}`, deletedAt: null }
    : null) as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isTeamLeaderOfExecutive).mockImplementation(async (leader, exec) => leader === 'leader-1' && exec === 'exec-1');
});

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as { statusCode: number; code: string; message: string };
  }
  throw new Error('expected an error');
};

describe('hazard lists', () => {
  it('accepts coherent statements and explains incoherent ones', () => {
    expect(hazardListProblem(['none'])).toBeNull();
    expect(hazardListProblem(['unknown'])).toBeNull();
    expect(hazardListProblem(['noFlashingHazard', 'noMotionSimulationHazard', 'sound'])).toBeNull();
    expect(hazardListProblem([])).toMatch(/at least one/);
    expect(hazardListProblem(['none', 'sound'])).toMatch(/"none" cannot be combined/);
    expect(hazardListProblem(['flashing', 'noFlashingHazard'])).toMatch(/one flashing value/);
    expect(hazardListProblem(['sound', 'sound'])).toMatch(/twice/);
    expect(hazardListProblem(['loud'])).toMatch(/Not an accessibility hazard value: loud/);
  });

  it('normalises creators: trimmed, single-spaced, no blanks or repeats', () => {
    expect(normaliseCreators([' Ada  Example ', '', 'Ben Sample', 'Ada Example'])).toEqual(['Ada Example', 'Ben Sample']);
  });
});

describe('GET epub-metadata', () => {
  it('prefills creators from the latest build\'s XMP and the publisher from the tenant, and says where each came from', async () => {
    given({ tenantPublisher: 'Example Press', xmpCreators: ['Ada Example'] });
    const s = await getEpubMetadata('job-1', OWNER);
    expect(s.creators).toEqual({ value: ['Ada Example'], source: 'pdf-xmp', prefill: ['Ada Example'] });
    expect(s.publisher).toEqual({ value: 'Example Press', source: 'tenant', tenantDefault: 'Example Press' });
    expect(s.publicationConfirmed).toBeNull();
    expect(s.hazards).toMatchObject({ value: null, confirmed: null });
    expect(s.summary).toEqual({ override: null, generated: null });
    expect(s.cover).toMatchObject({ fileId: null, source: 'pdf-page', confirmed: null });
    expect(s.viewerCanConfirm).toBe(false);
    expect(s.releaseBlockers.map((b) => b.code)).toEqual(['PUBLICATION_NOT_CONFIRMED', 'HAZARDS_NOT_CONFIRMED', 'COVER_NOT_CONFIRMED']);
  });

  it('with nothing to prefill (no XMP creators, no tenant publisher) the operator types both', async () => {
    given();
    const s = await getEpubMetadata('job-1', LEADER);
    expect(s.creators).toEqual({ value: [], source: 'none', prefill: [] });
    expect(s.publisher).toEqual({ value: null, source: 'none', tenantDefault: null });
    expect(s.viewerCanConfirm).toBe(true);
  });

  it('job values override the prefills', async () => {
    given({ jobOver: { epubCreators: ['Cora Invented'], epubPublisher: 'Other Example House' }, tenantPublisher: 'Example Press', xmpCreators: ['Ada Example'] });
    const s = await getEpubMetadata('job-1', OWNER);
    expect(s.creators).toMatchObject({ value: ['Cora Invented'], source: 'job' });
    expect(s.publisher).toMatchObject({ value: 'Other Example House', source: 'job' });
  });

  it('print ISBN: the job\'s, else the linked Product\'s, never the EPUB\'s own', async () => {
    given({ jobOver: { printIsbn: PRINT_ISBN } });
    expect((await getEpubMetadata('job-1', OWNER)).printIsbn).toEqual({ isbn: PRINT_ISBN, source: 'job' });
    given({ jobOver: { product: { isbn: SYNTHETIC_ISBN_B_HYPHENATED } } });
    expect((await getEpubMetadata('job-1', OWNER)).printIsbn).toEqual({ isbn: PRINT_ISBN, source: 'product' });
    given({ jobOver: { product: { isbn: ISBN } } });
    expect((await getEpubMetadata('job-1', OWNER)).printIsbn).toEqual({ isbn: null, source: null });
    given({ jobOver: { product: { isbn: 'not an isbn' } } });
    expect((await getEpubMetadata('job-1', OWNER)).printIsbn).toEqual({ isbn: null, source: null });
  });

  it('refuses a job that is not a PDF accessibility job', async () => {
    given({ jobOver: { type: 'EPUB_ACCESSIBILITY' } });
    expect(await errorOf(getEpubMetadata('job-1', OWNER))).toMatchObject({ statusCode: 400, code: 'NOT_A_PDF_JOB' });
  });
});

describe('PUT epub-metadata', () => {
  it('lets the owner edit, normalising creators and trimming the publisher', async () => {
    given();
    const s = await updateEpubMetadata('job-1', OWNER, { creators: [' Ada Example ', 'Ada Example'], publisher: '  Example  Press ' });
    expect(row).toMatchObject({ epubCreators: ['Ada Example'], epubPublisher: 'Example Press' });
    expect(s.creators.source).toBe('job');
  });

  it('confirming stores the values confirmed, prefills included, with who and when', async () => {
    given({ tenantPublisher: 'Example Press', xmpCreators: ['Ada Example'] });
    const s = await updateEpubMetadata('job-1', LEADER, { confirmPublication: true });
    expect(row).toMatchObject({
      epubCreators: ['Ada Example'], epubPublisher: 'Example Press', epubPublicationConfirmedById: 'leader-1',
    });
    expect(row.epubPublicationConfirmedAt).toBeInstanceOf(Date);
    expect(s.publicationConfirmed).toMatchObject({ byId: 'leader-1' });
    expect(s.releaseBlockers.map((b) => b.code)).toEqual(['HAZARDS_NOT_CONFIRMED', 'COVER_NOT_CONFIRMED']);
  });

  it('only the Team Leader or an admin may confirm; the owner gets 403 and nothing is written', async () => {
    given({ jobOver: { epubCreators: ['Ada Example'], epubPublisher: 'Example Press' } });
    expect(await errorOf(updateEpubMetadata('job-1', OWNER, { confirmPublication: true }))).toMatchObject({ statusCode: 403, code: 'NOT_TEAM_LEADER' });
    expect(await errorOf(updateEpubMetadata('job-1', { id: 'leader-2' }, { hazards: ['none'], confirmHazards: true }))).toMatchObject({ statusCode: 403 });
    expect(updateJob).not.toHaveBeenCalled();
    await updateEpubMetadata('job-1', ADMIN, { confirmPublication: true });
    expect(row.epubPublicationConfirmedById).toBe('admin-1');
  });

  it('will not confirm without a creator and a publisher', async () => {
    given({ jobOver: { epubPublisher: 'Example Press' } });
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmPublication: true }))).toMatchObject({ statusCode: 422, code: 'PUBLICATION_INCOMPLETE' });
    given({ xmpCreators: ['Ada Example'] });
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmPublication: true }))).toMatchObject({ code: 'PUBLICATION_INCOMPLETE' });
    // Edit and confirm in one request.
    await updateEpubMetadata('job-1', LEADER, { publisher: 'Example Press', confirmPublication: true });
    expect(row).toMatchObject({ epubCreators: ['Ada Example'], epubPublisher: 'Example Press', epubPublicationConfirmedById: 'leader-1' });
  });

  it('a later change clears the confirmation; re-sending the same values does not', async () => {
    const confirmed = { epubCreators: ['Ada Example'], epubPublisher: 'Example Press', epubPublicationConfirmedById: 'leader-1', epubPublicationConfirmedAt: new Date(0) };
    given({ jobOver: confirmed });
    await updateEpubMetadata('job-1', OWNER, { creators: ['Ada Example'], publisher: 'Example Press' });
    expect(updateJob).not.toHaveBeenCalled();
    await updateEpubMetadata('job-1', OWNER, { publisher: 'Other Example House' });
    expect(row).toMatchObject({ epubPublisher: 'Other Example House', epubPublicationConfirmedById: null, epubPublicationConfirmedAt: null });
    given({ jobOver: confirmed });
    await updateEpubMetadata('job-1', OWNER, { creators: null });
    expect(row).toMatchObject({ epubPublicationConfirmedAt: null });
  });

  it('hazards: confirmed on their own, cleared when changed, and must be coherent', async () => {
    given();
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmHazards: true }))).toMatchObject({ statusCode: 422, code: 'HAZARDS_MISSING' });
    expect(await errorOf(updateEpubMetadata('job-1', OWNER, { hazards: ['none', 'flashing'] }))).toMatchObject({ statusCode: 422, code: 'INVALID_HAZARDS' });
    // PR F: confirming states the hazards, so "unknown" can be saved but not confirmed.
    await updateEpubMetadata('job-1', OWNER, { hazards: ['unknown'] });
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmHazards: true }))).toMatchObject({ statusCode: 422, code: 'HAZARDS_UNKNOWN' });
    expect(row.epubHazardsConfirmedAt).toBeNull();
    await updateEpubMetadata('job-1', LEADER, { hazards: ['noFlashingHazard', 'noMotionSimulationHazard', 'noSoundHazard'], confirmHazards: true });
    expect(row).toMatchObject({ epubAccessibilityHazards: ['noFlashingHazard', 'noMotionSimulationHazard', 'noSoundHazard'], epubHazardsConfirmedById: 'leader-1' });
    // Changing creators leaves the hazards' confirmation alone.
    await updateEpubMetadata('job-1', OWNER, { creators: ['Ada Example'] });
    expect(row.epubHazardsConfirmedById).toBe('leader-1');
    await updateEpubMetadata('job-1', OWNER, { hazards: ['none'] });
    expect(row).toMatchObject({ epubAccessibilityHazards: ['none'], epubHazardsConfirmedById: null, epubHazardsConfirmedAt: null });
  });

  it('summary: an override, or null (blank) for the generated text; no confirmation of its own', async () => {
    given();
    let s = await updateEpubMetadata('job-1', OWNER, { summary: '  An invented summary.  ' });
    expect(s.summary).toEqual({ override: 'An invented summary.', generated: null });
    s = await updateEpubMetadata('job-1', OWNER, { summary: '   ' });
    expect(s.summary).toEqual({ override: null, generated: null });
    expect(row.epubPublicationConfirmedAt).toBeNull();
  });

  it("summary: the generated text comes from the latest build's content facts, as release would write it", async () => {
    const facts = {
      headings: 5, tocEntries: 5, images: 2, imagesWithoutAlt: 0, tables: 0, pageBreakMarkers: 3, pageListEntries: 3,
      indexLinks: 0, noteRefs: 0, longDescriptions: 0,
    };
    given();
    findLatestBuild.mockResolvedValue({ id: 'build-1', stats: { epub: { contentFacts: facts } } } as never);
    const before = (await getEpubMetadata('job-1', OWNER)).summary.generated!;
    expect(before).toContain('Its 2 images have alternative text.');
    expect(before).toContain('Hazards have not yet been assessed.');
    // Once the hazards are confirmed, the sentence goes, as at release.
    given({ jobOver: { epubAccessibilityHazards: ['none'], epubHazardsConfirmedAt: new Date(), epubHazardsConfirmedById: 'leader-1' } });
    findLatestBuild.mockResolvedValue({ id: 'build-1', stats: { epub: { contentFacts: facts } } } as never);
    const after = (await getEpubMetadata('job-1', OWNER)).summary.generated!;
    expect(after).toBe(before.replace(' Hazards have not yet been assessed.', ''));
    // Only successful builds count.
    expect(findLatestBuild.mock.calls[0][0]).toMatchObject({ where: { pdfJobId: 'job-1', status: 'SUCCEEDED' } });
    // A build from before the facts were recorded: not recorded.
    expect(contentFactsOf({ epub: { bytes: 10 } })).toBeNull();
    expect(contentFactsOf({ epub: { contentFacts: { ...facts, headings: 'five' } } })).toBeNull();
  });
});

describe('cover (PR G)', () => {
  it('defaults to page 1; before any build there is nothing to rebuild or preview', async () => {
    given();
    const { cover } = await getEpubMetadata('job-1', OWNER);
    expect(cover).toMatchObject({ source: 'pdf-page', fileId: null, confirmed: null, latestBuild: null, rebuildRequired: false, previewUrl: null });
  });

  it("previews page 1 as the latest build rendered it, and needs no rebuild", async () => {
    given();
    builtCover('pdf-page', 'render-1', 'sha-render');
    files({ 'render-1': 'sha-render' });
    const { cover } = await getEpubMetadata('job-1', OWNER);
    expect(cover).toMatchObject({ source: 'pdf-page', rebuildRequired: false, previewUrl: 'https://signed.example/cover' });
    expect(cover.latestBuild).toMatchObject({ source: 'pdf-page', fileId: 'render-1' });
  });

  it('says a rebuild is needed when the chosen cover is not the built one', async () => {
    given({ jobOver: { epubCoverSource: 'upload', epubCoverFileId: 'upload-2' } });
    files({ 'upload-2': 'sha-2', 'upload-1': 'sha-1' });
    builtCover('pdf-page', 'render-1', 'sha-render');
    expect((await getEpubMetadata('job-1', OWNER)).cover.rebuildRequired).toBe(true);
    builtCover('upload', 'upload-1', 'sha-1');
    expect((await getEpubMetadata('job-1', OWNER)).cover.rebuildRequired).toBe(true);
    builtCover('upload', 'upload-2', 'sha-2');
    expect((await getEpubMetadata('job-1', OWNER)).cover.rebuildRequired).toBe(false);

    given({ jobOver: { epubCoverSource: 'pdf-page' } });
    builtCover('upload', 'upload-1', 'sha-1');
    expect((await getEpubMetadata('job-1', OWNER)).cover.rebuildRequired).toBe(true);
  });

  it('confirming page 1 needs a build, and links the render it made', async () => {
    given();
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmCover: true }))).toMatchObject({ statusCode: 422, code: 'COVER_NOT_RENDERED' });
    builtCover('upload', 'upload-1', 'sha-1');
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmCover: true }))).toMatchObject({ statusCode: 422, code: 'COVER_NOT_RENDERED' });

    builtCover('pdf-page', 'render-1', 'sha-render');
    files({ 'render-1': 'sha-render' });
    const state = await updateEpubMetadata('job-1', LEADER, { confirmCover: true });
    expect(row).toMatchObject({ epubCoverFileId: 'render-1', epubCoverSource: 'pdf-page', epubCoverConfirmedById: 'leader-1' });
    expect(state.cover.confirmed?.byId).toBe('leader-1');
    expect(state.releaseBlockers.map((b) => b.code)).not.toContain('COVER_NOT_CONFIRMED');
  });

  it('confirming an upload confirms that file; only the Team Leader or an admin may', async () => {
    given({ jobOver: { epubCoverSource: 'upload', epubCoverFileId: 'upload-1' } });
    files({ 'upload-1': 'sha-1' });
    expect(await errorOf(updateEpubMetadata('job-1', OWNER, { confirmCover: true }))).toMatchObject({ statusCode: 403, code: 'NOT_TEAM_LEADER' });
    expect(updateJob).not.toHaveBeenCalled();
    await updateEpubMetadata('job-1', ADMIN, { confirmCover: true });
    expect(row).toMatchObject({ epubCoverFileId: 'upload-1', epubCoverSource: 'upload', epubCoverConfirmedById: 'admin-1' });

    given({ jobOver: { epubCoverSource: 'upload', epubCoverFileId: null } });
    expect(await errorOf(updateEpubMetadata('job-1', LEADER, { confirmCover: true }))).toMatchObject({ statusCode: 422, code: 'COVER_MISSING' });
  });
});

describe('release rules', () => {
  it('needs creators/publisher, hazards and the cover confirmed', () => {
    const none = { epubPublicationConfirmedAt: null, epubHazardsConfirmedAt: null, epubCoverConfirmedAt: null };
    const all = { epubPublicationConfirmedAt: new Date(), epubHazardsConfirmedAt: new Date(), epubCoverConfirmedAt: new Date() };
    expect(publicationReleaseProblems(none).map((p) => p.code))
      .toEqual(['PUBLICATION_NOT_CONFIRMED', 'HAZARDS_NOT_CONFIRMED', 'COVER_NOT_CONFIRMED']);
    expect(publicationReleaseProblems(all)).toEqual([]);
    // Confirmed as "unknown" before PR F refused it.
    expect(publicationReleaseProblems({ ...all, epubAccessibilityHazards: ['unknown'] }).map((p) => p.code)).toEqual(['HAZARDS_UNKNOWN']);
  });
});

describe('GET epub-build', () => {
  const build = (id: string, over: Record<string, unknown> = {}) => ({
    id, certificationId: 'cert-1', trigger: 'certification', requestedById: null, status: 'SUCCEEDED', stage: null,
    errorCode: null, errorMessage: null, issues: [], stats: null, epubFileId: `file-${id}`, epubSha256: `sha-${id}`,
    epubJobId: `epub-${id}`, createdAt: new Date(0), startedAt: new Date(0), finishedAt: new Date(0), ...over,
  });

  it('returns the latest build in full with its features, and earlier ones as versions, newest first', async () => {
    findJob.mockResolvedValue({ type: 'PDF_ACCESSIBILITY' } as never);
    vi.mocked(prisma.epubBuild.count).mockResolvedValue(3 as never);
    const stats = {
      model: {
        divisions: 4, figures: 2, tables: 1, divisionTypes: { chapter: 3, none: 1 },
        pageBreaks: { markers: 10 }, index: { locators: 5, linked: 4 },
        notes: { references: 3, matched: { ref: 1, link: 1, label: 0 }, footnotes: 1, endnotes: 1 },
      },
    };
    findBuilds.mockResolvedValue([
      build('b3', { status: 'FAILED', stage: 'images', errorCode: 'IMAGE_ERRORS', stats }),
      build('b2'),
      build('b1', { certificationId: 'cert-0' }),
    ] as never);
    const s = await getEpubBuildState('job-1');
    expect(s.latest).toMatchObject({ id: 'b3', version: 3, status: 'FAILED', stage: 'images', errorCode: 'IMAGE_ERRORS', issues: [] });
    expect(s.latest!.features).toEqual({
      divisions: 4, sectionsWithRole: 3, figures: 2, tables: 1, pageList: { markers: 10 },
      index: { locators: 5, linked: 4 }, notes: { references: 3, linked: 2, footnotes: 1, endnotes: 1 },
    });
    expect(s.history.map((b) => [b.id, b.version, b.certificationId])).toEqual([['b2', 2, 'cert-1'], ['b1', 1, 'cert-0']]);
    // Earlier versions link to their EPUB job and file.
    expect(s.history.map((b) => [b.epubJobId, b.epubFileId])).toEqual([['epub-b2', 'file-b2'], ['epub-b1', 'file-b1']]);
    expect(s.latest).toMatchObject({ epubJobId: 'epub-b3', epubFileId: 'file-b3' });
  });

  it("returns what the latest EPUB claims, or null for a build that didn't record it", async () => {
    findJob.mockResolvedValue({ type: 'PDF_ACCESSIBILITY' } as never);
    vi.mocked(prisma.epubBuild.count).mockResolvedValue(1 as never);
    const accessibility = {
      accessModes: ['textual', 'visual'], accessModeSufficient: ['textual', 'textual,visual'],
      features: ['structuralNavigation', 'tableOfContents', 'readingOrder', 'alternativeText'],
    };
    findBuilds.mockResolvedValue([build('b1', { stats: { epub: { accessibility } } })] as never);
    expect((await getEpubBuildState('job-1')).latest!.claims).toEqual(accessibility);
    findBuilds.mockResolvedValue([build('b1', { stats: { epub: { bytes: 10 } } })] as never);
    expect((await getEpubBuildState('job-1')).latest!.claims).toBeNull();
    expect(claimedAccessibilityOf({ epub: { accessibility: { ...accessibility, features: 'all' } } })).toBeNull();
  });

  it('is empty before the first build, and has no features for a build that never modelled the book', async () => {
    findJob.mockResolvedValue({ type: 'PDF_ACCESSIBILITY' } as never);
    vi.mocked(prisma.epubBuild.count).mockResolvedValue(0 as never);
    findBuilds.mockResolvedValue([] as never);
    expect(await getEpubBuildState('job-1')).toEqual({ latest: null, history: [] });
    expect(buildFeatures({ stages: [] })).toBeNull();
    expect(buildFeatures(null)).toBeNull();
  });
});
