import type { BBox, CanonicalZoneType } from '../types';

// Seam C — §3.2 Role → PDF tag mapping (+ heading-level inference).
//
// There is no central role→tag map in the codebase today — the write-path emits
// literal tag strings per call site. This is the one place the 11 detector classes
// become PDF structure tags.
//
// Two classes need more than a static map:
//   · section-header → the detector has a SINGLE header class; it does not tell
//     you H1 vs H3. `inferHeadingLevels` derives the level (§3.2).
//   · table / list-item → the map yields the container role; the child grid
//     (TR/TH/TD) and list wrapping (L>LI>LBody) are built in hierarchy assembly
//     (Phase 2), flagged here via `tableCell` / `listItem`.
//
// header / footer map to Artifact — pagination furniture, NOT a StructElem, so
// they never enter the /K reading flow even though they carry a readingOrder.

export type PdfTag =
  | 'P'
  | 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6'
  | 'Table'
  | 'Figure'
  | 'Caption'
  | 'Note'
  | 'L' | 'LI'
  | 'TOC' | 'TOCI'
  | 'Formula'
  | 'Artifact';

export interface TagMapping {
  tag: PdfTag;
  /** section-header — the concrete Hn is resolved by inferHeadingLevels. */
  isHeading?: boolean;
  /** header/footer — a pagination Artifact, excluded from the /K structure flow. */
  isArtifact?: boolean;
  /** list-item — wrapped under an L (with LBody) during hierarchy assembly. */
  listItem?: boolean;
  /** table — expands to TR/TH/TD during hierarchy assembly. */
  tableCell?: boolean;
}

const ROLE_MAP: Record<CanonicalZoneType, TagMapping> = {
  paragraph: { tag: 'P' },
  // Placeholder level; the real Hn comes from inferHeadingLevels.
  'section-header': { tag: 'H1', isHeading: true },
  table: { tag: 'Table', tableCell: true },
  figure: { tag: 'Figure' },
  caption: { tag: 'Caption' },
  footnote: { tag: 'Note' },
  header: { tag: 'Artifact', isArtifact: true },
  footer: { tag: 'Artifact', isArtifact: true },
  'list-item': { tag: 'LI', listItem: true },
  toci: { tag: 'TOCI' },
  formula: { tag: 'Formula' },
};

/** Map a canonical detector class to its PDF structure tag + assembly flags. */
export function canonicalToTag(zoneType: CanonicalZoneType): TagMapping {
  return ROLE_MAP[zoneType];
}

/** Compose the concrete heading tag (H1..H6) from an inferred 1..6 level. */
export function headingTag(level: number): PdfTag {
  const clamped = Math.min(6, Math.max(1, Math.round(level)));
  return (`H${clamped}`) as PdfTag;
}

export interface HeadingLevelConfig {
  /**
   * Relative height drop (fraction of a band's tallest height) that opens the
   * next heading band. 0.15 ⇒ a header ≥15% shorter than the band top is the
   * next band down.
   */
  tol: number;
  maxLevel: number;
  /**
   * A page-opening header's height, as a multiple of the book's own
   * chapter-title size, above which the page is a part-size candidate.
   * Measured on Q1 (2026-12-23): the 3 known part-opener pages run ~3.57x
   * their book's chapter-title band; 2.5 leaves headroom either side.
   */
  partSizeRatio: number;
  /**
   * A page's own text density, as a fraction of the book's median page
   * density, at or below which the page counts as sparse (a divider page
   * with little or no body text). Measured on Q1: part-opener pages ran
   * roughly 0.1-0.2x the book's median; 0.2 leaves headroom.
   */
  partSparsityRatio: number;
  /**
   * Minimum occurrence count for a page-opener height band to count as the
   * book's own chapter-title tier, rather than a one-off anomaly (e.g. a
   * single oversized drop-cap on an otherwise ordinary page).
   */
  minRecurrence: number;
}

