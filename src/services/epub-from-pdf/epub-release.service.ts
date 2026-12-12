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
 *     (EpubBuildStatusProvider: Ace ran, EPUBCheck clean, no critical or
 *     serious Ace violations);
 *   - the tenant's certifying organisation is set (5b-3);
 *   - the EPUB's creators/publisher, its accessibility hazards and its
 *     cover are confirmed (Phase 2, PRs E and G; epub-publication.service.ts),
 *     and the confirmed cover is the one in the built EPUB (PR G);
 *   - the confirmed release checklist;
 *   - the EPUB job's stored file is still the one its audit checked.
 * Releasing then writes the conformance claim (dcterms:conformsTo,
 * a11y:certifiedBy, optional a11y:certifierCredential) into the audited
 * EPUB's OPF only, together with the confirmed creators, publisher and
 * hazards and the accessibility features and summary re-derived from the
 * EPUB's content (Phase 2, PR F); re-runs EPUBCheck (must be clean) and Ace
 * (must run, with no critical or serious violations) on the result; stores
 * it as a new File, and records that file and its sha256 on the job and the
 * release event. The converter itself never claims conformance.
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
import { canTakeTeamLeaderAction } from '../../utils/authorization';
import { getEffectiveAiRemediationConfig } from '../pdf/ai-remediation-tenant-config.service';
import { getCertificationState } from '../certification/certification.service';
import { isValidIsbn13, resolveProduceAccessibleEpub } from './epub-settings';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { epubAuditService } from '../epub/epub-audit.service';
import { coverImageSha256, EPUB_CONFORMANCE_CLAIM, EpubStampError, stampAccessibilityClaim, type ReleaseMetadata } from './epub-accessibility-stamp';
import { coverBuildProblem, storedCover } from './epub-cover.service';
import { runAce } from '../epub/ace-client.service';
import { storeEpubFile } from './epub-build.service';
import { publicationReleaseProblems } from './epub-publication.service';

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

/** The audited EPUB to release, read from storage and checked against the audited hash (5b-3). */
export interface ReleasableEpub {
  bytes: Buffer;
  /** File name for the released copy. */
  fileName: string;
  epubJobId: string;
  sourceFileId: string;
}

