import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SYNTHETIC_ISBN_A, SYNTHETIC_ISBN_B, withWrongCheckDigit } from '../../fixtures/synthetic-isbn';
import { createHash } from 'crypto';
import JSZip from 'jszip';
import sharp from 'sharp';
import { buildTaggedPdf, mc } from './fixtures/build-tagged-pdf';

// ─── In-memory stand-ins ─────────────────────────────────────────────────

const h = vi.hoisted(() => {
  type Row = Record<string, unknown> & { id: string };
  const db = {
    epubBuild: new Map<string, Row>(),
    job: new Map<string, Row>(),
    jobCertification: new Map<string, Row>(),
    file: new Map<string, Row>(),
  };
  let seq = 0;
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === 'object' && 'in' in (v as object) ? (v as { in: unknown[] }).in.includes(row[k]) : row[k] === v);
  const model = (name: keyof typeof db) => ({
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => db[name].get(where.id) ?? null),
    findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = db[name].get(where.id);
      if (!row) throw new Error(`${name} ${where.id} not found`);
      return row;
    }),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      [...db[name].values()].filter((r) => matches(r, where)).pop() ?? null),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const row: Row = {
        status: name === 'epubBuild' ? 'QUEUED' : undefined,
        createdAt: new Date(),
        ...data,
        id: (data.id as string) ?? `${name}-${++seq}`,
      };
      db[name].set(row.id, row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = db[name].get(where.id);
      if (!row) throw new Error(`${name} ${where.id} not found`);
      Object.assign(row, data);
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const rows = [...db[name].values()].filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  });
  // FigureAltEdit rows (PR J): read-only here.
  const figureAltEdits: Record<string, unknown>[] = [];
  const prisma: Record<string, unknown> = {
    figureAltEdit: { findMany: vi.fn(async ({ where }: { where: { jobId: string } }) => figureAltEdits.filter((r) => r.jobId === where.jobId)) },
    epubBuild: model('epubBuild'),
    job: model('job'),
    jobCertification: model('jobCertification'),
    file: model('file'),
    $executeRaw: vi.fn(async () => 0),
  };
  prisma.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  return {
    db, prisma, figureAltEdits,
    certificationState: vi.fn(),
    downloadFile: vi.fn(),
    uploads: [] as { key: string; buffer: Buffer }[],
    queueAdd: vi.fn(async () => ({})),
    queueGetJob: vi.fn(),
    queuesAvailable: vi.fn(() => true),
    enqueueEpubAudit: vi.fn(async () => {}),
    readFileBuffer: vi.fn(),
  };
});

vi.mock('../../../../src/lib/prisma', () => ({ default: h.prisma, prisma: h.prisma }));
vi.mock('../../../../src/services/certification/certification.service', () => ({ getCertificationState: h.certificationState }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({ fileStorageService: { downloadFile: h.downloadFile } }));
vi.mock('../../../../src/services/s3.service', () => ({
  s3Service: {
    isConfigured: () => true,
    uploadBuffer: vi.fn(async (tenantId: string, fileName: string, buffer: Buffer) => {
      const key = `uploads/${tenantId}/1-${fileName}`;
      h.uploads.push({ key, buffer });
      return key;
    }),
  },
}));
vi.mock('../../../../src/queues', () => ({
  areQueuesAvailable: h.queuesAvailable,
  getEpubBuildQueue: () => ({ add: h.queueAdd, getJob: h.queueGetJob }),
}));
vi.mock('../../../../src/services/epub/epub-audit-job.service', () => ({
  enqueueEpubAudit: h.enqueueEpubAudit,
  // PR G: reading an uploaded cover back.
  loadEpubAuditFile: vi.fn(async (id: string) => h.db.file.get(id)),
  readFileBuffer: h.readFileBuffer,
}));
// The tenant's default publisher (PR E).
const tenantConfig = vi.hoisted(() => ({ epubDefaultPublisher: null as string | null }));
vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(async () => tenantConfig),
}));

