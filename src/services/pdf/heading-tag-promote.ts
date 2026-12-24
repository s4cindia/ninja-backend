/**
 * Per-instance heading-tag promotion.
 *
 * pdf-rolemap-integrity.validator.ts (Matterhorn 01-006) flags a custom
 * structure tag whose own name implies a heading (e.g. /H1A) but whose
 * /RoleMap entry collapses it to generic /P -- document-wide, aggregated by
 * raw tag name. Its auto-fix retargets the RoleMap entry itself to one
 * fixed /Hn, applied to EVERY use of that tag.
 *
 * Confirmed wrong in general against a real title's own QC: two uses of the
 * SAME custom tag (same RoleMap entry) sat under different document
 * contexts and needed DIFFERENT levels (one under a level-1 heading, so
 * level 2; another under what was itself a level-2 heading once relevelled,
 * so level 3) -- a single RoleMap-wide retarget cannot express that, and
 * the digit in the tag's own name ("H1A", "H2A") has no reliable relation
 * to either instance's correct level.
 *
 * This module instead evaluates and retags each INSTANCE independently.
 * The /RoleMap entry is never touched -- an instance that doesn't pass the
 * evidence check, or has no preceding heading to derive a level from, is
 * simply left exactly as the RoleMap already resolves it (plain /P). A
 * passing instance is retagged on its own via
 * pdf-structure-writer.service.ts's existing fixHeadingPromoteFix (the same
 * (page, MCID) re-resolve + renameElement primitive already used for
 * heading-style-mismatch promotions) -- no new apply/retag code needed.
 *
 * Wired into ai-analysis.service.ts's round-end heading-plan re-apply (QC
 * Theme C2 block), immediately AFTER applyHeadingPlan: collectHeadingTagPromotions
 * must see headings at their FINAL, already-relevelled position, not the
 * raw pre-relevel structure -- confirmed on real QC corpus data (see that
 * call site's own comment for the two concrete failure modes running
 * before the plan caused: a sibling candidate under an opener the plan
 * hasn't promoted yet has no heading to anchor to, and a candidate that
 * does find an anchor locks in a level computed against a position the
 * plan is about to relevel out from under it).
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { ParsedPDF, pdfParserService } from './pdf-parser.service';
import {
  collectHeadingStyleData,
  buildIssueElement,
  MAX_HEADING_CANDIDATE_CHARS,
  type HeadingStyleCandidate,
  type ExistingHeading,
} from './heading-style-classifier';
import { decodePageContent } from './pdf-content-stream-io';
import { pageFontTraits } from './pdf-font-traits';
import { applyHeadingPlan, rebuildOutlineFromHeadings, fontForMcid } from './heading-plan-writer';
import {
  evaluateHeadingPlanPlausibility,
  headingKey,
  type HeadingPlan,
  type HeadingPlanPlausibilityResult,
  type SourceHeadingEntry,
} from './heading-plan';
import { pdfStructureWriterService } from './pdf-structure-writer.service';
import { structureAnalyzerService } from './structure-analyzer.service';
import type { AuditIssue } from '../audit/base-audit.service';
import { logger } from '../../lib/logger';

/** H1, H2A, H10B, Heading1, HeadA, ... -- a raw tag name whose own spelling
 *  implies "this is some kind of heading", independent of what it actually
 *  resolves to. Deliberately broader than pdf-rolemap-integrity.validator.ts's
 *  own HEADING_PATTERN (which is anchored to the H1-H6 digit it reuses as a
 *  level) -- this module never reads a level out of the name, so a wider net
 *  here costs nothing but an evidence check per instance. */
export const HEADING_LIKE_TAG_PATTERN = /^(H\d+[A-Za-z]?|Head\w*)$/i;

/** Running-header/running-footer style names -- these spell like "Head..."
 *  but name a page's repeating running head, not a heading, and must never
 *  be promoted regardless of how they're visually styled. Checked first,
 *  ahead of HEADING_LIKE_TAG_PATTERN, since "Header" itself would otherwise
 *  match that pattern's own Head\w* clause. */
const RUNNING_HEADER_TAG_PATTERN = /^(Header|RunningHead|RH)\w*$/i;

