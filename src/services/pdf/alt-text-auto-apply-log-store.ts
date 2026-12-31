/**
 * Writes Job.output.altTextAutoApplyLog for one analysis pass, touching that
 * key only.
 *
 * Job.output is shared: other writers (the Auto Mode memory heartbeat, which
 * runs on a timer during AI analysis, among others) read the whole object
 * and write it back. Folding this key into such a whole-object write would
 * let a writer holding an older copy undo it, and would let this write undo
 * theirs. So the job row is locked (SELECT ... FOR UPDATE), the stored log
 * merged with this pass, and only that key replaced, with jsonb_set in one
 * UPDATE, in one transaction. Two passes on the same job cannot lose each
 * other's decisions, and no other key is rewritten.
 */
import prisma from '../../lib/prisma';
import {
  mergeAltTextAutoApplyLog,
  type AltTextAutoApplyLog,
  type AltTextAutoApplyPassInput,
  type AltTextDraftDecisionInput,
} from './alt-text-auto-apply-report';

/** The merged log written, or null when the job no longer exists. */
export async function appendAltTextAutoApplyPass(
  jobId: string,
  pass: AltTextAutoApplyPassInput,
  decisions: readonly AltTextDraftDecisionInput[],
): Promise<AltTextAutoApplyLog | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ log: unknown }>>`
      SELECT "output"->'altTextAutoApplyLog' AS log FROM "Job" WHERE "id" = ${jobId} FOR UPDATE`;
    if (rows.length === 0) return null;
    const merged = mergeAltTextAutoApplyLog(rows[0].log, pass, decisions);
    await tx.$executeRaw`
      UPDATE "Job"
      SET "output" = jsonb_set(
        CASE WHEN jsonb_typeof("output") = 'object' THEN "output" ELSE '{}'::jsonb END,
        '{altTextAutoApplyLog}',
        ${JSON.stringify(merged)}::jsonb,
        true
      )
      WHERE "id" = ${jobId}`;
    return merged;
  });
}
