/**
 * EPUB-from-certified-PDF, Phase 2 (PR E): the EPUB's publication settings
 * on a PDF job, and the build history.
 *
 *   - creators (dc:creator) and publisher (dc:publisher), Q3: prefilled from
 *     the PDF's XMP dc:creator (as read by the latest build) and the
 *     tenant's aiRemediation.epubDefaultPublisher; a job value overrides
 *     either. Confirmed together.
 *   - accessibility hazards (schema:accessibilityHazard): no prefill; the
 *     operator states them. Confirmed on their own.
 *   - accessibility summary: null = the generated text. No confirmation of
 *     its own: the release checklist's "accessibility summary and metadata
 *     were checked" covers it. GET also returns the generated text, from
 *     the content facts the latest successful build recorded, as release
 *     would write it given the hazards' confirmation (null for a build that
 *     didn't record them).
 *   - cover (PR G; epub-cover.service.ts): the publisher's upload, else
 *     page 1 rendered by the build. Confirmed on its own; any change of
 *     cover clears that, and needs a rebuild.
 *
 * Confirming stores the values confirmed on the job (a prefill becomes the
 * job's own value, so a later change to the tenant default or the PDF
 * can't change what was confirmed) with who and when. Any later change to
 * a confirmed value clears that confirmation.
 *
 * Who may confirm: the job owner's Team Leader or an ADMIN -- the same
 * people who may release, because confirming is what lets the release go
 * ahead. Anyone who may edit the job's EPUB settings (owner, Team Leader,
 * ADMIN) may edit the values.
 *
 * Release is blocked until creators/publisher, hazards and the cover are
 * confirmed (publicationReleaseProblems, used by epub-release.service.ts).
 */

import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { isTeamLeaderOfExecutive } from '../../utils/team-roster';
import { getEffectiveAiRemediationConfig } from '../pdf/ai-remediation-tenant-config.service';
import { effectivePrintIsbn, type EffectivePrintIsbn } from './epub-settings';
import { generatedAccessibilitySummary, type ContentFacts } from './epub-accessibility-metadata';
import {
  coverPreviewUrl, coverToConfirm, latestBuildCover, storedCover, type EpubBuildCover, type EpubCoverSource,
} from './epub-cover.service';

/** schema.org accessibilityHazard values (the EPUB Accessibility 1.1 vocabulary). */
export const ACCESSIBILITY_HAZARDS = [
  'none', 'unknown',
  'flashing', 'noFlashingHazard', 'unknownFlashingHazard',
  'motionSimulation', 'noMotionSimulationHazard', 'unknownMotionSimulationHazard',
  'sound', 'noSoundHazard', 'unknownSoundHazard',
] as const;
export type AccessibilityHazard = typeof ACCESSIBILITY_HAZARDS[number];

const HAZARD_GROUPS: Record<string, readonly AccessibilityHazard[]> = {
  flashing: ['flashing', 'noFlashingHazard', 'unknownFlashingHazard'],
  'motion simulation': ['motionSimulation', 'noMotionSimulationHazard', 'unknownMotionSimulationHazard'],
  sound: ['sound', 'noSoundHazard', 'unknownSoundHazard'],
};

/** Why a hazard list is not a coherent statement, or null when it is. */
export function hazardListProblem(hazards: string[]): string | null {
  if (hazards.length === 0) return 'State at least one hazard value ("none" when there are none).';
  const unknown = hazards.filter((h) => !(ACCESSIBILITY_HAZARDS as readonly string[]).includes(h));
  if (unknown.length > 0) return `Not an accessibility hazard value: ${unknown.join(', ')}.`;
  if (new Set(hazards).size !== hazards.length) return 'A hazard value is listed twice.';
  for (const alone of ['none', 'unknown']) {
    if (hazards.includes(alone) && hazards.length > 1) return `"${alone}" cannot be combined with other hazard values.`;
  }
  for (const [group, values] of Object.entries(HAZARD_GROUPS)) {
    if (hazards.filter((h) => (values as readonly string[]).includes(h)).length > 1) {
      return `Give one ${group} value, not several.`;
    }
  }
  return null;
}

