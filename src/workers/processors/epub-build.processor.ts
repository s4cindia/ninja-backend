import type { Job } from 'bullmq';
import type { EpubBuildJobData, EpubBuildJobResult } from '../../queues';
import { runEpubBuild } from '../../services/epub-from-pdf/epub-build.service';

/** One EPUB build (EPUB-from-certified-PDF). Failures are recorded on the EpubBuild row, never thrown. */
export async function processEpubBuildJob(job: Job<EpubBuildJobData, EpubBuildJobResult>): Promise<EpubBuildJobResult> {
  const status = await runEpubBuild(job.data.buildId);
  return { buildId: job.data.buildId, status: status === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED' };
}
