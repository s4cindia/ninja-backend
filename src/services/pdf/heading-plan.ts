/**
 * Document-level heading plan: one H1 per chapter (QC Theme C2, findings
 * F-04 to F-07).
 *
 * Before this, every title ended with exactly one H1: fixMultipleH1 kept the
 * first H1 and demoted every later chapter, cascading the demotion down the
 * tree. Heading levels were also decided issue by issue against the CURRENT
 * tree (findClusterMatchedLevel), so which promotions had landed by a given
 * round changed the levels of later ones, and two runs of the same file
 * could disagree on H2/H3.
 *
 * The plan is built ONCE per job from the ORIGINAL upload (immutable), stored
 * on the job (heading-plan-store.ts), and applied identically in every round
 * (heading-plan-writer.ts). It is a pure function of the original file, so
 * two builds give the same map.
 *
 * Chapter openers come from these sources, first that works wins:
 *   (a) the Contents page's rows (read from its marked content), matched to
 *       large text after the Contents;
 *   (b) else the publisher's outline: its top-level bookmarks, each matched
 *       to the heading text on the page it points at (the bookmarks
 *       themselves are left as they are);
 *   (c) else the source's own tagged H1s;
 *   (c2) else Contents rows read from text-layer geometry, for a Contents
 *       page with no marked content (an untagged source, QC T5): less
 *       reliable than (a), so ranked below the outline and tagged H1s;
 *   (d) else the layout: the largest text cluster at the top of a page,
 *       repeated on several pages.
 * A "CHAPTER 3" label directly above a chapter title becomes a P (F-04).
 * Openers are H1 (CHAPTER_LEVEL); every other heading is below it, its level
 * taken from the source's own tagging where there is one, else from its font
 * size relative to the other headings.
 */

/** The level a chapter opener gets. A single named constant, not a tenant
 *  setting, so the policy is easy to find and change. */
/** A Contents page's own title (same pattern as title-page-text.ts's CONTENTS_HEADING). */
const CONTENTS_TITLE = /^\s*(table of )?contents\s*$/i;

export const CHAPTER_LEVEL = 1;
export const HEADING_PLAN_VERSION = 1;

const MAX_LEVEL = 6;
/** Two font sizes this close are the same style. */
const SIZE_TOLERANCE_PT = 0.5;
/** Text at least this multiple of the body size can be a heading at all. */
const HEADING_MIN_RATIO = 1.15;
/** A layout chapter opener is at least this multiple of the body size. */
const LAYOUT_OPENER_MIN_RATIO = 1.4;
/** A matched Contents row is a chapter (not a section) when its text is at
 *  least this fraction of the largest matched size. */
const OPENER_SIZE_FRACTION = 0.9;
const MIN_CONTENTS_ROWS = 3;
const MIN_CONTENTS_OPENERS = 2;
const MIN_TAGGED_OPENERS = 2;
const MIN_OUTLINE_OPENERS = 3;
const MIN_LAYOUT_OPENERS = 3;
/** A "Chapter N" numbering pattern must already be established on this many
 *  matched chapters before an unmatched label+title pair gets promoted on
 *  numbering alone (QC T1, chapters whose Contents wording diverges from
 *  the printed title). */
const MIN_LABELED_OPENERS_FOR_FALLBACK = 3;
/** A second opener cluster outside the numbered-chapter range (front/back
 *  matter) needs this many rows agreeing on size, unless the row is one of
 *  FRONT_BACK_MATTER_WORDS below. */
const MIN_FRONT_BACK_MATTER_CLUSTER = 2;
/** Blocks from the top of a page considered for a layout opener (allows a
 *  running head or folio above it). */
const LAYOUT_TOP_BLOCKS = 3;
/** Enough source headings to take levels from the source's own tagging. */
const MIN_SOURCE_HEADINGS_FOR_LEVELS = 5;
const MAX_SOURCE_HEADING_ENTRIES = 5000;
const KEY_CHARS = 48;
const MIN_PREFIX_MATCH_CHARS = 8;

const NUMBER_WORD = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty';
const LABEL_WORD = 'chapter|part|unit|section|lesson|module|kapitel|chapitre|cap[ií]tulo';
const LABEL_NUMBER = `(?:\\d{1,3}|[ivxlcdm]{1,7}|${NUMBER_WORD})`;
/** A chapter-number label on its own: "CHAPTER 3", "Part II", "3". */
export const CHAPTER_LABEL = new RegExp(`^\\s*(?:(?:${LABEL_WORD})\\s+${LABEL_NUMBER}|\\d{1,3})\\s*[.:]?\\s*$`, 'i');
/** The same label at the start of a longer text ("Chapter 3 Rivers", "3. Rivers"). */
const LEADING_LABEL = new RegExp(`^\\s*(?:(?:${LABEL_WORD})\\s+${LABEL_NUMBER}|\\d{1,3})\\s*[.:\\u2014\\u2013-]?\\s+`, 'i');
/** Same shape as CHAPTER_LABEL, but with the number itself captured --
 *  anchored the same way, so the captured group can only ever be the
 *  number, never a letter inside the label word itself (naively searching
 *  "Chapter" for a bare roman numeral would match its own leading "C"). */
const CHAPTER_LABEL_NUMBER = new RegExp(`^\\s*(?:(?:${LABEL_WORD})\\s+(${LABEL_NUMBER})|(\\d{1,3}))\\s*[.:]?\\s*$`, 'i');
const NUMBER_WORDS = NUMBER_WORD.split('|');

/** Same shape as CHAPTER_LABEL/CHAPTER_LABEL_NUMBER, but with no separator
 *  required between the label word and its number -- for matching against
 *  a letter-spaced label (see collapseIfLetterSpaced below) once every
 *  space in it, including the one between word and number, is gone. */
const CHAPTER_LABEL_COLLAPSED = new RegExp(`^(?:(?:${LABEL_WORD})${LABEL_NUMBER}|\\d{1,3})[.:]?$`, 'i');
const CHAPTER_LABEL_NUMBER_COLLAPSED = new RegExp(`^(?:(?:${LABEL_WORD})(${LABEL_NUMBER})|(\\d{1,3}))[.:]?$`, 'i');

/** A real chapter-opener label is sometimes typeset with a space after
 *  EVERY letter for emphasis ("C H A P T E R 3 1") -- CHAPTER_LABEL's own
 *  `\s+` between word and number can't tell that gap apart from any other
 *  inter-letter gap, so it never matches text like this at all. Strips a
 *  single space between every character and returns the collapsed form,
 *  but ONLY when the whole (trimmed) text is single characters separated
 *  by single spaces end to end -- never touches ordinary text that merely
 *  contains a short word or two, which this must not collapse. Null when
 *  the text doesn't have that shape. */
const MIN_LETTER_SPACED_CHARS = 5;
function collapseIfLetterSpaced(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 2 * MIN_LETTER_SPACED_CHARS - 1) return null;
  if (!/^(?:\S )+\S$/.test(trimmed)) return null;
  return trimmed.replace(/ /g, '');
}

