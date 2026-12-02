/**
 * Graceful drain for the worker process.
 *
 * On SIGTERM (an ECS deploy or scale-in) the worker stops taking new jobs at
 * once, then hands its long-running jobs a bounded window to reach a safe
 * point before it exits. Fargate kills the task 120 s after SIGTERM whatever
 * the task definition says, so the window is DRAIN_BUDGET_MS (90 s by
 * default), leaving time to close queues and Redis.
 *
 * Long jobs read `drainSignal` / `isDraining()` at their own safe points
 * (Auto Mode rounds: see auto-remediation-loop.service.ts).
 *
 * The active-job registry is per process. `queue.getActive()` lists the jobs
 * active on every worker task, so a task shutting down must use this registry
 * to touch only the jobs it is running itself, never a healthy task's.
 */
import { UnrecoverableError, type Job, type Worker } from 'bullmq';
import { logger } from '../lib/logger';

export const DRAIN_BUDGET_MS = parseInt(process.env.SHUTDOWN_DRAIN_BUDGET_MS || '', 10) || 90_000;

let drainStartedAt: number | null = null;
let controller = new AbortController();

/** Aborted when the drain starts; long jobs pass it down or check it at safe points. */
export function drainSignal(): AbortSignal {
  return controller.signal;
}

/** Starts the drain. Returns false if it had already started (a second signal). */
export function beginDrain(now: number = Date.now()): boolean {
  if (drainStartedAt !== null) return false;
  drainStartedAt = now;
  controller.abort();
  logger.info(`[Drain] Draining: no new jobs; running jobs have ${Math.round(DRAIN_BUDGET_MS / 1000)} s to reach a safe point`);
  return true;
}

export function isDraining(): boolean {
  return drainStartedAt !== null;
}

/** Time left in the drain window (the full budget if no drain has started). */
export function drainTimeLeftMs(now: number = Date.now()): number {
  if (drainStartedAt === null) return DRAIN_BUDGET_MS;
  return Math.max(0, drainStartedAt + DRAIN_BUDGET_MS - now);
}

// ─── Jobs this process is running ─────────────────────────────────────────

const activeByQueue = new Map<string, Map<string, Job>>();

function queueJobs(queueName: string): Map<string, Job> {
  let jobs = activeByQueue.get(queueName);
  if (!jobs) {
    jobs = new Map();
    activeByQueue.set(queueName, jobs);
  }
  return jobs;
}

/** Records the jobs `worker` picks up until they complete or fail. */
export function trackActiveJobs(worker: Worker): void {
  const jobs = queueJobs(worker.name);
  worker.on('active', (job: Job) => {
    if (job?.id) jobs.set(job.id, job);
  });
  const forget = (job?: Job) => {
    if (job?.id) jobs.delete(job.id);
  };
  worker.on('completed', forget);
  worker.on('failed', forget);
}

/** The jobs of `queueName` this process is running now (they carry this worker's lock token). */
export function localActiveJobs(queueName: string): Job[] {
  return [...(activeByQueue.get(queueName)?.values() ?? [])];
}

/**
 * Fails a job this process holds, as the lock owner: `job.remove()` refuses
 * any locked job, including our own, and a job left active would be
 * redelivered by BullMQ's stalled-job check after the process exits.
 * UnrecoverableError, so a queue with retries (accessibility: 3 attempts)
 * doesn't retry it behind the database row marked FAILED. Never throws.
 */
export async function failLocalJob(job: Job, reason: string, logPrefix: string): Promise<boolean> {
  try {
    await job.moveToFailed(new UnrecoverableError(reason), job.token ?? '0', false);
    return true;
  } catch (err) {
    logger.warn(`${logPrefix} Could not mark queue job ${job.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Stops every worker taking new jobs, without waiting for the active ones. Never throws. */
export async function pauseWorkersForDrain(workers: Worker[]): Promise<void> {
  await Promise.all(workers.map(async (worker) => {
    try {
      await worker.pause(true);
    } catch (err) {
      logger.warn(`[Drain] Could not pause worker ${worker.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }));
}

/** Test-only: forget the drain state and the registry. */
export function resetDrainForTests(): void {
  drainStartedAt = null;
  controller = new AbortController();
  activeByQueue.clear();
}
