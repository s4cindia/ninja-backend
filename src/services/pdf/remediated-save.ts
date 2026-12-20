/**
 * Atomic per-cycle save of the remediated PDF (Auto Mode drain/resume, PR 3).
 *
 * Before this, applyApprovedSuggestions wrote the canonical
 * remediated/<file> key and THEN recorded it on job.output. A process death
 * between the two (a deploy's SIGKILL, an OOM) left the file ahead of the
 * database with no record of which cycle produced it, so nothing could tell
 * "this cycle's fixes are in the stored file" from "they are not".
 *
 * Now a cycle's output is saved in three steps:
 *   1. stage:   write remediated/cycle-<n>/<file> (nothing reads it; no
 *               remediated-file-saved listeners fire, so a certification of
 *               the current file is untouched);
 *   2. commit:  ONE job.output write -- remediatedFileUrl, postRemediationStatus
 *               'pending' and `remediatedSave` {cycleNumber, fileName, savedAt}.
 *               This write is the commit point: once it lands the cycle is
 *               saved, before it lands it is not;
 *   3. promote: copy the staged file onto the canonical remediated/<file>
 *               key, then delete the staged copy.
 *
 * remediatedFileUrl keeps pointing at the canonical key, NOT the staged one.
 * Every other reader (download, PAC report, structure tags, comparison
 * study, batch, the certification hash) and every other writer
 * (pdf-remediation.controller, the auto-tag paths, pdf-reaudit Step 5) keeps
 * using that one key, and a certification's remediatedFileRef stays valid --
 * see the PR description's reader audit for why pointing remediatedFileUrl
 * at a per-cycle key would have broken them.
 *
 * A death between commit and promote leaves the canonical file one cycle
 * behind the database. promotePendingRemediatedSave() finishes the job; it
 * runs before every applyApprovedSuggestions load, at the start of every
 * Auto Mode run and in the stale post-remediation sweep. It is idempotent
 * and never overwrites a canonical file newer than the staged one.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { fileStorageService } from '../storage/file-storage.service';

/** Shape of job.output.remediatedSave, the commit record. */
export interface RemediatedSaveRecord {
  cycleNumber: number;
  fileName: string;
  savedAt: string;
}

export function readRemediatedSave(output: unknown): RemediatedSaveRecord | null {
  if (!output || typeof output !== 'object') return null;
  const rec = (output as Record<string, unknown>).remediatedSave as Partial<RemediatedSaveRecord> | undefined;
  if (!rec || typeof rec !== 'object') return null;
  if (typeof rec.cycleNumber !== 'number' || typeof rec.fileName !== 'string' || typeof rec.savedAt !== 'string') return null;
  return { cycleNumber: rec.cycleNumber, fileName: rec.fileName, savedAt: rec.savedAt };
}

async function promote(jobId: string, rec: RemediatedSaveRecord, buffer: Buffer): Promise<void> {
  await fileStorageService.promoteStagedRemediatedFile(jobId, rec.cycleNumber, rec.fileName, buffer);
  await fileStorageService.deleteStagedRemediatedCycleFile(jobId, rec.cycleNumber, rec.fileName).catch((err) => {
    logger.warn(`[RemediatedSave] Job ${jobId}: could not delete staged cycle ${rec.cycleNumber} file (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * Stage, commit, promote. Returns the canonical reference recorded as
 * remediatedFileUrl. Throws if staging or the commit write fails (nothing
 * committed: the stored file and job.output are both unchanged). A
 * promotion failure after the commit is logged, not thrown -- the cycle IS
 * saved, and promotePendingRemediatedSave finishes it before the file is
 * next loaded.
 */
/** job.output.emptyLeafSweep -- running total across every cycle's final sweep for this job. */
export interface EmptyLeafSweepTotals {
  removed: number;
  unwrapped: number;
}

export async function commitRemediatedSave(params: {
  jobId: string;
  cycleNumber: number;
  fileName: string;
  buffer: Buffer;
  /** job.output snapshot to fall back on if the job row can't be re-read. */
  fallbackOutput?: unknown;
  /** This cycle's own empty-leaf-sweep counts, added to the running total
   *  (job.output.emptyLeafSweep) in this same atomic write -- never computed
   *  from a snapshot the caller read earlier, since the running total must
   *  add onto whatever the freshest row actually has. */
  emptyLeafSweepDelta?: EmptyLeafSweepTotals;
}): Promise<string> {
  const { jobId, cycleNumber, fileName, buffer } = params;
  await fileStorageService.stageRemediatedCycleFile(jobId, cycleNumber, fileName, buffer);

  const remediatedFileUrl = fileStorageService.remediatedFileRef(jobId, fileName);
  const record: RemediatedSaveRecord = { cycleNumber, fileName, savedAt: new Date().toISOString() };
  // Re-fetched immediately before the write, same as the code this replaces:
  // the apply loop can run long enough for another writer to touch job.output.
  const latest = await prisma.job.findUnique({ where: { id: jobId } });
  const currentOutput = (latest?.output ?? params.fallbackOutput ?? {}) as Record<string, unknown>;
  const priorSweep = (currentOutput.emptyLeafSweep ?? { removed: 0, unwrapped: 0 }) as EmptyLeafSweepTotals;
  await prisma.job.update({
    where: { id: jobId },
    data: {
      output: {
        ...currentOutput,
        remediatedFileUrl,
        postRemediationStatus: 'pending',
        remediatedSave: record,
        ...(params.emptyLeafSweepDelta
          ? {
              // `?? 0` guards against a malformed/legacy job.output.emptyLeafSweep
              // value (claude-review, PR #1086) -- a running total should never
              // go NaN just because an earlier write stored something unexpected.
              emptyLeafSweep: {
                removed: (priorSweep.removed ?? 0) + params.emptyLeafSweepDelta.removed,
                unwrapped: (priorSweep.unwrapped ?? 0) + params.emptyLeafSweepDelta.unwrapped,
              },
            }
          : {}),
      } as unknown as Prisma.InputJsonObject,
    },
  });

  try {
    await promote(jobId, record, buffer);
  } catch (err) {
    logger.warn(
      `[RemediatedSave] Job ${jobId}: cycle ${cycleNumber} committed but not yet promoted (will be finished before the next load): ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  return remediatedFileUrl;
}

/**
 * Finishes a committed save whose promotion never happened. Returns true if
 * it promoted something. Never throws for "nothing to do"; storage errors
 * propagate (the caller is about to read the file and must not read a stale one).
 */
export async function promotePendingRemediatedSave(jobId: string): Promise<boolean> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { output: true } });
  const rec = readRemediatedSave(job?.output);
  if (!rec) return false;
  if (!(await fileStorageService.stagedRemediatedFileNeedsPromotion(jobId, rec.cycleNumber, rec.fileName))) return false;
  const buffer = await fileStorageService.getStagedRemediatedCycleFile(jobId, rec.cycleNumber, rec.fileName);
  if (!buffer) return false;
  await promote(jobId, rec, buffer);
  logger.warn(`[RemediatedSave] Job ${jobId}: promoted committed cycle ${rec.cycleNumber} file that a previous process left staged`);
  return true;
}