/** Whether `text` is a chapter-number label on its own ("CHAPTER 31", "3"),
 *  normally set or letter-spaced ("C H A P T E R 3 1") -- the single entry
 *  point every label/opener decision in this file goes through, so the
 *  letter-spaced case is recognized the same way everywhere, not just at
 *  the one call site that first surfaced it. */
export function isChapterLabel(text: string): boolean {
  if (CHAPTER_LABEL.test(text)) return true;
  const collapsed = collapseIfLetterSpaced(text);
  return collapsed !== null && CHAPTER_LABEL_COLLAPSED.test(collapsed);
}

/** "iv" -> 4, "ix" -> 9. Null on anything that isn't a well-formed roman numeral. */
function romanToNumber(token: string): number | null {
  const values: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  let prevValue = 0;
  for (const ch of token.toLowerCase().split('').reverse()) {
    const value = values[ch];
    if (value === undefined) return null;
    total += value < prevValue ? -value : value;
    prevValue = Math.max(prevValue, value);
  }
  return total > 0 ? total : null;
}

/** A chapter-number label's own number, however it's written ("Chapter 3"
 *  -> 3, "Part IV" -> 4, "Lesson Nine" -> 9, "3" -> 3). Null when the text
 *  isn't a CHAPTER_LABEL at all, or its number can't be parsed. */
function parseLabelNumber(text: string): number | null {
  let m = CHAPTER_LABEL_NUMBER.exec(text);
  if (!m) {
    const collapsed = collapseIfLetterSpaced(text);
    m = collapsed !== null ? CHAPTER_LABEL_NUMBER_COLLAPSED.exec(collapsed) : null;
  }
  if (!m) return null;
  const token = m[1] ?? m[2];
  if (!token) return null;
  if (/^\d+$/.test(token)) return parseInt(token, 10);
  if (/^[ivxlcdm]+$/i.test(token)) return romanToNumber(token);
  const idx = NUMBER_WORDS.indexOf(token.toLowerCase());
  return idx >= 0 ? idx + 1 : null;
}

export type HeadingPlanSource = 'contents' | 'outline' | 'tagged-h1' | 'contents-layout' | 'layout' | 'none';

export interface PlanEntry {
  /** 1-based physical page. Pages never move during remediation. */
  page: number;
  key: string;
}

export interface SourceHeadingEntry extends PlanEntry {
  level: number;
}

export interface HeadingPlan {
  version: number;
  source: HeadingPlanSource;
  chapterLevel: number;
  bodyFontSize: number;
  /** Median font size of the openers (0 when there are none). */
  openerFontSize: number;
  openers: PlanEntry[];
  /** Chapter-number labels to retag as P. */
  labels: PlanEntry[];
  /** The source's own non-opener headings, at their own level (never above
   *  chapterLevel + 1). */
  sourceHeadings: SourceHeadingEntry[];
  /** Font size to level for headings not otherwise in the plan, largest size
   *  first. */
  sizeLevels: Array<{ fontSize: number; level: number }>;
  /** Whether the original upload had its own outline (bookmarks). Ninja
   *  leaves a publisher's outline alone and rebuilds only its own (QC Theme
   *  C3). Absent on plans stored before this field existed. */
  sourceHasOutline?: boolean;
  /** Every outline/bookmark entry, anywhere in the tree (not just the top
   *  level, unlike `openers`/`outlineTop`), read once from the ORIGINAL
   *  upload -- never a bookmark Ninja generated itself (that would be
   *  circular for rankStyleLevels, which matches a heading zone to its own
   *  entry here to correct a style-only level). Absent on plans stored
   *  before this field existed. */
  outlineEntries?: OutlineTreeEntry[];
  /** Which outline depth (0 = top level) openersFromOutline/resolveOutlineOpeners
   *  actually used as the chapter tier. 0 on every plan built before the
   *  chapter-tier test existed, and on every non-outline source. Diagnostic
   *  only -- nothing reads this to decide a level. */
  chapterTierDepth?: number;
}

/** A run of same-size lines on one page, top to bottom in page order. */
export interface TextBlock {
  page: number;
  text: string;
  size: number;
}

export interface TaggedHeading {
  page: number;
  text: string;
  fontSize: number;
  level: number;
}

/** A top-level bookmark of the publisher's outline, resolved to its page. */
export interface OutlineEntry {
  title: string;
  page: number;
}

/**
 * One outline/bookmark entry, anywhere in the tree (top level or nested),
 * enough to match a specific heading zone to its own bookmark: by
 * normalized title (`key`, same convention as every other PlanEntry -- the
 * raw title text itself is never carried past the read that builds this)
 * first, and by page + device-space Y second. `y` is the destination's own
 * "top" coordinate (PDF point space) when its destination type carries one
 * (/XYZ, /FitH, /FitBH, /FitR); null for /Fit, /FitB, /FitV and /FitBV,
 * which don't.
 */
export interface OutlineTreeEntry {
  page: number;
  /** 0 = top level. */
  depth: number;
  key: string;
  y: number | null;
}

export interface PlanInput {
  bodyFontSize: number;
  /** Every page's blocks, in page order then top to bottom. */
  blocks: TextBlock[];
  /** The source's tagged H1-H6, in reading order (empty when untagged). */
  taggedHeadings: TaggedHeading[];
  /** Contents row titles, in order (empty when none could be read). */
  contentsRows: string[];
  /** Last Contents page (0 when none): openers are looked for after it. */
  contentsLastPage: number;
  /**
   * The rows were read from text-layer geometry (no marked content on the
   * Contents page), not from tagged content. Such rows rank below the
   * outline and tagged H1s, above plain layout (QC T5).
   */
  contentsFromLayout?: boolean;
  /** The publisher's top-level bookmarks, in outline order (empty when none). */
  outlineTop?: OutlineEntry[];
  /** Whether the source has an outline at all (even one whose entries do not resolve to pages). */
  sourceHasOutline?: boolean;
  /** Every outline/bookmark entry, across the WHOLE tree (not just the top
   *  level, unlike outlineTop). */
  outlineEntries?: OutlineTreeEntry[];
  /** Total page count, for the chapter-tier test (looksLikeChapterTier) and
   *  the headings-per-opener plausibility check. Absent on old stored plans
   *  and on synthetic test input that doesn't set it -- both checks that
   *  need it treat an absent/non-positive count as "cannot evaluate". */
  pageCount?: number;
}

/** A chapter number or label fused onto the title in a key ("3rivers", "chapter3rivers"). */
const LEADING_LABEL_KEY = /^(?:(?:chapter|part|unit|section|lesson|module|kapitel|chapitre|capitulo)(?:\d{1,3}|[ivxlcdm]{1,7})|\d{1,3})(?=\p{L})/u;

/** "abcabcdef" -> "abcdef": the same leading run read twice, as the structure
 *  tree reports an overprinted (fake-bold or shadow) line. */
