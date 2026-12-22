/**
 * What Ninja keeps about a job's figures without calling AI, per figure
 * (FigureImageClassification, keyed by the alt-text issue's element id):
 * the image-type classification alt-text drafting produced, and the AI's
 * drafted short alt and long description. The AiAnalysis suggestion row is
 * pruned once its issue resolves; this row is not, so the Figures panel can
 * still show the drafts for review after a re-audit.
 *
 * The alt-text audit reads the classifications and the job's long
 * descriptions (an operator's long description, which /Alt then holds
 * verbatim, the AI-drafted extended alt, and the stored draft long
 * descriptions). Every read and write here never throws: with nothing
 * stored, or the table not migrated yet, the audit applies its normal
 * length rule and the panel shows no draft.
 */
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';

export interface FigureAltContext {
  /** imageId -> stored classification type ("diagram", "bar-chart", ...). */
  typeByImageId: ReadonlyMap<string, string>;
  /** Ninja long descriptions for the job, trimmed, matched against /Alt by value. */
  longDescriptions: ReadonlySet<string>;
}

export const EMPTY_FIGURE_ALT_CONTEXT: FigureAltContext = { typeByImageId: new Map(), longDescriptions: new Set() };

/**
 * The type a row carries when a draft is stored for a figure the classifier
 * never classified (its call failed). Not a diagram or chart type, so the
 * audit applies the short-alt limit, the same as with no row at all.
 */
export const UNCLASSIFIED_TYPE = 'unclassified';

/**
 * Stores one figure's classification. Never throws.
 *
 * overwrite: true (drafting) replaces a stored type; false (the improvement
 * step) only fills a gap -- no row yet, or one stored for a draft before any
 * classification -- so a later round's call never replaces the type drafting
 * stored.
 */
export async function recordFigureClassification(
  jobId: string,
  imageId: string,
  classification: { type: string; complexity: string },
  options: { overwrite: boolean } = { overwrite: true }
): Promise<void> {
  try {
    if (options.overwrite) {
      await prisma.figureImageClassification.upsert({
        where: { jobId_imageId: { jobId, imageId } },
        create: { jobId, imageId, type: classification.type, complexity: classification.complexity },
        update: { type: classification.type, complexity: classification.complexity },
      });
      return;
    }
    const filled = await prisma.figureImageClassification.updateMany({
      where: { jobId, imageId, type: UNCLASSIFIED_TYPE },
      data: { type: classification.type, complexity: classification.complexity },
    });
    if (filled.count > 0) return;
    await prisma.figureImageClassification.upsert({
      where: { jobId_imageId: { jobId, imageId } },
      create: { jobId, imageId, type: classification.type, complexity: classification.complexity },
      update: {},
    });
  } catch (err) {
    logger.warn(`[FigureClassification] job ${jobId}: could not store ${imageId}'s classification: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One figure's stored AI drafts. */
export interface FigureAltDraft {
  imageId: string;
  shortAlt: string | null;
  longDescription: string | null;
}

/**
 * Stores the AI's drafted short alt and long description for one figure,
 * replacing an earlier draft. Keeps the stored classification; a figure with
 * none yet gets UNCLASSIFIED_TYPE. Never throws.
 */
export async function recordFigureAltDraft(
  jobId: string,
  imageId: string,
  draft: { shortAlt?: string | null; longDescription?: string | null }
): Promise<void> {
  const draftShortAlt = draft.shortAlt?.trim() || null;
  const draftLongDescription = draft.longDescription?.trim() || null;
  if (!draftShortAlt && !draftLongDescription) return;
  try {
    await prisma.figureImageClassification.upsert({
      where: { jobId_imageId: { jobId, imageId } },
      create: { jobId, imageId, type: UNCLASSIFIED_TYPE, complexity: 'unknown', draftShortAlt, draftLongDescription },
      update: { draftShortAlt, draftLongDescription },
    });
  } catch (err) {
    logger.warn(`[FigureClassification] job ${jobId}: could not store ${imageId}'s alt-text draft: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The job's stored AI drafts, by element id. Empty on any failure. */
export async function loadFigureAltDrafts(jobId: string): Promise<FigureAltDraft[]> {
  const rows = await readOrEmpty(jobId, 'alt-text drafts', () =>
    prisma.figureImageClassification.findMany({
      where: { jobId, OR: [{ draftShortAlt: { not: null } }, { draftLongDescription: { not: null } }] },
      select: { imageId: true, draftShortAlt: true, draftLongDescription: true },
    }));
  return rows.map((r) => ({ imageId: r.imageId, shortAlt: r.draftShortAlt, longDescription: r.draftLongDescription }));
}

/** One figure's stored image-type classification. */
export interface FigureClassificationRecord {
  imageId: string;
  type: string;
  complexity: string;
}

/**
 * Every figure's stored classification for the job, by element id, so a run's
 * classifications can be read back (the Figures panel API). Empty on any failure.
 */
export async function loadFigureClassifications(jobId: string): Promise<FigureClassificationRecord[]> {
  return readOrEmpty(jobId, 'classifications', () =>
    prisma.figureImageClassification.findMany({
      where: { jobId },
      select: { imageId: true, type: true, complexity: true },
    }));
}

/** The job's stored classifications and long descriptions. Empty on any failure. */
export async function loadFigureAltContext(jobId: string): Promise<FigureAltContext> {
  const [classifications, edits, drafts] = await Promise.all([
    readOrEmpty(jobId, 'classifications', () =>
      prisma.figureImageClassification.findMany({ where: { jobId }, select: { imageId: true, type: true, draftLongDescription: true } })),
    readOrEmpty(jobId, 'long descriptions', () =>
      prisma.figureAltEdit.findMany({ where: { jobId, longDescription: { not: null } }, select: { longDescription: true } })),
    readOrEmpty(jobId, 'extended alts', () =>
      prisma.aiAnalysis.findMany({ where: { jobId, extendedAlt: { not: null } }, select: { extendedAlt: true } })),
  ]);
  const longDescriptions = new Set<string>();
  for (const e of edits) if (e.longDescription?.trim()) longDescriptions.add(e.longDescription.trim());
  for (const d of drafts) if (d.extendedAlt?.trim()) longDescriptions.add(d.extendedAlt.trim());
  for (const c of classifications) if (c.draftLongDescription?.trim()) longDescriptions.add(c.draftLongDescription.trim());
  return { typeByImageId: new Map(classifications.map((c) => [c.imageId, c.type])), longDescriptions };
}

/** The read's rows, or none on any failure (thrown or rejected). */
async function readOrEmpty<T>(jobId: string, what: string, read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (err) {
    logger.warn(`[FigureClassification] job ${jobId}: could not read ${what} (normal length rule applies): ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