/** Whether the EPUB built from a certification exists and passed its checks (Phase 1). */
export interface EpubBuildStatusProvider {
  /**
   * At release only: the audited EPUB's bytes, or the problem that stops it
   * (e.g. EPUB_CHANGED_SINCE_AUDIT when the stored file no longer matches
   * the audited hash). Absent: nothing can be released.
   */
  loadReleasableEpub?(pdfJobId: string, certificationId: string): Promise<{ epub: ReleasableEpub } | { problem: EpubReleaseProblem }>;
  /** null: nothing built from it yet. `problem` says why the checks haven't passed, when known. */
  getBuildStatus(pdfJobId: string, certificationId: string): Promise<{ checksPassed: boolean; problem?: EpubReleaseProblem } | null>;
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
  epubReleaseChecklist: true, epubReleasedFileId: true, epubReleasedSha256: true,
  epubPublicationConfirmedAt: true, epubHazardsConfirmedAt: true, epubCoverConfirmedAt: true, epubCoverFileId: true,
  epubCreators: true, epubPublisher: true, epubAccessibilityHazards: true, epubAccessibilitySummary: true,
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
  certifyingOrganisation: string | null,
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
  if (!certifyingOrganisation?.trim()) {
    problems.push({
      code: 'CERTIFYING_ORGANISATION_MISSING',
      message: 'An admin must set the certifying organisation in the tenant settings before an EPUB can be released (it is written into the EPUB as a11y:certifiedBy).',
    });
  }
  problems.push(...publicationReleaseProblems(job));
  if (active) {
    const build = await buildStatus.getBuildStatus(job.id, active.id);
    if (!build) {
      problems.push({ code: 'EPUB_NOT_BUILT', message: 'No EPUB has been built from the current certification yet.' });
    } else if (!build.checksPassed) {
      problems.push(build.problem ?? { code: 'EPUB_CHECKS_NOT_PASSED', message: "The EPUB's checks have not passed yet." });
    }
    const cover = await coverBuildProblem(job, active.id);
    if (cover) problems.push(cover);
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
  /** The stamped EPUB file released, and its sha256; releases only. */
  releasedFileId: string | null;
  releasedSha256: string | null;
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
    /** The stamped EPUB file delivered, and its sha256. */
    fileId: string | null;
    sha256: string | null;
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
      select: {
        type: true, userId: true, at: true, certificationId: true, isbn: true, checklist: true, reason: true,
        releasedFileId: true, releasedSha256: true,
      },
    }),
  ]);
  const active = certification.active;
  const invalidReason = releaseInvalidReason(job, active?.id ?? null);
  const released = !!job.epubReleasedAt && invalidReason === null;
  const blockers = released
    ? []
    : await releaseProblems(
      job, viewer, resolveProduceAccessibleEpub(job.produceAccessibleEpub, config.epubFromPdfDefault), active,
      config.epubCertifyingOrganisation,
    );

  return {
    required: config.epubTlReleaseRequired,
    release: job.epubReleasedAt
      ? {
          releasedById: job.epubReleasedById!,
          releasedAt: job.epubReleasedAt,
          certificationId: job.epubReleaseCertificationId,
          isbn: job.epubReleasedIsbn,
          checklist: job.epubReleaseChecklist,
          fileId: job.epubReleasedFileId,
          sha256: job.epubReleasedSha256,
        }
      : null,
    released,
    invalidReason,
    viewerCanRelease: !released && blockers.length === 0,
    blockers,
    viewerCanWithdraw: !!job.epubReleasedAt && await canTakeTeamLeaderAction(jobId, viewer),
    history: events.map((e) => ({ ...e, type: e.type as EpubReleaseEvent['type'] })),
  };
}