function dropRepeatedLead(key: string): string {
  for (let len = Math.floor(key.length / 2); len >= 4; len--) {
    if (key.slice(len, 2 * len) === key.slice(0, len)) return key.slice(len);
  }
  return key;
}

/** Letters and digits only, lower case, no spaces: text read from the
 *  structure tree and from the text layer differ in spacing (F-03). */
export function headingKey(text: string): string {
  const full = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
  return dropRepeatedLead(full).slice(0, KEY_CHARS);
}

/** The key as is, and without a fused leading chapter number or label. */
export function keyVariants(key: string): string[] {
  const bare = key.replace(LEADING_LABEL_KEY, '');
  return bare && bare !== key ? [key, bare] : [key];
}

/** The key without a leading chapter label ("Chapter 3 Rivers" -> "rivers"). */
function strippedKey(text: string): string {
  return headingKey(text.replace(LEADING_LABEL, ''));
}

export function keysMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_PREFIX_MATCH_CHARS && long.startsWith(short);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((p, q) => p - q);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Greedy clusters of sizes, largest first, each within SIZE_TOLERANCE_PT of its first member. */
function clusterSizes<T>(items: T[], size: (t: T) => number): T[][] {
  const sorted = [...items].sort((p, q) => size(q) - size(p));
  const clusters: T[][] = [];
  for (const item of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && size(last[0]) - size(item) <= SIZE_TOLERANCE_PT) last.push(item);
    else clusters.push([item]);
  }
  return clusters;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface OpenerResult {
  openers: Array<{ page: number; text: string; size: number }>;
  labels: Array<{ page: number; text: string }>;
}

interface MatchedCandidate {
  b: TextBlock;
  i: number;
}

/** The CHAPTER_LABEL block directly before a matched candidate, on the same
 *  page, when there is one. */
function labelBeforeCandidate(input: PlanInput, m: MatchedCandidate): TextBlock | null {
  const prev = input.blocks[m.i - 1];
  return prev && prev.page === m.b.page && isChapterLabel(prev.text) ? prev : null;
}

/** Words that open or close a book outside its numbered chapters -- a
 *  Contents row this generic only earns a second opener cluster (below) on
 *  its own, without needing a second row the same size to corroborate it,
 *  since it's never a numbered section heading within a chapter. */
const FRONT_BACK_MATTER_WORDS = [
  'conclusion', 'index', 'references', 'bibliography', 'glossary', 'appendix',
  'preface', 'introduction', 'foreword', 'acknowledgments', 'acknowledgements', 'abouttheauthor',
];

/** (a) Contents rows matched, in order, to large blocks after the Contents. */
function openersFromContents(input: PlanInput): OpenerResult | null {
  if (input.contentsRows.length < MIN_CONTENTS_ROWS) return null;
  const minSize = input.bodyFontSize * HEADING_MIN_RATIO;
  const indexed = input.blocks.map((b, i) => ({ b, i }));
  const candidates = indexed.filter(({ b }) => b.page > input.contentsLastPage && b.size >= minSize);
  const matched: MatchedCandidate[] = [];
  let cursor = 0;
  for (const row of input.contentsRows) {
    const rowKey = strippedKey(row);
    if (rowKey.length < 3) continue;
    for (let c = cursor; c < candidates.length; c++) {
      if (keysMatch(strippedKey(candidates[c].b.text), rowKey)) {
        matched.push(candidates[c]);
        cursor = c + 1;
        break;
      }
    }
  }
  if (matched.length === 0) return null;
  const maxSize = Math.max(...matched.map((m) => m.b.size));
  const chosen = matched.filter((m) => m.b.size >= maxSize * OPENER_SIZE_FRACTION);
  if (chosen.length < MIN_CONTENTS_OPENERS) return null;
  const labels: OpenerResult['labels'] = [];
  for (const m of chosen) {
    const label = labelBeforeCandidate(input, m);
    if (label) labels.push({ page: label.page, text: label.text });
  }

  // A "Chapter N" label's own title sometimes never matches its Contents
  // row at all -- the printed title and the Contents' own wording for it
  // genuinely diverge (confirmed on a real title: as few as ZERO shared
  // leading characters for some chapters, while every other chapter's row
  // matches cleanly). Reachable only once the label-numbering pattern is
  // well established (MIN_LABELED_OPENERS_FOR_FALLBACK already-matched
  // chapters carry one) -- otherwise one coincidental "Chapter N"-shaped
  // line elsewhere in the book could get promoted on no real evidence at
  // all. A label whose own number continues the matched sequence (fills a
  // gap, or sits one before/after its range) gets its title promoted the
  // same way, and its label joins the exact same label+opener mechanism
  // (planRenames/applyHeadingPlan's `kind: 'label'` -> mergeElementInto
  // join, in heading-plan-writer.ts) the normally-matched chapters already
  // go through -- nothing else downstream needs to know this one didn't
  // come from a Contents-row match.
  const numbered: Array<{ m: MatchedCandidate; label: TextBlock; n: number }> = [];
  for (const m of chosen) {
    const label = labelBeforeCandidate(input, m);
    if (!label) continue;
    const n = parseLabelNumber(label.text);
    if (n !== null) numbered.push({ m, label, n });
  }
  if (numbered.length >= MIN_LABELED_OPENERS_FOR_FALLBACK) {
    const matchedNumbers = new Set(numbered.map((x) => x.n));
    const lo = Math.min(...matchedNumbers) - 1;
    const hi = Math.max(...matchedNumbers) + 1;
    const chosenIdx = new Set(chosen.map((m) => m.i));
    for (let idx = 0; idx < input.blocks.length - 1; idx++) {
      if (chosenIdx.has(idx) || chosenIdx.has(idx + 1)) continue;
      const label = input.blocks[idx];
      const title = input.blocks[idx + 1];
      if (label.page !== title.page || label.page <= input.contentsLastPage) continue;
      if (!isChapterLabel(label.text) || isChapterLabel(title.text)) continue;
      if (title.size < maxSize * OPENER_SIZE_FRACTION) continue;
      const n = parseLabelNumber(label.text);
      if (n === null || matchedNumbers.has(n) || n < lo || n > hi) continue;
      matchedNumbers.add(n);
      chosen.push({ b: title, i: idx + 1 });
      labels.push({ page: label.page, text: label.text });
    }
    chosen.sort((p, q) => p.i - q.i);
  }

  // Front/back matter outside the numbered-chapter range. A Contents row
  // out there (a back-matter "Conclusion", a front-matter "Preface") can
  // match its own body text cleanly and still get discarded above --
  // OPENER_SIZE_FRACTION is relative to the single LARGEST matched size in
  // the whole book, and a front/back-matter section head is routinely a
  // size or two smaller than a numbered chapter title. A second, smaller
  // cluster out there is accepted on its own evidence: either several of
  // its rows agree on that size, or (even just one) it's a word that's
  // reliably front/back matter, never a numbered section within a chapter.
  {
    const chosenIdx = new Set(chosen.map((m) => m.i));
    // Bounded by NUMBERED chapters specifically, not by every already-
    // chosen entry -- a chosen entry can itself already be an earlier,
    // independently-matched front/back-matter heading (one big enough to
    // clear the ordinary cutoff on its own), and using its index would
    // wrongly fold a genuine back-matter candidate sitting between it and
    // the numbered chapters into "within range" (real bug found on T1: a
    // back-matter row between the last numbered chapter and a LATER,
    // already-matched back-matter heading was being excluded from the
    // fringe scan entirely, because the latter's own higher index was
    // used as lastChapterIdx).
    const numberedChosen = chosen.filter((m) => labelBeforeCandidate(input, m) !== null);
    const hasNumberedRange = numberedChosen.length > 0;
    const firstChapterIdx = hasNumberedRange ? Math.min(...numberedChosen.map((m) => m.i)) : 0;
    const lastChapterIdx = hasNumberedRange ? Math.max(...numberedChosen.map((m) => m.i)) : -1;
    // Every chapter but the last has its own trailing (unchosen, smaller)
    // matches naturally bounded on the far side by the NEXT chapter's own
    // title index -- already excluded, since that's still inside
    // [firstChapterIdx, lastChapterIdx]. The LAST chapter has no next
    // title to bound it, so its own trailing matches spill past
    // lastChapterIdx into this same fringe. A recurring size already
    // established INSIDE the chapter range (e.g. every chapter's own
    // "Measuring X"-style subsection) is what that spillover looks like;
    // it only lends a RECOGNIZED front/back-matter word its own
    // promotion below, never an ordinary trailing subsection that merely
    // happens to share the size.
    const withinRange = hasNumberedRange ? matched.filter((m) => m.i >= firstChapterIdx && m.i <= lastChapterIdx) : [];
    const isWithinRangeSize = (size: number) => withinRange.some((m) => Math.abs(m.b.size - size) <= SIZE_TOLERANCE_PT);
    const fringe = matched.filter((m) => !chosenIdx.has(m.i) && (!hasNumberedRange || m.i < firstChapterIdx || m.i > lastChapterIdx));
    for (const cluster of clusterSizes(fringe, (m) => m.b.size)) {
      const knownWordMembers = cluster.filter((m) => FRONT_BACK_MATTER_WORDS.some((w) => keysMatch(w, strippedKey(m.b.text))));
      const toAdd = isWithinRangeSize(cluster[0].b.size)
        ? knownWordMembers
        : cluster.length >= MIN_FRONT_BACK_MATTER_CLUSTER || knownWordMembers.length > 0 ? cluster : [];
      for (const m of toAdd) {
        chosen.push(m);
        const label = labelBeforeCandidate(input, m);
        if (label) labels.push({ page: label.page, text: label.text });
      }
    }
    chosen.sort((p, q) => p.i - q.i);
  }

  return { openers: chosen.map((m) => ({ page: m.b.page, text: m.b.text, size: m.b.size })), labels };
}

