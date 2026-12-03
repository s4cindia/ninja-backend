/**
 * Applies a job's heading plan (heading-plan.ts) to the current document.
 * Same plan, same result, every round: each heading's target level depends
 * only on the plan and on that heading's own page, text and font size, never
 * on which other fixes have landed or in which order.
 *
 * - A chapter-number label tagged as a heading becomes /P (F-04).
 * - A chapter opener becomes /H<CHAPTER_LEVEL>, whether it is currently a
 *   heading or still a /P.
 * - Every other heading gets the plan's level (from the source's own tagging
 *   or its font size); never the chapter level.
 * - fixHeadingHierarchy then closes any level gap the plan left.
 *
 * Only renames /S (MCID-safe), like every other heading fix.
 */

import { PDFDict, PDFName, type PDFDocument } from 'pdf-lib';
import { logger } from '../../lib/logger';
import { pdfParserService } from './pdf-parser.service';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { collectHeadingStyleData, type ExistingHeading, type HeadingStyleCandidate } from './heading-style-classifier';
import { plannedLevel, type HeadingPlan } from './heading-plan';

const HEADING_ROLE = /^H[1-9]$/;

export interface HeadingPlanApplyResult {
  relevelled: number;
  labelsToP: number;
  openersPromoted: number;
  gapsClosed: boolean;
}

interface CurrentState {
  headings: ExistingHeading[];
  paragraphs: HeadingStyleCandidate[];
}

/** Pure part: what to rename, given the current headings and paragraphs. */
export function planRenames(plan: HeadingPlan, state: CurrentState): Array<{ page: number; mcid: number; from: 'heading' | 'P'; to: string }> {
  const out: Array<{ page: number; mcid: number; from: 'heading' | 'P'; to: string }> = [];
  for (const h of state.headings) {
    if (h.pageNumber === undefined || h.mcid === undefined || h.mcid < 0 || !h.text) continue;
    const target = plannedLevel(plan, { page: h.pageNumber, text: h.text, fontSize: h.fontSize });
    if (!target) continue;
    if (target.kind === 'label') {
      out.push({ page: h.pageNumber, mcid: h.mcid, from: 'heading', to: 'P' });
    } else if (target.level !== h.level) {
      out.push({ page: h.pageNumber, mcid: h.mcid, from: 'heading', to: `H${target.level}` });
    }
  }
  for (const p of state.paragraphs) {
    if (p.mcid < 0) continue;
    const target = plannedLevel(plan, { page: p.pageNumber, text: p.textSample, fontSize: p.fontSize });
    if (target?.kind === 'opener') out.push({ page: p.pageNumber, mcid: p.mcid, from: 'P', to: `H${target.level}` });
  }
  return out;
}

export async function applyHeadingPlan(doc: PDFDocument, plan: HeadingPlan, fileName: string): Promise<HeadingPlanApplyResult> {
  const result: HeadingPlanApplyResult = { relevelled: 0, labelsToP: 0, openersPromoted: 0, gapsClosed: false };
  if (plan.source === 'none' && plan.sizeLevels.length === 0 && plan.sourceHeadings.length === 0) return result;

  // The pdfjs walk needs bytes: read the document as it stands now.
  const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), fileName);
  let state: CurrentState;
  try {
    const data = await collectHeadingStyleData(parsed);
    state = { headings: data.existingHeadings, paragraphs: data.allCandidates };
  } finally {
    await pdfParserService.close(parsed).catch(() => undefined);
  }

  for (const r of planRenames(plan, state)) {
    const accept = r.from === 'P' ? (role: string) => role === 'P' : (role: string) => HEADING_ROLE.test(role);
    const el = pdfStructureWriterService.resolveStructElementForMcid(doc, r.page, r.mcid, accept);
    if (!el || el.role === r.to) continue;
    pdfStructureWriterService.renameElement(doc, el.ref, r.to);
    if (r.to === 'P') result.labelsToP++;
    else if (r.from === 'P') result.openersPromoted++;
    else result.relevelled++;
  }

  const gap = pdfStructureWriterService.fixHeadingHierarchy(doc, [{ id: 'heading-plan', source: 'heading-plan', severity: 'minor', code: 'HEADING-SKIP', message: 'heading plan' } as Parameters<typeof pdfStructureWriterService.fixHeadingHierarchy>[1][number]]);
  result.gapsClosed = gap[0]?.success === true;

  logger.info(
    `[HeadingPlan] applied (source=${plan.source}): ${result.relevelled} relevelled, ${result.labelsToP} label(s) to P, ` +
      `${result.openersPromoted} opener(s) promoted from P`,
  );
  return result;
}

/**
 * QC Theme C3: after a round's heading fixes (and the plan) have settled the
 * headings, rebuild the outline from them -- only an outline Ninja generated;
 * a publisher's outline (the original upload had one, per the plan) and a
 * document without an outline are left alone.
 */
export async function rebuildOutlineFromHeadings(
  doc: PDFDocument,
  plan: HeadingPlan | null,
  fileName: string,
): Promise<{ rebuilt: boolean; generated: number; reason?: string }> {
  const sourceHadOutline = plan?.sourceHasOutline;
  if (!(doc.catalog.lookup(PDFName.of('Outlines')) instanceof PDFDict)) return { rebuilt: false, generated: 0, reason: 'no outline' };
  if (pdfStructureWriterService.isPublisherOutline(doc, sourceHadOutline)) return { rebuilt: false, generated: 0, reason: 'publisher outline kept' };
  // One extra save and parse, only in a round whose heading fixes applied
  // and only for an outline Ninja owns: the heading text the outline needs
  // is read through pdfjs from the document as it now stands.
  const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), fileName);
  try {
    const r = await pdfStructureWriterService.rebuildGeneratedOutline(doc, parsed, sourceHadOutline);
    logger.info(`[HeadingPlan] outline ${r.rebuilt ? `rebuilt from ${r.generated} heading(s)` : `not rebuilt (${r.reason ?? 'no headings'})`}`);
    return r;
  } finally {
    await pdfParserService.close(parsed).catch(() => undefined);
  }
}
