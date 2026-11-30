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
 */

import prisma from '../../lib/prisma';
import type { EpubBuildStatusProvider, EpubReleaseProblem } from './epub-release.service';

interface AuditOutput {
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
  return { checksPassed: true };
}

export const epubBuildStatusProvider: EpubBuildStatusProvider = {
  async getBuildStatus(pdfJobId, certificationId) {
    const build = await prisma.epubBuild.findFirst({
      where: { pdfJobId, certificationId, status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
      select: { epubJobId: true },
    });
    if (!build?.epubJobId) return null;
    const epubJob = await prisma.job.findUnique({ where: { id: build.epubJobId }, select: { status: true, output: true } });
    if (!epubJob) return null;
    return checksVerdict(epubJob.status, epubJob.output);
  },
};
