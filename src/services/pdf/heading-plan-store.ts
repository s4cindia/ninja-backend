/**
 * The job's heading plan (heading-plan.ts): built once from the ORIGINAL
 * upload, stored on Job.headingPlan, and read back unchanged by every later
 * round, worker and manual re-analysis.
 *
 * Built from fileStorageService.getFile (never the remediated file), so it
 * does not depend on which fixes have landed. The first writer wins
 * (conditional update on headingPlan IS NULL); a concurrent builder reads
 * back the stored plan rather than its own.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { fileStorageService } from '../storage/file-storage.service';
import { pdfParserService } from './pdf-parser.service';
import { buildHeadingPlan, HEADING_PLAN_VERSION, type HeadingPlan } from './heading-plan';
import { collectPlanInput } from './heading-plan-input';

function isHeadingPlan(value: unknown): value is HeadingPlan {
  const v = value as Partial<HeadingPlan> | null;
  return !!v && typeof v === 'object' && v.version === HEADING_PLAN_VERSION && Array.isArray(v.openers) && Array.isArray(v.sizeLevels);
}

/** One build per job at a time in this process (many issues ask at once). */
const inFlight = new Map<string, Promise<HeadingPlan | null>>();

export async function buildHeadingPlanFromBuffer(buffer: Buffer, fileName: string): Promise<HeadingPlan> {
  const parsed = await pdfParserService.parseBuffer(buffer, fileName);
  try {
    return buildHeadingPlan(await collectPlanInput(parsed));
  } finally {
    await pdfParserService.close(parsed).catch(() => undefined);
  }
}

async function loadOrBuild(jobId: string, fileName: string): Promise<HeadingPlan | null> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { headingPlan: true } });
  if (!job) return null;
  if (isHeadingPlan(job.headingPlan)) return job.headingPlan;

  const original = await fileStorageService.getFile(jobId, fileName);
  if (!original) {
    logger.warn(`[HeadingPlan] original file not found for job ${jobId}: no heading plan`);
    return null;
  }
  const started = Date.now();
  const plan = await buildHeadingPlanFromBuffer(original, fileName);
  await prisma.job.updateMany({
    where: { id: jobId, headingPlan: { equals: Prisma.DbNull } },
    data: { headingPlan: plan as unknown as Prisma.InputJsonValue },
  });
  logger.info(
    `[HeadingPlan] job ${jobId}: built in ${Date.now() - started} ms -- source=${plan.source}, ` +
      `${plan.openers.length} opener(s), ${plan.labels.length} label(s), ${plan.sizeLevels.length} size level(s)`,
  );
  const stored = await prisma.job.findUnique({ where: { id: jobId }, select: { headingPlan: true } });
  return isHeadingPlan(stored?.headingPlan) ? stored.headingPlan : plan;
}

/** The job's heading plan, building and storing it on first use. Null when it can't be built. */
export async function getHeadingPlan(jobId: string, fileName: string): Promise<HeadingPlan | null> {
  const pending = inFlight.get(jobId);
  if (pending) return pending;
  const p = loadOrBuild(jobId, fileName)
    .catch((err) => {
      logger.warn(`[HeadingPlan] job ${jobId}: could not load or build the plan: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    })
    .finally(() => inFlight.delete(jobId));
  inFlight.set(jobId, p);
  return p;
}
