/**
 * What the alt-text audit knows about a job's figures without calling AI:
 * the image-type classification alt-text drafting stored for each figure
 * (FigureImageClassification), and the long descriptions Ninja has for the
 * job (an operator's long description, which /Alt then holds verbatim, and
 * the AI-drafted extended alt). Both reads and the write never throw: with
 * nothing stored, or the table not migrated yet, the audit applies its
 * normal length rule.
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

/** Stores (or overwrites) one figure's classification. Never throws. */
export async function recordFigureClassification(
  jobId: string,
  imageId: string,
  classification: { type: string; complexity: string }
): Promise<void> {
  try {
    await prisma.figureImageClassification.upsert({
      where: { jobId_imageId: { jobId, imageId } },
      create: { jobId, imageId, type: classification.type, complexity: classification.complexity },
      update: { type: classification.type, complexity: classification.complexity },
    });
  } catch (err) {
    logger.warn(`[FigureClassification] job ${jobId}: could not store ${imageId}'s classification: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The job's stored classifications and long descriptions. Empty on any failure. */
export async function loadFigureAltContext(jobId: string): Promise<FigureAltContext> {
  const [classifications, edits, drafts] = await Promise.all([
    readOrEmpty(jobId, 'classifications', () =>
      prisma.figureImageClassification.findMany({ where: { jobId }, select: { imageId: true, type: true } })),
    readOrEmpty(jobId, 'long descriptions', () =>
      prisma.figureAltEdit.findMany({ where: { jobId, longDescription: { not: null } }, select: { longDescription: true } })),
    readOrEmpty(jobId, 'extended alts', () =>
      prisma.aiAnalysis.findMany({ where: { jobId, extendedAlt: { not: null } }, select: { extendedAlt: true } })),
  ]);
  const longDescriptions = new Set<string>();
  for (const e of edits) if (e.longDescription?.trim()) longDescriptions.add(e.longDescription.trim());
  for (const d of drafts) if (d.extendedAlt?.trim()) longDescriptions.add(d.extendedAlt.trim());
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
