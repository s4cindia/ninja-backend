/**
 * EPUB-from-certified-PDF (5b-2): whether the EPUB built from a
 * certification has passed its checks, for the release gate
 * (epub-release.service.ts, EpubBuildStatusProvider).
 *
 * The latest SUCCEEDED build for that certification is the one that
 * counts. Its EPUB job's audit must have completed with:
 *   - Ace run (an Ace failure, of any kind, is never a pass);
 *   - EPUBCheck: no errors and no fatal errors;
 *   - Ace: no critical or serious violations.
 * Anything else answers checksPassed: false with the specific problem.
 *
 * The audit must also say which bytes it checked (auditedFileSha256, from
 * 5b-3 on); an audit that doesn't is treated as stale ("re-audit"). At
 * release, loadReleasableEpub re-reads the EPUB job's stored file and
 * refuses it if its sha256 differs from the audited one.
 */

import { createHash } from 'crypto';
import prisma from '../../lib/prisma';
import { loadEpubAuditFile, readFileBuffer } from '../epub/epub-audit-job.service';
import type { EpubBuildStatusProvider, EpubReleaseProblem } from './epub-release.service';

const CHANGED_SINCE_AUDIT: EpubReleaseProblem = {
  code: 'EPUB_CHANGED_SINCE_AUDIT',
  message: 'EPUB changed since audit; re-audit it before release.',
};

interface AuditOutput {
  auditedFileSha256?: string;
  aceRun?: { status?: string; reason?: string; message?: string };
  aceResult?: { violations?: { impact?: string }[] } | null;
  epubCheckResult?: { errors?: unknown[]; fatalErrors?: unknown[] };
}

function problem(code: string, message: string): { checksPassed: false; problem: EpubReleaseProblem } {
  return { checksPassed: false, problem: { code, message } };
}

/** The verdict on one EPUB job's audit (exported for tests). */
export function checksVerdict(status: string, outputJson: unknown): { checksPassed: boolean; problem?: EpubReleaseProblem } {
  if (status === 'FAILED') return problem('EPUB_AUDIT_FAILED', "The EPUB's audit failed. Re-run it.");
  if (status !== 'COMPLETED') return problem('EPUB_AUDIT_PENDING', "The EPUB's audit hasn't finished yet.");

  const output = (outputJson && typeof outputJson === 'object' ? outputJson : {}) as AuditOutput;
  if (output.aceRun?.status !== 'ran') {
    const why = output.aceRun?.reason ? ` (${output.aceRun.reason})` : '';
    return problem('ACE_NOT_RUN', `Ace did not run on the EPUB${why}. Re-run the audit; it can't be released without Ace's checks.`);
  }
  const epubCheckErrors = (output.epubCheckResult?.errors?.length ?? 0) + (output.epubCheckResult?.fatalErrors?.length ?? 0);
  if (epubCheckErrors > 0) {
    return problem('EPUBCHECK_ERRORS', `EPUBCheck reports ${epubCheckErrors} error(s) in the EPUB.`);
  }
  const blocking = (output.aceResult?.violations ?? []).filter((v) => v.impact === 'critical' || v.impact === 'serious').length;
  if (blocking > 0) {
    return problem('ACE_VIOLATIONS', `Ace reports ${blocking} critical or serious violation(s) in the EPUB.`);
  }
  if (typeof output.auditedFileSha256 !== 'string' || !output.auditedFileSha256) {
    return { checksPassed: false, problem: CHANGED_SINCE_AUDIT };
  }
  return { checksPassed: true };
}

async function latestBuildJob(pdfJobId: string, certificationId: string) {
  const build = await prisma.epubBuild.findFirst({
    where: { pdfJobId, certificationId, status: 'SUCCEEDED' },
    orderBy: { createdAt: 'desc' },
    select: { epubJobId: true },
  });
  if (!build?.epubJobId) return null;
  return prisma.job.findUnique({ where: { id: build.epubJobId }, select: { id: true, status: true, output: true, input: true } });
}

export const epubBuildStatusProvider: EpubBuildStatusProvider = {
  async getBuildStatus(pdfJobId, certificationId) {
    const epubJob = await latestBuildJob(pdfJobId, certificationId);
    if (!epubJob) return null;
    return checksVerdict(epubJob.status, epubJob.output);
  },

  async loadReleasableEpub(pdfJobId, certificationId) {
    const epubJob = await latestBuildJob(pdfJobId, certificationId);
    if (!epubJob) return { problem: { code: 'EPUB_NOT_BUILT', message: 'No EPUB has been built from the current certification yet.' } };
    const verdict = checksVerdict(epubJob.status, epubJob.output);
    if (!verdict.checksPassed) return { problem: verdict.problem! };

    const input = (epubJob.input && typeof epubJob.input === 'object' ? epubJob.input : {}) as { fileId?: unknown };
    if (typeof input.fileId !== 'string') return { problem: CHANGED_SINCE_AUDIT };
    const file = await loadEpubAuditFile(input.fileId);
    const bytes = await readFileBuffer(file);
    const audited = (epubJob.output as { auditedFileSha256?: string }).auditedFileSha256;
    if (createHash('sha256').update(bytes).digest('hex') !== audited) return { problem: CHANGED_SINCE_AUDIT };

    return { epub: { bytes, fileName: file.originalName, epubJobId: epubJob.id, sourceFileId: file.id } };
  },
};
