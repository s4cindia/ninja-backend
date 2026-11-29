/**
 * EPUB-from-certified-PDF, B5: Team Leader release of the EPUB (Q2).
 *
 * Release is the sign-off before delivery, NOT before the build. It is a
 * plain record on the PDF job (epubReleasedById/At + what it was released
 * against), not an XState HITL gate (user ruling 2026-11-27).
 *
 * Who: the job owner's Team Leader or an ADMIN, and never the user who
 * certified the PDF -- ADMIN included (ruling 2026-11-27). The owner alone
 * cannot release their own job's EPUB: this is the Team Leader's check.
 *
 * Releasing requires (all unmet ones reported together, 422
 * EPUB_RELEASE_BLOCKED):
 *   - the EPUB was requested;
 *   - the PDF has an active, still-valid certification;
 *   - a valid EPUB ISBN is set (Q1: delivery is blocked without one);
 *   - the EPUB was built from that certification and its checks passed
 *     (EpubBuildStatusProvider; Phase 1 -- until then always unmet);
 *   - the confirmed release checklist.
 *
 * Job.epubReleased* hold the current release; every release and withdrawal
 * is also written to JobEpubReleaseEvent in the same transaction, and GET
 * returns that history.
 *
 * A release stays valid only while the certification it was given against
 * is still the active one (a changed PDF revokes that -- "source changed")
 * and the ISBN is unchanged. Otherwise it reads as invalid and the EPUB must
 * be released again (after regenerating it, for a changed PDF).
 *
 * Release is required unless the tenant turns
 * aiRemediation.epubTlReleaseRequired off; it can still be given then.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { AppError } from '../../utils/app-error';
import { isTeamLeaderOfExecutive } from '../../utils/team-roster';
import { authorizeJobAccess } from '../../utils/authorization';
import { getEffectiveAiRemediationConfig } from '../pdf/ai-remediation-tenant-config.service';
import { getCertificationState } from '../certification/certification.service';
import { isValidIsbn13, resolveProduceAccessibleEpub } from './epub-settings';

export interface EpubReleaseChecklist {
  /** The Ace report of the built EPUB was reviewed. */
  aceReportReviewed: boolean;
  /** The EPUB was opened in a reading system and spot-checked. */
  epubSpotChecked: boolean;
  /** The accessibility summary and metadata were checked. */
  accessibilityMetadataChecked: boolean;
  /** The ISBN is the EPUB edition's own, not the print or PDF one. */
  isbnIsEpubEdition: boolean;
}

export const RELEASE_CHECKLIST_LABELS: Record<keyof EpubReleaseChecklist, string> = {
  aceReportReviewed: 'the Ace report was reviewed',
  epubSpotChecked: 'the EPUB was spot-checked in a reading system',
  accessibilityMetadataChecked: 'the accessibility summary and metadata were checked',
  isbnIsEpubEdition: "the ISBN is the EPUB edition's own ISBN, not the print or PDF one",
};

export interface EpubReleaseProblem { code: string; message: string }

export interface EpubReleaseActor { id: string; role?: string; tenantId?: string }

/**
 * The rule the withdraw route enforces (authorizeJobForTeamLeaderAction):
 * the owner, an ADMIN in the job's tenant, or the owner's Team Leader.
 * Never throws.
 */
async function mayTakeTeamLeaderAction(jobId: string, actor: EpubReleaseActor): Promise<boolean> {
  try {
    await authorizeJobAccess(jobId, actor.id, { role: actor.role, tenantId: actor.tenantId, allowTeamLeaderAction: true });
    return true;
  } catch {
    return false;
  }
}

/** Whether the EPUB built from a certification exists and passed its checks (Phase 1). */
export interface EpubBuildStatusProvider {
  getBuildStatus(pdfJobId: string, certificationId: string): Promise<{ checksPassed: boolean } | null>;
}

const noBuilds: EpubBuildStatusProvider = { getBuildStatus: async () => null };
let buildStatus: EpubBuildStatusProvider = noBuilds;

/** Phase 1 registers the EPUB job's status here; tests inject a fake. */
export function setEpubBuildStatusProvider(next: EpubBuildStatusProvider | null): void {
  buildStatus = next ?? noBuilds;
}

const releaseSelect = {
  id: true, type: true, tenantId: true, userId: true, produceAccessibleEpub: true, epubIsbn: true,
  epubReleasedById: true, epubReleasedAt: true, epubReleaseCertificationId: true, epubReleasedIsbn: true,
  epubReleaseChecklist: true,
} as const;

