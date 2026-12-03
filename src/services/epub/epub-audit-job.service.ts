/**
 * EPUB audit for a queued job (EPUB-from-PDF Phase 1, PR 5a).
 *
 * Moved out of epub.controller.ts's processAuditInBackground, which ran the
 * whole audit (EPUBCheck, Ace, the JS validators) inside the web process
 * (1 vCPU), so a large EPUB competed with every API request and the ALB
 * health check. It now runs in the worker process from the accessibility
 * queue (see accessibility.processor.ts), the same way PDF audits do; the
 * web process only creates the job and enqueues it.
 *
 * The steps are the old function's, unchanged and in the same order:
 *   1. read the uploaded file (S3 or local path);
 *   2. save it to the job's storage (remediation reads it from there);
 *   3. epubAuditService.runAudit;
 *   4. write the output to the job -- before the remediation plan, which
 *      reads it from the job;
 *   5. create the remediation plan (a failure is logged, not fatal).
 * Marking the job COMPLETED/FAILED and the File PROCESSED/ERROR is the
 * caller's: the base worker does it for queued jobs (base.worker.ts), and
 * runEpubAuditInProcess below does it when Redis isn't available.
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { nanoid } from 'nanoid';
import { FileStatus, Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { s3Service } from '../s3.service';
import { fileStorageService } from '../storage/file-storage.service';
import { epubAuditService } from './epub-audit.service';
import { remediationService } from './remediation.service';
import { areQueuesAvailable, getAccessibilityQueue, JOB_TYPES } from '../../queues';
import { withHeartbeat } from '../../utils/heartbeat';

/** How often a running EPUB audit reports progress (well under once a minute). */
export const EPUB_AUDIT_HEARTBEAT_MS = 30_000;

/** One heartbeat: touch the job row (the watchdog's "progress"), then the caller's own beat (lock renewal). */
function auditBeat(jobId: string, onHeartbeat?: () => Promise<void>): () => Promise<void> {
  return async () => {
    await prisma.job.update({ where: { id: jobId }, data: { updatedAt: new Date() } });
    await onHeartbeat?.();
  };
}

/** The File fields the audit needs. */
export interface EpubAuditFile {
  id: string;
  originalName: string;
  storageType: string;
  storagePath: string | null;
  path: string | null;
}

export async function loadEpubAuditFile(fileId: string): Promise<EpubAuditFile> {
  const file = await prisma.file.findUnique({
    where: { id: fileId },
    select: { id: true, originalName: true, storageType: true, storagePath: true, path: true },
  });
  if (!file) throw new Error(`File ${fileId} not found`);
  return file;
}

/** The EPUB's bytes, from S3 or the local path (also used at release, 5b-3). */
export async function readFileBuffer(file: EpubAuditFile): Promise<Buffer> {
  if (file.storageType === 'S3' && file.storagePath) {
    logger.info(`[EPUB audit] Fetching file from S3: ${file.storagePath}`);
    return s3Service.getFileBuffer(file.storagePath);
  }
  if (file.path) {
    logger.info(`[EPUB audit] Reading file from local path: ${file.path}`);
    return fs.promises.readFile(file.path);
  }
  throw new Error('No valid file path available (neither S3 nor local)');
}

/** A re-audit's `{ fileId }` that can't be used; `status` is the HTTP status to answer with. */
export class ReauditFileError extends Error {
  constructor(message: string, readonly status: 400 | 404) {
    super(message);
    this.name = 'ReauditFileError';
  }
}

/**
 * The EPUB for a re-audit sent as `{ fileId }`: a file uploaded through the presigned flow
 * (POST /uploads/presign, PUT to S3, POST /uploads/:fileId/confirm). Large binary multipart
 * bodies can be rejected before they reach the API, so the frontend uploads to S3 directly,
 * as it does for other files.
 *
 * The file must belong to the caller's tenant (404 otherwise, so another tenant's file IDs
 * aren't confirmed to exist), be confirmed (status UPLOADED) and be an EPUB.
 */
