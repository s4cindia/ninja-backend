/**
 * EPUB-from-certified-PDF, Phase 1 (5b-1): building the EPUB.
 *
 * requestEpubGeneration (epub-generation.service.ts) decides WHETHER to
 * build; this module is the converter it hands the request to:
 *
 *   startEpubBuild   records an EpubBuild row (QUEUED) and queues it on
 *                    the epub-build queue (in-process without Redis).
 *   runEpubBuild     the worker job, one stage at a time, each timed with
 *                    its worst event-loop lag:
 *     reading      certified PDF bytes re-hashed against the certification,
 *                  then the tag tree read in a worker thread
 *     model        Book Model
 *     images       figure images, and the cover (PR G): the publisher's
 *                  upload, else page 1 rendered
 *     writing      the EPUB file
 *     storing      the EPUB stored as a File (UPLOADED), and a rendered
 *                  cover too (reusing the confirmed one when identical)
 *     handing-off  an EPUB_ACCESSIBILITY job for that file, linked to the
 *                  PDF job, queued for audit through 5a's path
 *
 * A build stops at the first stage that throws or reports an error-severity
 * issue; the row records the stage, the code and every issue so far.
 * Builds never retry by themselves: a retry is a new request (and a new row).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { nanoid } from 'nanoid';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { areQueuesAvailable, getEpubBuildQueue } from '../../queues';
import { measureEventLoopLag } from '../../utils/event-loop-lag';
import { s3Service } from '../s3.service';
import { fileStorageService } from '../storage/file-storage.service';
import { getCertificationState } from '../certification/certification.service';
import { sha256Hex } from '../certification/remediated-file-hash';
import { enqueueEpubAudit } from '../epub/epub-audit-job.service';
import type { BookModel, ConversionIssue } from './book-model';
import { BookModelError, buildBookModel } from './pdf-to-book-model';
import { collectImageRefs, extractFigureImages, renderPageImage } from './figure-images';
import { coverImageHref, type EpubCover } from './epub-writer';
import { storedCover, type EpubBuildCover, type EpubCoverSource } from './epub-cover.service';
import { loadEpubAuditFile, readFileBuffer } from '../epub/epub-audit-job.service';
import { EpubWriterError, writeEpub } from './epub-writer';
import { readTaggedPdfTreeInThread, TreeReaderThreadError } from './tree-reader-thread';
import { effectivePrintIsbn, isValidIsbn13 } from './epub-settings';
import { normaliseCreators } from './epub-publication.service';
import { getEffectiveAiRemediationConfig } from '../pdf/ai-remediation-tenant-config.service';
import { epubFromPdfConfig } from '../../config/epub-from-pdf.config';
import type { EpubConverter, EpubGenerationRequest } from './epub-generation.service';
import { applyLongDescriptions, storedLongDescriptionsOf } from './figure-long-descriptions';

export type EpubBuildStage = 'reading' | 'model' | 'images' | 'writing' | 'storing' | 'handing-off';
export type EpubBuildStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';
const ACTIVE: EpubBuildStatus[] = ['QUEUED', 'RUNNING'];

/**
 * Whether an active build was lost, so the next request may replace it:
 * - RUNNING longer than epubFromPdfConfig.buildAbandonAfterMinutes (the
 *   worker died mid-build, e.g. a deploy; a redelivered queue job skips any
 *   row that isn't QUEUED, so it would otherwise stay RUNNING for ever);
 * - QUEUED with its queue job gone or finished. A queued build that is
 *   just waiting behind other books (concurrency 1) is never abandoned
 *   for its age alone. Without Redis (in-process) the age rule applies.
 */