/**
 * (b) The publisher's top-level bookmarks. Each is matched to heading-sized
 * text on the page it points at (or the next page, for a bookmark that
 * points at the end of the page before); a bookmark titled with the chapter
 * label alone hands the opener role to the title below the label.
 */
function openersFromOutline(input: PlanInput): OpenerResult | null {
  const entries = input.outlineTop ?? [];
  if (entries.length < MIN_OUTLINE_OPENERS || !(input.bodyFontSize > 0)) return null;
  const minSize = input.bodyFontSize * HEADING_MIN_RATIO;
  const byPage = new Map<number, Array<{ b: TextBlock; i: number }>>();
  input.blocks.forEach((b, i) => {
    if (!byPage.has(b.page)) byPage.set(b.page, []);
    byPage.get(b.page)!.push({ b, i });
  });
  const openers: OpenerResult['openers'] = [];
  const labels: OpenerResult['labels'] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    const titleKey = strippedKey(entry.title);
    if (titleKey.length < 3) continue;
    for (const page of [entry.page, entry.page + 1]) {
      const onPage = byPage.get(page) ?? [];
      const k = onPage.findIndex(({ b }) => b.size >= minSize && keysMatch(strippedKey(b.text), titleKey));
      if (k < 0) continue;
      let hit = onPage[k];
      if (isChapterLabel(hit.b.text)) {
        const next = onPage[k + 1];
        if (!next || next.b.size < minSize || isChapterLabel(next.b.text)) break;
        labels.push({ page, text: hit.b.text });
        hit = next;
      } else {
        const prev = input.blocks[hit.i - 1];
        if (prev && prev.page === page && isChapterLabel(prev.text)) labels.push({ page, text: prev.text });
      }
      if (!seen.has(hit.i)) {
        seen.add(hit.i);
        openers.push({ page, text: hit.b.text, size: hit.b.size });
      }
      break;
    }
  }
  if (openers.length < MIN_OUTLINE_OPENERS) return null;
  return { openers, labels };
}

/** Enough entries at this depth for the page count: a tier averaging fewer
 *  pages per entry than a real chapter ever runs, or more than a long one
 *  ever does, is picking up something other than chapters (sub-points, or
 *  parts spanning several chapters each). */
const MIN_AVG_PAGES_PER_CHAPTER_TIER = 2;
const MAX_AVG_PAGES_PER_CHAPTER_TIER = 120;
/** Most of a real chapter tier starts its own page; several entries sharing
 *  one page is a dense front-matter page (a title page listing several
 *  credits) or a sub-list, not chapter openers. */
const MIN_CHAPTER_TIER_NEW_PAGE_FRACTION = 0.8;
/** The window, at each end of the page range, a front/back-matter-heavy
 *  tier clusters in -- title page, copyright, dedication at the front;
 *  index, colophon at the back. A real chapter tier is spread through the
 *  body instead. */
const CHAPTER_TIER_EDGE_FRACTION = 0.1;
/** More than half a tier's entries sitting in that edge window, at either
 *  end, is that tier clustering at the boundary rather than spreading
 *  through the body. */
const MAX_CHAPTER_TIER_EDGE_FRACTION = 0.5;
/** A tier needs at least this many entries to be a chapter tier at all --
 *  same floor as an outline opener source needs today (MIN_OUTLINE_OPENERS). */
const MIN_CHAPTER_TIER_ENTRIES = MIN_OUTLINE_OPENERS;

export interface ChapterTierTestResult {
  passes: boolean;
  /** Empty when passes is true; one entry per failed hard gate otherwise. */
  reasons: string[];
  metrics: {
    entryCount: number;
    avgPagesPerEntry: number;
    newPageFraction: number;
    edgeClusterFraction: number;
    /** Advisory only (never a reason to fail): the fraction of entries whose
     *  key reads as a stripped chapter/part/section-number label -- "ideally
     *  share a label pattern", not required, since a topic-titled book
     *  (no "Chapter N" numbering at all) can still have a real chapter tier. */
    labelPatternFraction: number;
  };
}