type ReleaseJob = Prisma.JobGetPayload<{ select: typeof releaseSelect }>;

async function loadJob(jobId: string): Promise<ReleaseJob> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: releaseSelect });
  if (!job) throw AppError.notFound('Job not found');
  if (job.type !== 'PDF_ACCESSIBILITY') {
    throw AppError.badRequest('Only PDF accessibility jobs produce an EPUB', 'NOT_A_PDF_JOB');
  }
  return job;
}

/** Why a recorded release no longer holds, or null if it still does. */
function releaseInvalidReason(job: ReleaseJob, activeCertificationId: string | null): string | null {
  if (!job.epubReleasedAt) return null;
  if (job.epubReleaseCertificationId !== activeCertificationId) {
    return 'The PDF certification it was released against is no longer active (the PDF or its evidence changed); regenerate and release the EPUB again.';
  }
  if (job.epubReleasedIsbn !== job.epubIsbn) {
    return 'The EPUB ISBN changed after release; release it again.';
  }
  return null;
}

/** Every unmet release rule for this actor, in a stable order. */
async function releaseProblems(
  job: ReleaseJob,
  actor: EpubReleaseActor,
  requested: boolean,
  active: { id: string; certifiedById: string } | null,
): Promise<EpubReleaseProblem[]> {
  const problems: EpubReleaseProblem[] = [];
  const isLeader = actor.role === 'ADMIN' || await isTeamLeaderOfExecutive(actor.id, job.userId);
  if (!isLeader) {
    problems.push({ code: 'NOT_TEAM_LEADER', message: "Only the job owner's Team Leader or an admin can release the EPUB." });
  }
  if (!requested) {
    problems.push({ code: 'NOT_REQUESTED', message: 'An accessible EPUB was not requested for this job.' });
  }
  if (!active) {
    problems.push({ code: 'NOT_CERTIFIED', message: 'The PDF has no active certification.' });
  } else if (active.certifiedById === actor.id) {
    problems.push({ code: 'SAME_AS_CERTIFIER', message: 'You certified this PDF; someone else must release its EPUB.' });
  }
  if (!job.epubIsbn || !isValidIsbn13(job.epubIsbn)) {
    problems.push({ code: 'ISBN_MISSING', message: 'Set the EPUB ISBN before release.' });
  }
  if (active) {
    const build = await buildStatus.getBuildStatus(job.id, active.id);
    if (!build) {
      problems.push({ code: 'EPUB_NOT_BUILT', message: 'No EPUB has been built from the current certification yet.' });
    } else if (!build.checksPassed) {
      problems.push({ code: 'EPUB_CHECKS_NOT_PASSED', message: "The EPUB's checks have not passed yet." });
    }
  }
  return problems;
}

export interface EpubReleaseEvent {
  type: 'released' | 'withdrawn';
  userId: string;
  at: Date;
  certificationId: string | null;
  isbn: string | null;
  checklist: Prisma.JsonValue;
  reason: string | null;
}

export interface EpubReleaseState {
  /** Tenant setting: release needed before delivery. */
  required: boolean;
  /** The recorded release, if any (valid or not). */
  release: {
    releasedById: string;
    releasedAt: Date;
    certificationId: string | null;
    isbn: string | null;
    checklist: Prisma.JsonValue;
  } | null;
  /** A release exists and still holds. */
  released: boolean;
  /** Why a recorded release no longer holds; null otherwise. */
  invalidReason: string | null;
  /** This viewer could release now (and nothing valid is recorded). */
  viewerCanRelease: boolean;
  /** What stops this viewer from releasing (empty when viewerCanRelease or already released). */
  blockers: EpubReleaseProblem[];
  /**
   * A release is recorded (valid or not) and this viewer may withdraw it:
   * the owner, an ADMIN or the owner's Team Leader, as the withdraw route
   * enforces.
   */
  viewerCanWithdraw: boolean;
  /** Every release and withdrawal, newest first. */
  history: EpubReleaseEvent[];
}