export async function loadReauditUpload(
  fileId: string,
  tenantId: string,
): Promise<{ buffer: Buffer; originalname: string }> {
  const file = await prisma.file.findFirst({
    where: { id: fileId, tenantId },
    select: { id: true, originalName: true, storageType: true, storagePath: true, path: true, status: true },
  });
  if (!file) throw new ReauditFileError('File not found', 404);
  if (file.status !== 'UPLOADED') {
    throw new ReauditFileError(`File upload not confirmed (status ${file.status})`, 400);
  }
  if (!file.originalName.toLowerCase().endsWith('.epub')) {
    throw new ReauditFileError('The file is not an EPUB', 400);
  }
  return { buffer: await readFileBuffer(file), originalname: file.originalName };
}

/**
 * Runs the audit for `jobId` and writes its output to the job (status is
 * left to the caller). Returns the output as written.
 */
export async function runEpubAuditForJob(
  jobId: string,
  file: EpubAuditFile,
  options: { onHeartbeat?: () => Promise<void> } = {},
): Promise<Record<string, unknown>> {
  const fileBuffer = await readFileBuffer(file);
  await fileStorageService.saveFile(jobId, file.originalName, fileBuffer);

  // EPUBCheck + Ace on a large book can take many minutes. Report progress
  // throughout, so neither the stale-job watchdog (no update for 20 min)
  // nor BullMQ's stalled-job check (via onHeartbeat) takes it for dead.
  const result = await withHeartbeat(
    // allowLongAce: this heartbeat covers a large EPUB's longer Ace limit.
    () => epubAuditService.runAudit(fileBuffer, jobId, file.originalName, { allowLongAce: true }),
    auditBeat(jobId, options.onHeartbeat),
    EPUB_AUDIT_HEARTBEAT_MS,
    `EPUB audit ${jobId}`,
  );
  const output = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
  // The exact bytes audited: release refuses an EPUB whose file changed since (5b-3).
  output.auditedFileSha256 = createHash('sha256').update(fileBuffer).digest('hex');

  await prisma.job.update({
    where: { id: jobId },
    data: { output: output as Prisma.InputJsonValue },
  });

  try {
    await remediationService.createRemediationPlan(jobId);
    logger.info(`[EPUB audit] Auto-created remediation plan for job ${jobId}`);
  } catch (remediationError) {
    logger.warn(`[EPUB audit] Failed to auto-create remediation plan for job ${jobId}: ${remediationError instanceof Error ? remediationError.message : 'Unknown error'}`);
  }

  return output;
}

/**
 * The whole job, in this process: for when Redis isn't configured (local
 * development). Same status handling as the old processAuditInBackground.
 */
