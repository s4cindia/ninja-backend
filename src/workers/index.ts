import { Job, Worker } from 'bullmq';
import { createWorker } from './base.worker';
import { QUEUE_NAMES, QUEUE_PREFIX, BatchJobData, BatchJobResult, BatchProcessingJobData, BatchProcessingJobResult, AutoRemediationJobData, AutoRemediationJobResult, PdfBatchItemJobData, PdfBatchItemJobResult, ACCESSIBILITY_LOCK_DURATION_MS, EpubBuildJobData, EpubBuildJobResult, JobData, JobResult, getBullMQConnection, getCitationQueue, getAccessibilityQueue, JOB_TYPES, areQueuesAvailable } from '../queues';
import { autoRemediationLoopService } from '../services/pdf/auto-remediation-loop.service';
import { autoModeResumeService } from '../services/pdf/auto-mode-resume.service'; // [resume]
import { concurrencyBudgetService } from '../services/pdf-batch/concurrency-budget.service';
import { pdfBatchOrchestratorService } from '../services/pdf-batch/pdf-batch-orchestrator.service';
import { processAccessibilityJob } from './processors/accessibility.processor';
import { processVpatJob } from './processors/vpat.processor';
import { processFileJob } from './processors/file.processor';
import { processBatchJob } from './processors/batch.processor';
import { processBatchProcessingJob } from './processors/batch-processing.processor';
import { processAutoRemediationJob } from './processors/auto-remediation.processor';
import { processPdfBatchItemJob } from './processors/pdf-batch-item.processor';
import { processEpubBuildJob } from './processors/epub-build.processor';
import { processCitationJob } from './processors/citation.processor';
import { startWorkflowWorker as createWorkflowQueueWorker } from '../queues/workflow.queue';
import { processStyleJob } from './processors/style.processor';
import { startCalibrationWorker } from './calibration.worker';
import { isRedisConfigured } from '../lib/redis';
import { logger } from '../lib/logger';
import prisma from '../lib/prisma';
import { trackActiveJobs, localActiveJobs, failLocalJob, pauseWorkersForDrain, drainTimeLeftMs } from './drain';

// Split into two independently start/stoppable groups for the web/worker
// process split (PROCESS_ROLE): backgroundWorkers is every CPU/IO-heavy
// BullMQ consumer (accessibility, vpat, file, citation, style, calibration,
// batch-remediation, batch-processing) -- these belong on the worker
// process. workflowWorkers is just the workflow-processing queue, which
// stays on the web process because its processor calls websocketService
// directly (see queues/workflow.queue.ts) and there is no cross-process
// relay for that today.
let backgroundWorkers: Worker[] = [];
let workflowWorkers: Worker[] = [];
let watchdogInterval: ReturnType<typeof setInterval> | null = null;
let isRecovering = false;

// How often the watchdog checks for stuck jobs (3 minutes)
const WATCHDOG_INTERVAL_MS = 3 * 60 * 1000;
// How long a job must be stuck before the watchdog recovers it (5 minutes)
const STALE_THRESHOLD_MS = 5 * 60 * 1000;
// Maximum number of recovery attempts per document before marking as FAILED
const MAX_RECOVERY_ATTEMPTS = 3;

/**
 * Recover stale citation/style jobs.
 *
 * When BullMQ jobs fail all retries, the DB record stays stuck in QUEUED or
 * ANALYZING forever. This function finds such stale documents and either
 * re-queues them (up to MAX_RECOVERY_ATTEMPTS times) or marks them as FAILED.
 *
 * Called both on startup and periodically by the watchdog interval.
 *
 * NOTE: Currently only re-queues to the citation queue. Documents stuck due to
 * style processing failures will be marked FAILED after MAX_RECOVERY_ATTEMPTS
 * but not re-routed to the style queue. Extend when style queue recovery is needed.
 */