export async function isAbandoned(build: { id: string; status: string; createdAt: Date; startedAt: Date | null }): Promise<boolean> {
  const limitMs = epubFromPdfConfig.buildAbandonAfterMinutes * 60 * 1000;
  const age = (since: Date) => Date.now() - since.getTime();
  if (build.status === 'RUNNING') return age(build.startedAt ?? build.createdAt) > limitMs;
  if (!areQueuesAvailable()) return age(build.createdAt) > limitMs;
  const queued = await getEpubBuildQueue().getJob(queueJobId(build.id));
  if (!queued) return true;
  const state = await queued.getState();
  return state === 'completed' || state === 'failed' || state === 'unknown';
}

const queueJobId = (buildId: string) => `epub-build-${buildId}`;

/** A failure with a stable code, recorded on the build row. */
export class EpubBuildError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'EpubBuildError';
  }
}

export interface EpubBuildStageStats {
  stage: EpubBuildStage;
  durationMs: number;
  maxEventLoopLagMs: number;
}

// ─── Requesting a build ──────────────────────────────────────────────────

/**
 * Records and queues a build. If one is already queued or running for the
 * same PDF job, that one is returned instead (a second click, or the
 * certify and flag triggers firing together, never starts two builds).
 */
export async function startEpubBuild(request: EpubGenerationRequest): Promise<{ buildId: string; created: boolean }> {
  const { build, created } = await prisma.$transaction(async (tx) => {
    // Serialises concurrent requests for the same PDF job.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`epub-build:${request.pdfJobId}`}))`;
    const active = await tx.epubBuild.findFirst({
      where: { pdfJobId: request.pdfJobId, status: { in: ACTIVE } },
      orderBy: { createdAt: 'desc' },
    });
    if (active && !(await isAbandoned(active))) return { build: active, created: false };
    if (active) {
      await tx.epubBuild.update({
        where: { id: active.id },
        data: {
          status: 'FAILED',
          errorCode: 'ABANDONED',
          errorMessage: active.status === 'RUNNING'
            ? `Still RUNNING after ${epubFromPdfConfig.buildAbandonAfterMinutes} minutes; the worker running it was probably stopped (e.g. a deploy).`
            : 'Still QUEUED, but its queue job is gone.',
          finishedAt: new Date(),
        },
      });
      logger.warn(`[EpubBuild] Job ${request.pdfJobId}: build ${active.id} abandoned (${active.status} since ${active.createdAt.toISOString()})`);
    }

    const pdfJob = await tx.job.findUnique({ where: { id: request.pdfJobId }, select: { tenantId: true } });
    const certification = await tx.jobCertification.findUnique({
      where: { id: request.certificationId },
      select: { pdfSha256: true },
    });
    if (!pdfJob || !certification) throw new EpubBuildError('NOT_FOUND', 'The PDF job or its certification no longer exists.');
    const row = await tx.epubBuild.create({
      data: {
        tenantId: pdfJob.tenantId,
        pdfJobId: request.pdfJobId,
        certificationId: request.certificationId,
        pdfSha256: certification.pdfSha256,
        trigger: request.trigger,
        requestedById: request.requestedById,
      },
    });
    return { build: row, created: true };
  });

  if (!created) {
    logger.info(`[EpubBuild] Job ${request.pdfJobId}: build ${build.id} is already ${build.status}; not starting another`);
    return { buildId: build.id, created: false };
  }

  if (areQueuesAvailable()) {
    try {
      await getEpubBuildQueue().add('epub-build', { buildId: build.id }, { jobId: queueJobId(build.id), attempts: 1 });
    } catch (error) {
      await finish(build.id, 'FAILED', { errorCode: 'ENQUEUE_FAILED', errorMessage: messageOf(error) });
      throw error;
    }
    logger.info(`[EpubBuild] Job ${request.pdfJobId}: build ${build.id} queued (${request.trigger})`);
  } else {
    logger.warn(`[EpubBuild] Redis not available -- running build ${build.id} in-process`);
    void runEpubBuild(build.id).catch((error) =>
      logger.error(`[EpubBuild] In-process build ${build.id} failed unexpectedly`, error as Error),
    );
  }
  return { buildId: build.id, created: true };
}