/**
 * Whether one outline depth's entries look like a book's real chapter
 * divisions, rather than a front-matter-heavy top level or a too-fine
 * sub-section level: enough entries for the page count, most starting their
 * own page, spread through the body rather than clustered at either edge.
 * Pure function of plain (page, key) pairs -- no raw title text, same
 * privacy convention as every other PlanEntry.
 */
export function looksLikeChapterTier(
  entries: Array<{ page: number; key: string }>,
  pageCount: number,
): ChapterTierTestResult {
  const entryCount = entries.length;
  const emptyMetrics = { entryCount, avgPagesPerEntry: 0, newPageFraction: 0, edgeClusterFraction: 1, labelPatternFraction: 0 };
  if (entryCount < MIN_CHAPTER_TIER_ENTRIES) {
    return { passes: false, reasons: [`only ${entryCount} entries (need >= ${MIN_CHAPTER_TIER_ENTRIES})`], metrics: emptyMetrics };
  }
  if (!(pageCount > 0)) {
    return { passes: false, reasons: ['no page count to test against'], metrics: emptyMetrics };
  }

  const reasons: string[] = [];
  const sorted = [...entries].sort((a, b) => a.page - b.page);

  const avgPagesPerEntry = pageCount / entryCount;
  if (avgPagesPerEntry < MIN_AVG_PAGES_PER_CHAPTER_TIER || avgPagesPerEntry > MAX_AVG_PAGES_PER_CHAPTER_TIER) {
    reasons.push(
      `${avgPagesPerEntry.toFixed(1)} pages/entry outside [${MIN_AVG_PAGES_PER_CHAPTER_TIER}, ${MAX_AVG_PAGES_PER_CHAPTER_TIER}]`,
    );
  }

  let newPageCount = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i].page !== sorted[i - 1].page) newPageCount++;
  }
  const newPageFraction = newPageCount / entryCount;
  if (newPageFraction < MIN_CHAPTER_TIER_NEW_PAGE_FRACTION) {
    reasons.push(`only ${(newPageFraction * 100).toFixed(0)}% start their own page (need >= ${MIN_CHAPTER_TIER_NEW_PAGE_FRACTION * 100}%)`);
  }

  const lowEdge = pageCount * CHAPTER_TIER_EDGE_FRACTION;
  const highEdge = pageCount * (1 - CHAPTER_TIER_EDGE_FRACTION);
  const edgeCount = sorted.filter((e) => e.page <= lowEdge || e.page >= highEdge).length;
  const edgeClusterFraction = edgeCount / entryCount;
  if (edgeClusterFraction > MAX_CHAPTER_TIER_EDGE_FRACTION) {
    reasons.push(
      `${(edgeClusterFraction * 100).toFixed(0)}% cluster in the outer ${CHAPTER_TIER_EDGE_FRACTION * 100}% of pages at either end ` +
        `(max ${MAX_CHAPTER_TIER_EDGE_FRACTION * 100}%)`,
    );
  }

  const labelled = entries.filter((e) => keyVariants(e.key).length > 1).length;
  const labelPatternFraction = labelled / entryCount;

  return {
    passes: reasons.length === 0,
    reasons,
    metrics: { entryCount, avgPagesPerEntry, newPageFraction, edgeClusterFraction, labelPatternFraction },
  };
}

/**
 * Generalized version of openersFromOutline's own matching loop: matches
 * (page, key) pairs from any outline depth to heading-sized body text, by
 * key variant rather than openersFromOutline's raw-title strippedKey (no raw
 * title text available below the top level -- see OutlineTreeEntry's doc
 * comment). Used for a deeper chapter tier, and for promoting whichever
 * depth-0 (front-matter) entries visibly print their own heading text once a
 * deeper tier replaces depth-0 as the chapter source. No entry-count floor
 * here -- that's the caller's decision (a candidate CHAPTER TIER needs
 * enough matches to be usable; a front-matter TOP-UP doesn't, one real match
 * is still worth keeping).
 *
 * `seen` is a block-index set the caller may share across more than one
 * call (resolveOutlineOpeners does, across the chapter tier and the
 * depth-0 front-matter top-up): a body block already claimed as an opener
 * by one call is never claimed again by another. Defaults to a fresh set
 * for a lone call.
 */
function matchOutlineTierToBody(
  input: PlanInput,
  entries: Array<{ page: number; key: string }>,
  seen: Set<number> = new Set(),
): OpenerResult | null {
  if (!(input.bodyFontSize > 0) || entries.length === 0) return null;
  const minSize = input.bodyFontSize * HEADING_MIN_RATIO;
  const byPage = new Map<number, Array<{ b: TextBlock; i: number }>>();
  input.blocks.forEach((b, i) => {
    if (!byPage.has(b.page)) byPage.set(b.page, []);
    byPage.get(b.page)!.push({ b, i });
  });
  const openers: OpenerResult['openers'] = [];
  const labels: OpenerResult['labels'] = [];
  for (const entry of entries) {
    if (!entry.key || entry.key.length < 3) continue;
    const entryVariants = keyVariants(entry.key);
    for (const page of [entry.page, entry.page + 1]) {
      const onPage = byPage.get(page) ?? [];
      const k = onPage.findIndex(({ b }) => {
        if (b.size < minSize) return false;
        const bodyVariants = keyVariants(headingKey(b.text));
        return entryVariants.some((ev) => bodyVariants.some((bv) => keysMatch(bv, ev)));
      });
      if (k < 0) continue;
      let hit = onPage[k];
      if (isChapterLabel(hit.b.text)) {
        const next = onPage[k + 1];
        if (!next || next.b.size < minSize || isChapterLabel(next.b.text)) break;
        labels.push({ page, text: hit.b.text });
        hit = next;
      } else {
        const prev = input.blocks[hit.i - 1];
        if (prev && prev.page === page && isChapterLabel(prev.text)) labels.push({ page, text: prev.text });
      }
      if (!seen.has(hit.i)) {
        seen.add(hit.i);
        openers.push({ page, text: hit.b.text, size: hit.b.size });
      }
      break;
    }
  }
  return openers.length > 0 ? { openers, labels } : null;
}

/**
 * Chooses which outline depth is the chapter tier, and resolves its openers.
 *
 * Today's behaviour, unchanged: when depth 0 (the top-level bookmarks
 * openersFromOutline already uses) looks like a chapter tier, or there's no
 * outline tree to test it against (an older stored plan, or synthetic input
 * that never set outlineEntries), use openersFromOutline exactly as before.
 *
 * Guarded new behaviour: when depth 0 fails the chapter-tier test (a
 * front-matter-heavy top level with the real chapters one level deeper),
 * try each deeper depth in turn and use the first that both looks like a
 * chapter tier AND resolves enough matches to the body text to be usable.
 * Depth-0 entries are then folded back in as H1-level openers too, but only
 * the ones that themselves resolve to visible heading text on their page --
 * a bookmark-only entry ("Title Page", "Copyright Page") never becomes a
 * heading.
 *
 * When NEITHER depth 0 nor any deeper depth passes the chapter-tier test,
 * this falls back to today's unguarded openersFromOutline(input) result at
 * depth 0, byte-identical to main -- the guard only ever changes behaviour
 * when a deeper tier clearly passes. A bad result reached this way is what
 * the plausibility checks (checkDepthOverflow/checkHeadingVolume) are for:
 * they flag it for manual review without this function silently discarding
 * the outline source and falling through to a different one instead.
 */