/** Trimmed, non-empty, without repeats, in the order given. */
export function normaliseCreators(creators: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of creators) {
    const c = raw.replace(/\s+/g, ' ').trim();
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

const stringList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;

const publicationSelect = {
  id: true, type: true, tenantId: true, userId: true, epubIsbn: true, printIsbn: true,
  product: { select: { isbn: true } },
  epubCreators: true, epubPublisher: true, epubPublicationConfirmedById: true, epubPublicationConfirmedAt: true,
  epubCoverFileId: true, epubCoverSource: true, epubCoverConfirmedById: true, epubCoverConfirmedAt: true,
  epubAccessibilityHazards: true, epubHazardsConfirmedById: true, epubHazardsConfirmedAt: true,
  epubAccessibilitySummary: true,
} as const;

type PublicationJob = Prisma.JobGetPayload<{ select: typeof publicationSelect }>;

async function loadJob(jobId: string): Promise<PublicationJob> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: publicationSelect });
  if (!job) throw AppError.notFound('Job not found');
  if (job.type !== 'PDF_ACCESSIBILITY') {
    throw AppError.badRequest('Only PDF accessibility jobs produce an EPUB', 'NOT_A_PDF_JOB');
  }
  return job;
}

/** The PDF's XMP dc:creator, as recorded by the latest build that read it (empty before any build). */
async function xmpCreatorsPrefill(pdfJobId: string): Promise<string[]> {
  const builds = await prisma.epubBuild.findMany({
    where: { pdfJobId, stats: { not: Prisma.DbNull } },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { stats: true },
  });
  for (const b of builds) {
    const source = (b.stats as { source?: { xmpCreators?: unknown } } | null)?.source;
    const creators = stringList(source?.xmpCreators);
    if (creators) return normaliseCreators(creators);
  }
  return [];
}

export interface Confirmation { byId: string; at: Date }

const confirmation = (byId: string | null, at: Date | null): Confirmation | null =>
  byId && at ? { byId, at } : null;

export interface EpubMetadataState {
  creators: {
    /** What the EPUB gets: the job's own list, else the prefill. */
    value: string[];
    source: 'job' | 'pdf-xmp' | 'none';
    /** The PDF's XMP dc:creator (from the latest build). */
    prefill: string[];
  };
  publisher: {
    value: string | null;
    source: 'job' | 'tenant' | 'none';
    tenantDefault: string | null;
  };
  /** Creators and publisher, confirmed together. */
  publicationConfirmed: Confirmation | null;
  hazards: {
    /** Null: not stated yet. */
    value: string[] | null;
    confirmed: Confirmation | null;
    allowed: readonly string[];
  };
  summary: {
    /** The operator's text; null = the generated summary is used. */
    override: string | null;
    /** The generated summary (latest successful build); null: no build, or one that didn't record its content facts. */
    generated: string | null;
  };
  cover: EpubCoverState;
  printIsbn: EffectivePrintIsbn;
  viewerCanConfirm: boolean;
  /** The release rules these settings decide (empty when met). */
  releaseBlockers: { code: string; message: string }[];
}

export interface EpubCoverState {
  /** The cover chosen: the publisher's upload, else page 1 rendered at build. */
  source: EpubCoverSource;
  /** The upload; for a page-1 cover, the confirmed render (null until confirmed). */
  fileId: string | null;
  confirmed: Confirmation | null;
  /** The cover in the latest successful build (null: none yet, or it has no cover). */
  latestBuild: Pick<EpubBuildCover, 'source' | 'fileId' | 'sha256' | 'mediaType' | 'width' | 'height'> | null;
  /** The latest build exists and its cover is not the one chosen: rebuild to put it in. */
  rebuildRequired: boolean;
  /** A short-lived link to the chosen cover's image (for a page-1 cover, the latest build's render). */
  previewUrl: string | null;
}

export interface EpubMetadataActor { id: string; role?: string }

async function isLeader(actor: EpubMetadataActor, ownerId: string): Promise<boolean> {
  return actor.role === 'ADMIN' || isTeamLeaderOfExecutive(actor.id, ownerId);
}