import {
  startEpubBuild, runEpubBuild, epubBuildConverter, placeholderUuidFor, epubFileNameFor, epubIsbnDigits, pageBreakSourceFor,
} from '../../../../src/services/epub-from-pdf/epub-build.service';
import { epubFromPdfConfig } from '../../../../src/config/epub-from-pdf.config';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60 * 1000);

// ─── Fixtures ────────────────────────────────────────────────────────────

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function bookPdf(options: { lang?: string; emptyAlt?: boolean; figureAlt?: string; creators?: string[]; pageLabels?: boolean } = {}): Promise<Uint8Array> {
  return buildTaggedPdf({
    lang: options.lang,
    ...(options.creators && { xmpCreators: options.creators }),
    ...(options.pageLabels && { pageLabels: [{ start: 0, style: 'r' as const }], xmpIds: { documentId: 'xmp.did:synthetic-doc' } }),
    title: 'Synthetic Book',
    pages: [mc('H1', 0, 'Chapter One', '{F2}', 720) + mc('P', 1, 'First paragraph of invented text.', '{F1}', 700)],
    tree: [{
      tag: 'Document',
      kids: [
        { tag: 'H1', kids: [{ mcid: 0 }] },
        options.emptyAlt || options.figureAlt
          ? { tag: 'Figure', alt: options.figureAlt ?? '', kids: [{ mcid: 1 }] }
          : { tag: 'P', kids: [{ mcid: 1 }] },
      ],
    }],
  });
}

function seed(pdf: Uint8Array, job: Record<string, unknown> = {}) {
  h.db.job.set('pdf-1', {
    id: 'pdf-1', tenantId: 'tenant-1', userId: 'exec-1', productId: 'product-1', assignedById: 'tl-1', assignedAt: new Date(0),
    type: 'PDF_ACCESSIBILITY', input: { fileName: 'Some Book.pdf' }, output: { remediatedFileUrl: 'remediated/key.pdf', score: 97 },
    epubIsbn: null, ...job,
  });
  const cert = { id: 'cert-1', jobId: 'pdf-1', pdfSha256: sha(pdf), remediatedFileRef: 'remediated/key.pdf', revokedAt: null };
  h.db.jobCertification.set('cert-1', cert);
  h.certificationState.mockResolvedValue({ active: cert, history: [cert] });
  h.downloadFile.mockResolvedValue(Buffer.from(pdf));
}

const request = { pdfJobId: 'pdf-1', certificationId: 'cert-1', trigger: 'certification' as const, requestedById: null };

async function queuedBuild(): Promise<string> {
  const { buildId } = await startEpubBuild(request);
  return buildId;
}

beforeEach(() => {
  Object.values(h.db).forEach((m) => m.clear());
  h.figureAltEdits.length = 0;
  h.uploads.length = 0;
  vi.clearAllMocks();
  h.queuesAvailable.mockReturnValue(true);
  h.enqueueEpubAudit.mockResolvedValue(undefined);
  h.queueGetJob.mockResolvedValue({ getState: async () => 'waiting' });
});

// ─── Requesting ──────────────────────────────────────────────────────────