async function recoverStaleJobs(): Promise<void> {
  if (!areQueuesAvailable()) return;
  if (isRecovering) {
    logger.debug('[Recovery] Skipping — previous recovery still in progress');
    return;
  }

  isRecovering = true;
  try {
    const staleThreshold = new Date(Date.now() - STALE_THRESHOLD_MS);

    const staleDocuments = await prisma.editorialDocument.findMany({
      where: {
        status: { in: ['QUEUED', 'ANALYZING'] },
        updatedAt: { lt: staleThreshold },
      },
      select: {
        id: true,
        status: true,
        tenantId: true,
        jobId: true,
        updatedAt: true,
        job: {
          select: {
            id: true,
            status: true,
            userId: true,
            input: true,
          },
        },
      },
    });

    if (staleDocuments.length === 0) return;

    logger.info(`[Recovery] Found ${staleDocuments.length} stale document(s) to recover`);

    const citationQueue = getCitationQueue();
    if (!citationQueue) {
      logger.warn('[Recovery] Citation queue not available, skipping recovery');
      return;
    }

    for (const doc of staleDocuments) {
      try {
        const oldJobId = doc.jobId || doc.job?.id;
        const userId = doc.job?.userId || 'system';
        const tenantId = doc.tenantId;

        // Count how many times this document has been recovered by checking the chain
        const jobInput = doc.job?.input as Record<string, unknown> | null;
        const recoveryCount = (jobInput?.recoveryCount as number) || 0;

        if (recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
          logger.warn(`[Recovery] Document ${doc.id} exceeded max recovery attempts (${recoveryCount}), marking as FAILED`);
          await prisma.editorialDocument.update({
            where: { id: doc.id },
            data: { status: 'FAILED' },
          });
          if (doc.jobId) {
            await prisma.job.update({
              where: { id: doc.jobId },
              data: { status: 'FAILED', error: `Job failed after ${recoveryCount} recovery attempts` },
            }).catch(() => { /* ignore if job record doesn't exist */ });
          }
          continue;
        }

        logger.info(`[Recovery] Re-queuing document ${doc.id} (was ${doc.status} since ${doc.updatedAt.toISOString()}, attempt ${recoveryCount + 1}/${MAX_RECOVERY_ATTEMPTS})`);

        // Remove stale BullMQ job if it exists (may be in failed/completed state)
        if (oldJobId) {
          try {
            const existingJob = await citationQueue.getJob(oldJobId);
            if (existingJob) {
              const state = await existingJob.getState().catch(() => 'unknown');
              await existingJob.remove();
              logger.info(`[Recovery] Removed stale BullMQ job ${oldJobId} (was ${state})`);
            }
          } catch { /* ignore — job may not exist in Redis */ }
        }

        // Always create a fresh job record to avoid BullMQ duplicate-ID conflicts
        const newJob = await prisma.job.create({
          data: {
            tenantId,
            userId,
            type: 'CITATION_DETECTION',
            status: 'QUEUED',
            input: {
              recoveredFrom: oldJobId,
              recoveredAt: new Date().toISOString(),
              recoveryCount: recoveryCount + 1,
            },
          },
        });

        // Update document first so recoveryCount is always read from the new job.
        // If enqueue fails, revert the document so it stays in stale state for next cycle.
        await prisma.editorialDocument.update({
          where: { id: doc.id },
          data: { status: 'QUEUED', jobId: newJob.id },
        });

        try {
          await citationQueue.add(
            `citation-${doc.id}`,
            {
              type: JOB_TYPES.CITATION_DETECTION,
              tenantId,
              userId,
              options: { documentId: doc.id },
            },
            { jobId: newJob.id, priority: 1 }
          );
        } catch (queueErr) {
          // Revert document so next watchdog cycle can retry
          await prisma.editorialDocument.update({
            where: { id: doc.id },
            data: { status: doc.status, ...(oldJobId ? { jobId: oldJobId } : {}) },
          }).catch(() => { /* best-effort revert */ });
          throw queueErr;
        }

        logger.info(`[Recovery] Successfully re-queued document ${doc.id} with new job ${newJob.id}`);
      } catch (err) {
        logger.error(`[Recovery] Failed to recover document ${doc.id}:`, err);
      }
    }
  } catch (err) {
    logger.error('[Recovery] Stale job recovery failed:', err);
  } finally {
    isRecovering = false;
  }
}

/**
 * Shared by both the startup sweep and the shutdown-time sweep below: given
 * an already-fetched list of "active" BullMQ jobs, fail their DB records and
 * remove them from Redis. `logPrefix` only affects log lines.
 */