/** The release rules these settings decide, given the job's stored confirmations. */
export function publicationReleaseProblems(job: {
  epubPublicationConfirmedAt: Date | null;
  epubHazardsConfirmedAt: Date | null;
  epubAccessibilityHazards?: unknown;
  epubCoverConfirmedAt: Date | null;
}): { code: string; message: string }[] {
  const problems: { code: string; message: string }[] = [];
  if (!job.epubPublicationConfirmedAt) {
    problems.push({ code: 'PUBLICATION_NOT_CONFIRMED', message: "Confirm the EPUB's creators and publisher before release." });
  }
  if (!job.epubHazardsConfirmedAt) {
    problems.push({ code: 'HAZARDS_NOT_CONFIRMED', message: "Confirm the EPUB's accessibility hazards before release." });
  } else if (stringList(job.epubAccessibilityHazards)?.includes('unknown')) {
    // Confirmed before PR F refused "unknown": a release must state the hazards (PR F).
    problems.push({ code: 'HAZARDS_UNKNOWN', message: 'The confirmed hazards say "unknown"; state the hazards and confirm them again before release.' });
  }
  if (!job.epubCoverConfirmedAt) {
    problems.push({ code: 'COVER_NOT_CONFIRMED', message: "Confirm the EPUB's cover before release." });
  }
  return problems;
}

async function coverStateOf(job: PublicationJob): Promise<EpubCoverState> {
  const source: EpubCoverSource = job.epubCoverSource === 'upload' ? 'upload' : 'pdf-page';
  const [latest, chosen] = await Promise.all([latestBuildCover(job.id), storedCover(job.epubCoverFileId)]);
  const built = latest?.cover ?? null;
  const inBuild = !!built && built.source === source && (source === 'pdf-page' || built.sha256 === chosen?.sha256);
  const preview = source === 'upload' ? chosen : await storedCover(built?.source === 'pdf-page' ? built.fileId : null);
  return {
    source,
    fileId: job.epubCoverFileId,
    confirmed: confirmation(job.epubCoverConfirmedById, job.epubCoverConfirmedAt),
    latestBuild: built
      ? { source: built.source, fileId: built.fileId, sha256: built.sha256, mediaType: built.mediaType, width: built.width, height: built.height }
      : null,
    rebuildRequired: !!latest && !inBuild,
    previewUrl: await coverPreviewUrl(preview),
  };
}

const FACT_KEYS: (keyof ContentFacts)[] = [
  'headings', 'tocEntries', 'images', 'imagesWithoutAlt', 'tables', 'pageBreakMarkers', 'pageListEntries',
  'indexLinks', 'noteRefs', 'longDescriptions',
];

/** The content facts a build recorded (stats.epub.contentFacts), or null when it didn't. */
export function contentFactsOf(stats: unknown): ContentFacts | null {
  const f = (stats as { epub?: { contentFacts?: Record<string, unknown> } } | null)?.epub?.contentFacts;
  if (!f || !FACT_KEYS.every((k) => typeof f[k] === 'number')) return null;
  return Object.fromEntries(FACT_KEYS.map((k) => [k, f[k]])) as unknown as ContentFacts;
}

export interface ClaimedAccessibility { accessModes: string[]; accessModeSufficient: string[]; features: string[] }

/** What a build's EPUB claims (stats.epub.accessibility), or null when it didn't record it. */
export function claimedAccessibilityOf(stats: unknown): ClaimedAccessibility | null {
  const a = (stats as { epub?: { accessibility?: Record<string, unknown> } } | null)?.epub?.accessibility;
  const list = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
  const accessModes = list(a?.accessModes);
  const accessModeSufficient = list(a?.accessModeSufficient);
  const features = list(a?.features);
  return accessModes && accessModeSufficient && features ? { accessModes, accessModeSufficient, features } : null;
}