describe('startEpubBuild', () => {
  it('records a QUEUED build against the certified hash and queues it once, with no retries', async () => {
    const pdf = await bookPdf({ lang: 'en' });
    seed(pdf);
    const { buildId, created } = await startEpubBuild(request);

    expect(created).toBe(true);
    expect(h.db.epubBuild.get(buildId)).toMatchObject({
      status: 'QUEUED', tenantId: 'tenant-1', pdfJobId: 'pdf-1', certificationId: 'cert-1', pdfSha256: sha(pdf), trigger: 'certification',
    });
    expect(h.queueAdd).toHaveBeenCalledWith('epub-build', { buildId }, { jobId: `epub-build-${buildId}`, attempts: 1 });
  });

  it('returns the build already queued or running instead of starting a second one', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    const second = await startEpubBuild({ ...request, trigger: 'manual', requestedById: 'tl-1' });

    expect(second).toEqual({ buildId: first.buildId, created: false });
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
    expect(h.db.epubBuild.size).toBe(1);
  });

  it('uses a 30-minute abandon limit by default', () => {
    expect(epubFromPdfConfig.buildAbandonAfterMinutes).toBe(30);
  });

  it('marks a build RUNNING past the limit ABANDONED and starts a new one (a deploy killed it)', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    Object.assign(h.db.epubBuild.get(first.buildId)!, { status: 'RUNNING', startedAt: minutesAgo(epubFromPdfConfig.buildAbandonAfterMinutes + 1) });

    const second = await startEpubBuild(request);

    expect(second.created).toBe(true);
    expect(second.buildId).not.toBe(first.buildId);
    expect(h.db.epubBuild.get(first.buildId)).toMatchObject({ status: 'FAILED', errorCode: 'ABANDONED' });
    expect(h.db.epubBuild.get(first.buildId)!.errorMessage).toMatch(/RUNNING after 30 minutes/);
  });

  it('starts a new build at once after one was INTERRUPTED by a worker shutdown, without waiting for the abandon limit', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    // What interruptActiveEpubBuildsBeforeShutdown (workers/index.ts) writes, a minute into the build.
    Object.assign(h.db.epubBuild.get(first.buildId)!, {
      status: 'FAILED', errorCode: 'INTERRUPTED', startedAt: minutesAgo(1), finishedAt: new Date(),
    });

    const second = await startEpubBuild(request);

    expect(second.created).toBe(true);
    expect(second.buildId).not.toBe(first.buildId);
    expect(h.db.epubBuild.get(first.buildId)).toMatchObject({ status: 'FAILED', errorCode: 'INTERRUPTED' });
  });

  it('keeps a build RUNNING within the limit', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    Object.assign(h.db.epubBuild.get(first.buildId)!, { status: 'RUNNING', startedAt: minutesAgo(epubFromPdfConfig.buildAbandonAfterMinutes - 1) });

    expect(await startEpubBuild(request)).toEqual({ buildId: first.buildId, created: false });
  });

  it('never abandons a QUEUED build that is still waiting in the queue, however old', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    h.db.epubBuild.get(first.buildId)!.createdAt = minutesAgo(600);

    expect(await startEpubBuild(request)).toEqual({ buildId: first.buildId, created: false });
    expect(h.queueGetJob).toHaveBeenCalledWith(`epub-build-${first.buildId}`);
  });

  it('abandons a QUEUED build whose queue job is gone', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const first = await startEpubBuild(request);
    h.queueGetJob.mockResolvedValueOnce(undefined);

    const second = await startEpubBuild(request);
    expect(second.created).toBe(true);
    expect(h.db.epubBuild.get(first.buildId)).toMatchObject({ status: 'FAILED', errorCode: 'ABANDONED', errorMessage: 'Still QUEUED, but its queue job is gone.' });
  });

  it('marks the build FAILED when it cannot be queued', async () => {
    seed(await bookPdf({ lang: 'en' }));
    h.queueAdd.mockRejectedValueOnce(new Error('redis down'));
    await expect(startEpubBuild(request)).rejects.toThrow('redis down');
    expect([...h.db.epubBuild.values()][0]).toMatchObject({ status: 'FAILED', errorCode: 'ENQUEUE_FAILED' });
  });

  it('is the converter requestEpubGeneration uses', async () => {
    seed(await bookPdf({ lang: 'en' }));
    expect(epubBuildConverter.isAvailable()).toBe(true);
    await epubBuildConverter.start(request);
    expect(h.db.epubBuild.size).toBe(1);
  });
});

// ─── Running ─────────────────────────────────────────────────────────────