export const DEFAULT_HEADING_CONFIG: HeadingLevelConfig = {
  tol: 0.15,
  maxLevel: 6,
  partSizeRatio: 2.5,
  partSparsityRatio: 0.2,
  minRecurrence: 2,
};

/** One section-header zone, as inferHeadingLevels needs it. */
export interface HeadingZone {
  bbox: BBox;
  pageNumber: number;
  /**
   * Optional short heading text (e.g. for a "Part"/"Part One"-style prefix
   * match, case-insensitive). Not wired from the real zone-detector pipeline
   * today -- DetectedZone carries no text, only bbox/zoneType/confidence --
   * so real callers pass undefined and part detection falls back to the
   * size+sparsity signals alone (already sufficient on Q1's measured data).
   */
  labelText?: string;
}

export interface HeadingLevelResult {
  /** Levels aligned to the input order (`levels[i]` for `headers[i]`). */
  levels: number[];
  /** Whether any header was classified as a part-opener. */
  hasParts: boolean;
  /**
   * Every heading whose level the H6 cap affected when parts were found --
   * the non-anchor population is shifted down one level to make room for
   * part/front/back-matter anchors above it, and a heading already at the
   * old ceiling has nowhere left to go but H6 (see inferHeadingLevels's own
   * doc comment). Only possible when `hasParts`; empty otherwise.
   */
  cappedHeadings: Array<{ index: number; pageNumber: number; from: number; to: number }>;
}

/** Relative-tolerance height clustering (tallest = band 1). */
function clusterBands(heights: number[], tol: number): Array<{ height: number; count: number }> {
  if (heights.length === 0) return [];
  const sortedDesc = [...heights].sort((a, b) => b - a);
  const bands: Array<{ height: number; count: number }> = [];
  let bandTop = sortedDesc[0];
  let count = 0;
  for (const h of sortedDesc) {
    if (count > 0 && bandTop - h > tol * bandTop) {
      bands.push({ height: bandTop, count });
      bandTop = h;
      count = 0;
    }
    count++;
  }
  bands.push({ height: bandTop, count });
  return bands;
}

/** The tallest height band that recurs at least `minRecurrence` times, or null if none does. */
function largestRecurringBand(heights: number[], tol: number, minRecurrence: number): number | null {
  const recurring = clusterBands(heights, tol).filter((b) => b.count >= minRecurrence);
  if (recurring.length === 0) return null;
  return Math.max(...recurring.map((b) => b.height));
}

/**
 * The pre-2026-12-23 level-inference algorithm, byte-for-byte: cluster
 * distinct heights into bands by relative tolerance (tallest = band 1), then
 * walk headers in reading order clamping each to at most `previous + 1`
 * (PDF/UA 7.4.2 -- no skipped levels, first heading is always H1). Kept
 * as-is and reused (not replaced) by `inferHeadingLevels` below, per the
 * approved minimal-change design: a no-parts document gets this function's
 * output completely unchanged; a has-parts document re-runs it once on just
 * the non-anchor remainder.
 */
function legacyHeightClampLevels(headers: Array<{ bbox: BBox }>, config: HeadingLevelConfig): number[] {
  if (headers.length === 0) return [];

  const uniqueDesc = [...new Set(headers.map((h) => h.bbox.h))].sort((a, b) => b - a);
  const heightToLevel = new Map<number, number>();
  let level = 1;
  let bandTop = uniqueDesc[0];
  for (const h of uniqueDesc) {
    if (bandTop - h > config.tol * bandTop) {
      level = Math.min(level + 1, config.maxLevel);
      bandTop = h;
    }
    heightToLevel.set(h, level);
  }

  let prev = 0;
  return headers.map((h) => {
    const raw = heightToLevel.get(h.bbox.h) as number;
    const lvl = Math.max(1, Math.min(raw, prev + 1));
    prev = lvl;
    return lvl;
  });
}

