/**
 * Phase 2, PR G: the publisher's cover upload -- what it accepts (a real
 * JPEG or PNG of the declared type, RGB or greyscale, within the size
 * limits), the presigned PUT then confirm flow, and going back to page 1.
 * Every cover change clears the cover's confirmation and says a rebuild is
 * needed. Synthetic images built in the test; S3 and Prisma are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import sharp from 'sharp';

const s3 = vi.hoisted(() => ({ objects: new Map<string, Buffer>(), send: vi.fn() }));

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    file: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    epubBuild: { findFirst: vi.fn() },
  },
}));
vi.mock('../../../../src/services/s3.service', () => ({ s3Client: { send: s3.send } }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async (_c: unknown, command: { input: Record<string, unknown> }) => `https://signed.example/${String(command.input.Key)}?type=${String(command.input.ContentType)}`),
}));

import prisma from '../../../../src/lib/prisma';
import {
  confirmEpubCoverUpload, coverBuildProblem, coverToConfirm, getEpubCoverUploadUrl, inspectCoverImage, resetEpubCoverToPdfPage,
  MAX_COVER_BYTES,
} from '../../../../src/services/epub-from-pdf/epub-cover.service';

const findJob = vi.mocked(prisma.job.findUnique);
const updateJob = vi.mocked(prisma.job.update);
const createFile = vi.mocked(prisma.file.create);
const findFile = vi.mocked(prisma.file.findUnique);
const updateFile = vi.mocked(prisma.file.update);
const findBuild = vi.mocked(prisma.epubBuild.findFirst);

const image = (width: number, height: number, format: 'png' | 'jpeg' = 'png') => {
  const s = sharp({ create: { width, height, channels: 3, background: '#336699' } });
  return (format === 'png' ? s.png() : s.jpeg()).toBuffer();
};

const UPLOAD_ID = '11111111-2222-4333-8444-555555555555';

function job(over: Record<string, unknown> = {}) {
  return { id: 'job-1', type: 'PDF_ACCESSIBILITY', tenantId: 'tenant-1', epubCoverFileId: null, epubCoverSource: null, ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  s3.objects.clear();
  // A tiny S3: PUT stores, HEAD/GET read, DELETE removes.
  s3.send.mockImplementation(async (command: { constructor: { name: string }; input: { Key: string; Body?: Buffer } }) => {
    const { Key, Body } = command.input;
    switch (command.constructor.name) {
      case 'PutObjectCommand': s3.objects.set(Key, Body!); return {};
      case 'DeleteObjectCommand': s3.objects.delete(Key); return {};
      case 'HeadObjectCommand': {
        const o = s3.objects.get(Key);
        if (!o) throw new Error('NotFound');
        return { ContentLength: o.length };
      }
      case 'GetObjectCommand': {
        const o = s3.objects.get(Key);
        if (!o) throw new Error('NoSuchKey');
        return { Body: (async function* () { yield o; })() };
      }
      default: throw new Error(`unexpected ${command.constructor.name}`);
    }
  });
  findJob.mockResolvedValue(job() as never);
  updateJob.mockResolvedValue({} as never);
  createFile.mockImplementation((async ({ data }: { data: Record<string, unknown> }) => ({ ...data })) as never);
  updateFile.mockResolvedValue({} as never);
});

const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e) => e as { statusCode: number; code: string });
const staging = (name: string) => `job-storage/job-1/epub-cover/uploads/${UPLOAD_ID}/${name}`;

describe('inspectCoverImage', () => {
  it('accepts a JPEG or PNG of the declared type, and reports its size and sha256', async () => {
    const png = await image(1000, 1600);
    expect(await inspectCoverImage(png, 'image/png')).toMatchObject({ mediaType: 'image/png', width: 1000, height: 1600, bytes: png.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await inspectCoverImage(await image(1600, 1000, 'jpeg'), 'image/jpeg')).toMatchObject({ mediaType: 'image/jpeg', width: 1600, height: 1000 });
  });

  it('refuses what is not a cover image of the declared type', async () => {
    const codeOf = async (bytes: Buffer, type: 'image/png' | 'image/jpeg' = 'image/png') => (await errorOf(inspectCoverImage(bytes, type)))?.code;
    expect(await codeOf(Buffer.alloc(0))).toBe('COVER_EMPTY');
    expect(await codeOf(Buffer.from('<html>not an image</html>'))).toBe('COVER_NOT_AN_IMAGE');
    expect(await codeOf(await image(1000, 1600, 'jpeg'), 'image/png')).toBe('COVER_TYPE_MISMATCH');
    const png = await image(1000, 1600);
    expect(await codeOf(png.subarray(0, Math.floor(png.length / 2)))).toBe('COVER_UNREADABLE');
    expect(await codeOf(await image(600, 900))).toBe('COVER_TOO_SMALL');
    expect(await codeOf(await image(1200, 300))).toBe('COVER_TOO_SMALL');
    expect(await codeOf(await image(10_001, 1000))).toBe('COVER_TOO_LARGE');
    expect(await codeOf(Buffer.concat([png, Buffer.alloc(MAX_COVER_BYTES)]))).toBe('COVER_TOO_LARGE');
    const cmyk = await sharp({ create: { width: 1000, height: 1600, channels: 3, background: '#336699' } }).toColourspace('cmyk').jpeg().toBuffer();
    expect(await codeOf(cmyk, 'image/jpeg')).toBe('COVER_COLOUR_SPACE');
  });
});

describe('upload', () => {
  it('signs a PUT for the declared image type, under the job, and refuses other files', async () => {
    const r = await getEpubCoverUploadUrl('job-1', 'Cover Art.JPG');
    expect(r).toMatchObject({ contentType: 'image/jpeg', maxBytes: MAX_COVER_BYTES, uploadId: expect.any(String) });
    expect(r.uploadUrl).toContain(`job-storage/job-1/epub-cover/uploads/${r.uploadId}/cover-art.jpg`);
    expect(r.uploadUrl).toContain('type=image/jpeg');
    expect(await errorOf(getEpubCoverUploadUrl('job-1', 'cover.gif'))).toMatchObject({ code: 'COVER_NOT_AN_IMAGE' });
    findJob.mockResolvedValueOnce(job({ type: 'EPUB_ACCESSIBILITY' }) as never);
    expect(await errorOf(getEpubCoverUploadUrl('job-1', 'cover.png'))).toMatchObject({ code: 'NOT_A_PDF_JOB' });
  });

  it('confirm stores the exact bytes as a File, makes it the cover, clears the confirmation and says to rebuild', async () => {
    const png = await image(1000, 1600);
    s3.objects.set(staging('cover.png'), png);
    findJob.mockResolvedValue(job({ epubCoverSource: 'upload', epubCoverFileId: 'old-upload' }) as never);
    findFile.mockResolvedValue({ storagePath: 'job-storage/job-1/epub-cover/confirmed/old.png' } as never);
    s3.objects.set('job-storage/job-1/epub-cover/confirmed/old.png', png);

    const change = await confirmEpubCoverUpload('job-1', { uploadId: UPLOAD_ID, originalFileName: 'cover.png' });
    expect(change).toEqual({ rebuildRequired: true, message: expect.stringContaining('Rebuild the EPUB') });

    const confirmedKey = `job-storage/job-1/epub-cover/confirmed/${UPLOAD_ID}.png`;
    expect(s3.objects.get(confirmedKey)!.equals(png)).toBe(true);
    const file = createFile.mock.calls[0][0].data as Record<string, unknown>;
    expect(file).toMatchObject({
      tenantId: 'tenant-1', mimeType: 'image/png', size: png.length, storageType: 'S3', storagePath: confirmedKey, originalName: 'cover.png',
      metadata: expect.objectContaining({ epubCover: 'upload', width: 1000, height: 1600, sha256: expect.any(String) }),
    });
    expect(updateJob).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { epubCoverFileId: file.id, epubCoverSource: 'upload', epubCoverConfirmedById: null, epubCoverConfirmedAt: null },
    });
    // The staging copy and the replaced upload are gone.
    expect(s3.objects.has(staging('cover.png'))).toBe(false);
    expect(s3.objects.has('job-storage/job-1/epub-cover/confirmed/old.png')).toBe(false);
    expect(updateFile).toHaveBeenCalledWith({ where: { id: 'old-upload' }, data: { deletedAt: expect.any(Date) } });
  });

  it('an invalid upload is deleted and changes nothing', async () => {
    s3.objects.set(staging('cover.png'), await image(500, 700));
    expect(await errorOf(confirmEpubCoverUpload('job-1', { uploadId: UPLOAD_ID, originalFileName: 'cover.png' })))
      .toMatchObject({ statusCode: 422, code: 'COVER_TOO_SMALL' });
    expect(s3.objects.size).toBe(0);
    expect(createFile).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();

    s3.objects.set(staging('big.png'), Buffer.alloc(MAX_COVER_BYTES + 1));
    expect(await errorOf(confirmEpubCoverUpload('job-1', { uploadId: UPLOAD_ID, originalFileName: 'big.png' }))).toMatchObject({ code: 'COVER_TOO_LARGE' });
    expect(s3.objects.size).toBe(0);

    expect(await errorOf(confirmEpubCoverUpload('job-1', { uploadId: UPLOAD_ID, originalFileName: 'missing.png' }))).toMatchObject({ code: 'COVER_UPLOAD_NOT_FOUND' });
  });

  it("going back to page 1 drops the upload, its link and the confirmation, and says to rebuild", async () => {
    findJob.mockResolvedValueOnce(job({ epubCoverSource: 'upload', epubCoverFileId: 'up-1' }) as never);
    findFile.mockResolvedValueOnce({ storagePath: 'k/up-1' } as never);
    expect((await resetEpubCoverToPdfPage('job-1')).rebuildRequired).toBe(true);
    expect(updateJob).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { epubCoverFileId: null, epubCoverSource: 'pdf-page', epubCoverConfirmedById: null, epubCoverConfirmedAt: null },
    });
    expect(updateFile).toHaveBeenCalledTimes(1);

    // Already page 1: nothing changes, so a confirmed page-1 cover stays confirmed (and its render is kept).
    vi.clearAllMocks();
    findJob.mockResolvedValueOnce(job({ epubCoverSource: 'pdf-page', epubCoverFileId: 'render-1' }) as never);
    expect(await resetEpubCoverToPdfPage('job-1')).toMatchObject({ rebuildRequired: false });
    expect(updateJob).not.toHaveBeenCalled();
    expect(updateFile).not.toHaveBeenCalled();
  });
});

describe('confirming and releasing', () => {
  const built = (cover: Record<string, unknown> | null) =>
    findBuild.mockResolvedValue({ id: 'build-1', stats: cover ? { cover } : {} } as never);
  const stored = (sha256: string) =>
    findFile.mockResolvedValue({ id: 'f', mimeType: 'image/png', metadata: { sha256 }, storagePath: 'k', deletedAt: null } as never);

  it("page 1: confirming takes the latest build's render", async () => {
    built({ source: 'pdf-page', fileId: 'render-1', sha256: 'a' });
    expect(await coverToConfirm({ id: 'job-1', epubCoverFileId: null, epubCoverSource: null })).toEqual({ fileId: 'render-1', source: 'pdf-page' });
    built(null);
    expect(await errorOf(coverToConfirm({ id: 'job-1', epubCoverFileId: null, epubCoverSource: 'pdf-page' }))).toMatchObject({ code: 'COVER_NOT_RENDERED' });
  });

  it('release needs the confirmed cover in the build of that certification', async () => {
    const confirmed = { id: 'job-1', epubCoverFileId: 'f', epubCoverConfirmedAt: new Date() };
    built({ source: 'upload', fileId: 'f', sha256: 'a' });
    stored('a');
    expect(await coverBuildProblem(confirmed, 'cert-1')).toBeNull();
    expect(findBuild.mock.calls[0][0]).toMatchObject({ where: { pdfJobId: 'job-1', status: 'SUCCEEDED', certificationId: 'cert-1' } });
    stored('b');
    expect(await coverBuildProblem(confirmed, 'cert-1')).toMatchObject({ code: 'COVER_NOT_IN_BUILD' });
    built(null);
    expect(await coverBuildProblem(confirmed, 'cert-1')).toMatchObject({ code: 'COVER_NOT_IN_BUILD' });
    // Unconfirmed: COVER_NOT_CONFIRMED (publicationReleaseProblems) says it.
    expect(await coverBuildProblem({ ...confirmed, epubCoverConfirmedAt: null }, 'cert-1')).toBeNull();
  });
});