async function generatedSummaryFor(job: PublicationJob): Promise<string | null> {
  const build = await prisma.epubBuild.findFirst({
    where: { pdfJobId: job.id, status: 'SUCCEEDED' },
    orderBy: { createdAt: 'desc' },
    select: { stats: true },
  });
  const facts = contentFactsOf(build?.stats ?? null);
  return facts ? generatedAccessibilitySummary(facts, { hazardsConfirmed: !!job.epubHazardsConfirmedAt }) : null;
}

async function stateOf(job: PublicationJob, viewer: EpubMetadataActor): Promise<EpubMetadataState> {
  const [config, prefill, canConfirm, cover, generated] = await Promise.all([
    getEffectiveAiRemediationConfig(job.tenantId),
    xmpCreatorsPrefill(job.id),
    isLeader(viewer, job.userId),
    coverStateOf(job),
    generatedSummaryFor(job),
  ]);
  const own = stringList(job.epubCreators);
  const tenantDefault = config.epubDefaultPublisher?.trim() || null;
  const publisher = job.epubPublisher ?? tenantDefault;
  return {
    creators: {
      value: own ?? prefill,
      source: own ? 'job' : prefill.length > 0 ? 'pdf-xmp' : 'none',
      prefill,
    },
    publisher: {
      value: publisher,
      source: job.epubPublisher !== null ? 'job' : tenantDefault ? 'tenant' : 'none',
      tenantDefault,
    },
    publicationConfirmed: confirmation(job.epubPublicationConfirmedById, job.epubPublicationConfirmedAt),
    hazards: {
      value: stringList(job.epubAccessibilityHazards),
      confirmed: confirmation(job.epubHazardsConfirmedById, job.epubHazardsConfirmedAt),
      allowed: ACCESSIBILITY_HAZARDS,
    },
    summary: { override: job.epubAccessibilitySummary, generated },
    cover,
    printIsbn: effectivePrintIsbn(job.printIsbn, job.product?.isbn, job.epubIsbn),
    viewerCanConfirm: canConfirm,
    releaseBlockers: publicationReleaseProblems(job),
  };
}

export async function getEpubMetadata(jobId: string, viewer: EpubMetadataActor): Promise<EpubMetadataState> {
  return stateOf(await loadJob(jobId), viewer);
}

export interface EpubMetadataUpdate {
  /** null: back to the XMP prefill. */
  creators?: string[] | null;
  /** null: back to the tenant default. */
  publisher?: string | null;
  /** null: not stated. */
  hazards?: string[] | null;
  /** null: use the generated summary. */
  summary?: string | null;
  /** Confirm creators and publisher as they stand after this update. */
  confirmPublication?: boolean;
  /** Confirm the hazards as they stand after this update. */
  confirmHazards?: boolean;
  /**
   * Confirm the cover chosen: the upload, or page 1 as the latest build
   * rendered it. Changing the cover is done by its own endpoints.
   */
  confirmCover?: boolean;
}

const sameList = (a: string[] | null, b: string[] | null) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));

function unprocessable(code: string, message: string): AppError {
  return new AppError(message, 422, code);
}

/**
 * Applies edits, then any confirmations, in one write. Returns the new
 * state. Confirming needs the Team Leader or an ADMIN (403 NOT_TEAM_LEADER),
 * at least one creator and a publisher (422 PUBLICATION_INCOMPLETE), a
 * coherent hazard list other than "unknown" (422 HAZARDS_MISSING /
 * INVALID_HAZARDS / HAZARDS_UNKNOWN), and a cover to confirm (422
 * COVER_MISSING / COVER_NOT_RENDERED).
 */