/**
 * The non-anchor remainder's own level, pre-shift, banded from only the
 * remainder's own heights (so its own tallest band is level 1, same as
 * `legacyHeightClampLevels` would compute for any document) but clamped in
 * the FULL, true reading order, resetting the no-skip clamp's `prev` to 0 at
 * every anchor -- not run on the filtered remainder in isolation. An anchor
 * (always level 1, part or front/back matter) sits between two remainder
 * headings as often as not; a remainder heading right after one must clamp
 * relative to the anchor's own level, not to some earlier, non-adjacent
 * remainder heading the isolated-subsequence clamp would otherwise still be
 * "remembering" -- confirmed via a real counterexample (two part-adjacent
 * anchors sharing the document's tallest band with a shallower heading
 * between them): clamping the remainder in isolation let a heading right
 * after an anchor skip a level in the final, shifted sequence.
 */
function remainderLevelsAcrossAnchors(
  headers: Array<{ bbox: BBox }>,
  isAnchor: boolean[],
  config: HeadingLevelConfig,
): number[] {
  const remainderHeights = headers.filter((_, i) => !isAnchor[i]).map((h) => h.bbox.h);
  if (remainderHeights.length === 0) return [];

  const uniqueDesc = [...new Set(remainderHeights)].sort((a, b) => b - a);
  const heightToLevel = new Map<number, number>();
  let level = 1;
  let bandTop = uniqueDesc[0];
  for (const h of uniqueDesc) {
    if (bandTop - h > config.tol * bandTop) {
      level = Math.min(level + 1, config.maxLevel);
      bandTop = h;
    }
    heightToLevel.set(h, level);
  }

  const levels: number[] = [];
  let prev = 0;
  for (let i = 0; i < headers.length; i++) {
    if (isAnchor[i]) { prev = 0; continue; }
    const raw = heightToLevel.get(headers[i].bbox.h) as number;
    const lvl = Math.max(1, Math.min(raw, prev + 1));
    levels.push(lvl);
    prev = lvl;
  }
  return levels;
}

