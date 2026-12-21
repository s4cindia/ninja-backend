/**
 * Job External PAC Report Service
 *
 * Job-native counterpart to comparison-study.service.ts's
 * getPacReportUploadUrl/confirmPacReportUpload/getPacReport/deletePacReport
 * (see JobExternalPacReport's own schema.prisma doc comment for why this is
 * a separate model/service rather than extending ExternalPacReport) --
 * lets an operator upload a real, external PAC-tool report against a
 * regular PDF Accessibility job that has no linked ComparisonTrial.
 *
 * Stored under job-storage/<jobId>/external-pac-report/ (not
 * comparison-study/pac-reports/) so fileStorageService.deleteJobFiles(jobId)
 * sweeps it up automatically, with no extra cleanup code needed.
 *
 * Staging/confirmed split (EPUB-from-certified-PDF B3b; the report is
 * certification evidence): every upload gets its own staging key
 * (uploads/<uploadId>/<name>). Confirm copies exactly the version it HEADed
 * (CopySourceIfMatch on its ETag) to an immutable confirmed key
 * (confirmed/<uploadId>/<confirmId>.<ext>) that no upload URL ever targets.
 * The confirmId is fresh for every confirm, so no copy ever overwrites an
 * object a record already points at: a re-PUT through a still-valid
 * presigned URL followed by a second confirm of the same uploadId writes a
 * new key, and each record's key and counts come from the same request. The record switches only after that; the
 * staging object and the previous confirmed object are then deleted.
 *
 * Transitional: a confirm without uploadId (a client from before the split)
 * still uses the old deterministic key, and logs a warning every time.
 * Remove once the frontend sends uploadId everywhere.
 *
 * Counts come from the file, not the client: confirm reads the staged
 * report (pac-report-parser.ts) before copying it. A report of the other
 * standard is rejected, naming the right report; a report whose counts
 * cannot be read is stored with countsStatus 'unreadable' and null counts
 * (never zeros, which would read as a pass). Counts a client still sends
 * are ignored.
 *
 * Two slots per job: the PDF/UA report (JobExternalPacReport,
 * certification evidence) and the optional WCAG report
 * (JobExternalPacWcagReport, shown only), each under its own S3 folder.
 */

