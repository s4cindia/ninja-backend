/**
 * EPUB-from-certified-PDF, Phase 2 (PR G): the EPUB's cover.
 *
 * Two sources, recorded on the job (epubCoverSource):
 *   - 'upload': the publisher's cover, uploaded like the Acrobat report
 *     (job-acrobat-report.service.ts) -- a presigned PUT to a staging key of
 *     its own, then confirm. Confirm reads the object back with a hard byte
 *     cap, checks it really is a JPEG or PNG of the declared type, in RGB or
 *     greyscale, within the size limits, writes those exact bytes to a key no
 *     upload URL targets, and stores them as a File (metadata: sha256,
 *     dimensions) linked by epubCoverFileId. The EPUB carries the bytes as
 *     uploaded.
 *   - 'pdf-page' (also when unset): the build renders the certified PDF's
 *     page 1 (figure-images.ts renderPageImage) and stores the render as a
 *     File. Confirming this cover links the latest build's render by
 *     epubCoverFileId.
 *
 * The build records the cover it used in its stats (EpubBuildCover). The
 * cover is in the EPUB from the build on, so any change of cover needs a
 * rebuild; the API says so (rebuildRequired). Any change also clears the
 * cover's confirmation, and release needs the confirmed cover to be the one
 * in the built EPUB (compared by sha256).
 */