function resolveOutlineOpeners(input: PlanInput): { result: OpenerResult; depth: number } | null {
  const tree = input.outlineEntries;
  const pageCount = input.pageCount ?? 0;
  const depth0 = (tree ?? []).filter((e) => e.depth === 0);

  if (!tree || tree.length === 0 || looksLikeChapterTier(depth0, pageCount).passes) {
    const found = openersFromOutline(input);
    return found ? { result: found, depth: 0 } : null;
  }

  const byDepth = new Map<number, Array<{ page: number; key: string }>>();
  for (const e of tree) {
    if (e.depth === 0) continue;
    if (!byDepth.has(e.depth)) byDepth.set(e.depth, []);
    byDepth.get(e.depth)!.push({ page: e.page, key: e.key });
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  for (const depth of depths) {
    const candidate = byDepth.get(depth)!;
    if (!looksLikeChapterTier(candidate, pageCount).passes) continue;
    // One shared seen-set: the chapter tier matches first and so has first
    // claim on a block, the depth-0 top-up second -- a block already a
    // chapter opener never also becomes a front-matter opener.
    const seen = new Set<number>();
    const chapterOpeners = matchOutlineTierToBody(input, candidate, seen);
    if (!chapterOpeners || chapterOpeners.openers.length < MIN_OUTLINE_OPENERS) continue;

    const frontMatter = matchOutlineTierToBody(input, depth0, seen);
    const result: OpenerResult = frontMatter
      ? {
          openers: [...frontMatter.openers, ...chapterOpeners.openers].sort((a, b) => a.page - b.page),
          labels: [...frontMatter.labels, ...chapterOpeners.labels].sort((a, b) => a.page - b.page),
        }
      : chapterOpeners;
    return { result, depth };
  }
  const found = openersFromOutline(input);
  return found ? { result: found, depth: 0 } : null;
}

/** (c) The source's own H1s; a label heading hands the opener role to the heading after it. */
function openersFromTaggedH1s(input: PlanInput): OpenerResult | null {
  const hs = input.taggedHeadings;
  const openerIdx = new Set<number>();
  const labelIdx = new Set<number>();
  hs.forEach((h, i) => {
    const next = hs[i + 1];
    if (isChapterLabel(h.text) && next && next.page === h.page && !isChapterLabel(next.text)) {
      labelIdx.add(i);
      openerIdx.add(i + 1);
    } else if (h.level === 1 && !isChapterLabel(h.text)) {
      openerIdx.add(i);
    }
  });
  const openers = [...openerIdx].sort((p, q) => p - q).map((i) => hs[i]);
  if (openers.length < MIN_TAGGED_OPENERS) return null;
  return {
    openers: openers.map((h) => ({ page: h.page, text: h.text, size: h.fontSize })),
    labels: [...labelIdx].sort((p, q) => p - q).map((i) => ({ page: hs[i].page, text: hs[i].text })),
  };
}

/** (d) The largest text cluster at the top of a page, on several pages. */
function openersFromLayout(input: PlanInput): OpenerResult | null {
  if (!(input.bodyFontSize > 0)) return null;
  const minSize = input.bodyFontSize * LAYOUT_OPENER_MIN_RATIO;
  const byPage = new Map<number, TextBlock[]>();
  for (const b of input.blocks) {
    if (!byPage.has(b.page)) byPage.set(b.page, []);
    byPage.get(b.page)!.push(b);
  }
  const candidates: Array<{ page: number; text: string; size: number; label?: TextBlock }> = [];
  for (const page of [...byPage.keys()].sort((p, q) => p - q)) {
    const top = byPage.get(page)!.slice(0, LAYOUT_TOP_BLOCKS);
    const k = top.findIndex((b) => b.size >= minSize);
    if (k < 0) continue;
    const first = top[k];
    if (isChapterLabel(first.text)) {
      const next = byPage.get(page)![k + 1];
      if (next && next.size >= minSize && !isChapterLabel(next.text)) {
        candidates.push({ page, text: next.text, size: next.size, label: first });
      }
      continue;
    }
    candidates.push({ page, text: first.text, size: first.size });
  }
  const cluster = clusterSizes(candidates, (c) => c.size).find((c) => c.length >= MIN_LAYOUT_OPENERS);
  if (!cluster) return null;
  const chosen = [...cluster].sort((p, q) => p.page - q.page);
  return {
    openers: chosen.map(({ page, text, size }) => ({ page, text, size })),
    labels: chosen.filter((c) => c.label).map((c) => ({ page: c.page, text: c.label!.text })),
  };
}

/** Font size to level: from the source's own levels when it has enough
 *  headings, else by rank among the document's heading-sized text. */
function buildSizeLevels(input: PlanInput, others: TaggedHeading[], openerFontSize: number): HeadingPlan['sizeLevels'] {
  const minLevel = CHAPTER_LEVEL + 1;
  if (others.length >= MIN_SOURCE_HEADINGS_FOR_LEVELS) {
    return clusterSizes(others.filter((h) => h.fontSize > 0), (h) => h.fontSize).map((cluster) => {
      const counts = new Map<number, number>();
      for (const h of cluster) {
        const level = Math.min(MAX_LEVEL, Math.max(minLevel, h.level));
        counts.set(level, (counts.get(level) ?? 0) + 1);
      }
      const level = [...counts.entries()].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0];
      return { fontSize: round2(cluster[0].fontSize), level };
    });
  }
  if (!(input.bodyFontSize > 0)) return [];
  const lo = input.bodyFontSize * HEADING_MIN_RATIO;
  const hi = openerFontSize > 0 ? openerFontSize * OPENER_SIZE_FRACTION : Infinity;
  const sized = input.blocks.filter((b) => b.size >= lo && b.size < hi);
  return clusterSizes(sized, (b) => b.size)
    .filter((c) => c.length >= 2)
    .map((c, rank) => ({ fontSize: round2(c[0].size), level: Math.min(MAX_LEVEL, minLevel + rank) }));
}