export async function getEpubReleaseState(jobId: string, viewer: EpubReleaseActor): Promise<EpubReleaseState> {
  const job = await loadJob(jobId);
  const [config, certification, events] = await Promise.all([
    getEffectiveAiRemediationConfig(job.tenantId),
    getCertificationState(jobId),
    prisma.jobEpubReleaseEvent.findMany({
      where: { jobId },
      orderBy: { at: 'desc' },
      select: { type: true, userId: true, at: true, certificationId: true, isbn: true, checklist: true, reason: true },
    }),
  ]);
  const active = certification.active;
  const invalidReason = releaseInvalidReason(job, active?.id ?? null);
  const released = !!job.epubReleasedAt && invalidReason === null;
  const blockers = released
    ? []
    : await releaseProblems(job, viewer, resolveProduceAccessibleEpub(job.produceAccessibleEpub, config.epubFromPdfDefault), active);

  return {
    required: config.epubTlReleaseRequired,
    release: job.epubReleasedAt
      ? {
          releasedById: job.epubReleasedById!,
          releasedAt: job.epubReleasedAt,
          certificationId: job.epubReleaseCertificationId,
          isbn: job.epubReleasedIsbn,
          checklist: job.epubReleaseChecklist,
        }
      : null,
    released,
    invalidReason,
    viewerCanRelease: !released && blockers.length === 0,
    blockers,
    viewerCanWithdraw: !!job.epubReleasedAt && await mayTakeTeamLeaderAction(jobId, viewer),
    history: events.map((e) => ({ ...e, type: e.type as EpubReleaseEvent['type'] })),
  };
}

export interface ReleaseInput {
  checklist: EpubReleaseChecklist;
  notes?: string;
}

export async function releaseEpub(jobId: string, actor: EpubReleaseActor, input: ReleaseInput): Promise<EpubReleaseState> {
  const job = await loadJob(jobId);
  const [config, certification] = await Promise.all([
    getEffectiveAiRemediationConfig(job.tenantId),
    getCertificationState(jobId),
  ]);
  const active = certification.active;

  if (job.epubReleasedAt && releaseInvalidReason(job, active?.id ?? null) === null) {
    throw AppError.conflict('This EPUB is already released; withdraw the release first', 'ALREADY_RELEASED');
  }

  const problems = await releaseProblems(
    job, actor, resolveProduceAccessibleEpub(job.produceAccessibleEpub, config.epubFromPdfDefault), active,
  );
  for (const [key, label] of Object.entries(RELEASE_CHECKLIST_LABELS) as [keyof EpubReleaseChecklist, string][]) {
    if (input.checklist?.[key] !== true) problems.push({ code: 'CHECKLIST_INCOMPLETE', message: `Confirm that ${label}.` });
  }
  if (problems.length > 0) {
    throw new AppError(
      `EPUB release blocked: ${problems.length} requirement(s) not met`,
      422,
      'EPUB_RELEASE_BLOCKED',
      { problems },
    );
  }

  const at = new Date();
  const checklist = {
    aceReportReviewed: true,
    epubSpotChecked: true,
    accessibilityMetadataChecked: true,
    isbnIsEpubEdition: true,
    notes: input.notes?.trim() || null,
  };
  await prisma.$transaction([
    prisma.job.update({
      where: { id: jobId },
      data: {
        epubReleasedById: actor.id,
        epubReleasedAt: at,
        epubReleaseCertificationId: active!.id,
        epubReleasedIsbn: job.epubIsbn,
        epubReleaseChecklist: checklist,
      },
    }),
    prisma.jobEpubReleaseEvent.create({
      data: {
        jobId, type: 'released', userId: actor.id, at,
        certificationId: active!.id, isbn: job.epubIsbn, checklist,
      },
    }),
  ]);
  logger.info(`[EpubRelease] Job ${jobId}: EPUB released by ${actor.id} (certification ${active!.id})`);
  return getEpubReleaseState(jobId, actor);
}

/** Clears the recorded release (valid or not) and records why. 404 when there is none. */
export async function withdrawEpubRelease(jobId: string, actor: EpubReleaseActor, reason: string): Promise<void> {
  const job = await loadJob(jobId);
  if (!job.epubReleasedAt) throw AppError.notFound('This EPUB has not been released', 'NOT_RELEASED');
  await prisma.$transaction([
    prisma.job.update({
      where: { id: jobId },
      data: {
        epubReleasedById: null,
        epubReleasedAt: null,
        epubReleaseCertificationId: null,
        epubReleasedIsbn: null,
        epubReleaseChecklist: Prisma.DbNull,
      },
    }),
    prisma.jobEpubReleaseEvent.create({
      data: {
        jobId, type: 'withdrawn', userId: actor.id,
        certificationId: job.epubReleaseCertificationId, isbn: job.epubReleasedIsbn, reason: reason.trim(),
      },
    }),
  ]);
  logger.info(`[EpubRelease] Job ${jobId}: release withdrawn by ${actor.id}: ${reason.trim()}`);
}