import { createHash, randomUUID } from 'crypto';
import { PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { nanoid } from 'nanoid';
import sharp from 'sharp';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { config } from '../../config';
import { s3Client } from '../s3.service';
import { AppError } from '../../utils/app-error';

export type EpubCoverSource = 'upload' | 'pdf-page';
export type CoverMediaType = 'image/jpeg' | 'image/png';

const UPLOAD_URL_EXPIRY_SECONDS = 30 * 60;
const PREVIEW_URL_EXPIRY_SECONDS = 60 * 60;

/** Upload limits. */
export const MAX_COVER_BYTES = 10 * 1024 * 1024;
/** Long side at least this (reading systems show covers full-screen). */
export const MIN_COVER_LONG_SIDE = 1000;
export const MIN_COVER_SHORT_SIDE = 400;
export const MAX_COVER_SIDE = 10_000;
export const MAX_COVER_PIXELS = 40_000_000;

export const COVER_EXTENSIONS: Record<CoverMediaType, RegExp> = {
  'image/jpeg': /\.jpe?g$/i,
  'image/png': /\.png$/i,
};

export function coverMediaTypeOfFileName(fileName: string): CoverMediaType | null {
  for (const [type, re] of Object.entries(COVER_EXTENSIONS) as [CoverMediaType, RegExp][]) {
    if (re.test(fileName)) return type;
  }
  return null;
}

/** The cover a build put in its EPUB (EpubBuild.stats.cover). */
export interface EpubBuildCover {
  source: EpubCoverSource;
  /** The File the image is stored as (the upload, or the build's render). */
  fileId: string;
  sha256: string;
  mediaType: CoverMediaType;
  width: number;
  height: number;
  bytes: number;
}

export interface InspectedCover { mediaType: CoverMediaType; width: number; height: number; sha256: string; bytes: number }

const unprocessable = (code: string, message: string) => new AppError(message, 422, code);

function sniff(bytes: Buffer): CoverMediaType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

/**
 * Checks an uploaded cover (exported for tests): a JPEG or PNG -- by its
 * bytes, matching the declared type -- that decodes, in RGB or greyscale,
 * within the size limits. 422 with a specific code otherwise.
 */
export async function inspectCoverImage(bytes: Buffer, declared: CoverMediaType): Promise<InspectedCover> {
  if (bytes.length === 0) throw unprocessable('COVER_EMPTY', 'The uploaded cover is empty.');
  if (bytes.length > MAX_COVER_BYTES) {
    throw unprocessable('COVER_TOO_LARGE', `The cover is ${bytes.length} bytes; the limit is ${MAX_COVER_BYTES}.`);
  }
  const actual = sniff(bytes);
  if (!actual) throw unprocessable('COVER_NOT_AN_IMAGE', 'The cover must be a JPEG or PNG image.');
  if (actual !== declared) {
    throw unprocessable('COVER_TYPE_MISMATCH', `The file is named as ${declared === 'image/jpeg' ? 'a JPEG' : 'a PNG'} but is ${actual === 'image/jpeg' ? 'a JPEG' : 'a PNG'}.`);
  }
  let meta: sharp.Metadata;
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_COVER_PIXELS * 2, failOn: 'truncated' });
    meta = await image.metadata();
    // Decoding (a small version: cheap) catches a truncated or corrupt file the header alone wouldn't.
    await image.clone().resize(256, 256, { fit: 'inside' }).toBuffer();
  } catch (err) {
    throw unprocessable('COVER_UNREADABLE', `The cover image could not be read: ${(err as Error).message}`);
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (meta.space === 'cmyk') {
    throw unprocessable('COVER_COLOUR_SPACE', 'The cover is CMYK; reading systems show CMYK images wrongly. Export it as RGB.');
  }
  if ((meta.pages ?? 1) > 1) throw unprocessable('COVER_ANIMATED', 'The cover must be a single still image.');
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (long < MIN_COVER_LONG_SIDE || short < MIN_COVER_SHORT_SIDE) {
    throw unprocessable('COVER_TOO_SMALL', `The cover is ${width}x${height} px; it needs at least ${MIN_COVER_LONG_SIDE} px on its long side and ${MIN_COVER_SHORT_SIDE} px on its short side.`);
  }
  if (long > MAX_COVER_SIDE || width * height > MAX_COVER_PIXELS) {
    throw unprocessable('COVER_TOO_LARGE', `The cover is ${width}x${height} px; the limits are ${MAX_COVER_SIDE} px a side and ${MAX_COVER_PIXELS} pixels.`);
  }
  return { mediaType: actual, width, height, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

// ─── Upload ──────────────────────────────────────────────────────────────

function sanitiseFileName(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
}

/** Built from server-controlled parts only, the same way at presign and at confirm. */
function buildStagingKey(jobId: string, uploadId: string, filename: string): string {
  return `job-storage/${jobId}/epub-cover/uploads/${uploadId}/${sanitiseFileName(filename)}`;
}

/** Where confirmed bytes live. No upload URL is ever issued under this prefix. */
function buildConfirmedKey(jobId: string, uploadId: string, mediaType: CoverMediaType): string {
  return `job-storage/${jobId}/epub-cover/confirmed/${uploadId}.${mediaType === 'image/jpeg' ? 'jpg' : 'png'}`;
}

async function deleteObjectQuietly(s3Key: string, reason: string): Promise<void> {
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: s3Key }));
  } catch (err) {
    logger.warn(`[EpubCover] Could not delete ${reason} ${s3Key}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadPdfJob(jobId: string) {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, type: true, tenantId: true, epubCoverFileId: true, epubCoverSource: true },
  });
  if (!job) throw AppError.notFound('Job not found');
  if (job.type !== 'PDF_ACCESSIBILITY') {
    throw AppError.badRequest('Only PDF accessibility jobs produce an EPUB', 'NOT_A_PDF_JOB');
  }
  return job;
}

export interface EpubCoverUploadUrlResult {
  uploadUrl: string;
  expiresIn: number;
  /** The client must PUT with exactly this Content-Type (it is signed). */
  contentType: CoverMediaType;
  uploadId: string;
  maxBytes: number;
}

export async function getEpubCoverUploadUrl(jobId: string, filename: string): Promise<EpubCoverUploadUrlResult> {
  await loadPdfJob(jobId);
  const contentType = coverMediaTypeOfFileName(filename);
  if (!contentType) throw AppError.badRequest('The cover must be a .jpg, .jpeg or .png file', 'COVER_NOT_AN_IMAGE');
  const uploadId = randomUUID();
  const command = new PutObjectCommand({
    Bucket: config.s3Bucket,
    Key: buildStagingKey(jobId, uploadId, filename),
    ContentType: contentType,
  });
  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: UPLOAD_URL_EXPIRY_SECONDS });
  return { uploadUrl, expiresIn: UPLOAD_URL_EXPIRY_SECONDS, contentType, uploadId, maxBytes: MAX_COVER_BYTES };
}

const tooLarge = () => unprocessable('COVER_TOO_LARGE', `The cover is larger than the ${MAX_COVER_BYTES}-byte limit.`);

/** HEAD for a cheap early reject, then a capped read (the object can change between the two). */
async function readUpload(s3Key: string): Promise<Buffer> {
  const missing = () => AppError.badRequest('Uploaded file not found in S3 -- the upload may have failed or not completed yet', 'COVER_UPLOAD_NOT_FOUND');
  let size: number;
  try {
    size = (await s3Client.send(new HeadObjectCommand({ Bucket: config.s3Bucket, Key: s3Key }))).ContentLength ?? 0;
  } catch {
    throw missing();
  }
  if (size > MAX_COVER_BYTES) {
    await deleteObjectQuietly(s3Key, 'oversized cover upload');
    throw tooLarge();
  }
  let obj;
  try {
    obj = await s3Client.send(new GetObjectCommand({ Bucket: config.s3Bucket, Key: s3Key }));
  } catch {
    throw missing();
  }
  if (!obj.Body) throw unprocessable('COVER_EMPTY', 'The uploaded cover is empty.');
  const body = obj.Body as AsyncIterable<Uint8Array> & { destroy?: () => void };
  const chunks: Buffer[] = [];
  let read = 0;
  for await (const chunk of body) {
    read += chunk.length;
    if (read > MAX_COVER_BYTES) {
      body.destroy?.();
      await deleteObjectQuietly(s3Key, 'oversized cover upload');
      throw tooLarge();
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Removes a replaced cover's stored copy, if it was an upload (a build's render belongs to the build). */
async function discardUpload(fileId: string | null, source: string | null): Promise<void> {
  if (!fileId || source !== 'upload') return;
  const file = await prisma.file.findUnique({ where: { id: fileId }, select: { storagePath: true } });
  await prisma.file.update({ where: { id: fileId }, data: { deletedAt: new Date() } }).catch(() => {});
  if (file?.storagePath) await deleteObjectQuietly(file.storagePath, 'replaced cover');
}

export interface ConfirmEpubCoverUploadInput { uploadId: string; originalFileName: string }

export interface EpubCoverChange {
  /** A cover change reaches the EPUB only with a new build. */
  rebuildRequired: boolean;
  message: string;
}

export const COVER_CHANGED: EpubCoverChange = {
  rebuildRequired: true,
  message: 'The cover changed. Rebuild the EPUB to put it in, then confirm the cover.',
};

/**
 * Validates the uploaded cover and makes it the job's ('upload'); clears
 * the cover's confirmation. Invalid uploads are deleted and nothing changes.
 */
export async function confirmEpubCoverUpload(jobId: string, input: ConfirmEpubCoverUploadInput): Promise<EpubCoverChange> {
  const job = await loadPdfJob(jobId);
  const declared = coverMediaTypeOfFileName(input.originalFileName);
  if (!declared) throw AppError.badRequest('The cover must be a .jpg, .jpeg or .png file', 'COVER_NOT_AN_IMAGE');
  const stagingKey = buildStagingKey(jobId, input.uploadId, input.originalFileName);
  const bytes = await readUpload(stagingKey);
  let inspected: InspectedCover;
  try {
    inspected = await inspectCoverImage(bytes, declared);
  } catch (err) {
    await deleteObjectQuietly(stagingKey, 'rejected cover upload');
    throw err;
  }

  const confirmedKey = buildConfirmedKey(jobId, input.uploadId, inspected.mediaType);
  await s3Client.send(new PutObjectCommand({ Bucket: config.s3Bucket, Key: confirmedKey, Body: bytes, ContentType: inspected.mediaType }));
  const file = await prisma.file.create({
    data: {
      id: nanoid(),
      tenantId: job.tenantId,
      filename: confirmedKey.split('/').pop()!,
      originalName: input.originalFileName,
      mimeType: inspected.mediaType,
      size: inspected.bytes,
      path: confirmedKey,
      storageType: 'S3',
      storagePath: confirmedKey,
      status: 'UPLOADED',
      metadata: { epubCover: 'upload', pdfJobId: jobId, sha256: inspected.sha256, width: inspected.width, height: inspected.height },
      updatedAt: new Date(),
    },
  });
  await prisma.job.update({
    where: { id: jobId },
    data: { epubCoverFileId: file.id, epubCoverSource: 'upload', epubCoverConfirmedById: null, epubCoverConfirmedAt: null },
  });
  await deleteObjectQuietly(stagingKey, 'staging cover upload');
  await discardUpload(job.epubCoverFileId, job.epubCoverSource);
  logger.info(`[EpubCover] Job ${jobId}: cover uploaded (${inspected.width}x${inspected.height} ${inspected.mediaType}, ${inspected.bytes} bytes)`);
  return COVER_CHANGED;
}

/**
 * Back to the rendered page 1; clears the cover's confirmation. Already
 * page 1: nothing changes (a confirmed page-1 cover stays confirmed).
 */
export async function resetEpubCoverToPdfPage(jobId: string): Promise<EpubCoverChange> {
  const job = await loadPdfJob(jobId);
  if (job.epubCoverSource !== 'upload') return { rebuildRequired: false, message: 'The cover is already page 1 of the PDF.' };
  await prisma.job.update({
    where: { id: jobId },
    data: { epubCoverFileId: null, epubCoverSource: 'pdf-page', epubCoverConfirmedById: null, epubCoverConfirmedAt: null },
  });
  await discardUpload(job.epubCoverFileId, job.epubCoverSource);
  return COVER_CHANGED;
}

// ─── What builds used, and what is confirmed ─────────────────────────────

export function buildCoverOf(stats: unknown): EpubBuildCover | null {
  const c = (stats as { cover?: Partial<EpubBuildCover> } | null)?.cover;
  if (!c || (c.source !== 'upload' && c.source !== 'pdf-page') || typeof c.fileId !== 'string' || typeof c.sha256 !== 'string') return null;
  return c as EpubBuildCover;
}

/** The cover in the latest SUCCEEDED build (of a certification, when given); null without one or without a cover. */
export async function latestBuildCover(pdfJobId: string, certificationId?: string): Promise<{ buildId: string; cover: EpubBuildCover | null } | null> {
  const build = await prisma.epubBuild.findFirst({
    where: { pdfJobId, status: 'SUCCEEDED', ...(certificationId ? { certificationId } : {}) },
    orderBy: { createdAt: 'desc' },
    select: { id: true, stats: true },
  });
  return build ? { buildId: build.id, cover: buildCoverOf(build.stats) } : null;
}

export interface StoredCover { fileId: string; sha256: string | null; mediaType: string; width: number | null; height: number | null; storagePath: string | null }

export async function storedCover(fileId: string | null): Promise<StoredCover | null> {
  if (!fileId) return null;
  const file = await prisma.file.findUnique({ where: { id: fileId }, select: { id: true, mimeType: true, metadata: true, storagePath: true, deletedAt: true } });
  if (!file || file.deletedAt) return null;
  const m = (file.metadata ?? {}) as { sha256?: unknown; width?: unknown; height?: unknown };
  return {
    fileId: file.id,
    sha256: typeof m.sha256 === 'string' ? m.sha256 : null,
    mediaType: file.mimeType,
    width: typeof m.width === 'number' ? m.width : null,
    height: typeof m.height === 'number' ? m.height : null,
    storagePath: file.storagePath,
  };
}

export async function coverPreviewUrl(cover: StoredCover | null): Promise<string | null> {
  if (!cover?.storagePath) return null;
  const command = new GetObjectCommand({ Bucket: config.s3Bucket, Key: cover.storagePath, ResponseContentType: cover.mediaType });
  return getSignedUrl(s3Client, command, { expiresIn: PREVIEW_URL_EXPIRY_SECONDS });
}

/**
 * Release rule: the confirmed cover is the one in the build to be released
 * (null when it is, or when there is nothing to compare yet -- the other
 * rules report a missing build or confirmation).
 */
export async function coverBuildProblem(
  job: { id: string; epubCoverFileId: string | null; epubCoverConfirmedAt: Date | null },
  certificationId: string,
): Promise<{ code: string; message: string } | null> {
  if (!job.epubCoverConfirmedAt) return null;
  const latest = await latestBuildCover(job.id, certificationId);
  if (!latest) return null;
  const confirmed = await storedCover(job.epubCoverFileId);
  if (latest.cover && confirmed?.sha256 && latest.cover.sha256 === confirmed.sha256) return null;
  return {
    code: 'COVER_NOT_IN_BUILD',
    message: "The built EPUB's cover is not the confirmed one: rebuild the EPUB after a cover change, or confirm the cover again after the PDF changed.",
  };
}

/** For confirmCover (epub-publication.service.ts): what confirming the current choice records. */
export async function coverToConfirm(job: { id: string; epubCoverFileId: string | null; epubCoverSource: string | null }): Promise<{ fileId: string; source: EpubCoverSource }> {
  if (job.epubCoverSource === 'upload') {
    if (!job.epubCoverFileId) throw unprocessable('COVER_MISSING', 'Upload the cover again before confirming it.');
    return { fileId: job.epubCoverFileId, source: 'upload' };
  }
  const latest = await latestBuildCover(job.id);
  if (!latest?.cover || latest.cover.source !== 'pdf-page') {
    throw unprocessable('COVER_NOT_RENDERED', 'Page 1 is rendered as the cover when the EPUB is built: build it, then confirm the cover.');
  }
  return { fileId: latest.cover.fileId, source: 'pdf-page' };
}
