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
import { findHeadingsInParagraphs } from './heading-in-paragraph';
import { collectHeadingStyleData, type ExistingHeading, type HeadingStyleCandidate } from './heading-style-classifier';
import { headingKey, keysMatch, keyVariants, openerMatchQuality, plannedLevel, type HeadingPlan, type OutlineTreeEntry, type PlannedLevel } from './heading-plan';
import { decodePageContent } from './pdf-content-stream-io';
import { pageFontTraits, type FontTraits } from './pdf-font-traits';
import { locateMcidBoundingBoxes } from './mcid-bounding-box';

const HEADING_ROLE = /^H[1-9]$/;

export interface HeadingPlanApplyResult {
  relevelled: number;
  labelsToP: number;
  /** Chapter-number labels joined into their opener's heading. */
  labelsJoined: number;
  openersPromoted: number;
  gapsClosed: boolean;
  /**
   * Of openersPromoted, how many were immediately lifted out of an illegal
   * /P parent right after the rename -- see applyHeadingPlan's own doc
   * comment for why a P->H rename alone (renameElement only touches /S,
   * never the element's parent) can leave a promoted opener nested inside
   * another /P exactly the way #1002 fixed elsewhere, and why that needs
   * closing at the source, not just by the next round's own
   * heading-in-paragraph-fix lift (2026-12-10 follow-up to #1002).
   */
  headingsLiftedFromParagraph: number;
}

interface CurrentState {
  headings: ExistingHeading[];
  paragraphs: HeadingStyleCandidate[];
}

export type PlannedRename =
  | { page: number; mcid: number; from: 'heading' | 'P'; to: string }
  /** Move the label element (by MCID) into the opener element (by MCID). */
  | { page: number; mcid: number; from: 'heading' | 'P'; to: 'join'; intoMcid: number };

/** A heading's typographic style: what tells one heading level from another. */
export interface HeadingStyle { size: number; bold: boolean; caps: boolean; family: string }

/** Style of the heading whose content has this MCID on this page, plus its
 *  own device-space Y (PDF point space, the top of its drawn content) when
 *  the content stream yielded one; null when unknown. The Y is carried only
 *  to match this zone to a specific outline entry (rankStyleLevels) when
 *  title text doesn't -- it plays no part in style comparison itself. */
export type StyleOf = (page: number, mcid: number, text: string, fontSize: number) => (HeadingStyle & { y: number | null }) | null;

const MAX_HEADING_LEVEL = 6;
/** A heading text on this many pages or more is a recurring label (a feature-box title). */
const RECURRING_LABEL_PAGES = 3;
/** A heading zone's own Y (device space) this close to an outline entry's
 *  destination Y, on the same page, is that entry's own target -- generous
 *  enough for a hyperref-style destination landing a line or two above its
 *  heading's own baseline, tight enough that two distinct sections/
 *  subsections on one page (whose spacing in every real sample seen is well
 *  over this) are never confused for each other. Points, not pixels: PDF
 *  destinations and content-stream geometry are already in point space. */
const OUTLINE_Y_TOLERANCE_PT = 24;

const styleId = (s: HeadingStyle): string => `${Math.round(s.size * 2) / 2}|${s.bold ? 1 : 0}|${s.caps ? 1 : 0}|${s.family}`;

/** Larger first, then bold before regular, then all caps before mixed case, then family. */
function compareStyles(a: HeadingStyle, b: HeadingStyle, mainFamily: string): number {
  // A regular-weight style in another family (a banner label on a box) ranks
  // below every bold style, so it never parents the bold headings after it.
  const aside = (s: HeadingStyle): boolean => !s.bold && s.family !== mainFamily;
  if (aside(a) !== aside(b)) return aside(a) ? 1 : -1;
  const sa = Math.round(a.size * 2) / 2;
  const sb = Math.round(b.size * 2) / 2;
  if (sa !== sb) return sb - sa;
  if (a.bold !== b.bold) return a.bold ? -1 : 1;
  if (a.caps !== b.caps) return a.caps ? -1 : 1;
  return a.family < b.family ? -1 : a.family > b.family ? 1 : 0;
}