export function isHeadingLikeTag(rawTag: string): boolean {
  if (RUNNING_HEADER_TAG_PATTERN.test(rawTag)) return false;
  return HEADING_LIKE_TAG_PATTERN.test(rawTag);
}

/** Font-size ratio floor -- same value as heading-plan.ts's own
 *  HEADING_MIN_RATIO, not heading-style-classifier.ts's stricter 1.3
 *  (confirmed too strict for at least one real instance in this exact
 *  shape: a 12.5pt/10.5pt candidate, ratio 1.19). */
export const TAG_SIZE_RATIO_THRESHOLD = 1.15;

export interface HeadingTagInstance {
  pageNumber: number;
  mcid: number;
  rawTag: string;
  text: string;
  /** True, untruncated character count -- `text` is heading-style-
   *  classifier.ts's own display sample, capped at 120 chars, which a
   *  paragraph well over MAX_HEADING_CANDIDATE_CHARS (150) can still fit
   *  under. The length check below must use this, not `text.length`. */
  charCount: number;
  fontSize: number;
  bold: boolean;
}

export type HeadingTagPromotionDecision =
  | { accept: true; level: number; instance: HeadingTagInstance }
  | { accept: false; reason: 'text-too-long' | 'no-evidence' | 'no-preceding-heading'; instance: HeadingTagInstance };

/** The nearest preceding heading a candidate is evaluated against --
 *  rawTag is set only when that preceding heading is ITSELF a previously
 *  accepted heading-tag promotion (null for a real, originally-tagged
 *  /H1-/H6), so evaluateHeadingTagInstance can tell a sibling instance of
 *  the SAME tag apart from a genuinely deeper nesting level. */
export interface PrecedingHeading {
  level: number;
  rawTag: string | null;
}

/**
 * Pure decision core -- no PDF I/O. Evidence: short, heading-candidate-
 * length text, AND (font-size ratio over body text >= TAG_SIZE_RATIO_THRESHOLD,
 * OR the instance is bold while the surrounding body text generally isn't --
 * confirmed necessary on real data: one real instance was the SAME size as
 * body text and only passed via the weight signal). Declines outright with
 * no preceding heading to anchor to, rather than guessing a level with no
 * basis.
 *
 * Level: one below the nearest preceding heading, capped at H6 -- UNLESS
 * that preceding heading is itself a previously-accepted instance of this
 * SAME raw tag, in which case the new instance takes the SAME level, not
 * one deeper. Confirmed necessary on real data: two consecutive uses of one
 * custom tag ("Figures" then "Tables", both under "List of Figures and
 * Tables") are siblings under one shared parent, not nested into each
 * other -- without this, the second of any such run would be promoted one
 * level too deep.
 */
export function evaluateHeadingTagInstance(
  instance: HeadingTagInstance,
  bodyMedianFontSize: number,
  bodyIsBold: boolean,
  preceding: PrecedingHeading | null,
): HeadingTagPromotionDecision {
  if (instance.charCount === 0 || instance.charCount > MAX_HEADING_CANDIDATE_CHARS) {
    return { accept: false, reason: 'text-too-long', instance };
  }

  const ratio = bodyMedianFontSize > 0 ? instance.fontSize / bodyMedianFontSize : 0;
  const sizeEvidence = ratio >= TAG_SIZE_RATIO_THRESHOLD;
  const weightEvidence = instance.bold && !bodyIsBold;
  if (!sizeEvidence && !weightEvidence) {
    return { accept: false, reason: 'no-evidence', instance };
  }

  if (preceding === null) {
    return { accept: false, reason: 'no-preceding-heading', instance };
  }

  const level = preceding.rawTag === instance.rawTag ? preceding.level : Math.min(preceding.level + 1, 6);
  return { accept: true, level, instance };
}