describe('runEpubBuild', () => {
  it('builds the EPUB, stores it and hands it to a linked EPUB job queued for audit', async () => {
    const pdf = await bookPdf({ lang: 'en' });
    seed(pdf);
    const buildId = await queuedBuild();

    expect(await runEpubBuild(buildId)).toBe('SUCCEEDED');

    const build = h.db.epubBuild.get(buildId)!;
    expect(build).toMatchObject({ status: 'SUCCEEDED', stage: 'handing-off' });
    expect((build.stats as { stages: { stage: string }[] }).stages.map((s) => s.stage))
      .toEqual(['reading', 'model', 'images', 'writing', 'storing', 'handing-off']);
    for (const s of (build.stats as { stages: Record<string, unknown>[] }).stages) {
      expect(s).toMatchObject({ durationMs: expect.any(Number), maxEventLoopLagMs: expect.any(Number) });
    }

    // Stored: the EPUB, then its cover (page 1 rendered, PR G).
    expect(h.uploads).toHaveLength(2);
    // Stored EPUB: the bytes the row's hash describes, a real EPUB with the placeholder identifier.
    const epub = h.uploads[0].buffer;
    expect(build.epubSha256).toBe(sha(epub));
    const zip = await JSZip.loadAsync(epub);
    expect(await zip.file('mimetype')!.async('string')).toBe('application/epub+zip');
    const opfPath = Object.keys(zip.files).find((f) => f.endsWith('.opf'))!;
    expect(await zip.file(opfPath)!.async('string')).toContain(`urn:uuid:${placeholderUuidFor('pdf-1')}`);

    const file = h.db.file.get(build.epubFileId as string)!;
    expect(file).toMatchObject({
      tenantId: 'tenant-1', originalName: 'Some Book.epub', mimeType: 'application/epub+zip', size: epub.length,
      storageType: 'S3', storagePath: h.uploads[0].key, status: 'PROCESSING',
    });

    const epubJob = h.db.job.get(build.epubJobId as string)!;
    expect(epubJob).toMatchObject({
      type: 'EPUB_ACCESSIBILITY', status: 'QUEUED', tenantId: 'tenant-1', userId: 'exec-1', productId: 'product-1', assignedById: 'tl-1',
      input: expect.objectContaining({ fileId: file.id, sourcePdfJobId: 'pdf-1', sourceCertificationId: 'cert-1', sourceEpubBuildId: buildId }),
    });
    expect(file.latestJobId).toBe(epubJob.id);
    // The PDF job keeps its output and gains the link.
    expect(h.db.job.get('pdf-1')!.output).toEqual({ remediatedFileUrl: 'remediated/key.pdf', score: 97, derivedEpubJobId: epubJob.id });
    expect(h.enqueueEpubAudit).toHaveBeenCalledWith(epubJob, file);

    // What the EPUB claims and the facts it came from, for GET /epub-build and /epub-metadata.
    const epubStats = (build.stats as { epub: { accessibility: Record<string, string[]>; contentFacts: Record<string, number> } }).epub;
    expect(epubStats.accessibility.features).toEqual(expect.arrayContaining(['readingOrder', 'alternativeText']));
    expect(epubStats.accessibility.accessModes).toEqual(['textual', 'visual']);
    expect(epubStats.contentFacts).toMatchObject({ images: 1, imagesWithoutAlt: 0, headings: 1 });

    // The cover (PR G): page 1 rendered, in the EPUB, stored as a File and recorded on the build.
    const cover = (build.stats as { cover: Record<string, unknown> }).cover;
    expect(cover).toMatchObject({ source: 'pdf-page', mediaType: 'image/png', fileId: expect.any(String), sha256: expect.any(String) });
    expect(Math.max(cover.width as number, cover.height as number)).toBe(1600);
    const inEpub = await zip.file('OEBPS/images/cover.png')!.async('nodebuffer');
    expect(sha(new Uint8Array(inEpub))).toBe(cover.sha256);
    expect(h.uploads[1].buffer.equals(inEpub)).toBe(true);
    expect(h.db.file.get(cover.fileId as string)).toMatchObject({
      mimeType: 'image/png', metadata: expect.objectContaining({ epubCover: 'pdf-page', sha256: cover.sha256, epubBuildId: buildId }),
    });
  }, 60000);

  describe('long descriptions (PR J)', () => {
    const LONG = 'A synthetic long description of an invented diagram: two boxes joined by one arrow.';
    const SHORT = 'Two boxes joined by an arrow';
    const edit = (over: Record<string, unknown> = {}) => ({
      jobId: 'pdf-1', elementRef: '9-0', pageNumber: 1, newAlt: LONG, longDescription: LONG, shortAlt: SHORT, editedAt: new Date(0), ...over,
    });
    const chapterOf = async (buildId: string) => {
      const zip = await JSZip.loadAsync(h.uploads[0].buffer);
      const name = Object.keys(zip.files).find((f) => /OEBPS\/text\/(?!cover).+\.xhtml$/.test(f) && !f.endsWith('nav.xhtml'))!;
      return { xhtml: await zip.file(name)!.async('string'), build: h.db.epubBuild.get(buildId)! };
    };

    it('gives the image the short alt and the long text a <details> it points to, and claims longDescription', async () => {
      seed(await bookPdf({ lang: 'en', figureAlt: LONG }));
      h.figureAltEdits.push(edit());
      const buildId = await queuedBuild();
      expect(await runEpubBuild(buildId)).toBe('SUCCEEDED');

      const { xhtml, build } = await chapterOf(buildId);
      expect(xhtml).toMatch(new RegExp(`<img [^>]*alt="${SHORT}" aria-details="(desc-[^"]+)"`));
      const id = /aria-details="([^"]+)"/.exec(xhtml)![1];
      expect(xhtml).toContain(`<details id="${id}"><summary>Description</summary><p>${LONG}</p></details>`);
      const stats = build.stats as { longDescriptions: Record<string, number>; epub: { accessibility: { features: string[] }; contentFacts: Record<string, number> } };
      expect(stats.longDescriptions).toEqual({ stored: 1, applied: 1, withoutShortAlt: 0, ambiguous: 0, unmatched: 0 });
      expect(stats.epub.accessibility.features).toContain('longDescription');
      expect(stats.epub.contentFacts.longDescriptions).toBe(1);
    }, 60000);

    it.each([
      ['no short alt stored', edit({ shortAlt: null }), 'LONG_DESCRIPTION_WITHOUT_SHORT_ALT'],
      ['a different page', edit({ pageNumber: 2 }), 'LONG_DESCRIPTION_UNMATCHED'],
      ['text that differs from /Alt', edit({ newAlt: `${LONG} More.`, longDescription: `${LONG} More.` }), 'LONG_DESCRIPTION_UNMATCHED'],
    ])('keeps /Alt as the alt, with a warning, for %s', async (_case, row, code) => {
      seed(await bookPdf({ lang: 'en', figureAlt: LONG }));
      h.figureAltEdits.push(row);
      const buildId = await queuedBuild();
      expect(await runEpubBuild(buildId)).toBe('SUCCEEDED');

      const { xhtml, build } = await chapterOf(buildId);
      expect(xhtml).toContain(`alt="${LONG}"`);
      expect(xhtml).not.toContain('<details');
      expect(xhtml).not.toContain('aria-details');
      expect(build.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code, severity: 'warning', count: 1 })]));
      expect((build.stats as { epub: { accessibility: { features: string[] } } }).epub.accessibility.features).not.toContain('longDescription');
    }, 60000);

    it('never picks between two different short alts for the same text and page', async () => {
      seed(await bookPdf({ lang: 'en', figureAlt: LONG }));
      h.figureAltEdits.push(edit(), edit({ elementRef: '10-0', shortAlt: 'Another short alt' }));
      const buildId = await queuedBuild();
      expect(await runEpubBuild(buildId)).toBe('SUCCEEDED');
      const { xhtml, build } = await chapterOf(buildId);
      expect(xhtml).toContain(`alt="${LONG}"`);
      expect(build.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LONG_DESCRIPTION_AMBIGUOUS' })]));
    }, 60000);
  });

  describe('cover (PR G)', () => {
    const png = () => sharp({ create: { width: 1000, height: 1600, channels: 3, background: '#336699' } }).png().toBuffer();
    const coverOf = (buildId: string) => (h.db.epubBuild.get(buildId)!.stats as { cover?: Record<string, unknown> }).cover;

    it("uses the publisher's upload as uploaded, and stores no render", async () => {
      const upload = await png();
      seed(await bookPdf({ lang: 'en' }), { epubCoverSource: 'upload', epubCoverFileId: 'cover-up' });
      h.db.file.set('cover-up', {
        id: 'cover-up', mimeType: 'image/png', storageType: 'S3', storagePath: 'job-storage/pdf-1/epub-cover/confirmed/x.png',
        metadata: { sha256: sha(new Uint8Array(upload)), width: 1000, height: 1600 },
      });
      h.readFileBuffer.mockResolvedValue(upload);
      const buildId = await queuedBuild();
      expect(await runEpubBuild(buildId)).toBe('SUCCEEDED');
      expect(h.uploads).toHaveLength(1);
      const zip = await JSZip.loadAsync(h.uploads[0].buffer);
      expect((await zip.file('OEBPS/images/cover.png')!.async('nodebuffer')).equals(upload)).toBe(true);
      expect(coverOf(buildId)).toMatchObject({ source: 'upload', fileId: 'cover-up', sha256: sha(new Uint8Array(upload)), width: 1000, height: 1600 });
    }, 60000);

    it('fails the build when the upload no longer reads back as uploaded', async () => {
      seed(await bookPdf({ lang: 'en' }), { epubCoverSource: 'upload', epubCoverFileId: 'cover-up' });
      h.db.file.set('cover-up', { id: 'cover-up', mimeType: 'image/png', storageType: 'S3', storagePath: 'k', metadata: { sha256: 'not-this' } });
      h.readFileBuffer.mockResolvedValue(await png());
      const buildId = await queuedBuild();
      expect(await runEpubBuild(buildId)).toBe('FAILED');
      expect(h.db.epubBuild.get(buildId)).toMatchObject({ stage: 'images', errorCode: 'COVER_ERRORS' });
      expect(h.uploads).toHaveLength(0);
    }, 60000);

    it('a rebuild from the same PDF reuses the confirmed render, so its confirmation still holds', async () => {
      const pdf = await bookPdf({ lang: 'en' });
      seed(pdf);
      const first = await queuedBuild();
      await runEpubBuild(first);
      const render = coverOf(first)!;
      seed(pdf, { epubCoverSource: 'pdf-page', epubCoverFileId: render.fileId, epubCoverConfirmedAt: new Date() });
      const second = await queuedBuild();
      expect(await runEpubBuild(second)).toBe('SUCCEEDED');
      expect(coverOf(second)).toEqual(render);
      expect(h.uploads).toHaveLength(3); // two EPUBs, one render
    }, 60000);
  });

  it('writes the job\'s EPUB ISBN as the identifier when it is valid', async () => {
    seed(await bookPdf({ lang: 'en' }), { epubIsbn: '978-0-306-40615-7' });
    await runEpubBuild(await queuedBuild());
    const zip = await JSZip.loadAsync(h.uploads[0].buffer);
    const opf = await zip.file(Object.keys(zip.files).find((f) => f.endsWith('.opf'))!)!.async('string');
    expect(opf).toContain('9780306406157');
    expect(opf).not.toContain('urn:uuid:');
  }, 60000);

  it('writes creators and publisher (XMP and tenant prefills) and the print ISBN as pageBreakSource (PR E)', async () => {
    tenantConfig.epubDefaultPublisher = 'Example Press';
    seed(await bookPdf({ lang: 'en', creators: ['Ada Example', 'Ben Sample'], pageLabels: true }), { printIsbn: SYNTHETIC_ISBN_B });
    const buildId = await queuedBuild();
    await runEpubBuild(buildId);
    const zip = await JSZip.loadAsync(h.uploads[0].buffer);
    const opf = await zip.file(Object.keys(zip.files).find((f) => f.endsWith('.opf'))!)!.async('string');
    expect(opf).toContain('<dc:creator id="creator-1">Ada Example</dc:creator>');
    expect(opf).toContain('<dc:creator id="creator-2">Ben Sample</dc:creator>');
    expect(opf).toContain('<dc:publisher>Example Press</dc:publisher>');
    expect(opf).toContain(`<meta property="pageBreakSource">urn:isbn:${SYNTHETIC_ISBN_B}</meta>`);
    const build = h.db.epubBuild.get(buildId)!;
    expect((build.issues as { code: string }[]).map((i) => i.code)).not.toContain('PAGE_SOURCE_FROM_PDF_ID');
    expect(build.stats).toMatchObject({
      source: { xmpCreators: ['Ada Example', 'Ben Sample'] },
      publication: { creators: 2, publisher: true, printIsbnSource: 'job' },
    });
    tenantConfig.epubDefaultPublisher = null;
  }, 60000);

  it('prefers the job\'s creators and publisher, and falls back to the PDF id with a warning without a print ISBN', async () => {
    tenantConfig.epubDefaultPublisher = 'Example Press';
    seed(await bookPdf({ lang: 'en', creators: ['Ada Example'], pageLabels: true }), { epubCreators: ['Cora Invented'], epubPublisher: 'Other Example House' });
    const buildId = await queuedBuild();
    await runEpubBuild(buildId);
    const zip = await JSZip.loadAsync(h.uploads[0].buffer);
    const opf = await zip.file(Object.keys(zip.files).find((f) => f.endsWith('.opf'))!)!.async('string');
    expect(opf).toContain('<dc:creator id="creator-1">Cora Invented</dc:creator>');
    expect(opf).not.toContain('Ada Example');
    expect(opf).toContain('<dc:publisher>Other Example House</dc:publisher>');
    expect(opf).toContain('<meta property="pageBreakSource">xmp.did:synthetic-doc</meta>');
    expect((h.db.epubBuild.get(buildId)!.issues as { code: string }[]).map((i) => i.code)).toContain('PAGE_SOURCE_FROM_PDF_ID');
    tenantConfig.epubDefaultPublisher = null;
  }, 60000);

  it('stops before reading when the certification is no longer active', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const buildId = await queuedBuild();
    h.certificationState.mockResolvedValue({ active: null, history: [] });

    expect(await runEpubBuild(buildId)).toBe('FAILED');
    expect(h.db.epubBuild.get(buildId)).toMatchObject({ status: 'FAILED', stage: 'reading', errorCode: 'CERTIFICATION_NOT_ACTIVE' });
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(h.uploads).toHaveLength(0);
  });

  it('stops when the stored PDF no longer matches the certified hash', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const buildId = await queuedBuild();
    h.downloadFile.mockResolvedValue(Buffer.from('%PDF-1.7 changed'));

    await runEpubBuild(buildId);
    expect(h.db.epubBuild.get(buildId)).toMatchObject({ status: 'FAILED', stage: 'reading', errorCode: 'PDF_CHANGED' });
  });

  it('records the Book Model\'s refusal (no document language) with its code', async () => {
    seed(await bookPdf());
    const buildId = await queuedBuild();

    await runEpubBuild(buildId);
    expect(h.db.epubBuild.get(buildId)).toMatchObject({ status: 'FAILED', stage: 'model', errorCode: 'LANGUAGE_MISSING' });
    expect(h.db.job.size).toBe(1);
  }, 60000);

  it('fails on an error-severity conversion issue and keeps the issues', async () => {
    seed(await bookPdf({ lang: 'en', emptyAlt: true }));
    const buildId = await queuedBuild();

    await runEpubBuild(buildId);
    const build = h.db.epubBuild.get(buildId)!;
    expect(build).toMatchObject({ status: 'FAILED', stage: 'model', errorCode: 'CONVERSION_ERRORS' });
    expect(build.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'FIGURE_WITHOUT_ALT', severity: 'error' })]));
    expect(h.uploads).toHaveLength(0);
  }, 60000);

  it('marks the EPUB job and file failed when the audit cannot be queued', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const buildId = await queuedBuild();
    h.enqueueEpubAudit.mockRejectedValueOnce(new Error('redis down'));

    await runEpubBuild(buildId);
    const build = h.db.epubBuild.get(buildId)!;
    expect(build).toMatchObject({ status: 'FAILED', stage: 'handing-off', errorCode: 'AUDIT_ENQUEUE_FAILED' });
    const epubJob = [...h.db.job.values()].find((j) => j.type === 'EPUB_ACCESSIBILITY')!;
    expect(epubJob.status).toBe('FAILED');
    expect([...h.db.file.values()][0].status).toBe('ERROR');
  }, 60000);

  it('leaves a build that is not QUEUED alone (a redelivered queue job)', async () => {
    seed(await bookPdf({ lang: 'en' }));
    const buildId = await queuedBuild();
    h.db.epubBuild.get(buildId)!.status = 'RUNNING';

    expect(await runEpubBuild(buildId)).toBe('RUNNING');
    expect(h.certificationState).not.toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('derives a stable, well-formed v4 UUID per PDF job', () => {
    const a = placeholderUuidFor('pdf-1');
    expect(a).toBe(placeholderUuidFor('pdf-1'));
    expect(a).not.toBe(placeholderUuidFor('pdf-2'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('names the EPUB after the PDF and normalises the ISBN', () => {
    expect(epubFileNameFor('dir/Book.PDF')).toBe('Book.epub');
    expect(epubFileNameFor(undefined)).toBe('document.epub');
    expect(epubIsbnDigits('978-1-86197-271-2')).toBe('9781861972712');
    expect(epubIsbnDigits('978-1-86197-271-3')).toBeNull();
    expect(epubIsbnDigits(null)).toBeNull();
  });

  it('names the PDF\'s XMP document id as pageBreakSource, with a warning, only when the book has page markers (Phase 2, PR B)', () => {
    const modelWith = (markers: number, documentId: string | null) => ({
      source: { pageCount: 3, pageLabels: null, outline: [], documentId },
      report: { stats: { pageBreaks: { markers, atContent: markers, stacked: 0, atEnd: 0 } }, issues: [] },
    }) as unknown as Parameters<typeof pageBreakSourceFor>[0];
    const withId = pageBreakSourceFor(modelWith(3, ' xmp.did:synthetic-doc '));
    expect(withId.source).toBe('xmp.did:synthetic-doc');
    expect(withId.issue).toMatchObject({ code: 'PAGE_SOURCE_FROM_PDF_ID', severity: 'warning', count: 1 });
    expect(pageBreakSourceFor(modelWith(3, null))).toEqual({ source: null, issue: null });
    expect(pageBreakSourceFor(modelWith(0, 'xmp.did:synthetic-doc'))).toEqual({ source: null, issue: null });
    // PR E: a print ISBN wins, with no warning; an invalid one is ignored.
    expect(pageBreakSourceFor(modelWith(3, 'xmp.did:synthetic-doc'), SYNTHETIC_ISBN_A)).toEqual({ source: `urn:isbn:${SYNTHETIC_ISBN_A}`, issue: null });
    expect(pageBreakSourceFor(modelWith(3, 'xmp.did:synthetic-doc'), withWrongCheckDigit(SYNTHETIC_ISBN_A)).source).toBe('xmp.did:synthetic-doc');
    expect(pageBreakSourceFor(modelWith(0, null), SYNTHETIC_ISBN_A)).toEqual({ source: null, issue: null });
  });
});