/**
 * Levels for headings below the chapter opener, from their style alone.
 * Styles are ranked once for the whole document; within each chapter (the
 * pages from one opener to the next) the styles that chapter uses take
 * consecutive levels below the opener, H2, H3, ..., so a chapter never skips
 * a level. A label that recurs on several pages (a feature-box title) gets
 * one level everywhere: the level most of its occurrences got.
 *
 * @returns levels aligned to `entries`.
 */
export function rankStyleLevels(
  openerPages: number[],
  entries: Array<{ page: number; key: string; style: HeadingStyle; y?: number | null }>,
  chapterLevel: number,
  outlineEntries?: OutlineTreeEntry[],
  /** Which outline depth is the chapter tier (HeadingPlan.chapterTierDepth,
   *  0 when absent -- every plan built before the chapter-tier test existed,
   *  and every non-rescued document today). A matched entry's own depth is
   *  read relative to this, not from the tree's raw top level: when a
   *  deeper tier was chosen as the chapter openers (a front-matter-heavy
   *  top level), the real chapter's own depth must map to
   *  chapterLevel, not chapterLevel + however far it sits from depth 0. */
  chapterTierDepth = 0,
): number[] {
  const openers = [...new Set(openerPages)].sort((a, b) => a - b);
  const chapterOf = (page: number): number => openers.filter((p) => p <= page).length;
  // The family most headings are set in.
  const familyCount = new Map<string, number>();
  for (const e of entries) familyCount.set(e.style.family, (familyCount.get(e.style.family) ?? 0) + 1);
  const mainFamily = [...familyCount.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? '';

  const byChapter = new Map<number, Map<string, HeadingStyle>>();
  for (const e of entries) {
    const c = chapterOf(e.page);
    const styles = byChapter.get(c) ?? new Map<string, HeadingStyle>();
    styles.set(styleId(e.style), e.style);
    byChapter.set(c, styles);
  }
  const rankIn = new Map<number, Map<string, number>>();
  for (const [c, styles] of byChapter) {
    const ordered = [...styles.entries()].sort((a, b) => compareStyles(a[1], b[1], mainFamily));
    rankIn.set(c, new Map(ordered.map(([id], i) => [id, i])));
  }
  // Each zone matched to its OWN outline entry -- never just "the page has
  // some entry" (that flattened a page with a section plus subsections to
  // one depth, and over-promoted a heading that isn't even in the outline:
  // QC T5, review finding on the page-level version of this fix). Primary
  // match: the zone's own normalized key against an entry's key on the same
  // page. Secondary, only when no entry's key matches: destination Y within
  // OUTLINE_Y_TOLERANCE_PT of the zone's own Y.
  const outlineByPage = new Map<number, OutlineTreeEntry[]>();
  for (const oe of outlineEntries ?? []) {
    if (!outlineByPage.has(oe.page)) outlineByPage.set(oe.page, []);
    outlineByPage.get(oe.page)!.push(oe);
  }
  const matchOutlineEntry = (page: number, key: string, y?: number | null): OutlineTreeEntry | null => {
    const candidates = outlineByPage.get(page);
    if (!candidates || candidates.length === 0) return null;
    if (key) {
      // Variants on both sides: the zone's own heading text and the
      // outline's bookmark title disagree, on a real sample, on whether a
      // leading section number is part of the title at all (one has
      // "3.2 Rivers", the other just "Rivers") -- same mismatch
      // plannedLevel/openerMatchQuality already strip for this reason.
      const zoneVariants = keyVariants(key);
      const byKey = candidates.find((oe) =>
        keyVariants(oe.key).some((ov) => zoneVariants.some((zv) => keysMatch(ov, zv))),
      );
      if (byKey) return byKey;
    }
    if (y === undefined || y === null) return null;
    let best: OutlineTreeEntry | null = null;
    let bestDist = Infinity;
    for (const oe of candidates) {
      if (oe.y === null) continue;
      const dist = Math.abs(oe.y - y);
      if (dist <= OUTLINE_Y_TOLERANCE_PT && dist < bestDist) { best = oe; bestDist = dist; }
    }
    return best;
  };

  // A zone's STYLE TIER is the chapter + style rank already computed
  // above. A matched zone always keeps its own entry's depth. An unmatched
  // zone in a tier that has ANY matched zone of its own takes that tier's
  // mode level (ties break to the shallowest).
  const chapterOfEntry: number[] = [];
  const tierOfEntry: number[] = [];
  const matchedLevelOfEntry: (number | null)[] = [];
  const entriesByChapterTier = new Map<string, number[]>();
  entries.forEach((e, i) => {
    const c = chapterOf(e.page);
    const tier = rankIn.get(c)!.get(styleId(e.style)) ?? 0;
    chapterOfEntry[i] = c;
    tierOfEntry[i] = tier;
    const matched = matchOutlineEntry(e.page, e.key, e.y);
    matchedLevelOfEntry[i] = matched
      ? Math.min(MAX_HEADING_LEVEL, Math.max(chapterLevel + 1, chapterLevel + (matched.depth - chapterTierDepth)))
      : null;
    const groupKey = `${c}|${tier}`;
    if (!entriesByChapterTier.has(groupKey)) entriesByChapterTier.set(groupKey, []);
    entriesByChapterTier.get(groupKey)!.push(i);
  });

  const tierIsCalibrated = new Map<string, boolean>();
  const tierLevel = new Map<string, number>();
  for (const [c, styles] of byChapter) {
    for (let tier = 0; tier < styles.size; tier++) {
      const key = `${c}|${tier}`;
      const idxs = entriesByChapterTier.get(key) ?? [];
      const matchedLevels = idxs
        .map((i) => matchedLevelOfEntry[i])
        .filter((l): l is number => l !== null);
      tierIsCalibrated.set(key, matchedLevels.length > 0);
      if (matchedLevels.length > 0) {
        const counts = new Map<number, number>();
        for (const l of matchedLevels) counts.set(l, (counts.get(l) ?? 0) + 1);
        tierLevel.set(key, [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]);
      }
    }
  }

  // Per chapter: whether it has ANY outline evidence at all, and if so the
  // deepest level any zone in it actually matched -- the ceiling nothing
  // else in the chapter can exceed by more than one.
  const hasCalibration = new Map<number, boolean>();
  const deepestEvidenced = new Map<number, number>();
  for (const [c] of byChapter) {
    let deepest = -Infinity;
    entries.forEach((_, i) => {
      if (chapterOfEntry[i] === c && matchedLevelOfEntry[i] !== null) deepest = Math.max(deepest, matchedLevelOfEntry[i]!);
    });
    if (deepest !== -Infinity) { hasCalibration.set(c, true); deepestEvidenced.set(c, deepest); }
  }

  // A chapter with no outline evidence at all has no basis for any of the
  // above: every zone in it gets exactly the level the original,
  // pre-outline style-only ranking always gave it -- nesting under the
  // nearest preceding zone of a higher-ranked style, in document order.
  const styleOnlyLevel: number[] = new Array(entries.length);
  {
    let stack: number[] = [];
    let chapter = -1;
    entries.forEach((_, i) => {
      const c = chapterOfEntry[i];
      if (c !== chapter) { chapter = c; stack = []; }
      const rank = tierOfEntry[i];
      while (stack.length > 0 && stack[stack.length - 1] >= rank) stack.pop();
      styleOnlyLevel[i] = Math.min(MAX_HEADING_LEVEL, chapterLevel + 1 + stack.length);
      stack.push(rank);
    });
  }

  const levels: number[] = entries.map((e, i) => {
    if (matchedLevelOfEntry[i] !== null) return matchedLevelOfEntry[i]!;
    const c = chapterOfEntry[i];
    const tier = tierOfEntry[i];
    const ownKey = `${c}|${tier}`;
    if (tierIsCalibrated.get(ownKey)) return tierLevel.get(ownKey)!;
    if (!hasCalibration.get(c)) return styleOnlyLevel[i];
    // This tier has no evidence of its own, but the chapter has some
    // elsewhere: take the nearest calibrated tier strictly above it in
    // style rank -- skipping past any other uncalibrated tier in between,
    // never chaining through one -- plus one, capped at one past the
    // deepest level anything in the chapter actually matched. No calibrated
    // tier above it at all (it's the shallowest style with any evidence to
    // reach, or shallower than every match in the chapter): that same cap
    // is all the chapter offers, so it falls straight to it. This is what
    // stops an isolated unmatched tier (QC T5, page 17) -- or a whole stack
    // of them -- from inheriting an unbounded chain position.
    let anchor: number | null = null;
    for (let t = tier - 1; t >= 0; t--) {
      const k = `${c}|${t}`;
      if (tierIsCalibrated.get(k)) { anchor = tierLevel.get(k)!; break; }
    }
    const deepest = deepestEvidenced.get(c)!;
    const level = anchor !== null ? Math.min(anchor + 1, deepest + 1) : deepest + 1;
    return Math.min(MAX_HEADING_LEVEL, level);
  });

  // One level for a recurring label: its most common level, the higher one on a tie.
  const byKey = new Map<string, number[]>();
  // Same text in the same style: a word that is also a larger heading
  // elsewhere is not the same label.
  entries.forEach((e, i) => {
    if (!e.key) return;
    const id = `${e.key}|${styleId(e.style)}`;
    byKey.set(id, [...(byKey.get(id) ?? []), i]);
  });
  for (const idx of byKey.values()) {
    if (new Set(idx.map((i) => entries[i].page)).size < RECURRING_LABEL_PAGES) continue;
    const counts = new Map<number, number>();
    for (const i of idx) counts.set(levels[i], (counts.get(levels[i]) ?? 0) + 1);
    const level = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    for (const i of idx) levels[i] = level;
  }
  return levels;
}

/** Pure part: what to rename or join, given the current headings and paragraphs. */
export function planRenames(plan: HeadingPlan, state: CurrentState, styleOf?: StyleOf): PlannedRename[] {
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

  // A source with no headings of its own (an untagged original, tagged by
  // Seam-C) has only font size to go on, and every size cluster takes a
  // level, so real minor headings sank to H6. Rank their styles instead.
  if (styleOf && plan.sourceHeadings.length === 0) {
    const sized: Array<{ it: Item; style: HeadingStyle; y: number | null }> = [];
    for (const it of items) {
      if (it.from !== 'heading' || it.target?.kind !== 'size') continue;
      const styled = styleOf(it.page, it.mcid, it.text, it.fontSize);
      if (styled) { const { y, ...style } = styled; sized.push({ it, style, y }); }
    }
    const levels = rankStyleLevels(
      plan.openers.map((o) => o.page),
      sized.map(({ it, style, y }) => ({ page: it.page, key: headingKey(it.text), style, y })),
      plan.chapterLevel,
      plan.outlineEntries,
      plan.chapterTierDepth ?? 0,
    );
    sized.forEach(({ it }, i) => { it.target = { kind: 'size', level: levels[i] }; });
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
  const result: HeadingPlanApplyResult = {
    relevelled: 0, labelsToP: 0, labelsJoined: 0, openersPromoted: 0, gapsClosed: false, headingsLiftedFromParagraph: 0,
  };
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

  for (const r of planRenames(plan, state, contentStyleOf(doc))) {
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
    else if (r.from === 'P') {
      result.openersPromoted++;
      // renameElement only overwrites /S -- it never moves the element, so
      // if this opener's own (pre-existing) parent happens to be another
      // /P -- the #1002 "big flow /P" shape -- the just-promoted heading is
      // now illegally nested exactly the way #1002 fixed elsewhere, created
      // by THIS rename, after this round's own heading-in-paragraph-fix
      // batch lift already ran (that lift runs earlier in the round, inside
      // ai-analysis.service.ts's per-issue dispatch loop; applyHeadingPlan
      // runs once at the round's end -- confirmed via a real job's round
      // timing: every round's own promotions here were only ever caught by
      // the NEXT round's fresh heading-in-paragraph-fix lift, except after
      // the job's LAST round, which has no next round to catch it). Lifting
      // inline, right here, closes it regardless of whether a next round
      // exists -- re-scanning fresh rather than trusting any earlier
      // snapshot, same "always re-confirm" discipline as every other
      // mechanical fixer in this area.
      const nested = findHeadingsInParagraphs(doc).find((h) => h.headingRef.objectNumber === el.ref.objectNumber);
      if (nested && nested.autoFixable && pdfStructureWriterService.liftHeadingOutOfParagraph(doc, nested).success) {
        result.headingsLiftedFromParagraph++;
      }
    }
    else result.relevelled++;
  }

  const gap = pdfStructureWriterService.fixHeadingHierarchy(doc, [{ id: 'heading-plan', source: 'heading-plan', severity: 'minor', code: 'HEADING-SKIP', message: 'heading plan' } as Parameters<typeof pdfStructureWriterService.fixHeadingHierarchy>[1][number]]);
  result.gapsClosed = gap[0]?.success === true;

  logger.info(
    `[HeadingPlan] applied (source=${plan.source}): ${result.relevelled} relevelled, ${result.labelsJoined} label(s) joined, ${result.labelsToP} label(s) to P, ` +
      `${result.openersPromoted} opener(s) promoted from P (${result.headingsLiftedFromParagraph} lifted out of an illegal /P parent)`,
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

const TF_OPERATOR = /\/([^\s/<>[\]()]+)\s+[-+\d.]+\s+Tf\b/g;

/** The font resource name in effect for an MCID's content: the first Tf
 *  inside its marked content, else the last Tf before it. */
export function fontForMcid(content: string, mcid: number): string | null {
  const open = new RegExp(`<<[^<>]*?/MCID\\s+${mcid}\\b[^<>]*>>\\s*BDC`).exec(content);
  if (!open) return null;
  const start = open.index + open[0].length;
  const close = content.indexOf('EMC', start);
  const inside = [...content.slice(start, close < 0 ? content.length : close).matchAll(TF_OPERATOR)];
  if (inside.length > 0) return inside[0][1];
  const before = [...content.slice(0, open.index).matchAll(TF_OPERATOR)];
  return before.length > 0 ? before[before.length - 1][1] : null;
}

/** HeadingStyle from the page's content stream and font dictionaries (pdf-lib), cached per page. */
function contentStyleOf(doc: PDFDocument): StyleOf {
  const pages = new Map<number, { content: string | null; traits: (name: string) => FontTraits }>();
  return (page, mcid, text, fontSize) => {
    let p = pages.get(page);
    if (!p) {
      if (page < 1 || page > doc.getPageCount()) return null;
      p = { content: decodePageContent(doc, page), traits: pageFontTraits(doc.getPage(page - 1)) };
      pages.set(page, p);
    }
    if (!p.content || !(fontSize > 0)) return null;
    const font = fontForMcid(p.content, mcid);
    const traits = font ? p.traits(font) : { bold: false, simple: true, family: '' };
    // Device-space top of the heading's own drawn content -- used only to
    // match it to an outline destination by position when title text
    // doesn't (rankStyleLevels's secondary match).
    const box = locateMcidBoundingBoxes(p.content, new Set([mcid]), { allowSinglePointBoxes: true }).get(mcid);
    return {
      size: fontSize,
      bold: traits.bold,
      caps: /[A-Z]/.test(text) && text === text.toUpperCase(),
      family: traits.family,
      y: box ? box.maxY : null,
    };
  };
}