/** Raw (pre-RoleMap) /S tag AND reading-order index for every leaf struct
 *  element that carries a /K (MCID or MCID array) and a /Pg, keyed by
 *  "pageNumber:mcid".
 *
 *  The raw tag is the one piece of information pdfjs's own resolved struct
 *  tree (collectHeadingStyleData's source) throws away. Separate, minimal
 *  walk rather than extending pdf-rolemap-integrity.validator.ts's own
 *  countTagUsage, which only aggregates counts and never records WHERE a
 *  given use lives.
 *
 *  The reading-order index is this same walk's own pre-order traversal
 *  sequence over /K -- the struct tree's authoritative reading order,
 *  which "nearest preceding heading" (a reading-order rule) must follow.
 *  (page, MCID) numeric order is only a proxy for that, and the two can
 *  disagree: a struct tree can reference MCIDs out of ascending numeric
 *  order when content is logically reordered for reading flow while MCIDs
 *  stay in whatever order the content stream happened to emit them in. */
interface StructLeafInfo {
  rawTag: string;
  orderIndex: number;
}

function collectStructLeavesByPageMcid(parsedPdf: ParsedPDF): Map<string, StructLeafInfo> {
  const doc = parsedPdf.pdfLibDoc;
  const out = new Map<string, StructLeafInfo>();
  const structTreeRootRef = doc.catalog.get(PDFName.of('StructTreeRoot'));
  if (!structTreeRootRef) return out;
  const structTreeRoot = doc.context.lookup(structTreeRootRef);
  if (!(structTreeRoot instanceof PDFDict)) return out;

  const pageNumberByRef = new Map<string, number>();
  doc.getPages().forEach((p, i) => pageNumberByRef.set(p.ref.toString(), i + 1));

  let orderCounter = 0;
  const visited = new Set<string>();
  const walk = (node: unknown, inheritedPage: number | null, depth: number): void => {
    if (depth > 200) return;
    if (node instanceof PDFRef) {
      const key = node.toString();
      if (visited.has(key)) return;
      visited.add(key);
      walk(doc.context.lookup(node), inheritedPage, depth + 1);
      return;
    }
    if (node instanceof PDFArray) {
      for (let i = 0; i < node.size(); i++) walk(node.get(i), inheritedPage, depth + 1);
      return;
    }
    if (node instanceof PDFDict) {
      const pgRaw = node.get(PDFName.of('Pg'));
      const pg = pgRaw instanceof PDFRef ? pageNumberByRef.get(pgRaw.toString()) ?? null : inheritedPage;

      const s = node.get(PDFName.of('S'));
      const kids = node.get(PDFName.of('K'));
      if (s && pg !== null) {
        const rawType = s.toString().replace(/^\//, '');
        const mcids: number[] = [];
        const resolvedKids = kids instanceof PDFRef ? doc.context.lookup(kids) : kids;
        if (resolvedKids instanceof PDFNumber) mcids.push(resolvedKids.asNumber());
        else if (resolvedKids instanceof PDFArray) {
          for (let i = 0; i < resolvedKids.size(); i++) {
            const k = resolvedKids.get(i);
            if (k instanceof PDFNumber) mcids.push(k.asNumber());
          }
        }
        for (const mcid of mcids) out.set(`${pg}:${mcid}`, { rawTag: rawType, orderIndex: orderCounter++ });
      }
      if (kids) walk(kids, pg, depth + 1);
    }
  };

  walk(structTreeRoot, null, 0);
  return out;
}

/** Majority vote across non-candidate body-sized text: is the document's
 *  OWN body text generally bold? If so, boldness on a candidate is not
 *  evidence of anything -- it's just how this document sets body text.
 *  excludeKeys ("pageNumber:mcid") removes the heading-tag candidates
 *  themselves from the sample -- a document where every instance of some
 *  custom tag happens to be bold would otherwise vote its own evidence
 *  into the body-wide baseline it's being tested against. */
function isBodyGenerallyBold(
  allCandidates: HeadingStyleCandidate[],
  bodyMedianFontSize: number,
  boldLookup: (pageNumber: number, mcid: number) => boolean,
  excludeKeys: Set<string>,
): boolean {
  const bodySample = allCandidates.filter(
    (c) => c.mcid >= 0 && Math.abs(c.fontSize - bodyMedianFontSize) <= 0.3 && !excludeKeys.has(`${c.pageNumber}:${c.mcid}`),
  );
  if (bodySample.length === 0) return false;
  const boldCount = bodySample.filter((c) => boldLookup(c.pageNumber, c.mcid)).length;
  return boldCount * 2 > bodySample.length;
}

function boldFor(parsedPdf: ParsedPDF, pageNumber: number, mcid: number, contentCache: Map<number, string | null>, traitsCache: Map<number, (name: string) => { bold: boolean }>): boolean {
  let content = contentCache.get(pageNumber);
  if (content === undefined) {
    content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
    contentCache.set(pageNumber, content);
  }
  if (!content) return false;
  let traits = traitsCache.get(pageNumber);
  if (!traits) {
    traits = pageFontTraits(parsedPdf.pdfLibDoc.getPage(pageNumber - 1));
    traitsCache.set(pageNumber, traits);
  }
  const fontName = fontForMcid(content, mcid);
  if (!fontName) return false;
  return traits(fontName).bold;
}

export interface HeadingTagCollectionResult {
  decisions: HeadingTagPromotionDecision[];
  bodyMedianFontSize: number;
  bodyIsBold: boolean;
}

/**
 * Finds every /P-resolving element whose RAW tag looks heading-like,
 * regardless of how many times that raw tag is used document-wide, and
 * evaluates each one against evaluateHeadingTagInstance in a single
 * SEQUENTIAL pass over document order (both allCandidates and
 * existingHeadings come out of collectHeadingStyleData's single walk in
 * (page, then within-page MCID) order, so merging the two by that key is
 * sufficient without re-deriving the whole structure tree's nesting).
 *
 * A running "most recent heading" cursor carries forward: a real /H1-/H6
 * sets it unconditionally; an ACCEPTED heading-tag instance also updates
 * it (with its own rawTag attached, so a later sibling of the SAME tag is
 * recognized as a sibling rather than one level deeper -- see
 * evaluateHeadingTagInstance's own header comment); a DECLINED instance
 * leaves the cursor untouched, since it stays /P and was never promoted.
 */
export async function collectHeadingTagPromotions(parsedPdf: ParsedPDF): Promise<HeadingTagCollectionResult> {
  const empty: HeadingTagCollectionResult = { decisions: [], bodyMedianFontSize: 0, bodyIsBold: false };

  const data = await collectHeadingStyleData(parsedPdf);
  if (data.allCandidates.length === 0) return empty;

  const structLeaves = collectStructLeavesByPageMcid(parsedPdf);
  if (structLeaves.size === 0) return empty;

  const headingTagCandidates = data.allCandidates
    .filter((c) => c.mcid >= 0)
    .map((c) => ({ candidate: c, rawTag: structLeaves.get(`${c.pageNumber}:${c.mcid}`)?.rawTag }))
    .filter((x): x is { candidate: HeadingStyleCandidate; rawTag: string } => !!x.rawTag && isHeadingLikeTag(x.rawTag) && x.rawTag.toUpperCase() !== 'P');

  // No heading-like custom tags at all: skip the font/bold scan entirely --
  // there's nothing downstream it would be evidence for.
  if (headingTagCandidates.length === 0) return { decisions: [], bodyMedianFontSize: data.bodyMedianFontSize, bodyIsBold: false };

  const contentCache = new Map<number, string | null>();
  const traitsCache = new Map<number, (name: string) => { bold: boolean }>();
  const boldByPageMcid = new Map<string, boolean>();
  const boldLookup = (pageNumber: number, mcid: number): boolean => {
    const key = `${pageNumber}:${mcid}`;
    let v = boldByPageMcid.get(key);
    if (v === undefined) {
      v = boldFor(parsedPdf, pageNumber, mcid, contentCache, traitsCache);
      boldByPageMcid.set(key, v);
    }
    return v;
  };

  const headingTagKeys = new Set(headingTagCandidates.map(({ candidate }) => `${candidate.pageNumber}:${candidate.mcid}`));
  const bodyIsBold = isBodyGenerallyBold(data.allCandidates, data.bodyMedianFontSize, boldLookup, headingTagKeys);

  const orderKey = (pageNumber: number, mcid: number): number => {
    const info = structLeaves.get(`${pageNumber}:${mcid}`);
    // Falls back to (page, MCID) only for identity, offset well past any
    // real reading-order index -- should only be reachable if a heading or
    // candidate's own (page, MCID) is somehow missing from the struct-tree
    // walk, never as the primary ordering.
    return info ? info.orderIndex : Number.MAX_SAFE_INTEGER - (pageNumber * 1_000_000 + mcid);
  };

  type Slot =
    | { kind: 'heading'; key: number; level: number }
    | { kind: 'candidate'; key: number; candidate: HeadingStyleCandidate; rawTag: string };

  const headingSlots: Slot[] = data.existingHeadings
    .filter((h): h is ExistingHeading & { pageNumber: number; mcid: number } => h.pageNumber !== undefined && h.mcid !== undefined && h.mcid >= 0)
    .map((h) => ({ kind: 'heading', key: orderKey(h.pageNumber, h.mcid), level: h.level }));
  const candidateSlots: Slot[] = headingTagCandidates.map(({ candidate, rawTag }) => ({
    kind: 'candidate',
    key: orderKey(candidate.pageNumber, candidate.mcid),
    candidate,
    rawTag,
  }));

  const slots = [...headingSlots, ...candidateSlots].sort((a, b) => a.key - b.key);

  let cursor: PrecedingHeading | null = null;
  const decisions: HeadingTagPromotionDecision[] = [];
  for (const slot of slots) {
    if (slot.kind === 'heading') {
      cursor = { level: slot.level, rawTag: null };
      continue;
    }
    const instance: HeadingTagInstance = {
      pageNumber: slot.candidate.pageNumber,
      mcid: slot.candidate.mcid,
      rawTag: slot.rawTag,
      text: slot.candidate.textSample,
      charCount: slot.candidate.charCount,
      fontSize: slot.candidate.fontSize,
      bold: boldLookup(slot.candidate.pageNumber, slot.candidate.mcid),
    };
    const decision = evaluateHeadingTagInstance(instance, data.bodyMedianFontSize, bodyIsBold, cursor);
    decisions.push(decision);
    if (decision.accept) cursor = { level: decision.level, rawTag: slot.rawTag };
  }

  logger.info(
    `[HeadingTagPromote] ${decisions.length} heading-like-tagged /P instance(s) evaluated, ` +
    `${decisions.filter((d) => d.accept).length} accepted`,
  );

  return { decisions, bodyMedianFontSize: data.bodyMedianFontSize, bodyIsBold };
}

/** Builds the same issue-element id format heading-style-classifier.ts's
 *  own buildIssueElement uses -- so an accepted decision can be dispatched
 *  straight to pdf-structure-writer.service.ts's existing
 *  fixHeadingPromoteFix without any new apply code. */
export function buildHeadingTagPromotionElement(decision: Extract<HeadingTagPromotionDecision, { accept: true }>): string {
  return buildIssueElement(decision.instance.pageNumber, decision.instance.mcid);
}

export interface ReapplyHeadingPlanResult {
  sourceLifted: number;
  backstopLifted: number;
  promoted: number;
  /** Both plausibility checks (heading-plan.ts), evaluated against heading
   *  counts read from freshParsed -- the parse taken once, right after
   *  applyHeadingPlan, from the pdf-lib doc's state at that point. The code
   *  below reads freshParsed again further down, AFTER this round's own
   *  heading-tag-promotion loop runs, but that loop mutates `doc` directly
   *  (pdfStructureWriterService.fixHeadingPromoteFix), never freshParsed's
   *  own already-parsed struct tree -- so despite sitting later in program
   *  order, this still reflects counts from BEFORE this round's promotions
   *  land. A handful of counts can be slightly stale as a result, but
   *  promotions are typically single digits and never enough to flip
   *  either check's own, much larger thresholds. Null when there's no plan
   *  to evaluate (plan was null) or the re-parse for promotion failed.
   *  Neither check changes anything this function does -- see
   *  evaluateHeadingPlanPlausibility's own doc comment. */
  plausibility: HeadingPlanPlausibilityResult | null;
}

export interface ReapplyHeadingPlanOptions {
  onError?: (step: 'applyHeadingPlan' | 'heading-tag promotion' | 'outline rebuild', err: unknown) => void;
}

/**
 * Round-end heading settlement, in order: re-apply the job's heading plan,
 * then this module's own per-instance heading-tag promotion, then rebuild
 * the outline, then run the final-pass heading-in-paragraph backstop lift.
 *
 * Heading-tag promotion MUST run after applyHeadingPlan, never before --
 * see this file's top-of-file doc comment for the two concrete failure
 * modes the wrong order causes on real documents (a sibling candidate
 * under an opener the plan hasn't promoted yet has no heading to anchor
 * to; a candidate that does find an anchor locks in a level computed
 * against a position the plan is about to relevel out from under it).
 * collectHeadingTagPromotions needs a fresh parse of applyHeadingPlan's own
 * output, since its pdf-lib mutations aren't visible to a stale pdfjs
 * struct tree.
 */
export async function reapplyHeadingPlanAndPromotions(
  doc: PDFDocument,
  plan: HeadingPlan | null,
  fileName: string,
  options: ReapplyHeadingPlanOptions = {},
): Promise<ReapplyHeadingPlanResult> {
  let sourceLifted = 0;
  if (plan) {
    await applyHeadingPlan(doc, plan, fileName)
      .then((r) => { sourceLifted = r.headingsLiftedFromParagraph; })
      .catch((err) => options.onError?.('applyHeadingPlan', err));
  }

  let promoted = 0;
  let plausibility: HeadingPlanPlausibilityResult | null = null;
  try {
    const freshParsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), fileName);
    try {
      const tagResult = await collectHeadingTagPromotions(freshParsed);
      for (const decision of tagResult.decisions) {
        if (!decision.accept) continue;
        const tagIssue: AuditIssue = {
          id: `heading-tag-promote-${decision.instance.pageNumber}-${decision.instance.mcid}`,
          source: 'heading-tag-promote',
          severity: 'serious',
          code: 'HEADING-TAG-PROMOTE',
          message: 'Heading-like custom tag promoted to a real heading level',
          element: buildHeadingTagPromotionElement(decision),
        };
        const result = pdfStructureWriterService.fixHeadingPromoteFix(doc, tagIssue, decision.level);
        if (result.success) promoted++;
      }

      if (plan) {
        // getHeadingsOnly's own structure-tree walk, not collectHeadingStyleData
        // -- see pdf-heading-plan-plausibility.validator.ts's own comment on
        // this same switch: collectHeadingStyleData's pdfjs-struct-tree walk
        // found zero existing headings on a real corpus title getHeadingsOnly
        // correctly read over two thousand from, which would make both
        // plausibility checks below never fire no matter how implausible the
        // real structure actually is.
        //
        // Real tags only (isFromTags): getHeadingsOnly's own font-size/bold
        // heuristic fallback (isFromTags: false) invented a plausible-looking
        // multi-thousand-heading census on that same real document purely
        // from running text, before it had any real tagged structure at all
        // -- not reliable enough to judge plausibility against. No real tags
        // means nothing trustworthy to evaluate, so plausibility stays null
        // (not evaluated) rather than being computed from the heuristic.
        const { headings } = await structureAnalyzerService.getHeadingsOnly(freshParsed);
        // h.text/h.pageNumber feed checkDepthOverflow's per-item bookmark
        // match -- see that function's own "Known limitation" doc comment
        // (heading-plan.ts) for why a placeholder title or an inherited
        // page number here just means this heading matches nothing, not a
        // false match.
        const taggedHeadings: SourceHeadingEntry[] = [];
        for (const h of headings) {
          if (!h.isFromTags) continue;
          taggedHeadings.push({ page: h.pageNumber, key: headingKey(h.text), level: h.level });
        }
        if (taggedHeadings.length > 0) {
          plausibility = evaluateHeadingPlanPlausibility(plan, taggedHeadings, plan.openers.length);
        }
      }
    } finally {
      await pdfParserService.close(freshParsed).catch(() => undefined);
    }
  } catch (err) {
    options.onError?.('heading-tag promotion', err);
  }

  await rebuildOutlineFromHeadings(doc, plan, fileName).catch((err) => options.onError?.('outline rebuild', err));

  const backstopLifted = pdfStructureWriterService.liftAllHeadingsFromParagraphs(doc);
  return { sourceLifted, backstopLifted, promoted, plausibility };
}
