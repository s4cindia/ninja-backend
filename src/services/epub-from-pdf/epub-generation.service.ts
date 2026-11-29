/**
 * EPUB-from-certified-PDF, B4: the generation gate and the hand-off seam
 * to the converter (stub until Phase 1).
 *
 * An EPUB is built from a PDF job when BOTH hold:
 *   - it was requested: Job.produceAccessibleEpub, else the tenant's
 *     aiRemediation.epubFromPdfDefault;
 *   - the job has an active, still-valid certification (re-validated
 *     against the current remediated PDF and evidence on every read).
 * The EPUB ISBN is NOT required to build: the EPUB gets a urn:uuid
 * identifier until it is set, and delivery (B5/F4) is what it blocks.
 *
 * Builds start automatically (user ruling 2026-11-27): when the job is
 * certified, and when the flag is switched on for an already-certified job
 * (Q3). The "Generate EPUB" action is for retry/regenerate only. All three
 * paths call requestEpubGeneration.
 *
 * Until the Phase 1 converter lands, the converter reports itself as
 * unavailable: the gate is still evaluated and logged, nothing is built,
 * and the manual action answers 501 EPUB_CONVERTER_NOT_AVAILABLE.
 */

import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { AppError } from '../../utils/app-error';
import { getEffectiveAiRemediationConfig } from '../pdf/ai-remediation-tenant-config.service';
import { getCertificationState } from '../certification/certification.service';
import { resolveProduceAccessibleEpub } from './epub-settings';

export type EpubGenerationTrigger = 'certification' | 'flag-enabled' | 'manual';

export interface EpubGenerationBlocker {
  code: 'NOT_REQUESTED' | 'NOT_CERTIFIED' | 'CONVERTER_NOT_AVAILABLE';
  message: string;
}

export interface EpubGenerationState {
  /** The effective "Also produce accessible EPUB" flag. */
  requested: boolean;
  /** Id of the active, still-valid certification, or null. */
  certificationId: string | null;
  converterAvailable: boolean;
  /** Ready to build: requested, certified, and a converter to build with. */
  canGenerate: boolean;
  /** Everything standing in the way, in order (empty when canGenerate). */
  blockers: EpubGenerationBlocker[];
}

export interface EpubGenerationRequest {
  pdfJobId: string;
  certificationId: string;
  trigger: EpubGenerationTrigger;
  /** Null for automatic triggers with no acting user. */
  requestedById: string | null;
}

/** The seam Phase 1's converter plugs into. */
export interface EpubConverter {
  isAvailable(): boolean;
  start(request: EpubGenerationRequest): Promise<void>;
}

/** Phase 0 stand-in: there is no converter yet. */
const unavailableConverter: EpubConverter = {
  isAvailable: () => false,
  start: async () => {
    throw new AppError('The EPUB converter is not available yet', 501, 'EPUB_CONVERTER_NOT_AVAILABLE');
  },
};

let converter: EpubConverter = unavailableConverter;

/** Phase 1 registers the real converter here; tests use it to inject a fake. */
export function setEpubConverter(next: EpubConverter | null): void {
  converter = next ?? unavailableConverter;
}

export async function getEpubGenerationState(jobId: string): Promise<EpubGenerationState> {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, type: true, tenantId: true, produceAccessibleEpub: true },
  });
  if (!job) throw AppError.notFound('Job not found');
  if (job.type !== 'PDF_ACCESSIBILITY') {
    throw AppError.badRequest('Only PDF accessibility jobs produce an EPUB', 'NOT_A_PDF_JOB');
  }

  const [config, certification] = await Promise.all([
    getEffectiveAiRemediationConfig(job.tenantId),
    getCertificationState(jobId),
  ]);
  const requested = resolveProduceAccessibleEpub(job.produceAccessibleEpub, config.epubFromPdfDefault);
  const certificationId = certification.active?.id ?? null;
  const converterAvailable = converter.isAvailable();

  const blockers: EpubGenerationBlocker[] = [];
  if (!requested) {
    blockers.push({ code: 'NOT_REQUESTED', message: 'An accessible EPUB was not requested for this job; switch it on in the job settings.' });
  }
  if (!certificationId) {
    blockers.push({ code: 'NOT_CERTIFIED', message: 'Certify the remediated PDF first.' });
  }
  if (!converterAvailable) {
    blockers.push({ code: 'CONVERTER_NOT_AVAILABLE', message: 'EPUB generation is not available yet.' });
  }

  return { requested, certificationId, converterAvailable, canGenerate: blockers.length === 0, blockers };
}

export interface EpubGenerationOutcome {
  started: boolean;
  state: EpubGenerationState;
}

/**
 * Starts a build when the gate is open. Never throws for a closed gate:
 * the outcome says why nothing started (callers decide whether that's an
 * error -- the manual action makes it one, automatic triggers just log).
 */
export async function requestEpubGeneration(
  jobId: string,
  trigger: EpubGenerationTrigger,
  requestedById: string | null,
): Promise<EpubGenerationOutcome> {
  const state = await getEpubGenerationState(jobId);
  if (!state.canGenerate) {
    logger.info(
      `[EpubGeneration] Job ${jobId}: no build on ${trigger} (${state.blockers.map((b) => b.code).join(', ')})`,
    );
    return { started: false, state };
  }
  await converter.start({ pdfJobId: jobId, certificationId: state.certificationId!, trigger, requestedById });
  logger.info(`[EpubGeneration] Job ${jobId}: build started on ${trigger}`);
  return { started: true, state };
}

/**
 * For the automatic triggers (certify, flag switched on): runs the request
 * without ever failing the action that triggered it.
 */
export async function requestEpubGenerationSafely(
  jobId: string,
  trigger: Exclude<EpubGenerationTrigger, 'manual'>,
  requestedById: string | null,
): Promise<void> {
  try {
    await requestEpubGeneration(jobId, trigger, requestedById);
  } catch (err) {
    logger.error(`[EpubGeneration] Job ${jobId}: request on ${trigger} failed`, err as Error);
  }
}