export async function updateEpubMetadata(jobId: string, actor: EpubMetadataActor, update: EpubMetadataUpdate): Promise<EpubMetadataState> {
  const job = await loadJob(jobId);
  const data: Prisma.JobUpdateInput = {};

  const creators = update.creators === undefined ? undefined : update.creators === null ? null : normaliseCreators(update.creators);
  const publisher = update.publisher === undefined ? undefined : update.publisher?.replace(/\s+/g, ' ').trim() || null;
  const hazards = update.hazards === undefined ? undefined : update.hazards;
  if (hazards) {
    const problem = hazardListProblem(hazards);
    if (problem) throw unprocessable('INVALID_HAZARDS', problem);
  }

  let clearPublication = false;
  if (creators !== undefined && !sameList(creators, stringList(job.epubCreators))) {
    data.epubCreators = creators === null ? Prisma.DbNull : creators;
    clearPublication = true;
  }
  if (publisher !== undefined && publisher !== job.epubPublisher) {
    data.epubPublisher = publisher;
    clearPublication = true;
  }
  let clearHazards = false;
  if (hazards !== undefined && !sameList(hazards, stringList(job.epubAccessibilityHazards))) {
    data.epubAccessibilityHazards = hazards === null ? Prisma.DbNull : hazards;
    clearHazards = true;
  }
  if (update.summary !== undefined) {
    data.epubAccessibilitySummary = update.summary?.trim() || null;
  }

  if ((update.confirmPublication || update.confirmHazards || update.confirmCover) && !await isLeader(actor, job.userId)) {
    throw new AppError("Only the job owner's Team Leader or an admin can confirm the EPUB's metadata.", 403, 'NOT_TEAM_LEADER');
  }

  const now = new Date();
  if (update.confirmPublication) {
    // Confirm what the EPUB would get after this update, prefills included.
    const current = await stateOf(job, actor);
    const finalCreators = creators !== undefined ? (creators ?? current.creators.prefill) : current.creators.value;
    const finalPublisher = publisher !== undefined ? (publisher ?? current.publisher.tenantDefault) : current.publisher.value;
    if (finalCreators.length === 0 || !finalPublisher) {
      throw unprocessable('PUBLICATION_INCOMPLETE', 'Give at least one creator and a publisher before confirming them.');
    }
    data.epubCreators = finalCreators;
    data.epubPublisher = finalPublisher;
    data.epubPublicationConfirmedById = actor.id;
    data.epubPublicationConfirmedAt = now;
  } else if (clearPublication) {
    data.epubPublicationConfirmedById = null;
    data.epubPublicationConfirmedAt = null;
  }

  if (update.confirmHazards) {
    const finalHazards = hazards !== undefined ? hazards : stringList(job.epubAccessibilityHazards);
    if (!finalHazards) throw unprocessable('HAZARDS_MISSING', 'State the accessibility hazards before confirming them.');
    const problem = hazardListProblem(finalHazards);
    if (problem) throw unprocessable('INVALID_HAZARDS', problem);
    // Confirming states the hazards; "unknown" would say they weren't assessed (PR F).
    if (finalHazards.includes('unknown')) {
      throw unprocessable('HAZARDS_UNKNOWN', 'Confirming states the hazards: give them ("none" when there are none) instead of "unknown".');
    }
    data.epubHazardsConfirmedById = actor.id;
    data.epubHazardsConfirmedAt = now;
  } else if (clearHazards) {
    data.epubHazardsConfirmedById = null;
    data.epubHazardsConfirmedAt = null;
  }

  if (update.confirmCover) {
    const cover = await coverToConfirm(job);
    data.epubCoverFileId = cover.fileId;
    data.epubCoverSource = cover.source;
    data.epubCoverConfirmedById = actor.id;
    data.epubCoverConfirmedAt = now;
  }

  if (Object.keys(data).length === 0) return stateOf(job, actor);
  const updated = await prisma.job.update({ where: { id: jobId }, data, select: publicationSelect });
  return stateOf(updated, actor);
}

// ─── Build history (GET /pdf/:jobId/epub-build) ──────────────────────────

const buildSelect = {
  id: true, certificationId: true, trigger: true, requestedById: true, status: true, stage: true,
  errorCode: true, errorMessage: true, issues: true, stats: true, epubFileId: true, epubSha256: true,
  epubJobId: true, createdAt: true, startedAt: true, finishedAt: true,
} as const;

type BuildRow = Prisma.EpubBuildGetPayload<{ select: typeof buildSelect }>;