import { randomUUID } from 'crypto';
import { PutObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { JobExternalPacReport, JobExternalPacWcagReport, Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import type { PacCategoryCount } from '../../schemas/pac-categories.schemas';
import { readPacReport, pacTotals, type PacReportKind, type PacReportParse } from './pac-report-parser';
import { logger } from '../../lib/logger';
import { config } from '../../config';
import { s3Client, s3Service } from '../s3.service';
import { AppError } from '../../utils/app-error';
import { getCurrentRemediatedFileHash } from '../certification/remediated-file-hash';
import { revokeActiveCertification } from '../certification/certification-revoke';

const JOB_PAC_REPORT_PREFIX = 'job-storage';
// Matches comparison-study.service.ts's own UPLOAD_URL_EXPIRY_SECONDS --
// same real-world concern (a slow-connection upload of a multi-MB PAC
// report finishing after a too-short presigned URL already expired).
const UPLOAD_URL_EXPIRY_SECONDS = 30 * 60;

/**
 * Deterministic, job-ID-derived key -- computed the SAME way on both the
 * presign step and the confirm step below, so confirmJobPacReportUpload
 * never has to trust a client-supplied path (same convention as
 * comparison-study.service.ts's buildPacReportS3Key).
 */
function sanitiseFileName(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
}

/** Each slot's own folder under job-storage/<jobId>/. */
const SLOT_FOLDER: Record<PacReportKind, string> = {
  pdfua: 'external-pac-report',
  wcag: 'external-pac-wcag-report',
};

/** Legacy (pre-split) key: one per file name, so a re-upload overwrites it. PDF/UA slot only. */
function buildJobPacReportS3Key(jobId: string, filename: string): string {
  return `${JOB_PAC_REPORT_PREFIX}/${jobId}/${SLOT_FOLDER.pdfua}/${sanitiseFileName(filename)}`;
}

/**
 * Staging key for one upload: jobId from the route, a server-issued
 * uploadId (schema-validated UUID), the sanitised file name -- built the
 * same way at presign and at confirm, never a client-supplied path.
 */
function buildStagingKey(jobId: string, uploadId: string, filename: string, slot: PacReportKind = 'pdfua'): string {
  return `${JOB_PAC_REPORT_PREFIX}/${jobId}/${SLOT_FOLDER[slot]}/uploads/${uploadId}/${sanitiseFileName(filename)}`;
}

/**
 * Where confirmed bytes live. No upload URL is ever issued under this
 * prefix, and each confirm gets its own key (a fresh confirmId), so the
 * bytes behind a stored record -- and a certification pinned to its key --
 * can never be replaced in place.
 */
function buildConfirmedKey(jobId: string, uploadId: string, filename: string, slot: PacReportKind = 'pdfua'): string {
  const ext = /\.([a-z0-9]{1,8})$/.exec(sanitiseFileName(filename))?.[1] ?? 'bin';
  return `${JOB_PAC_REPORT_PREFIX}/${jobId}/${SLOT_FOLDER[slot]}/confirmed/${uploadId}/${randomUUID()}.${ext}`;
}

/** Larger than any PAC report; such a file is not read (and so is unreadable), never loaded whole. */
const MAX_REPORT_BYTES = 25 * 1024 * 1024;

const WRONG_REPORT_MESSAGE: Record<PacReportKind, string> = {
  pdfua:
    "This is PAC's WCAG report. Upload PAC's PDF/UA report here; the WCAG report can be added separately as the optional WCAG report.",
  wcag:
    "This is PAC's PDF/UA report. Upload it as the PDF/UA report; this slot takes PAC's WCAG report.",
};

/** Reads exactly the staged version that was HEADed. */
async function readStagedReport(stagingKey: string, etag: string | undefined, size: number): Promise<PacReportParse> {
  if (size > MAX_REPORT_BYTES) return { status: 'unreadable', reason: 'too-large' };
  let bytes: Uint8Array;
  try {
    const res = await s3Client.send(new GetObjectCommand({ Bucket: config.s3Bucket, Key: stagingKey, ...(etag ? { IfMatch: etag } : {}) }));
    if (!res.Body) return { status: 'unreadable', reason: 'pdf-error' };
    bytes = await res.Body.transformToByteArray();
  } catch (err) {
    if (isPreconditionFailed(err)) {
      throw AppError.conflict('The uploaded file changed while it was being confirmed -- confirm again', 'PAC_REPORT_UPLOAD_CHANGED');
    }
    throw err;
  }
  return readPacReport(bytes);
}

/** Rejects a report of the other standard, deleting its staged upload. */
async function rejectWrongReport(parse: PacReportParse, slot: PacReportKind, stagingKey: string, isStagingOnly: boolean): Promise<void> {
  if (!parse.kind || parse.kind === slot) return;
  if (isStagingOnly) await deleteObjectQuietly(stagingKey, 'wrong-standard upload');
  throw AppError.badRequest(WRONG_REPORT_MESSAGE[slot], 'PAC_REPORT_WRONG_STANDARD');
}

function summaryHasCounts(summary: JobPacReportSummaryInput | undefined): boolean {
  if (!summary) return false;
  return ['pass', 'fail', 'untested', 'humanRequired', 'notApplicable'].some((k) => summary[k as keyof JobPacReportSummaryInput] !== undefined)
    || (summary.categories?.length ?? 0) > 0;
}

/** Best effort: anything left under job-storage/<jobId>/ is swept by deleteJobFiles anyway. */
async function deleteObjectQuietly(s3Key: string, reason: string): Promise<void> {
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: s3Key }));
  } catch (err) {
    logger.warn(`[JobPacReport] Could not delete ${reason} ${s3Key}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isPreconditionFailed(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return !!e && (e.name === 'PreconditionFailed' || e.$metadata?.httpStatusCode === 412);
}

export interface JobPacReportUploadUrlResult {
  uploadUrl: string;
  expiresIn: number;
  /** Pass back to confirm: identifies this upload's own staging key. */
  uploadId: string;
}

/** Presigned PUT URL for an operator to upload a real PAC-tool report against a job. */
export async function getJobPacReportUploadUrl(
  jobId: string,
  filename: string,
  contentType: string,
  slot: PacReportKind = 'pdfua',
): Promise<JobPacReportUploadUrlResult> {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) {
    throw AppError.notFound('Job not found');
  }

  const uploadId = randomUUID();
  const s3Key = buildStagingKey(jobId, uploadId, filename, slot);
  const command = new PutObjectCommand({ Bucket: config.s3Bucket, Key: s3Key, ContentType: contentType });
  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: UPLOAD_URL_EXPIRY_SECONDS });
  return { uploadUrl, expiresIn: UPLOAD_URL_EXPIRY_SECONDS, uploadId };
}

export interface JobPacReportSummaryInput {
  pass?: number;
  fail?: number;
  untested?: number;
  humanRequired?: number;
  notApplicable?: number;
  /** PAC's per-category counts; display detail only (certification reads `fail`). */
  categories?: PacCategoryCount[];
}

export interface ConfirmJobPacReportInput {
  /** From the upload-url response. Optional only during the transition (see file comment). */
  uploadId?: string;
  originalFileName: string;
  mimeType: string;
  summary: JobPacReportSummaryInput;
  uploadedById: string;
}

/**
 * Step 2 of the upload flow: rebuild the key server-side (never trust a
 * client-supplied path), then verify the object actually landed via
 * HeadObjectCommand before writing the DB row -- a client that calls
 * confirm without ever completing the S3 PUT gets a clear 400 instead of a
 * row pointing at a nonexistent object. With an uploadId, the staged
 * version is then copied to its immutable confirmed key (see file comment).
 * upsert (not create) so a re-upload after a mistake doesn't need a manual
 * delete first.
 */
export async function confirmJobPacReportUpload(
  jobId: string,
  input: ConfirmJobPacReportInput,
): Promise<JobExternalPacReport> {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) {
    throw AppError.notFound('Job not found');
  }

  const stagingKey = input.uploadId
    ? buildStagingKey(jobId, input.uploadId, input.originalFileName)
    : buildJobPacReportS3Key(jobId, input.originalFileName);
  if (!input.uploadId) {
    logger.warn(
      `[JobPacReport] Legacy confirm without uploadId for job ${jobId} -- using the overwritable ` +
        `deterministic key ${stagingKey}. Update the client to send uploadId.`,
    );
  }
  if (summaryHasCounts(input.summary)) {
    logger.info(`[JobPacReport] Ignoring client-sent counts for job ${jobId}; counts are read from the report file.`);
  }

  let size: number;
  let etag: string | undefined;
  try {
    const head = await s3Client.send(new HeadObjectCommand({ Bucket: config.s3Bucket, Key: stagingKey }));
    size = head.ContentLength ?? 0;
    etag = head.ETag;
  } catch {
    throw AppError.badRequest('Uploaded file not found in S3 -- the upload may have failed or not completed yet');
  }

  const parse = await readStagedReport(stagingKey, etag, size);
  await rejectWrongReport(parse, 'pdfua', stagingKey, !!input.uploadId);

  let s3Key = stagingKey;
  if (input.uploadId) {
    s3Key = buildConfirmedKey(jobId, input.uploadId, input.originalFileName);
    try {
      await s3Client.send(new CopyObjectCommand({
        Bucket: config.s3Bucket,
        Key: s3Key,
        CopySource: `${config.s3Bucket}/${stagingKey}`,
        // Copy exactly the version whose size was just recorded.
        ...(etag ? { CopySourceIfMatch: etag } : {}),
      }));
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw AppError.conflict('The uploaded file changed while it was being confirmed -- confirm again', 'PAC_REPORT_UPLOAD_CHANGED');
      }
      throw err;
    }
  }

  // Bind the report to the exact remediated PDF it was run on (EPUB-from-
  // certified-PDF gate). Null when the job has no remediated file yet.
  const remediated = await getCurrentRemediatedFileHash(jobId);

  const parsed = parse.status === 'parsed' && parse.kind === 'pdfua' ? parse : null;
  const totals = parsed ? pacTotals(parsed.categories) : null;
  const data = {
    s3Key,
    originalFileName: input.originalFileName,
    mimeType: input.mimeType,
    size,
    // From the file only. Null (never 0) when it could not be read: the
    // certification gate then reports the count as missing.
    pass: totals?.pass ?? null,
    warned: totals?.warned ?? null,
    fail: totals?.fail ?? null,
    untested: null,
    humanRequired: null,
    notApplicable: null,
    // DbNull, not undefined: a re-upload must not keep the old report's.
    categories: parsed ? parsed.categories : Prisma.DbNull,
    countsStatus: parse.status,
    countsError: parse.status === 'unreadable' ? parse.reason : null,
    reportStandard: parse.standard ?? null,
    uploadedById: input.uploadedById,
    remediatedSha256: remediated?.sha256 ?? null,
  };
  if (parse.status === 'unreadable') {
    logger.warn(`[JobPacReport] Could not read counts from the PAC report for job ${jobId}: ${parse.reason}`);
  }

  const previous = await prisma.jobExternalPacReport.findUnique({ where: { jobId }, select: { id: true, s3Key: true } });
  const report = await prisma.jobExternalPacReport.upsert({
    where: { jobId },
    create: { jobId, ...data },
    update: data,
  });
  // Replacing the evidence an active EPUB-from-PDF certification relies on revokes it.
  if (previous) await revokeActiveCertification(jobId, 'pac-report-replaced');
  // Only once the record points at the confirmed copy do the staging object
  // and the previous confirmed object go.
  if (input.uploadId) await deleteObjectQuietly(stagingKey, 'staging upload');
  if (previous?.s3Key && previous.s3Key !== s3Key) {
    await deleteObjectQuietly(previous.s3Key, 'replaced report');
  }

  logger.info(`[JobPacReport] Confirmed external PAC report for job ${jobId}: ${s3Key}`);
  return report;
}

/** Returns the job's uploaded PAC report plus a presigned download URL, or null if none exists. */
export async function getJobPacReport(jobId: string): Promise<(JobExternalPacReport & { downloadUrl: string }) | null> {
  const report = await prisma.jobExternalPacReport.findUnique({ where: { jobId } });
  if (!report) return null;
  const { downloadUrl } = await s3Service.getPresignedDownloadUrl(report.s3Key);
  return { ...report, downloadUrl };
}

export interface ConfirmJobPacWcagReportInput {
  uploadId: string;
  originalFileName: string;
  mimeType: string;
  uploadedById: string;
}

/**
 * Confirms the optional WCAG report: same staging/confirmed split and
 * file reading as the PDF/UA report, its own row and S3 folder. A PDF/UA
 * report is rejected here, naming the right slot. Not certification
 * evidence, so replacing or deleting it revokes nothing.
 */
export async function confirmJobPacWcagReportUpload(
  jobId: string,
  input: ConfirmJobPacWcagReportInput,
): Promise<JobExternalPacWcagReport> {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) {
    throw AppError.notFound('Job not found');
  }

  const stagingKey = buildStagingKey(jobId, input.uploadId, input.originalFileName, 'wcag');
  let size: number;
  let etag: string | undefined;
  try {
    const head = await s3Client.send(new HeadObjectCommand({ Bucket: config.s3Bucket, Key: stagingKey }));
    size = head.ContentLength ?? 0;
    etag = head.ETag;
  } catch {
    throw AppError.badRequest('Uploaded file not found in S3 -- the upload may have failed or not completed yet');
  }

  const parse = await readStagedReport(stagingKey, etag, size);
  await rejectWrongReport(parse, 'wcag', stagingKey, true);

  const s3Key = buildConfirmedKey(jobId, input.uploadId, input.originalFileName, 'wcag');
  try {
    await s3Client.send(new CopyObjectCommand({
      Bucket: config.s3Bucket,
      Key: s3Key,
      CopySource: `${config.s3Bucket}/${stagingKey}`,
      ...(etag ? { CopySourceIfMatch: etag } : {}),
    }));
  } catch (err) {
    if (isPreconditionFailed(err)) {
      throw AppError.conflict('The uploaded file changed while it was being confirmed -- confirm again', 'PAC_REPORT_UPLOAD_CHANGED');
    }
    throw err;
  }

  const remediated = await getCurrentRemediatedFileHash(jobId);
  const parsed = parse.status === 'parsed' && parse.kind === 'wcag' ? parse : null;
  const totals = parsed ? pacTotals(parsed.guidelines) : null;
  const data = {
    s3Key,
    originalFileName: input.originalFileName,
    mimeType: input.mimeType,
    size,
    guidelines: parsed ? parsed.guidelines : Prisma.DbNull,
    pass: totals?.pass ?? null,
    warned: totals?.warned ?? null,
    fail: totals?.fail ?? null,
    countsStatus: parse.status,
    countsError: parse.status === 'unreadable' ? parse.reason : null,
    reportStandard: parse.standard ?? null,
    uploadedById: input.uploadedById,
    remediatedSha256: remediated?.sha256 ?? null,
  };
  if (parse.status === 'unreadable') {
    logger.warn(`[JobPacReport] Could not read counts from the PAC WCAG report for job ${jobId}: ${parse.reason}`);
  }

  const previous = await prisma.jobExternalPacWcagReport.findUnique({ where: { jobId }, select: { s3Key: true } });
  const report = await prisma.jobExternalPacWcagReport.upsert({
    where: { jobId },
    create: { jobId, ...data },
    update: data,
  });
  await deleteObjectQuietly(stagingKey, 'staging upload');
  if (previous?.s3Key && previous.s3Key !== s3Key) {
    await deleteObjectQuietly(previous.s3Key, 'replaced WCAG report');
  }
  logger.info(`[JobPacReport] Confirmed PAC WCAG report for job ${jobId}: ${s3Key}`);
  return report;
}

/** The job's WCAG report plus a presigned download URL, or null if none exists. */
export async function getJobPacWcagReport(jobId: string): Promise<(JobExternalPacWcagReport & { downloadUrl: string }) | null> {
  const report = await prisma.jobExternalPacWcagReport.findUnique({ where: { jobId } });
  if (!report) return null;
  const { downloadUrl } = await s3Service.getPresignedDownloadUrl(report.s3Key);
  return { ...report, downloadUrl };
}

/** Removes the job's WCAG report record, then its S3 object. False if none existed. */
export async function deleteJobPacWcagReport(jobId: string): Promise<boolean> {
  let deleted: { s3Key?: string | null };
  try {
    deleted = await prisma.jobExternalPacWcagReport.delete({ where: { jobId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return false;
    }
    throw err;
  }
  if (deleted?.s3Key) await deleteObjectQuietly(deleted.s3Key, 'deleted WCAG report');
  return true;
}

/**
 * Removes the job's uploaded PAC report record, then its S3 object.
 * Returns false (not an error) if none existed.
 */
export async function deleteJobPacReport(jobId: string): Promise<boolean> {
  let deleted: { s3Key?: string | null };
  try {
    deleted = await prisma.jobExternalPacReport.delete({ where: { jobId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return false;
    }
    throw err;
  }
  await revokeActiveCertification(jobId, 'pac-report-deleted');
  if (deleted?.s3Key) await deleteObjectQuietly(deleted.s3Key, 'deleted report');
  return true;
}