/** The converter requestEpubGeneration hands open-gate requests to. */
export const epubBuildConverter: EpubConverter = {
  isAvailable: () => true,
  start: async (request) => {
    await startEpubBuild(request);
  },
};

// ─── Storing an EPUB ─────────────────────────────────────────────────────

/**
 * Stores an EPUB as a File (UPLOADED): S3 under the existing uploads/
 * prefix, or a local file without S3. Used for built and released EPUBs.
 */
export async function storeEpubFile(
  tenantId: string,
  fileName: string,
  buffer: Buffer,
  metadata: Record<string, string>,
) {
  return storeBuildFile(tenantId, fileName, buffer, 'application/epub+zip', metadata);
}

/** Stores a file a build made (an EPUB, a rendered cover) as a File (UPLOADED). */
export async function storeBuildFile(
  tenantId: string,
  fileName: string,
  buffer: Buffer,
  mimeType: string,
  metadata: Record<string, string | number>,
) {
  let location: { storageType: 'S3' | 'LOCAL'; key: string };
  if (s3Service.isConfigured()) {
    location = { storageType: 'S3', key: await s3Service.uploadBuffer(tenantId, fileName, buffer, mimeType) };
  } else {
    const dir = path.join(process.cwd(), 'uploads', 'epub-builds', tenantId);
    await fs.promises.mkdir(dir, { recursive: true });
    const local = path.join(dir, `${nanoid()}${path.extname(fileName)}`);
    await fs.promises.writeFile(local, buffer);
    location = { storageType: 'LOCAL', key: local };
  }
  return prisma.file.create({
    data: {
      id: nanoid(),
      tenantId,
      filename: fileName,
      originalName: fileName,
      mimeType,
      size: buffer.length,
      path: location.key,
      storageType: location.storageType,
      storagePath: location.storageType === 'S3' ? location.key : null,
      status: 'UPLOADED',
      metadata,
      updatedAt: new Date(),
    },
  });
}

// ─── Running a build ─────────────────────────────────────────────────────

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string {
  if (error instanceof EpubBuildError || error instanceof BookModelError || error instanceof EpubWriterError) return error.code;
  if (error instanceof TreeReaderThreadError) return error.code ?? 'PDF_READ_FAILED';
  return 'UNEXPECTED';
}

async function finish(
  buildId: string,
  status: 'SUCCEEDED' | 'FAILED',
  data: Omit<Prisma.EpubBuildUpdateInput, 'status' | 'finishedAt'>,
): Promise<void> {
  await prisma.epubBuild.update({ where: { id: buildId }, data: { ...data, status, finishedAt: new Date() } });
}

/**
 * pageBreakSource for a book with page-break markers (Phase 2, PR B; Q1).
 * Until the print ISBN is captured (PR E), the PDF's XMP document id names
 * the source of the page numbers, with a build warning the release
 * checklist shows; with neither, the writer warns PAGE_SOURCE_MISSING.
 * Release is not blocked either way.
 */
export function pageBreakSourceFor(model: BookModel, printIsbn: string | null = null): { source: string | null; issue: ConversionIssue | null } {
  if (model.report.stats.pageBreaks.markers === 0) return { source: null, issue: null };
  if (printIsbn && isValidIsbn13(printIsbn)) return { source: `urn:isbn:${printIsbn}`, issue: null };
  const id = model.source.documentId?.trim();
  if (!id) return { source: null, issue: null };
  return {
    source: id,
    issue: {
      code: 'PAGE_SOURCE_FROM_PDF_ID', severity: 'warning', count: 1, samples: [],
      message: 'The page list names the PDF\'s document id as the source of its page numbers; the print edition\'s ISBN is not set.',
    },
  };
}

/**
 * dc:creator and dc:publisher for a build (Q3): the job's values, else the
 * PDF's XMP dc:creator and the tenant's default publisher. Release, not the
 * build, waits for them to be confirmed.
 */