/**
 * Infer a heading level (1..6) per section-header zone.
 *
 * Minimal-change design (approved 2026-12-23, after an earlier size-based
 * rewrite that replaced reading order entirely was measured and found to
 * produce a systemic, unexplainable depth collapse on Q2 -- see PR history):
 * this keeps `legacyHeightClampLevels` (the pre-existing algorithm) UNCHANGED
 * and adds only part detection on top of it.
 *
 * No parts found -> `levels` is `legacyHeightClampLevels`'s output over the
 * full header list, completely unchanged (byte-identical to main; Q2 has no
 * parts and must come out exactly 8/87/176/0/0/0, no skips).
 *
 * Parts found -> a page-opening header (the first header on its page, in
 * reading order) is a part-opener when its own page is sparse
 * (`partSparsityRatio` of the book's median page density) AND either (a) its
 * height matches a RECURRING band among sparse page-openers specifically
 * (same `minRecurrence` gate as chapter-title size) that is itself
 * `partSizeRatio` times the chapter-title size, or (b) its `labelText`
 * starts with "part" (case-insensitive: "Part", "Part One", "Part I", etc).
 * The recurrence requirement in (a) is load-bearing: a one-off sparse+
 * oversized page (a title page, typically set in a huge lonely font on an
 * otherwise blank page) satisfies a per-instance size check just as well as
 * a genuine part-divider template would -- measured false-positive on Q2's
 * own title page during development. A book with exactly one real part and
 * no recurring part template still needs (b), the label match, since
 * recurrence alone can't tell a lone part from a lone title page. The
 * chapter-title size itself is the largest recurring band among
 * page-opening headers on NON-sparse pages only -- part-openers are
 * themselves recurring page-openers (and the largest ones), so without this
 * exclusion the chapter-title size calculation would converge on the part
 * tier instead.
 *
 * Every part-opener is pinned to H1. So is every header the UNCHANGED legacy
 * algorithm (run once over the FULL header list, exactly as the no-parts
 * case does) already calls level 1 but that isn't a part -- a front or back
 * matter section's own title, which, like a part, is always the tallest
 * thing in its local context, so the legacy clamp already puts it at its own
 * top level without any extra detection needed. (This also keeps a title
 * page -- itself legacy-level-1 but neither a part nor really a "section" --
 * pinned to H1 unchanged, same as main does today; not reclassifying it is
 * the deliberate minimal-change choice, not an oversight.)
 *
 * Everything else -- the book's real body: chapters and their own cascading
 * subheadings -- is NOT simply "legacy level + 1". It is the legacy
 * algorithm's own banding, recomputed from only that non-anchor remainder's
 * heights (so the remainder's own tallest band becomes ITS level 1, same as
 * the legacy algorithm does for any document), but clamped in the FULL true
 * reading order rather than on the remainder in isolation -- the no-skip
 * clamp's `prev` resets to 0 at every anchor, so a remainder heading right
 * after one clamps relative to the anchor's own level, not to some earlier,
 * non-adjacent remainder heading (see `remainderLevelsAcrossAnchors`; fixed
 * after a real counterexample showed the isolated-subsequence version could
 * let a heading right after an anchor skip a level in the final sequence).
 * Every resulting level is then shifted down by one and capped at
 * `maxLevel` -- "same clamp, starting at H2" (a chapter-opener's own
 * remainder level is always 1, being the remainder's tallest band, so it
 * always lands on H2 after the shift, regardless of where the anchors sit).
 * Every heading the H6 cap actually affects (its shifted level would have
 * exceeded 6) is reported in `cappedHeadings`, by page.
 *
 * `pageDensity` (a page-number -> density map, density being any consistent
 * proxy for "how much text is on this page" -- a character count or a glyph-
 * box count both work) drives the sparsity signal. Without it (undefined),
 * every page is treated as infinitely dense, so hasParts always resolves to
 * false -- a safe default: no part false-positives when a caller hasn't
 * wired real page-density data, at the cost of never detecting real parts
 * either, until it is wired.
 *
 * Known, flagged limitations (unchanged from the size-based design's own
 * analysis, still true here since part/anchor classification is otherwise
 * the same logic): a front/back-matter title set at a visibly different size
 * than the chapter-title band won't be recognized by the legacy algorithm as
 * level 1 either, so it falls into the shifted "everything else" population
 * instead of staying at H1; back matter past the end of the book's last part
 * is not specially detected (it shares the legacy clamp's own treatment of
 * "whatever comes after a part/chapter," which may or may not already put it
 * at level 1 depending on its own height). Both need the heading's own text
 * to resolve properly, which no real caller wires today (see `labelText`'s
 * own doc comment); `p. 348`'s own 12pt heading (PR #1117) is deliberately
 * left as a follow-up, not addressed by this change.
 */