function releaseBlocked(problems: EpubReleaseProblem[]): AppError {
  return new AppError(
    `EPUB release blocked: ${problems.length} requirement(s) not met`,
    422,
    'EPUB_RELEASE_BLOCKED',
    { problems },
  );
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The confirmed values the stamp writes (PR F); release requires them confirmed. */
export function releaseMetadataOf(job: Pick<ReleaseJob, 'epubCreators' | 'epubPublisher' | 'epubAccessibilityHazards' | 'epubAccessibilitySummary'>): ReleaseMetadata {
  return {
    creators: strings(job.epubCreators),
    publisher: job.epubPublisher?.trim() || null,
    hazards: strings(job.epubAccessibilityHazards),
    summaryOverride: job.epubAccessibilitySummary?.trim() || null,
  };
}

/**
 * Checks the audited EPUB's cover image is the confirmed cover (by sha256),
 * writes the claim and the release metadata into its OPF, re-runs EPUBCheck (any error or fatal blocks the release) and Ace (it
 * must run, with no critical or serious violations) on the result, and
 * stores it as a File.
 */
async function stampAndStore(
  job: ReleaseJob,
  epub: ReleasableEpub,
  claim: Parameters<typeof stampAccessibilityClaim>[1],
  actor: EpubReleaseActor,
): Promise<{ fileId: string; sha256: string }> {
  let stamped: Buffer;
  try {
    // The build's stats said so (releaseProblems); the bytes must agree.
    const [inEpub, confirmed] = await Promise.all([coverImageSha256(epub.bytes), storedCover(job.epubCoverFileId)]);
    if (!inEpub || !confirmed?.sha256 || inEpub !== confirmed.sha256) {
      throw releaseBlocked([{ code: 'COVER_NOT_IN_BUILD', message: "The EPUB's cover image is not the confirmed cover; rebuild the EPUB or confirm its cover again." }]);
    }
    stamped = await stampAccessibilityClaim(epub.bytes, claim, releaseMetadataOf(job));
  } catch (error) {
    if (error instanceof EpubStampError) {
      throw releaseBlocked([{ code: 'EPUB_STAMP_FAILED', message: `The conformance claim could not be written: ${error.message}` }]);
    }
    throw error;
  }

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'epub-release-'));
  try {
    const file = path.join(dir, 'released.epub');
    await fs.promises.writeFile(file, stamped);
    const check = await epubAuditService.checkEpubFile(file);
    const errors = [...check.fatalErrors, ...check.errors];
    if (errors.length > 0) {
      const sample = errors.slice(0, 3).map((e) => e.message).join(' | ');
      throw releaseBlocked([{ code: 'RELEASED_EPUB_INVALID', message: `EPUBCheck reports ${errors.length} error(s) in the EPUB with its conformance claim: ${sample}` }]);
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // Ace on the stamped file too (Q4): it must run, and pass.
  const ace = await runAce(stamped, epub.fileName);
  if (ace.status !== 'ran') {
    throw releaseBlocked([{ code: 'RELEASED_EPUB_ACE_NOT_RUN', message: `Ace did not run on the EPUB with its release metadata (${ace.reason}); try the release again.` }]);
  }
  const blocking = ace.result.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  if (blocking.length > 0) {
    const sample = [...new Set(blocking.map((v) => v.rule))].slice(0, 3).join(', ');
    throw releaseBlocked([{ code: 'RELEASED_EPUB_ACE_VIOLATIONS', message: `Ace reports ${blocking.length} critical or serious violation(s) in the EPUB with its release metadata: ${sample}` }]);
  }
  logger.info(`[EpubRelease] Job ${job.id}: stamped EPUB passed EPUBCheck and Ace (${ace.durationMs} ms)`);

  const stored = await storeEpubFile(job.tenantId, epub.fileName, stamped, {
    sourcePdfJobId: job.id, epubJobId: epub.epubJobId, sourceFileId: epub.sourceFileId, releasedById: actor.id,
  });
  return { fileId: stored.id, sha256: createHash('sha256').update(stamped).digest('hex') };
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
    config.epubCertifyingOrganisation,
  );
  for (const [key, label] of Object.entries(RELEASE_CHECKLIST_LABELS) as [keyof EpubReleaseChecklist, string][]) {
    if (input.checklist?.[key] !== true) problems.push({ code: 'CHECKLIST_INCOMPLETE', message: `Confirm that ${label}.` });
  }
  if (problems.length > 0) throw releaseBlocked(problems);

  // The audited EPUB, still byte-identical to what its audit checked.
  const loaded = buildStatus.loadReleasableEpub
    ? await buildStatus.loadReleasableEpub(job.id, active!.id)
    : { problem: { code: 'EPUB_NOT_BUILT', message: 'No EPUB has been built from the current certification yet.' } };
  if ('problem' in loaded) throw releaseBlocked([loaded.problem]);

  const at = new Date();
  const released = await stampAndStore(job, loaded.epub, {
    conformsTo: EPUB_CONFORMANCE_CLAIM,
    certifiedBy: config.epubCertifyingOrganisation!.trim(),
    certifierCredential: config.epubCertifierCredential,
    modified: at,
  }, actor);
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
        epubReleasedFileId: released.fileId,
        epubReleasedSha256: released.sha256,
      },
    }),
    prisma.jobEpubReleaseEvent.create({
      data: {
        jobId, type: 'released', userId: actor.id, at,
        certificationId: active!.id, isbn: job.epubIsbn, checklist,
        releasedFileId: released.fileId, releasedSha256: released.sha256,
      },
    }),
  ]);
  logger.info(`[EpubRelease] Job ${jobId}: EPUB released by ${actor.id} (certification ${active!.id}, file ${released.fileId}, sha256 ${released.sha256})`);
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
        epubReleasedFileId: null,
        epubReleasedSha256: null,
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
