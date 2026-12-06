/**
 * Applies a job's heading plan (heading-plan.ts) to the current document.
 * Same plan, same result, every round: each heading's target level depends
 * only on the plan and on that heading's own page, text and font size, never
 * on which other fixes have landed or in which order.
 *
 * - A chapter opener becomes /H<CHAPTER_LEVEL>, whether it is currently a
 *   heading or still a /P. One per page: when several elements match the
 *   page's opener (a subtitle whose key, once its leading number is
 *   stripped, is a prefix of the title's), only the closest match is the
 *   opener; the rest take the level they would have without it.
 * - A chapter-number label on that page joins the opener's heading, so the
 *   number and title read as one heading. With no opener element to join, a
 *   label tagged as a heading becomes /P (F-04).
 * - Every other heading gets the plan's level (from the source's own tagging
 *   or its font size); never the chapter level.
 * - fixHeadingHierarchy then closes any level gap the plan left.
 *
 * Renames /S (MCID-safe), like every other heading fix; a label join moves
 * the label's MCIDs into the opener and updates their /ParentTree slots.
 */

import { PDFDict, PDFName, type PDFDocument } from 'pdf-lib';
import { logger } from '../../lib/logger';
import { pdfParserService } from './pdf-parser.service';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { collectHeadingStyleData, type ExistingHeading, type HeadingStyleCandidate } from './heading-style-classifier';
import { openerMatchQuality, plannedLevel, type HeadingPlan, type PlannedLevel } from './heading-plan';

const HEADING_ROLE = /^H[1-9]$/;

export interface HeadingPlanApplyResult {
  relevelled: number;
  labelsToP: number;
  /** Chapter-number labels joined into their opener's heading. */
  labelsJoined: number;
  openersPromoted: number;
  gapsClosed: boolean;
}

interface CurrentState {
  headings: ExistingHeading[];
  paragraphs: HeadingStyleCandidate[];
}

export type PlannedRename =
  | { page: number; mcid: number; from: 'heading' | 'P'; to: string }
  /** Move the label element (by MCID) into the opener element (by MCID). */
  | { page: number; mcid: number; from: 'heading' | 'P'; to: 'join'; intoMcid: number };

/** Pure part: what to rename or join, given the current headings and paragraphs. */
export function planRenames(plan: HeadingPlan, state: CurrentState): PlannedRename[] {
  type Item = { page: number; mcid: number; from: 'heading' | 'P'; level?: number; text: string; fontSize: number; target: PlannedLevel | null };
  const items: Item[] = [];
  for (const h of state.headings) {
    if (h.pageNumber === undefined || h.mcid === undefined || h.mcid < 0 || !h.text) continue;
    const at = { page: h.pageNumber, text: h.text, fontSize: h.fontSize };
    items.push({ ...at, mcid: h.mcid, from: 'heading', level: h.level, target: plannedLevel(plan, at) });
  }
  for (const p of state.paragraphs) {
    if (p.mcid < 0) continue;
    const at = { page: p.pageNumber, text: p.textSample, fontSize: p.fontSize };
    items.push({ ...at, mcid: p.mcid, from: 'P', target: plannedLevel(plan, at) });
  }

  // One opener per page: the closest text match, then the larger type, then the first.
  const openerByPage = new Map<number, Item>();
  for (const it of items) {
    if (it.target?.kind !== 'opener') continue;
    const cur = openerByPage.get(it.page);
    const rank = (x: Item): [number, number] => [openerMatchQuality(plan, x), x.fontSize || 0];
    if (!cur) { openerByPage.set(it.page, it); continue; }
    const [qa, sa] = rank(it); const [qb, sb] = rank(cur);
    if (qa > qb || (qa === qb && sa > sb)) openerByPage.set(it.page, it);
  }
  for (const it of items) {
    if (it.target?.kind === 'opener' && openerByPage.get(it.page) !== it) {
      it.target = plannedLevel(plan, it, { skipOpeners: true });
    }
  }

  const out: PlannedRename[] = [];
  for (const it of items) {
    const t = it.target;
    if (!t) continue;
    if (t.kind === 'label') {
      const opener = openerByPage.get(it.page);
      if (opener) out.push({ page: it.page, mcid: it.mcid, from: it.from, to: 'join', intoMcid: opener.mcid });
      else if (it.from === 'heading') out.push({ page: it.page, mcid: it.mcid, from: 'heading', to: 'P' });
    } else if (it.from === 'heading') {
      if (t.level !== it.level) out.push({ page: it.page, mcid: it.mcid, from: 'heading', to: `H${t.level}` });
    } else if (t.kind === 'opener') {
      out.push({ page: it.page, mcid: it.mcid, from: 'P', to: `H${t.level}` });
    }
  }
  // Joins run after every rename, so the opener is already its heading.
  return [...out.filter((r) => r.to !== 'join'), ...out.filter((r) => r.to === 'join')];
}

export async function applyHeadingPlan(doc: PDFDocument, plan: HeadingPlan, fileName: string): Promise<HeadingPlanApplyResult> {
  const result: HeadingPlanApplyResult = { relevelled: 0, labelsToP: 0, labelsJoined: 0, openersPromoted: 0, gapsClosed: false };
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
    if ('intoMcid' in r) {
      const into = pdfStructureWriterService.resolveStructElementForMcid(doc, r.page, r.intoMcid, (role) => HEADING_ROLE.test(role));
      if (el && into && el.ref !== into.ref && pdfStructureWriterService.mergeElementInto(doc, el.ref, into.ref, r.page)) {
        result.labelsJoined++;
      } else if (el && r.from === 'heading') {
        pdfStructureWriterService.renameElement(doc, el.ref, 'P');   // F-04 fallback
        result.labelsToP++;
      }
      continue;
    }
    if (!el || el.role === r.to) continue;
    pdfStructureWriterService.renameElement(doc, el.ref, r.to);
    if (r.to === 'P') result.labelsToP++;
    else if (r.from === 'P') result.openersPromoted++;
    else result.relevelled++;
  }

  const gap = pdfStructureWriterService.fixHeadingHierarchy(doc, [{ id: 'heading-plan', source: 'heading-plan', severity: 'minor', code: 'HEADING-SKIP', message: 'heading plan' } as Parameters<typeof pdfStructureWriterService.fixHeadingHierarchy>[1][number]]);
  result.gapsClosed = gap[0]?.success === true;

  logger.info(
    `[HeadingPlan] applied (source=${plan.source}): ${result.relevelled} relevelled, ${result.labelsJoined} label(s) joined, ${result.labelsToP} label(s) to P, ` +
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