/** What the EPUB contains, from the converter's stats (null when the build didn't get that far). */
export interface EpubBuildFeatures {
  divisions: number;
  /** Divisions with a section role (chapter, part, index, ...). */
  sectionsWithRole: number;
  figures: number;
  tables: number;
  pageList: { markers: number };
  index: { locators: number; linked: number };
  notes: { references: number; linked: number; footnotes: number; endnotes: number };
}

export function buildFeatures(stats: unknown): EpubBuildFeatures | null {
  // Stats are stored JSON: read each field defensively.
  type Group = Record<string, number | Record<string, number> | undefined> | undefined;
  const m = (stats as { model?: unknown } | null)?.model as (Record<string, unknown> & {
    divisionTypes?: Record<string, number>; pageBreaks?: Group; index?: Group; notes?: Group;
  }) | undefined;
  if (!m || typeof m.divisions !== 'number') return null;
  const num = (v: unknown) => (typeof v === 'number' ? v : 0);
  const types = (m.divisionTypes ?? {}) as Record<string, number>;
  const matched = (m.notes?.matched ?? {}) as Record<string, unknown>;
  return {
    divisions: m.divisions,
    sectionsWithRole: Object.entries(types).filter(([k]) => k !== 'none').reduce((n, [, v]) => n + num(v), 0),
    figures: num(m.figures),
    tables: num(m.tables),
    pageList: { markers: num(m.pageBreaks?.markers) },
    index: { locators: num(m.index?.locators), linked: num(m.index?.linked) },
    notes: {
      references: num(m.notes?.references),
      linked: num(matched.ref) + num(matched.link) + num(matched.label),
      footnotes: num(m.notes?.footnotes),
      endnotes: num(m.notes?.endnotes),
    },
  };
}

export interface EpubBuildSummary {
  id: string;
  version: number;
  certificationId: string;
  trigger: string;
  status: string;
  stage: string | null;
  errorCode: string | null;
  epubSha256: string | null;
  /** The EPUB job (its audit) and the EPUB file; null when the build didn't get that far. */
  epubJobId: string | null;
  epubFileId: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface EpubBuildState {
  /** The latest build in full, or null before the first. */
  latest: (EpubBuildSummary & {
    requestedById: string | null;
    errorMessage: string | null;
    issues: unknown;
    stats: unknown;
    features: EpubBuildFeatures | null;
    /** What the EPUB claims (schema.org accessMode, accessibilityFeature); null for builds that didn't record it. */
    claims: ClaimedAccessibility | null;
    startedAt: Date | null;
  }) | null;
  /** Every earlier build, newest first. */
  history: EpubBuildSummary[];
}

const HISTORY_LIMIT = 50;

export async function getEpubBuildState(jobId: string): Promise<EpubBuildState> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { type: true } });
  if (!job) throw AppError.notFound('Job not found');
  if (job.type !== 'PDF_ACCESSIBILITY') {
    throw AppError.badRequest('Only PDF accessibility jobs produce an EPUB', 'NOT_A_PDF_JOB');
  }
  const [total, rows] = await Promise.all([
    prisma.epubBuild.count({ where: { pdfJobId: jobId } }),
    prisma.epubBuild.findMany({ where: { pdfJobId: jobId }, orderBy: { createdAt: 'desc' }, take: HISTORY_LIMIT + 1, select: buildSelect }),
  ]);
  const summary = (b: BuildRow, i: number): EpubBuildSummary => ({
    id: b.id, version: total - i, certificationId: b.certificationId, trigger: b.trigger, status: b.status,
    stage: b.stage, errorCode: b.errorCode, epubSha256: b.epubSha256, epubJobId: b.epubJobId, epubFileId: b.epubFileId,
    createdAt: b.createdAt, finishedAt: b.finishedAt,
  });
  const [first, ...rest] = rows;
  return {
    latest: first
      ? {
          ...summary(first, 0),
          requestedById: first.requestedById,
          errorMessage: first.errorMessage,
          issues: first.issues ?? [],
          stats: first.stats,
          features: buildFeatures(first.stats),
          claims: claimedAccessibilityOf(first.stats),
          startedAt: first.startedAt,
        }
      : null,
    history: rest.map((b, i) => summary(b, i + 1)),
  };
}