export function buildHeadingPlan(input: PlanInput): HeadingPlan {
  let source: HeadingPlanSource = 'none';
  let chapterTierDepth = 0;
  const contentsFromLayout = input.contentsFromLayout === true;
  let found: OpenerResult | null = contentsFromLayout ? null : openersFromContents(input);
  if (found) source = 'contents';
  else {
    const outlineResolved = resolveOutlineOpeners(input);
    if (outlineResolved) {
      found = outlineResolved.result;
      source = 'outline';
      chapterTierDepth = outlineResolved.depth;
    } else if ((found = openersFromTaggedH1s(input))) source = 'tagged-h1';
    else if (contentsFromLayout && (found = openersFromContents(input))) source = 'contents-layout';
    else if ((found = openersFromLayout(input))) source = 'layout';
  }
  const openers = [...(found?.openers ?? [])];
  const labels = found?.labels ?? [];
  // Front matter: an untagged Contents read from its layout lists the
  // chapters, not itself, so its own "Contents" title would lose the H1 a
  // layout-based plan gave it (QC T5). Keep it as an opener.
  if (source === 'contents-layout') {
    const title = input.blocks.find((b) => b.page <= input.contentsLastPage && CONTENTS_TITLE.test(b.text));
    if (title && !openers.some((o) => o.page === title.page)) {
      openers.push({ page: title.page, text: title.text, size: title.size });
      openers.sort((a, b) => a.page - b.page);
    }
  }

  const openerKeys = openers.map((o) => ({ page: o.page, key: headingKey(o.text) }));
  const labelKeys = labels.map((l) => ({ page: l.page, key: headingKey(l.text) }));
  const isIn = (list: PlanEntry[], page: number, key: string) => list.some((e) => e.page === page && keysMatch(e.key, key));
  const kept = input.taggedHeadings.filter((h) => {
    const key = headingKey(h.text);
    return key && !isIn(openerKeys, h.page, key) && !isIn(labelKeys, h.page, key);
  });
  // The publisher's top-level bookmarks sit above the source's own H1s when
  // those H1s are not the bookmarked chapters (parts over chapters): the
  // source's levels then move down one, so its H1s become H2 rather than
  // merging with its H2s.
  const shift = source === 'outline' && kept.some((h) => h.level === 1) ? 1 : 0;
  const others = kept.map((h) => (shift ? { ...h, level: Math.min(MAX_LEVEL, h.level + shift) } : h));
  const openerFontSize = round2(median(openers.map((o) => o.size).filter((s) => s > 0)));

  return {
    version: HEADING_PLAN_VERSION,
    source,
    chapterLevel: CHAPTER_LEVEL,
    bodyFontSize: round2(input.bodyFontSize),
    openerFontSize,
    openers: openerKeys.filter((e) => e.key),
    labels: labelKeys.filter((e) => e.key),
    sourceHeadings: others.slice(0, MAX_SOURCE_HEADING_ENTRIES).map((h) => ({
      page: h.page,
      key: headingKey(h.text),
      level: Math.min(MAX_LEVEL, Math.max(CHAPTER_LEVEL + 1, h.level)),
    })),
    sizeLevels: buildSizeLevels(input, others, openerFontSize),
    sourceHasOutline: input.sourceHasOutline ?? (input.outlineTop?.length ?? 0) > 0,
    outlineEntries: input.outlineEntries,
    chapterTierDepth,
  };
}

export type PlannedLevel =
  | { kind: 'opener'; level: number }
  | { kind: 'label' }
  | { kind: 'source' | 'size'; level: number };

/**
 * What the plan says one heading (or heading candidate) should be. Null when
 * the plan has nothing to say (no text, no size): the caller leaves it alone.
 * `skipOpeners` gives the level an element would have if it were not its
 * page's opener -- for a second element that also matches the one opener.
 */
export function plannedLevel(
  plan: HeadingPlan,
  h: { page: number; text: string; fontSize: number },
  opts: { skipOpeners?: boolean } = {},
): PlannedLevel | null {
  const key = headingKey(h.text);
  if (!key) return null;
  const variants = keyVariants(key);
  const on = (e: PlanEntry) => e.page === h.page && variants.some((k) => keysMatch(e.key, k));
  if (plan.labels.some(on) && isChapterLabel(h.text)) return { kind: 'label' };
  if (!opts.skipOpeners && plan.openers.some(on)) return { kind: 'opener', level: plan.chapterLevel };
  const src = plan.sourceHeadings.find(on);
  if (src) return { kind: 'source', level: src.level };
  if (!(h.fontSize > 0)) return null;
  const below = plan.chapterLevel + 1;
  if (plan.openerFontSize > 0 && h.fontSize >= plan.openerFontSize * OPENER_SIZE_FRACTION) return { kind: 'size', level: below };
  const exact = plan.sizeLevels.find((s) => Math.abs(s.fontSize - h.fontSize) <= SIZE_TOLERANCE_PT);
  if (exact) return { kind: 'size', level: exact.level };
  // Between known sizes: the level of the nearest larger size; smaller than
  // all of them: one below the smallest.
  const larger = plan.sizeLevels.filter((s) => s.fontSize > h.fontSize);
  if (larger.length > 0) return { kind: 'size', level: larger[larger.length - 1].level };
  const smallest = plan.sizeLevels[plan.sizeLevels.length - 1];
  return { kind: 'size', level: smallest ? Math.min(MAX_LEVEL, smallest.level + 1) : below };
}

/**
 * How closely an element's text matches its page's opener entry: 2 for the
 * same key, 1 for a prefix match (including one only after a leading chapter
 * label is stripped), 0 for none. Ranks elements that all claim one opener.
 */
export function openerMatchQuality(plan: HeadingPlan, h: { page: number; text: string }): 0 | 1 | 2 {
  const key = headingKey(h.text);
  if (!key) return 0;
  const entries = plan.openers.filter((e) => e.page === h.page);
  if (entries.some((e) => e.key === key)) return 2;
  const variants = keyVariants(key);
  return entries.some((e) => variants.some((k) => keysMatch(e.key, k))) ? 1 : 0;
}

// ─── Plausibility checks ───────────────────────────────────────────────────
// Neither check changes what the plan applies -- both are read-only, run
// after the fact against the plan's own output, and only ever raise a flag
// for a human to look at. Never silently cap a level or drop a heading.

export interface DepthOverflowCheck {
  fires: boolean;
  maxLevelUsed: number;
  /** -1 when there's no outline at all to compare against -- the check
   *  never fires in that case (maxOutlineDepth stays -1 too). Diagnostic
   *  only: this document-wide ceiling does not gate `fires` -- see the
   *  function doc comment for why. */
  maxAllowedLevel: number;
  maxOutlineDepth: number;
  /** The page of the outline entry a real heading contradicted, set only
   *  when fires is true. */
  contradictingPage?: number;
}

