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

/** (a) Contents rows matched, in order, to large blocks after the Contents. */
function openersFromContents(input: PlanInput): OpenerResult | null {
  if (input.contentsRows.length < MIN_CONTENTS_ROWS) return null;
  const minSize = input.bodyFontSize * HEADING_MIN_RATIO;
  const indexed = input.blocks.map((b, i) => ({ b, i }));
  const candidates = indexed.filter(({ b }) => b.page > input.contentsLastPage && b.size >= minSize);
  const matched: Array<{ b: TextBlock; i: number }> = [];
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
    const prev = input.blocks[m.i - 1];
    if (prev && prev.page === m.b.page && CHAPTER_LABEL.test(prev.text)) labels.push({ page: prev.page, text: prev.text });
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
      if (CHAPTER_LABEL.test(hit.b.text)) {
        const next = onPage[k + 1];
        if (!next || next.b.size < minSize || CHAPTER_LABEL.test(next.b.text)) break;
        labels.push({ page, text: hit.b.text });
        hit = next;
      } else {
        const prev = input.blocks[hit.i - 1];
        if (prev && prev.page === page && CHAPTER_LABEL.test(prev.text)) labels.push({ page, text: prev.text });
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

/** (c) The source's own H1s; a label heading hands the opener role to the heading after it. */
function openersFromTaggedH1s(input: PlanInput): OpenerResult | null {
  const hs = input.taggedHeadings;
  const openerIdx = new Set<number>();
  const labelIdx = new Set<number>();
  hs.forEach((h, i) => {
    const next = hs[i + 1];
    if (CHAPTER_LABEL.test(h.text) && next && next.page === h.page && !CHAPTER_LABEL.test(next.text)) {
      labelIdx.add(i);
      openerIdx.add(i + 1);
    } else if (h.level === 1 && !CHAPTER_LABEL.test(h.text)) {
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
    if (CHAPTER_LABEL.test(first.text)) {
      const next = byPage.get(page)![k + 1];
      if (next && next.size >= minSize && !CHAPTER_LABEL.test(next.text)) {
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
  const contentsFromLayout = input.contentsFromLayout === true;
  let found: OpenerResult | null = contentsFromLayout ? null : openersFromContents(input);
  if (found) source = 'contents';
  else if ((found = openersFromOutline(input))) source = 'outline';
  else if ((found = openersFromTaggedH1s(input))) source = 'tagged-h1';
  else if (contentsFromLayout && (found = openersFromContents(input))) source = 'contents-layout';
  else if ((found = openersFromLayout(input))) source = 'layout';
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
  if (plan.labels.some(on) && CHAPTER_LABEL.test(h.text)) return { kind: 'label' };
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
