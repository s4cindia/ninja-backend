import { Job } from 'bullmq';
import { AutoRemediationJobData, AutoRemediationJobResult } from '../../queues';
import {
  autoRemediationLoopService,
  ComparisonTrialAutoRemediationDriver,
  JobAutoRemediationDriver,
} from '../../services/pdf/auto-remediation-loop.service';
import { logger } from '../../lib/logger';
import { autoModeResumeService } from '../../services/pdf/auto-mode-resume.service';

/**
 * Thin pass-through: reconstructs the right driver from {kind, id} and
 * awaits startAutoLoop. No try/catch needed here -- startAutoLoop already
 * has its own complete try/catch/finally that always writes a terminal
 * driver.markStopped(...) and releases the remediation-cycle lock before
 * resolving, so there's nothing left to recover or clean up at this layer.
 */
export async function processAutoRemediationJob(
  job: Job<AutoRemediationJobData, AutoRemediationJobResult>
): Promise<AutoRemediationJobResult> {
  const { kind, id } = job.data;
  // [resume] An auto-resume claims the interrupted run here (claim + lock +
  // loop, or a no-op if another claimer won / it was stopped meanwhile).
  if (typeof job.data.resumeCount === 'number') {
    const outcome = await autoModeResumeService.claimAndResume(kind, id, job.data.resumeCount);
    logger.info(`[AutoRemediationWorker] Resume of ${kind} ${id}: ${outcome}`);
    return { kind, id };
  }
  const driver = kind === 'trial'
    ? new ComparisonTrialAutoRemediationDriver(id)
    : new JobAutoRemediationDriver(id);

  logger.info(`[AutoRemediationWorker] Starting ${driver.describe()}`);
  await autoRemediationLoopService.startAutoLoop(driver);
  return { kind, id };
}