export async function runEpubAuditInProcess(jobId: string, file: EpubAuditFile): Promise<void> {
  try {
    await prisma.job.update({ where: { id: jobId }, data: { status: 'PROCESSING', startedAt: new Date() } });
    const output = await runEpubAuditForJob(jobId, file);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'COMPLETED', output: output as Prisma.InputJsonValue, completedAt: new Date() },
    });
    await prisma.file.update({ where: { id: file.id }, data: { status: FileStatus.PROCESSED } });
    logger.info(`[EPUB audit] Completed job ${jobId} in-process`);
  } catch (error) {
    logger.error(`[EPUB audit] Job ${jobId} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error', completedAt: new Date() },
    }).catch(() => {});
    await prisma.file.update({ where: { id: file.id }, data: { status: FileStatus.ERROR } }).catch(() => {});
  }
}

/**
 * Hands the audit to the worker process (accessibility queue), the way PDF
 * audits go; without Redis (local development) it runs in this process.
 * One attempt, as before: the old in-process path never retried, and a
 * retry after an Ace timeout would only multiply the wait.
 */
export async function enqueueEpubAudit(
  job: { id: string; tenantId: string; userId: string },
  file: EpubAuditFile,
): Promise<void> {
  if (areQueuesAvailable()) {
    await getAccessibilityQueue().add(
      'epub-audit',
      {
        type: JOB_TYPES.EPUB_ACCESSIBILITY,
        tenantId: job.tenantId,
        userId: job.userId,
        fileId: file.id,
        options: { dbJobId: job.id, fileName: file.originalName },
      },
      { jobId: job.id, attempts: 1 },
    );
    logger.info(`[EPUB] Job ${job.id} (from fileId ${file.id}) enqueued for audit in the worker`);
  } else {
    logger.warn(`[EPUB] Redis not available -- auditing job ${job.id} in-process`);
    await runEpubAuditInProcess(job.id, file);
  }
}

// ─── Re-audit (5a-2) ─────────────────────────────────────────────────────
//
// A re-audit checks a remediated EPUB against the job's remediation plan.
// It used to run inside the web request (raced against 25 s); like the
// audit (5a), it now runs on the worker's accessibility queue as its own
// EPUB_ACCESSIBILITY job, with the same heartbeat and lock renewal.

/** Marks an accessibility-queue job as a re-audit (job.data.options.auditType). */
export const REAUDIT_AUDIT_TYPE = 'reaudit';

interface ReauditInput {
  sourceJobId: string;
  fileName: string;
  auditType: typeof REAUDIT_AUDIT_TYPE;
}

function reauditInput(input: unknown): ReauditInput | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  return i.auditType === REAUDIT_AUDIT_TYPE && typeof i.sourceJobId === 'string' && typeof i.fileName === 'string'
    ? { sourceJobId: i.sourceJobId, fileName: i.fileName, auditType: REAUDIT_AUDIT_TYPE }
    : null;
}

/**
 * Creates the re-audit job (QUEUED) for `sourceJobId`, keeps the uploaded
 * EPUB in that job's storage, and queues it (in this process without Redis).
 */
export async function startEpubReaudit(
  sourceJobId: string,
  upload: { buffer: Buffer; originalname: string },
): Promise<{ reauditJobId: string }> {
  const source = await prisma.job.findUnique({ where: { id: sourceJobId }, select: { tenantId: true, userId: true } });
  if (!source) throw new Error('Original job not found');

  const fileName = path.basename(upload.originalname || '') || 'remediated.epub';
  const reauditJobId = nanoid();
  const input: ReauditInput = { sourceJobId, fileName, auditType: REAUDIT_AUDIT_TYPE };
  await prisma.job.create({
    data: {
      id: reauditJobId,
      tenantId: source.tenantId,
      userId: source.userId,
      type: 'EPUB_ACCESSIBILITY',
      status: 'QUEUED',
      input: input as unknown as Prisma.InputJsonValue,
      updatedAt: new Date(),
    },
  });

  try {
    await fileStorageService.saveFile(reauditJobId, fileName, upload.buffer);
    if (areQueuesAvailable()) {
      await getAccessibilityQueue().add(
        'epub-reaudit',
        {
          type: JOB_TYPES.EPUB_ACCESSIBILITY,
          tenantId: source.tenantId,
          userId: source.userId,
          options: { dbJobId: reauditJobId, auditType: REAUDIT_AUDIT_TYPE, sourceJobId, fileName },
        },
        { jobId: reauditJobId, attempts: 1 },
      );
      logger.info(`[Re-audit] Job ${reauditJobId} (for ${sourceJobId}) queued for the worker`);
    } else {
      logger.warn(`[Re-audit] Redis not available -- re-auditing ${reauditJobId} in-process`);
      void runEpubReauditInProcess(reauditJobId);
    }
  } catch (error) {
    await prisma.job.update({
      where: { id: reauditJobId },
      data: { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error', completedAt: new Date() },
    }).catch(() => {});
    throw error;
  }
  return { reauditJobId };
}

/**
 * Runs the re-audit for its job, with the audit heartbeat, and writes the
 * output: the new audit's own output plus `reaudit`, the comparison with
 * the plan. Status is left to the caller (the base worker, or the
 * in-process runner).
 */
export async function runEpubReauditForJob(
  reauditJobId: string,
  options: { onHeartbeat?: () => Promise<void> } = {},
): Promise<Record<string, unknown>> {
  const job = await prisma.job.findUnique({ where: { id: reauditJobId }, select: { input: true } });
  const input = reauditInput(job?.input);
  if (!input) throw new Error(`Job ${reauditJobId} is not an EPUB re-audit`);
  const buffer = await fileStorageService.getFile(reauditJobId, input.fileName);
  if (!buffer) throw new Error(`The uploaded EPUB for re-audit ${reauditJobId} is missing from storage`);

  const comparison = await withHeartbeat(
    () => remediationService.reauditEpub(input.sourceJobId, { buffer, originalname: input.fileName }, { reauditJobId, allowLongAce: true }),
    auditBeat(reauditJobId, options.onHeartbeat),
    EPUB_AUDIT_HEARTBEAT_MS,
    `EPUB re-audit ${reauditJobId}`,
  );

  // runAudit stored the new audit's output; add the comparison to it.
  const stored = await prisma.job.findUnique({ where: { id: reauditJobId }, select: { output: true } });
  const auditOutput = (stored?.output && typeof stored.output === 'object' ? stored.output : {}) as Record<string, unknown>;
  const output: Record<string, unknown> = {
    ...auditOutput,
    auditedFileSha256: createHash('sha256').update(buffer).digest('hex'),
    reaudit: JSON.parse(JSON.stringify(comparison)),
  };
  await prisma.job.update({ where: { id: reauditJobId }, data: { output: output as Prisma.InputJsonValue } });
  return output;
}

/** The whole re-audit in this process (no Redis): PROCESSING, then COMPLETED or FAILED. */
export async function runEpubReauditInProcess(reauditJobId: string): Promise<void> {
  try {
    await prisma.job.update({ where: { id: reauditJobId }, data: { status: 'PROCESSING', startedAt: new Date() } });
    const output = await runEpubReauditForJob(reauditJobId);
    await prisma.job.update({
      where: { id: reauditJobId },
      data: { status: 'COMPLETED', output: output as Prisma.InputJsonValue, completedAt: new Date() },
    });
  } catch (error) {
    logger.error(`[Re-audit] Job ${reauditJobId} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    await prisma.job.update({
      where: { id: reauditJobId },
      data: { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error', completedAt: new Date() },
    }).catch(() => {});
  }
}

export type EpubReauditState =
  | { status: 'QUEUED' | 'PROCESSING' }
  | { status: 'COMPLETED'; result: Record<string, unknown> }
  | { status: 'FAILED'; error: string };

/**
 * Where a re-audit of `sourceJobId` stands, or null when `reauditJobId`
 * isn't one. COMPLETED only once the comparison is written: runAudit marks
 * the job COMPLETED with the bare audit before the comparison exists.
 */
export async function getEpubReauditState(sourceJobId: string, reauditJobId: string): Promise<EpubReauditState | null> {
  const job = await prisma.job.findUnique({
    where: { id: reauditJobId },
    select: { status: true, input: true, output: true, error: true },
  });
  if (!job || reauditInput(job.input)?.sourceJobId !== sourceJobId) return null;
  if (job.status === 'FAILED' || job.status === 'CANCELLED') return { status: 'FAILED', error: job.error || 'Re-audit failed' };
  const result = (job.output as { reaudit?: unknown } | null)?.reaudit;
  if (job.status === 'COMPLETED' && result && typeof result === 'object') {
    return { status: 'COMPLETED', result: result as Record<string, unknown> };
  }
  return { status: job.status === 'QUEUED' ? 'QUEUED' : 'PROCESSING' };
}
