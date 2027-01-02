/**
 * One Job.output key, written on its own (jsonb_set), never the whole object.
 *
 * Job.output has several writers that can run at the same time (the
 * analysis pass, the Auto Mode loop's memory heartbeat, the alt-text
 * auto-apply log). A read-modify-write of the whole object can undo a key
 * another writer just set, so a new key goes through here instead. Same
 * shape as writeJobOptionsSnapshot and writeMemoryHeartbeat: updatedAt is
 * bumped too. Non-fatal: a failed write is logged, never thrown, since every
 * key written here is a record or a display value, not something a later
 * step depends on.
 */
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';

/** The keys written through this helper. */
export type JobOutputKey = 'analysisReuse' | 'autoModeLiveSpend';

/** Writes `value` at `output[key]`, leaving every other key as it is. */
export async function writeJobOutputKey(jobId: string, key: JobOutputKey, value: unknown): Promise<void> {
  try {
    await prisma.$executeRaw`
      UPDATE "Job"
      SET "output" = jsonb_set(
            CASE WHEN jsonb_typeof("output") = 'object' THEN "output" ELSE '{}'::jsonb END,
            ${`{${key}}`}::text[],
            ${JSON.stringify(value)}::jsonb,
            true
          ),
          "updatedAt" = NOW()
      WHERE "id" = ${jobId}`;
  } catch (err) {
    logger.warn(`[JobOutput] Failed to write output.${key} for job ${jobId} (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}