async function failAndCleanActiveJobs(
  activeJobs: Job<JobData, JobResult>[],
  errorMessage: string,
  logPrefix: string
): Promise<void> {
  if (activeJobs.length === 0) return;

  logger.info(`${logPrefix} Found ${activeJobs.length} active job(s) — checking for orphans`);

  // Real incident (2026-10-24): this used to mark EVERY "active" job's DB
  // record FAILED, then blanket-remove all active jobs via queue.clean().
  // "Active" just means someone currently owns the job -- it does NOT mean
  // its owner is dead. A brand-new worker task's startup sweep raced
  // BullMQ's own stalled-job recovery, which had handed a job to a
  // DIFFERENT, live worker only ~50s earlier: that worker was actively,
  // legitimately reprocessing it when this code failed it out from under
  // it. Job.remove() throws "...locked by another worker" when a live
  // worker still holds the job's lock, which is exactly the signal needed
  // to tell a genuine orphan (lock expired, no one renewing it -- remove()
  // succeeds) apart from a job someone else is actively working on
  // (remove() throws, left untouched). Removing one job at a time, and
  // only marking a DB record FAILED after its own removal succeeds, means
  // a legitimately-owned job is never stolen, while true orphans (the
  // normal case this function exists for -- a crash or SIGKILL that hit
  // before a graceful shutdown sweep could run) are still cleaned up.
  let removedCount = 0;
  for (const bullJob of activeJobs) {
    try {
      await bullJob.remove();
    } catch (err) {
      logger.debug(
        `${logPrefix} Skipping active job ${bullJob.id} — still locked by a live worker: ` +
        (err instanceof Error ? err.message : String(err))
      );
      continue;
    }
    removedCount++;
    const dbJobId = (bullJob.data?.options?.dbJobId as string | undefined) || bullJob.id;
    if (dbJobId) {
      await prisma.job.updateMany({
        where: { id: dbJobId, status: 'PROCESSING' },
        data: {
          status: 'FAILED',
          completedAt: new Date(),
          error: errorMessage,
        },
      }).catch(err => logger.warn(`${logPrefix} Failed to update DB for stale job ${dbJobId}: ${err.message}`));
    }
  }

  logger.info(`${logPrefix} Stale active job cleanup complete — removed ${removedCount} of ${activeJobs.length} BullMQ job(s) (rest still held by a live worker)`);
}

/**
 * On server startup, clean up any BullMQ jobs that were left in "active" state
 * by a previous (now dead) worker process, and fix the corresponding DB records.
 * This prevents new jobs from waiting behind orphaned active slots.
 *
 * This is a startup-only safety net — it catches jobs orphaned by a crash or
 * a SIGKILL that hit before failActiveJobsBeforeShutdown() (below) could run.
 * A clean shutdown handles the common case (an ECS deploy) proactively instead
 * of waiting for the next boot.
 */