export function inferHeadingLevels(
  headers: HeadingZone[],
  pageDensity?: ReadonlyMap<number, number>,
  config: HeadingLevelConfig = DEFAULT_HEADING_CONFIG,
): HeadingLevelResult {
  if (headers.length === 0) return { levels: [], hasParts: false, cappedHeadings: [] };

  // Page-opener: the first header encountered (in reading order) on its page.
  const seenPages = new Set<number>();
  const isPageOpener = headers.map((h) => {
    if (seenPages.has(h.pageNumber)) return false;
    seenPages.add(h.pageNumber);
    return true;
  });

  // Sparsity, relative to the book's own median page density. No density
  // data -> every page reads as infinitely dense (never sparse), so part
  // detection safely degrades to "no parts" rather than false-positiving.
  const densityOf = (pageNumber: number): number => pageDensity?.get(pageNumber) ?? Number.POSITIVE_INFINITY;
  const allDensities = pageDensity ? [...pageDensity.values()].sort((a, b) => a - b) : [];
  const median = allDensities.length > 0 ? allDensities[Math.floor(allDensities.length / 2)] : Number.POSITIVE_INFINITY;
  const sparsityThreshold = config.partSparsityRatio * median;
  // `pageDensity == null` is handled explicitly: Infinity <= Infinity is true
  // in JS, so without this guard every page would read as "sparse" once both
  // densityOf's default and the no-data median collapse to Infinity --
  // exactly backwards from the documented intent (no data -> never sparse).
  const isSparsePage = (pageNumber: number): boolean => pageDensity != null && densityOf(pageNumber) <= sparsityThreshold;

  // Chapter-title size: largest recurring band among NON-sparse page-openers
  // only -- excludes the part tier's own page-openers (see doc comment above).
  const nonSparseOpenerHeights = headers
    .filter((h, i) => isPageOpener[i] && !isSparsePage(h.pageNumber))
    .map((h) => h.bbox.h);
  const chapterTitleSize = largestRecurringBand(nonSparseOpenerHeights, config.tol, config.minRecurrence);

  // Part-tier size: largest recurring band among SPARSE page-openers. Without
  // this, a one-off sparse+oversized page (a title page, say) would pass the
  // size test below just as readily as a genuinely recurring part-divider
  // template -- measured false-positive on a real title page's own sparse,
  // oversized heading. Requiring recurrence here (same `minRecurrence` gate
  // as chapterTitleSize) excludes a one-off; a real part-divider in a book
  // with only one part still needs its own labelText match instead (see
  // isPartLabel below), since recurrence alone can't tell a lone part from a
  // lone title page.
  const sparseOpenerHeights = headers
    .filter((h, i) => isPageOpener[i] && isSparsePage(h.pageNumber))
    .map((h) => h.bbox.h);
  const partTierSize = largestRecurringBand(sparseOpenerHeights, config.tol, config.minRecurrence);

  const isPartLabel = (text?: string): boolean => !!text && /^part\b/i.test(text.trim());

  const isPart: boolean[] = headers.map((h, i) => {
    if (!isPageOpener[i]) return false;
    const sparse = isSparsePage(h.pageNumber);
    const recurringPartSize = partTierSize != null
      && Math.abs(h.bbox.h - partTierSize) <= config.tol * partTierSize
      && partTierSize >= config.partSizeRatio * (chapterTitleSize ?? 0);
    const oversizedInstance = chapterTitleSize != null && h.bbox.h >= config.partSizeRatio * chapterTitleSize;
    return sparse && ((recurringPartSize && oversizedInstance) || isPartLabel(h.labelText));
  });
  const hasParts = isPart.some(Boolean);

  const legacyLevels = legacyHeightClampLevels(headers.map((h) => ({ bbox: h.bbox })), config);

  if (!hasParts) {
    return { levels: legacyLevels, hasParts: false, cappedHeadings: [] };
  }

  // Anchors: every part-opener, plus every header the unchanged legacy
  // algorithm already calls level 1 that isn't a part (front/back matter --
  // see doc comment). A genuine part-opener is, by construction, always the
  // tallest thing in the document, so it is always legacy-level-1 too; this
  // check never actually conflicts with `isPart`, it only ever ADDS the
  // front/back-matter (and title-page) headers isPart alone wouldn't catch.
  const isAnchor = headers.map((_, i) => isPart[i] || legacyLevels[i] === 1);

  const restIndices = headers.map((_, i) => i).filter((i) => !isAnchor[i]);
  const restLevels = remainderLevelsAcrossAnchors(headers, isAnchor, config);
  const restLevelByIndex = new Map<number, number>();
  restIndices.forEach((origIndex, j) => restLevelByIndex.set(origIndex, restLevels[j]));

  const cappedHeadings: HeadingLevelResult['cappedHeadings'] = [];
  const levels = headers.map((h, i) => {
    if (isAnchor[i]) return 1;
    const shifted = (restLevelByIndex.get(i) as number) + 1;
    const capped = Math.min(shifted, config.maxLevel);
    if (capped !== shifted) {
      cappedHeadings.push({ index: i, pageNumber: h.pageNumber, from: shifted, to: capped });
    }
    return capped;
  });

  return { levels, hasParts: true, cappedHeadings };
}