/**
 * Fires when a real tagged heading contradicts what the document's own
 * outline says about that SAME bookmarked item -- not merely because the
 * heading structure nests deeper than the outline bothers to bookmark.
 * A bookmark tree that stops at H2 while the body genuinely nests H3s
 * underneath (QC Q2: a two-tier outline, chapter + one sub-level, over
 * real chapter/section/subsection content) is normal -- most outlines
 * bookmark chapters plus one sub-level, not every subsection, and flagging
 * that penalizes every well-formed title whose table of contents is
 * coarser than its body. What DOES contradict the outline is a heading
 * that matches a specific bookmarked item (same page, same title key) but
 * at a level other than that bookmark's own depth implies -- e.g. an
 * outline entry nested one level under the chapter tier whose own page
 * carries a heading tagged at the chapter level itself, or vice versa.
 * Skipped entirely when there's no outline at all -- nothing to compare
 * against, so this check has nothing to say.
 *
 * Matching, per heading: gather every same-page outline entry; prefer an
 * exact key match over a variant match (two same-page bookmarks can share
 * a normalizable prefix -- "Heading 1" vs "Heading 10" both clear
 * MIN_PREFIX_MATCH_CHARS -- and only the exact one is really this
 * heading's own entry); apply keyVariants to BOTH the entry's key and the
 * heading's key (a bookmark and its heading can disagree on whether a
 * leading chapter/section label is part of the title at all -- "Chapter 3
 * Rivers" vs plain "Rivers" -- the same mismatch `matchOutlineEntry` in
 * heading-plan-writer.ts already strips for both sides). More than one
 * entry can equally match (same title at different depths, e.g. a chapter
 * and its identically-named lone section): fire only when NONE of the
 * equally-matching entries imply the heading's actual level, never just
 * because the first one found doesn't.
 *
 * Known limitation, not fixed here (deferred -- see PR description): this
 * match needs the heading's REAL title and page. `getHeadingsOnly` only
 * resolves real text when a heading's `/K` is a literal PDFString; for the
 * far more common MCID/MCR-referenced heading it reports a synthetic
 * placeholder ("Heading N"), which this function also can't tell apart
 * from a title that genuinely happens to read that way, and its
 * `pageNumber` inherits from the nearest ancestor with its own `/Pg` when
 * the heading node has none, which need not be the page its real content
 * renders on. Fixing either needs real-text/real-page resolution inside
 * `structureAnalyzerService` itself, shared by several other checks --
 * too wide a blast radius for this function to take on unilaterally.
 * Until then, a heading with a placeholder or wrong-page title simply
 * won't match anything here, so it is never flagged by this path (the
 * aggregate-volume check does not depend on title/page and is unaffected).
 */
export function checkDepthOverflow(plan: HeadingPlan, taggedHeadings: SourceHeadingEntry[]): DepthOverflowCheck {
  const depths = (plan.outlineEntries ?? []).map((e) => e.depth);
  // A loop, not Math.max(...depths): a large outline (tens of thousands of
  // bookmarks) can exceed the engine's call-argument-count limit via spread.
  const rawMaxDepth = depths.reduce((max, d) => Math.max(max, d), -1);
  const maxOutlineDepth = depths.length > 0 ? rawMaxDepth - (plan.chapterTierDepth ?? 0) : -1;
  const maxLevelUsed = taggedHeadings.reduce((max, h) => Math.max(max, h.level), 0);
  if (maxOutlineDepth < 0) {
    return { fires: false, maxLevelUsed, maxAllowedLevel: -1, maxOutlineDepth: -1 };
  }
  const maxAllowedLevel = plan.chapterLevel + maxOutlineDepth;

  // Indexed once, not filtered per heading: outlines can have tens of
  // thousands of bookmarks, and this runs once per real tagged heading.
  const entriesByPage = new Map<number, OutlineTreeEntry[]>();
  for (const e of plan.outlineEntries ?? []) {
    if (!entriesByPage.has(e.page)) entriesByPage.set(e.page, []);
    entriesByPage.get(e.page)!.push(e);
  }

  for (const h of taggedHeadings) {
    if (!h.key) continue; // No real title to match against anything.
    const onSamePage = entriesByPage.get(h.page);
    if (!onSamePage || onSamePage.length === 0) continue;
    const headingVariants = keyVariants(h.key);
    const exact = onSamePage.filter((e) => e.key === h.key);
    const variant =
      exact.length > 0
        ? []
        : onSamePage.filter((e) => keyVariants(e.key).some((ev) => headingVariants.some((hv) => keysMatch(ev, hv))));
    const matches = exact.length > 0 ? exact : variant;
    if (matches.length === 0) continue;
    const impliedLevels = matches
      .map((e) => e.depth - (plan.chapterTierDepth ?? 0))
      // Entries above the chosen chapter tier have no level of their own in
      // this scheme (chapterLevel is the tier's floor) -- not modeled, so
      // not evidence either way for this heading.
      .filter((relativeDepth) => relativeDepth >= 0)
      .map((relativeDepth) => plan.chapterLevel + relativeDepth);
    if (impliedLevels.length === 0) continue;
    if (!impliedLevels.includes(h.level)) {
      return { fires: true, maxLevelUsed, maxAllowedLevel, maxOutlineDepth, contradictingPage: h.page };
    }
  }
  return { fires: false, maxLevelUsed, maxAllowedLevel, maxOutlineDepth };
}

export interface HeadingVolumeCheck {
  fires: boolean;
  headingsPerOpener: number;
  openerCount: number;
  totalHeadings: number;
  threshold: number;
}

/**
 * Fires when the plan's output averages far more headings per matched
 * chapter opener than a real chapter plausibly holds. Threshold justified
 * from measured good-case titles, not fit to any one document: a
 * contents-sourced title with one opener per real chapter ran about 5
 * headings/opener; an outline-sourced title with a genuinely deep but real
 * per-chapter-and-section structure ran about 23/opener. 75 leaves both
 * generous headroom while still catching the failure this exists for -- an
 * outline-sourced title whose matched openers are coarser than its real
 * chapters, so each opener's bucket actually spans several chapters' worth
 * of headings (observed on exactly that failure mode: ~170/opener).
 * Per-opener, not per-page: the two titles above have nearly identical
 * per-page heading density despite a 4x difference in per-opener volume --
 * this failure is about headings concentrating inside too-wide buckets,
 * which per-page density hides and per-opener volume catches directly.
 */
const HEADINGS_PER_OPENER_THRESHOLD = 75;

export function checkHeadingVolume(openerCount: number, totalHeadings: number): HeadingVolumeCheck {
  const headingsPerOpener = openerCount > 0 ? totalHeadings / openerCount : 0;
  return {
    fires: openerCount > 0 && headingsPerOpener > HEADINGS_PER_OPENER_THRESHOLD,
    headingsPerOpener,
    openerCount,
    totalHeadings,
    threshold: HEADINGS_PER_OPENER_THRESHOLD,
  };
}

export interface HeadingPlanPlausibilityResult {
  depthOverflow: DepthOverflowCheck;
  headingVolume: HeadingVolumeCheck;
  anyFired: boolean;
}

/** Runs both plausibility checks against the plan's actual applied output:
 *  `taggedHeadings` is every real tagged (page, title key, level) heading
 *  after applying the plan (and heading-tag promotion), not anything
 *  derived from the plan alone. `openerCount` is plan.openers.length. */
export function evaluateHeadingPlanPlausibility(
  plan: HeadingPlan,
  taggedHeadings: SourceHeadingEntry[],
  openerCount: number,
): HeadingPlanPlausibilityResult {
  const depthOverflow = checkDepthOverflow(plan, taggedHeadings);
  const headingVolume = checkHeadingVolume(openerCount, taggedHeadings.length);
  return { depthOverflow, headingVolume, anyFired: depthOverflow.fires || headingVolume.fires };
}
