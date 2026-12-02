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
import { createHash } from 'crypto';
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
    () => epubAuditService.runAudit(fileBuffer, jobId, file.originalName),
    async () => {
      await prisma.job.update({ where: { id: jobId }, data: { updatedAt: new Date() } });
      await options.onHeartbeat?.();
    },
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