async function cleanupStaleActiveJobs(): Promise<void> {
  if (!areQueuesAvailable()) return;
  try {
    const queue = getAccessibilityQueue();
    if (!queue) return;

    // Log queue counts for diagnostics
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'paused', 'failed');
    logger.info(`[Startup] Accessibility queue counts: waiting=${counts.waiting} active=${counts.active} delayed=${counts.delayed} paused=${counts.paused} failed=${counts.failed}`);

    // Ensure queue is not paused (paused state persists in Redis across restarts)
    const isPaused = await queue.isPaused();
    if (isPaused) {
      logger.warn('[Startup] Accessibility queue is PAUSED — resuming it now');
      await queue.resume();
      logger.info('[Startup] Accessibility queue resumed');
    }

    // Collect active jobs before cleaning so we can update DB records
    const activeJobs = await queue.getActive();
    await failAndCleanActiveJobs(
      activeJobs,
      'Server restarted while job was processing — please re-submit the file',
      '[Startup]'
    );
  } catch (err) {
    logger.warn(`[Startup] Stale active job cleanup failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Runs on SIGTERM, after the workers are paused (no new jobs) and before they
 * close. Fails the accessibility jobs (PDF/EPUB audits and EPUB re-audits)
 * THIS process is running, instead of leaving them to BullMQ's passive lock
 * expiry (up to lockDuration, 10 min) or the next process's startup sweep.
 *
 * Why this exists: ECS Fargate caps `stopTimeout` at 120s regardless of the
 * task definition value, but a real accessibility job can run 10-30+ minutes
 * (large PDFs), so it can never finish inside the shutdown window (real
 * incident, 2026-09-26: a 529-page file's Alt Text step orphaned after a
 * routine worker redeploy, with zero recovery in 28+ minutes). A clean,
 * immediate FAILED status lets the user retry right away.
 *
 * Only this process's own jobs (the drain registry): `queue.getActive()` also
 * lists jobs a healthy worker task is running, and those must not be touched.
 * They are failed with this worker's own lock token (`job.remove()` refuses
 * any locked job, our own included, so the earlier remove-based version
 * failed nothing here).
 */
export async function failActiveJobsBeforeShutdown(): Promise<void> {
  try {
    const activeJobs = localActiveJobs(QUEUE_NAMES.ACCESSIBILITY);
    if (activeJobs.length > 0) {
      logger.info(`[Shutdown] Failing ${activeJobs.length} accessibility job(s) this worker is running`);
    }
    const reason = 'Worker restarted (deploy) while this job was processing — please retry';
    for (const bullJob of activeJobs) {
      await failLocalJob(bullJob, reason, '[Shutdown]');
      const dbJobId = (bullJob.data?.options?.dbJobId as string | undefined) || bullJob.id;
      if (!dbJobId) continue;
      await prisma.job.updateMany({
        where: { id: dbJobId, status: 'PROCESSING' },
        data: { status: 'FAILED', completedAt: new Date(), error: reason },
      }).catch((err) => logger.warn(`[Shutdown] Failed to update DB for job ${dbJobId}: ${err.message}`));
    }
  } catch (err) {
    logger.warn(`[Shutdown] Failed to fail active jobs before shutdown (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Runs on SIGTERM, before the workers close -- the auto-remediation mirror of
 * failActiveJobsBeforeShutdown above, for the runs THIS process is running.
 *
 * Auto-remediation's user-visible state lives on ComparisonTrial/
 * PdfAutoRemediationRun, keyed by each queue job's `.data` (`{kind, id}`),
 * not its BullMQ id (`${trialId|runId}-${Date.now()}`, see
 * pdf-auto-mode.controller.ts). See auto-remediation-loop.service.ts's
 * forceStopForShutdown for why this doesn't wait for the remediation-cycle
 * lock's 20-minute staleness window (real incident, 2026-10-14: a deploy
 * killed an in-flight round and nothing reconciled autoStatus for ~11 hours).
 *
 * Previously this used `queue.getActive()`, which also force-stopped runs a
 * healthy worker task was still running (staging runs two worker tasks).
 *
 * First waits, within what is left of the drain budget, for this process's
 * Auto Mode runs (from any queue, including batch items) to reach a safe
 * point: each is persisted autoStatus 'interrupted' (resumable) with its lock
 * released, rather than force-stopped. forceStopForShutdown below then only
 * touches a run still 'running' (one that never got as far as its lock).
 */
export async function failActiveAutoRemediationBeforeShutdown(): Promise<void> {
  try {
    await autoRemediationLoopService.interruptLocalRunsForShutdown(drainTimeLeftMs());
  } catch (err) {
    logger.warn(`[Shutdown] Waiting for Auto Mode safe points failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const activeJobs = localActiveJobs(QUEUE_NAMES.AUTO_REMEDIATION);
    if (activeJobs.length > 0) {
      logger.info(`[Shutdown] Failing ${activeJobs.length} auto-remediation queue job(s) this worker is running`);
    }
    for (const bullJob of activeJobs) {
      const { kind, id } = bullJob.data as AutoRemediationJobData;
      await autoRemediationLoopService.forceStopForShutdown(kind, id);
      await failLocalJob(bullJob, 'Worker restarted (deploy) during this auto-remediation run', '[Shutdown]');
    }
  } catch (err) {
    logger.warn(`[Shutdown] Failed to fail active auto-remediation runs before shutdown (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Runs on SIGTERM, before the workers close. Marks the EPUB builds THIS
 * process is running FAILED with errorCode INTERRUPTED, so the next request
 * for that PDF starts a fresh build at once. Left RUNNING, the next request
 * would have to wait out epubFromPdfConfig.buildAbandonAfterMinutes
 * (epub-build.service.ts isAbandoned) before replacing it.
 */
export async function interruptActiveEpubBuildsBeforeShutdown(): Promise<void> {
  try {
    const activeJobs = localActiveJobs(QUEUE_NAMES.EPUB_BUILD);
    for (const bullJob of activeJobs) {
      const { buildId } = bullJob.data as EpubBuildJobData;
      const result = await prisma.epubBuild.updateMany({
        where: { id: buildId, status: { in: ['QUEUED', 'RUNNING'] } },
        data: {
          status: 'FAILED',
          errorCode: 'INTERRUPTED',
          errorMessage: 'The worker building this EPUB was stopped (e.g. a deploy); request the EPUB again to rebuild it.',
          finishedAt: new Date(),
        },
      });
      if (result.count > 0) logger.warn(`[Shutdown] EPUB build ${buildId} interrupted by worker shutdown`);
      await failLocalJob(bullJob, 'Worker restarted (deploy) during this EPUB build', '[Shutdown]');
    }
  } catch (err) {
    logger.warn(`[Shutdown] Failed to interrupt active EPUB builds before shutdown (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * First step of a graceful shutdown: every background worker stops taking new
 * jobs (without waiting for its active ones) and the watchdog sweeps stop, so
 * nothing new starts on a task that is about to exit.
 */
export async function pauseBackgroundWorkersForDrain(): Promise<void> {
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
  await pauseWorkersForDrain(backgroundWorkers);
  logger.info(`[Shutdown] ${backgroundWorkers.length} background worker(s) paused`);
}

/**
 * Periodic runtime safety net (called from the watchdog interval, every
 * WATCHDOG_INTERVAL_MS): catches PDF/EPUB accessibility Job rows stuck at
 * PROCESSING whose updatedAt is stale, regardless of how they got orphaned —
 * covers anything failActiveJobsBeforeShutdown() and cleanupStaleActiveJobs()
 * miss (e.g. an OOM kill or crash with no graceful SIGTERM at all).
 *
 * Threshold is deliberately generous — the accessibility processor writes
 * progress (and so updatedAt) at every page/validator checkpoint, and real
 * files have taken 25+ minutes for a single step (Alt Text on a 529-page
 * doc). This only fires when a job has made NO progress at all for the full
 * window, which a genuinely still-running job never does.
 */
const PDF_JOB_STALE_TIMEOUT_MS = parseInt(process.env.PDF_JOB_STALE_TIMEOUT_MS || '', 10) || 20 * 60 * 1000;

export async function cleanupStalePdfJobs(): Promise<void> {
  try {
    const staleThreshold = new Date(Date.now() - PDF_JOB_STALE_TIMEOUT_MS);
    const result = await prisma.job.updateMany({
      where: {
        type: { in: ['PDF_ACCESSIBILITY', 'EPUB_ACCESSIBILITY'] },
        status: 'PROCESSING',
        updatedAt: { lt: staleThreshold },
      },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        error: `No progress for over ${Math.round(PDF_JOB_STALE_TIMEOUT_MS / 60000)} minutes — job appears orphaned, please retry`,
      },
    });
    if (result.count > 0) {
      logger.warn(`[Watchdog] Marked ${result.count} stale PDF/EPUB accessibility job(s) as FAILED (no progress for ${Math.round(PDF_JOB_STALE_TIMEOUT_MS / 60000)}+ min)`);
    }
  } catch (err) {
    logger.error('[Watchdog] Stale PDF/EPUB job cleanup failed:', err);
  }
}

/**
 * Every CPU/IO-heavy BullMQ consumer except workflow-processing: accessibility,
 * vpat, file, citation, style, calibration, batch-remediation, batch-processing,
 * auto-remediation. Belongs on the worker process (PROCESS_ROLE=worker) --
 * this is the group that was originally implicated in the CPU-starves-
 * health-checks incident (accessibility-validation specifically; auto-
 * remediation hit the exact same failure mode on 2026-10-13 while still
 * running in-process on the web service -- see auto-remediation.processor.ts),
 * and none of the others emit WebSocket events, so all of them are safe to
 * move together.
 */
export function startBackgroundWorkers(): void {
  logger.info('🚀 Starting background job workers...');

  const accessibilityWorker = createWorker({
    queueName: QUEUE_NAMES.ACCESSIBILITY,
    processor: processAccessibilityJob,
    concurrency: 5,
    lockDuration: ACCESSIBILITY_LOCK_DURATION_MS, // 10 min — PDF audits can be slow for large files; EPUB audits also renew it while waiting for Ace
    stalledInterval: 5000, // 5 s — quickly reclaim orphaned active jobs from old server instances
  });
  if (accessibilityWorker) backgroundWorkers.push(accessibilityWorker);

  const vpatWorker = createWorker({
    queueName: QUEUE_NAMES.VPAT,
    processor: processVpatJob,
    concurrency: 1,
  });
  if (vpatWorker) backgroundWorkers.push(vpatWorker);

  const fileWorker = createWorker({
    queueName: QUEUE_NAMES.FILE_PROCESSING,
    processor: processFileJob,
    concurrency: 2,
  });
  if (fileWorker) backgroundWorkers.push(fileWorker);

  const citationWorker = createWorker({
    queueName: QUEUE_NAMES.CITATION_PROCESSING,
    processor: processCitationJob,
    concurrency: 2,
  });
  if (citationWorker) backgroundWorkers.push(citationWorker);

  const styleWorker = createWorker({
    queueName: QUEUE_NAMES.STYLE_PROCESSING,
    processor: processStyleJob,
    concurrency: 2,
  });
  if (styleWorker) backgroundWorkers.push(styleWorker);

  const calibrationWorker = startCalibrationWorker();
  if (calibrationWorker) backgroundWorkers.push(calibrationWorker);

  if (isRedisConfigured()) {
    const connection = getBullMQConnection();
    if (connection) {
      const batchWorker = new Worker<BatchJobData, BatchJobResult>(
        QUEUE_NAMES.BATCH_REMEDIATION,
        processBatchJob,
        { connection, concurrency: 1, autorun: true, prefix: QUEUE_PREFIX }
      );
      batchWorker.on('completed', (job) => {
        logger.info(`📗 Batch job ${job.id} completed`);
      });
      batchWorker.on('failed', (job, err) => {
        logger.error(`📕 Batch job ${job?.id} failed: ${err.message}`);
      });
      backgroundWorkers.push(batchWorker);

      const batchProcessingWorker = new Worker<BatchProcessingJobData, BatchProcessingJobResult>(
        QUEUE_NAMES.BATCH_PROCESSING,
        processBatchProcessingJob,
        {
          connection,
          concurrency: 1,
          prefix: QUEUE_PREFIX,
          limiter: {
            max: 5,
            duration: 60000,
          },
        }
      );
      batchProcessingWorker.on('completed', (job) => {
        logger.info(`📗 Batch processing job ${job.id} completed`);
      });
      batchProcessingWorker.on('failed', (job, err) => {
        logger.error(`📕 Batch processing job ${job?.id} failed: ${err.message}`);
      });
      batchProcessingWorker.on('error', (err) => {
        logger.error('[BatchProcessingWorker] Worker error:', err);
      });
      backgroundWorkers.push(batchProcessingWorker);

      // concurrency: 3 -- I/O-bound (Gemini calls) rather than CPU-bound once
      // off the web process; a starting value, not a measured one (no
      // existing per-tenant concurrency budget to match against).
      // lockDuration: 15min -- BullMQ auto-renews this on its own internal
      // timer as long as the worker process is alive, independent of how
      // long a single round takes; it only governs how fast a genuinely dead
      // process's job is marked stalled. If stalled-detection ever
      // false-positives on a still-alive run, remediationCycleLockService's
      // own DB-level lock rejects the duplicate dispatch harmlessly.
      const autoRemediationWorker = new Worker<AutoRemediationJobData, AutoRemediationJobResult>(
        QUEUE_NAMES.AUTO_REMEDIATION,
        processAutoRemediationJob,
        { connection, concurrency: 3, autorun: true, prefix: QUEUE_PREFIX, lockDuration: 15 * 60 * 1000 }
      );
      autoRemediationWorker.on('completed', (job) => {
        logger.info(`📗 Auto-remediation job ${job.id} completed`);
      });
      autoRemediationWorker.on('failed', (job, err) => {
        logger.error(`📕 Auto-remediation job ${job?.id} failed (likely a crashed worker -- reconcileIfOrphaned self-heals on the next status/start/stop request): ${err.message}`);
      });
      autoRemediationWorker.on('error', (err) => {
        logger.error('[AutoRemediationWorker] Worker error:', err);
      });
      backgroundWorkers.push(autoRemediationWorker);

      // concurrency: 5 -- items spend most of their time blocked inside
      // waitForLease (I/O-bound polling) or awaiting Gemini calls inside the
      // Auto Mode loop, not CPU-bound; the per-tenant weighted concurrency
      // budget (concurrency-budget.service.ts), not this setting, is the
      // real admission control. lockDuration + BullMQ's own auto-renewal
      // (same as autoRemediationWorker above) since a single item's
      // remediation phase can run for hours.
      const pdfBatchItemWorker = new Worker<PdfBatchItemJobData, PdfBatchItemJobResult>(
        QUEUE_NAMES.PDF_BATCH_ITEM,
        processPdfBatchItemJob,
        { connection, concurrency: 5, autorun: true, prefix: QUEUE_PREFIX, lockDuration: 15 * 60 * 1000 }
      );
      pdfBatchItemWorker.on('completed', (job) => {
        logger.info(`📗 PDF batch item job ${job.id} completed`);
      });
      pdfBatchItemWorker.on('failed', (job, err) => {
        logger.error(`📕 PDF batch item job ${job?.id} failed (likely a crashed worker -- reconcileStaleLeases frees its lease and reconcileOrphanedItems corrects its status, both on the next watchdog tick): ${err.message}`);
      });
      pdfBatchItemWorker.on('error', (err) => {
        logger.error('[PdfBatchItemWorker] Worker error:', err);
      });
      backgroundWorkers.push(pdfBatchItemWorker);

      // EPUB-from-certified-PDF builds. concurrency: 1 -- a build is CPU and
      // memory heavy (page renders, image encoding), and books queue rather
      // than compete. The PDF is read in a worker thread and the other
      // stages yield, so BullMQ's own lock renewal keeps running. Never
      // retried silently (attempts: 1): a redelivered job skips a build that
      // isn't QUEUED, and a build lost with its worker is marked ABANDONED
      // when the next one is requested (epub-build.service.ts).
      const epubBuildWorker = new Worker<EpubBuildJobData, EpubBuildJobResult>(
        QUEUE_NAMES.EPUB_BUILD,
        processEpubBuildJob,
        { connection, concurrency: 1, autorun: true, prefix: QUEUE_PREFIX, lockDuration: 10 * 60 * 1000 }
      );
      epubBuildWorker.on('completed', (job) => {
        logger.info(`📘 EPUB build job ${job.id} finished: ${job.returnvalue?.status}`);
      });
      epubBuildWorker.on('failed', (job, err) => {
        logger.error(`📕 EPUB build job ${job?.id} failed outside the build's own error handling: ${err.message}`);
      });
      epubBuildWorker.on('error', (err) => {
        logger.error('[EpubBuildWorker] Worker error:', err);
      });
      backgroundWorkers.push(epubBuildWorker);
    }
  }

  if (backgroundWorkers.length > 0) {
    // Per-process registry of running jobs, for the graceful drain (drain.ts).
    backgroundWorkers.forEach(trackActiveJobs);
    logger.info(`✅ ${backgroundWorkers.length} background workers started`);

    // Clean up any stale active BullMQ jobs left by a previous server process.
    // Must run BEFORE recoverStaleJobs so freed slots are visible to the stale-job recovery.
    cleanupStaleActiveJobs().catch(err => {
      logger.error('[Startup] Stale active job cleanup failed:', err);
    });

    // Recover stale jobs after workers are ready to process them
    recoverStaleJobs().catch(err => {
      logger.error('[Recovery] Startup recovery failed:', err);
    });
    // [resume] Runs interrupted by an earlier worker shutdown (120 s gate inside).
    autoModeResumeService.sweepInterruptedRuns().catch(err => {
      logger.error('[Startup] Auto Mode resume sweep failed:', err);
    });

    // Start periodic watchdog to catch jobs that get stuck during runtime
    // (e.g., BullMQ job fails all retries but DB stays in QUEUED/ANALYZING,
    // or a PDF/EPUB accessibility job got orphaned by a crash/OOM with no
    // graceful SIGTERM to trigger failActiveJobsBeforeShutdown())
    watchdogInterval = setInterval(() => {
      recoverStaleJobs().catch(err => {
        logger.error('[Watchdog] Periodic recovery failed:', err);
      });
      cleanupStalePdfJobs().catch(err => {
        logger.error('[Watchdog] Periodic PDF/EPUB job cleanup failed:', err);
      });
      autoRemediationLoopService.reconcileAllOrphanedRuns().catch(err => {
        logger.error('[Watchdog] Periodic auto-remediation orphan sweep failed:', err);
      });
      // [resume] Skipped while this process is draining (checked inside).
      autoModeResumeService.sweepInterruptedRuns().catch(err => {
        logger.error('[Watchdog] Periodic Auto Mode resume sweep failed:', err);
      });
      // Real incident, 2026-10-29: a job's postRemediationStatus was stuck
      // at 'pending' -- and its audit report stale relative to a newer
      // remediated file already on storage -- because the process that
      // applied fixes died between the (synchronous) save and the
      // (fire-and-forget or awaited-but-same-process) re-audit that was
      // supposed to follow it. See reconcileStalePostRemediation's own doc
      // comment for the full shape; this closes the same crash-recovery
      // gap reconcileAllOrphanedRuns already closes for autoStatus.
      autoRemediationLoopService.reconcileStalePostRemediation().catch(err => {
        logger.error('[Watchdog] Periodic post-remediation staleness sweep failed:', err);
      });
      // Nothing else in the repo schedules this -- without it, a lease held
      // by a worker process that crashed mid-item (not a clean SIGTERM)
      // would never be reclaimed, permanently shrinking that tenant's
      // effective concurrency budget.
      //
      // reconcileOrphanedItems MUST run after reconcileStaleLeases (not in
      // parallel, not reordered) -- it depends on genuinely-stale leases
      // already being released by the time it checks, see its own doc
      // comment. Without it, the item's own status (AUDITING/REMEDIATING)
      // would stay wrong forever even after its lease self-heals -- real
      // incident: an item survived two full worker redeploys still showing
      // AUDITING, ~24h after the process that owned it was gone.
      concurrencyBudgetService.reconcileStaleLeases()
        .then(() => pdfBatchOrchestratorService.reconcileOrphanedItems())
        .catch(err => {
          logger.error('[Watchdog] Periodic PDF batch stale-lease/orphaned-item sweep failed:', err);
        });
    }, WATCHDOG_INTERVAL_MS);
    logger.info(`✅ Stale job watchdog started (every ${WATCHDOG_INTERVAL_MS / 1000}s)`);
  } else {
    logger.warn('⚠️  No background workers started (Redis may not be configured)');
  }
}

/**
 * `force` (shutdown): close without waiting for active jobs. By then the
 * shutdown has already failed or interrupted this process's long jobs, and
 * waiting for them could only run into Fargate's 120 s SIGKILL.
 */
export async function stopBackgroundWorkers({ force = false }: { force?: boolean } = {}): Promise<void> {
  logger.info('🛑 Stopping background workers...');
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
  await Promise.all(backgroundWorkers.map((worker) => worker.close(force)));
  backgroundWorkers = [];
  logger.info('✅ All background workers stopped');
}

/**
 * Just the workflow-processing queue's worker. Kept separate from
 * startBackgroundWorkers() because its processor calls websocketService
 * directly (see queues/workflow.queue.ts) -- websocketService.io is only
 * ever set on the process that called websocketService.initialize(server),
 * i.e. the web process. Moving this worker to a separate process would make
 * every workflow WebSocket event silently no-op with no error. It isn't
 * CPU-heavy, so there's no upside to moving it anyway.
 */
export function startWorkflowQueueWorker(): void {
  if (!isRedisConfigured()) return;
  const connection = getBullMQConnection();
  if (!connection) return;

  const workflowWorker = createWorkflowQueueWorker();
  workflowWorker.on('completed', (job) => {
    logger.info(`🔄 Workflow event ${job.id} completed`);
  });
  workflowWorker.on('failed', (job, err) => {
    logger.error(`🔄 Workflow event ${job?.id} failed: ${err.message}`);
  });
  workflowWorker.on('error', (err) => {
    logger.error('[WorkflowWorker] Worker error:', err);
  });
  workflowWorkers.push(workflowWorker);
  logger.info('✅ Workflow automation worker started');
}

export async function stopWorkflowQueueWorker(): Promise<void> {
  await Promise.all(workflowWorkers.map((worker) => worker.close()));
  workflowWorkers = [];
}

/** Legacy/default (PROCESS_ROLE unset): everything in one process, unchanged from before the web/worker split. */
export function startWorkers(): void {
  startBackgroundWorkers();
  startWorkflowQueueWorker();
}

export async function stopWorkers(): Promise<void> {
  await Promise.all([stopBackgroundWorkers(), stopWorkflowQueueWorker()]);
}

export function getActiveWorkers(): number {
  return backgroundWorkers.length + workflowWorkers.length;
}