export async function publicationFor(
  job: { tenantId: string; epubCreators: unknown; epubPublisher: string | null },
  model: BookModel,
): Promise<{ creators: string[]; publisher: string | null }> {
  const own = Array.isArray(job.epubCreators) && job.epubCreators.every((c) => typeof c === 'string') ? job.epubCreators as string[] : null;
  const publisher = job.epubPublisher ?? ((await getEffectiveAiRemediationConfig(job.tenantId)).epubDefaultPublisher?.trim() || null);
  return { creators: normaliseCreators(own ?? model.source.creators), publisher };
}

/** A UUID derived from the PDF job id, so every rebuild of one job keeps the same placeholder identifier. */
export function placeholderUuidFor(pdfJobId: string): string {
  const h = createHash('sha256').update(`epub-placeholder:${pdfJobId}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The job's EPUB ISBN as 13 digits, or null when unset or invalid (the placeholder identifier is used). */
export function epubIsbnDigits(isbn: string | null): string | null {
  if (!isbn) return null;
  const digits = isbn.replace(/\D/g, '');
  return isValidIsbn13(digits) ? digits : null;
}

export function epubFileNameFor(pdfFileName: unknown): string {
  const base = typeof pdfFileName === 'string' && pdfFileName.trim() ? path.basename(pdfFileName.trim()) : 'document.pdf';
  return `${base.replace(/\.pdf$/i, '')}.epub`;
}

/** The cover for a build: what goes into the EPUB, and what the build records. */
export interface PreparedCover {
  epub: EpubCover;
  source: EpubCoverSource;
  /** The upload's File; null for a render (stored after the EPUB, when it is new). */
  fileId: string | null;
  buffer: Buffer;
  sha256: string;
  width: number;
  height: number;
}

const issue = (code: string, severity: ConversionIssue['severity'], message: string): ConversionIssue =>
  ({ code, severity, message, count: 1, samples: [] });

/**
 * The publisher's uploaded cover (its stored bytes, checked against the
 * sha256 recorded at upload; an error when it can't be read), else page 1
 * of the certified PDF rendered (a warning when that fails: the EPUB is
 * built without a cover, and release is blocked until it has one).
 */
export async function prepareCover(
  job: { epubCoverSource: string | null; epubCoverFileId: string | null },
  pdfBytes: Uint8Array,
  workDir: string,
): Promise<{ cover: PreparedCover | null; issues: ConversionIssue[] }> {
  if (job.epubCoverSource === 'upload') {
    const stored = await storedCover(job.epubCoverFileId);
    let buffer: Buffer | null = null;
    if (stored) {
      try {
        buffer = await readFileBuffer(await loadEpubAuditFile(stored.fileId));
      } catch (error) {
        logger.warn(`[EpubBuild] Cover file ${stored.fileId} could not be read: ${messageOf(error)}`);
      }
    }
    const sha256 = buffer ? sha256Hex(buffer) : null;
    if (!stored || !buffer || !stored.sha256 || sha256 !== stored.sha256 || (stored.mediaType !== 'image/jpeg' && stored.mediaType !== 'image/png')) {
      return { cover: null, issues: [issue('COVER_UNAVAILABLE', 'error', 'The uploaded cover could not be read back as it was uploaded. Upload the cover again and rebuild.')] };
    }
    const mediaType = stored.mediaType as EpubCover['mediaType'];
    const filePath = path.join(workDir, path.basename(coverImageHref(mediaType)));
    await fs.promises.writeFile(filePath, buffer);
    return {
      cover: { epub: { filePath, mediaType }, source: 'upload', fileId: stored.fileId, buffer, sha256: sha256!, width: stored.width ?? 0, height: stored.height ?? 0 },
      issues: [],
    };
  }
  try {
    const page = await renderPageImage(pdfBytes, 0);
    const filePath = path.join(workDir, path.basename(coverImageHref(page.mediaType)));
    await fs.promises.writeFile(filePath, page.buffer);
    return {
      cover: { epub: { filePath, mediaType: page.mediaType }, source: 'pdf-page', fileId: null, buffer: page.buffer, sha256: page.sha256, width: page.width, height: page.height },
      issues: [],
    };
  } catch (error) {
    return { cover: null, issues: [issue('COVER_RENDER_FAILED', 'warning', `Page 1 could not be rendered as the cover (${messageOf(error)}); the EPUB has no cover. Upload one and rebuild.`)] };
  }
}

function stageErrors(issues: ConversionIssue[]): ConversionIssue[] {
  return issues.filter((i) => i.severity === 'error');
}

/**
 * The cover as the build records it (stats.cover). A render identical to
 * the job's current cover File (a rebuild from the same PDF) reuses it, so
 * a confirmed page-1 cover stays confirmed; a new render is stored.
 */
async function recordCover(
  job: { id: string; tenantId: string; epubCoverFileId: string | null },
  cover: PreparedCover,
  buildId: string,
): Promise<EpubBuildCover> {
  let fileId = cover.fileId;
  if (!fileId) {
    const current = await storedCover(job.epubCoverFileId);
    fileId = current?.sha256 === cover.sha256
      ? current.fileId
      : (await storeBuildFile(job.tenantId, `cover${path.extname(cover.epub.filePath)}`, cover.buffer, cover.epub.mediaType, {
        epubCover: 'pdf-page', pdfJobId: job.id, epubBuildId: buildId, sha256: cover.sha256, width: cover.width, height: cover.height,
      })).id;
  }
  return {
    source: cover.source, fileId, sha256: cover.sha256, mediaType: cover.epub.mediaType,
    width: cover.width, height: cover.height, bytes: cover.buffer.length,
  };
}

/**
 * Runs one build to SUCCEEDED or FAILED. Never throws for a build failure
 * (that is recorded on the row); a build that isn't QUEUED is left alone,
 * so a duplicate queue delivery can't run it twice.
 */
export async function runEpubBuild(buildId: string): Promise<EpubBuildStatus> {
  const claimed = await prisma.epubBuild.updateMany({
    where: { id: buildId, status: 'QUEUED' },
    data: { status: 'RUNNING', startedAt: new Date() },
  });
  if (claimed.count === 0) {
    logger.warn(`[EpubBuild] Build ${buildId} is not QUEUED; skipping`);
    const row = await prisma.epubBuild.findUnique({ where: { id: buildId }, select: { status: true } });
    return (row?.status as EpubBuildStatus | undefined) ?? 'FAILED';
  }
  const build = await prisma.epubBuild.findUniqueOrThrow({ where: { id: buildId } });

  const issues: ConversionIssue[] = [];
  const stages: EpubBuildStageStats[] = [];
  const extra: Record<string, unknown> = {};
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'epub-build-'));
  let stage: EpubBuildStage = 'reading';

  const runStage = async <T>(name: EpubBuildStage, fn: () => Promise<T>): Promise<T> => {
    stage = name;
    await prisma.epubBuild.update({ where: { id: buildId }, data: { stage: name } });
    const timing = await measureEventLoopLag(`epub-build ${buildId} ${name}`, fn);
    stages.push({ stage: name, durationMs: timing.durationMs, maxEventLoopLagMs: timing.maxEventLoopLagMs });
    return timing.result;
  };
  const addIssues = (more: ConversionIssue[], failCode: string) => {
    issues.push(...more);
    const errors = stageErrors(more);
    if (errors.length > 0) {
      throw new EpubBuildError(failCode, errors.map((e) => `${e.code}: ${e.message}`).join(' | '));
    }
  };
  const stats = () => ({ stages, ...extra }) as unknown as Prisma.InputJsonValue;

  try {
    const pdfJob = await prisma.job.findUniqueOrThrow({
      where: { id: build.pdfJobId },
      select: {
        id: true, tenantId: true, userId: true, productId: true, assignedById: true, assignedAt: true, input: true, output: true,
        epubIsbn: true, printIsbn: true, product: { select: { isbn: true } }, epubCreators: true, epubPublisher: true,
        epubCoverSource: true, epubCoverFileId: true,
      },
    });

    // ── reading ──
    const { pdfBytes, tree } = await runStage('reading', async () => {
      // Re-validates (and revokes if stale) on read, so a PDF or evidence
      // change since the request stops the build here.
      const { active } = await getCertificationState(build.pdfJobId);
      if (!active || active.id !== build.certificationId) {
        throw new EpubBuildError('CERTIFICATION_NOT_ACTIVE', 'The certification this build was requested for is no longer active. Re-certify the PDF and build again.');
      }
      const bytes = await fileStorageService.downloadFile(active.remediatedFileRef);
      if (sha256Hex(bytes) !== build.pdfSha256) {
        throw new EpubBuildError('PDF_CHANGED', 'The remediated PDF no longer matches the certified file. Re-certify it and build again.');
      }
      const pdf = new Uint8Array(bytes);
      return { pdfBytes: pdf, tree: await readTaggedPdfTreeInThread(pdf) };
    });
    extra.pageCount = tree.pageCount;

    // ── model ──
    const model = await runStage('model', () => buildBookModel(tree));
    extra.model = model.report.stats;
    // The PDF's XMP creators: the prefill GET /epub-metadata offers (PR E).
    extra.source = { xmpCreators: model.source.creators };
    addIssues(model.report.issues, 'CONVERSION_ERRORS');
    // Long descriptions (PR J): the short alts stored next to them, joined
    // to figures by exact /Alt text and page. Misses are warnings only.
    const longDescriptions = applyLongDescriptions(model, storedLongDescriptionsOf(await prisma.figureAltEdit.findMany({
      where: { jobId: pdfJob.id },
      select: { elementRef: true, pageNumber: true, newAlt: true, longDescription: true, shortAlt: true, editedAt: true },
    })));
    extra.longDescriptions = longDescriptions.stats;
    addIssues(longDescriptions.issues, 'CONVERSION_ERRORS');

    // ── images ── (figures, then the cover)
    const { images, cover } = await runStage('images', async () => ({
      images: await extractFigureImages(pdfBytes, collectImageRefs(model), workDir),
      cover: await prepareCover(pdfJob, pdfBytes, workDir),
    }));
    extra.images = images.stats;
    addIssues(images.issues, 'IMAGE_ERRORS');
    addIssues(cover.issues, 'COVER_ERRORS');

    // ── writing ──
    const epubPath = path.join(workDir, 'book.epub');
    const printIsbn = effectivePrintIsbn(pdfJob.printIsbn, pdfJob.product?.isbn, pdfJob.epubIsbn);
    const pageSource = pageBreakSourceFor(model, printIsbn.isbn);
    if (pageSource.issue) issues.push(pageSource.issue);
    const publication = await publicationFor(pdfJob, model);
    extra.publication = { creators: publication.creators.length, publisher: !!publication.publisher, printIsbnSource: printIsbn.source };
    const written = await runStage('writing', () =>
      writeEpub(model, images.assets, {
        isbn: epubIsbnDigits(pdfJob.epubIsbn),
        placeholderUuid: placeholderUuidFor(pdfJob.id),
        pageBreakSource: pageSource.source,
        creators: publication.creators,
        publisher: publication.publisher,
        cover: cover.cover?.epub ?? null,
      }, epubPath),
    );
    extra.epub = {
      bytes: written.bytes,
      identifier: written.identifier,
      placeholderIdentifier: written.placeholderIdentifier,
      navEntries: written.navEntries,
      pageListEntries: written.pageListEntries,
      pageLinks: written.pageLinks,
      files: written.files.length,
      // What the EPUB claims, and the facts it was derived from (GET /epub-build, /epub-metadata).
      accessibility: {
        accessModes: written.accessibility.accessModes,
        accessModeSufficient: written.accessibility.accessModeSufficient,
        features: written.accessibility.features,
      },
      contentFacts: written.contentFacts,
    };
    addIssues(written.issues, 'WRITE_ERRORS');

    // ── storing ──
    const input = (pdfJob.input && typeof pdfJob.input === 'object' ? pdfJob.input : {}) as Record<string, unknown>;
    const fileName = epubFileNameFor(input.fileName);
    const file = await runStage('storing', async () => {
      const stored = await storeEpubFile(pdfJob.tenantId, fileName, await fs.promises.readFile(epubPath), { sourcePdfJobId: pdfJob.id, epubBuildId: buildId });
      if (cover.cover) extra.cover = await recordCover(pdfJob, cover.cover, buildId);
      return stored;
    });

    // ── handing-off ──
    const epubJob = await runStage('handing-off', async () => {
      const job = await prisma.job.create({
        data: {
          id: nanoid(),
          tenantId: pdfJob.tenantId,
          userId: pdfJob.userId,
          productId: pdfJob.productId,
          assignedById: pdfJob.assignedById,
          assignedAt: pdfJob.assignedAt,
          type: 'EPUB_ACCESSIBILITY',
          status: 'QUEUED',
          input: {
            fileId: file.id,
            fileName: file.originalName,
            mimeType: file.mimeType,
            size: file.size,
            storageType: file.storageType,
            storagePath: file.storagePath,
            sourcePdfJobId: pdfJob.id,
            sourceCertificationId: build.certificationId,
            sourceEpubBuildId: buildId,
          },
          updatedAt: new Date(),
        },
      });
      const output = (pdfJob.output && typeof pdfJob.output === 'object' ? pdfJob.output : {}) as Record<string, unknown>;
      await prisma.job.update({
        where: { id: pdfJob.id },
        data: { output: { ...output, derivedEpubJobId: job.id } as Prisma.InputJsonValue },
      });
      await prisma.file.update({ where: { id: file.id }, data: { status: 'PROCESSING', latestJobId: job.id } });
      try {
        await enqueueEpubAudit(job, file);
      } catch (error) {
        await prisma.job.update({ where: { id: job.id }, data: { status: 'FAILED', error: messageOf(error), completedAt: new Date() } }).catch(() => {});
        await prisma.file.update({ where: { id: file.id }, data: { status: 'ERROR' } }).catch(() => {});
        throw new EpubBuildError('AUDIT_ENQUEUE_FAILED', `The EPUB was built, but its audit could not be started: ${messageOf(error)}`);
      }
      return job;
    });

    await finish(buildId, 'SUCCEEDED', {
      issues: issues as unknown as Prisma.InputJsonValue,
      stats: stats(),
      epubFileId: file.id,
      epubSha256: written.sha256,
      epubJobId: epubJob.id,
    });
    logger.info(`[EpubBuild] Build ${buildId} for job ${build.pdfJobId} SUCCEEDED: EPUB job ${epubJob.id}`);
    return 'SUCCEEDED';
  } catch (error) {
    const code = codeOf(error);
    logger.error(`[EpubBuild] Build ${buildId} for job ${build.pdfJobId} FAILED at ${stage}: ${code}: ${messageOf(error)}`);
    await finish(buildId, 'FAILED', {
      stage,
      errorCode: code,
      errorMessage: messageOf(error).slice(0, 4000),
      issues: issues as unknown as Prisma.InputJsonValue,
      stats: stats(),
    }).catch((e) => logger.error(`[EpubBuild] Could not record the failure of build ${buildId}`, e as Error));
    return 'FAILED';
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
