import { describe, it, expect } from 'vitest';
import {
  canonicalToTag,
  headingTag,
  inferHeadingLevels,
  type HeadingZone,
} from '../../../../../src/services/zone-extractor/seam-c/canonical-to-tag';
import type { CanonicalZoneType } from '../../../../../src/services/zone-extractor/types';

const H = (pageNumber: number, h: number, extra: Partial<HeadingZone> = {}): HeadingZone => ({
  bbox: { x: 0, y: 0, w: 100, h },
  pageNumber,
  ...extra,
});

/**
 * main's own `inferHeadingLevels`, copied verbatim (checked 2026-12-23) as an
 * independent reference, NOT imported from production code -- this is the
 * enforcement half of the "no parts -> byte-identical to main" claim: if
 * `legacyHeightClampLevels` (the production copy this file's own
 * `inferHeadingLevels` now wraps) ever drifts from this, the parity tests
 * below catch it, rather than relying on a one-time manual diff.
 */
function mainInferHeadingLevels(
  headers: Array<{ bbox: { h: number } }>,
  config: { tol: number; maxLevel: number } = { tol: 0.15, maxLevel: 6 },
): number[] {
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

/** Deterministic PRNG (mulberry32) -- reproducible across runs, no flakiness. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('canonicalToTag', () => {
  it('maps the plain block roles to their PDF tags', () => {
    expect(canonicalToTag('paragraph').tag).toBe('P');
    expect(canonicalToTag('figure').tag).toBe('Figure');
    expect(canonicalToTag('caption').tag).toBe('Caption');
    expect(canonicalToTag('footnote').tag).toBe('Note');
    expect(canonicalToTag('toci').tag).toBe('TOCI');
    expect(canonicalToTag('formula').tag).toBe('Formula');
  });

  it('flags section-header as a heading (level resolved separately)', () => {
    const m = canonicalToTag('section-header');
    expect(m.isHeading).toBe(true);
    expect(m.tag).toMatch(/^H[1-6]$/);
  });

  it('maps header and footer to a pagination Artifact, out of the /K flow', () => {
    for (const t of ['header', 'footer'] as CanonicalZoneType[]) {
      const m = canonicalToTag(t);
      expect(m.tag).toBe('Artifact');
      expect(m.isArtifact).toBe(true);
    }
  });

  it('flags list-item and table for hierarchy assembly', () => {
    expect(canonicalToTag('list-item')).toMatchObject({ tag: 'LI', listItem: true });
    expect(canonicalToTag('table')).toMatchObject({ tag: 'Table', tableCell: true });
  });

  it('covers every canonical class (no undefined mapping)', () => {
    const all: CanonicalZoneType[] = [
      'paragraph', 'section-header', 'table', 'figure', 'caption',
      'footnote', 'header', 'footer', 'list-item', 'toci', 'formula',
    ];
    for (const t of all) expect(canonicalToTag(t)?.tag).toBeTruthy();
  });
});

describe('headingTag', () => {
  it('composes H1..H6 from a level', () => {
    expect(headingTag(1)).toBe('H1');
    expect(headingTag(6)).toBe('H6');
  });
  it('clamps out-of-range levels into 1..6', () => {
    expect(headingTag(0)).toBe('H1');
    expect(headingTag(9)).toBe('H6');
    expect(headingTag(2.4)).toBe('H2');
  });
});

describe('inferHeadingLevels', () => {
  it('returns empty for no headers', () => {
    expect(inferHeadingLevels([])).toEqual({ levels: [], hasParts: false, cappedHeadings: [] });
  });

  // No parts found: the legacy (pre-2026-12-23) clamp algorithm, completely
  // unchanged -- these mirror its own original tests byte-for-byte, through
  // the new wrapper, to pin "no parts -> byte-identical to main."

  it('assigns H1 to a lone header', () => {
    const result = inferHeadingLevels([H(1, 24)]);
    expect(result.levels).toEqual([1]);
    expect(result.hasParts).toBe(false);
    expect(result.cappedHeadings).toEqual([]);
  });

  it('ranks taller headings as higher levels (bigger = shallower)', () => {
    const { levels } = inferHeadingLevels([H(1, 30), H(1, 20), H(1, 12)]);
    expect(levels).toEqual([1, 2, 3]);
  });

  it('never skips a level across reading order, even when a deep heading comes first', () => {
    const { levels } = inferHeadingLevels([H(1, 12), H(1, 30), H(1, 20)]);
    expect(levels).toEqual([1, 1, 2]);
  });

  it('groups near-equal heights into the same level', () => {
    const { levels } = inferHeadingLevels([H(1, 24), H(1, 24)]);
    expect(levels).toEqual([1, 1]);
  });

  it('caps deep hierarchies at H6', () => {
    const heights = [60, 50, 40, 30, 20, 15, 10, 5];
    const { levels } = inferHeadingLevels(heights.map((h) => H(1, h)));
    expect(levels).toEqual([1, 2, 3, 4, 5, 6, 6, 6]);
  });

  // Parts found: part-openers and whatever the unchanged legacy algorithm
  // already calls level 1 (front/back matter) are pinned to H1; everything
  // else re-runs the SAME legacy algorithm on just that remainder, in its
  // own relative order, shifted down one level and capped at H6.

  it('detects a book with parts: Part=H1, chapter=H2, section cascades to H3', () => {
    const density = new Map([
      [1, 5], [2, 500], [3, 520], [4, 6], [5, 480],
    ]);
    const headers = [
      H(1, 100), // part-opener: sparse + oversized vs the 30pt chapter-title band
      H(2, 30),  // chapter-opener
      H(2, 18),  // section, cascades under its chapter
      H(3, 30),  // chapter-opener
      H(4, 100), // part-opener 2
      H(5, 30),  // chapter-opener
    ];
    const result = inferHeadingLevels(headers, density);
    expect(result.hasParts).toBe(true);
    expect(result.levels).toEqual([1, 2, 3, 2, 1, 2]);
    expect(result.cappedHeadings).toEqual([]);
  });

  it('detects a book with no parts: output is the untouched legacy result (Q2 shape)', () => {
    const headers = [
      H(1, 30), // chapter-opener
      H(1, 18), // section
      H(5, 30), // chapter-opener
      H(9, 30), // chapter-opener
      H(9, 18), // section
    ];
    const result = inferHeadingLevels(headers); // no density data -> never sparse, never parts
    expect(result.hasParts).toBe(false);
    expect(result.levels).toEqual([1, 2, 1, 1, 2]);
    expect(result.cappedHeadings).toEqual([]);
  });

  it('treats a front-matter section title as H1, its own subheading cascading to H2', () => {
    // Front matter (unlike a part) is ordinary, non-sparse body text -- page
    // 1 here is dense, so it is never a part candidate regardless of size.
    // It is recognized as an anchor purely because the unchanged legacy
    // algorithm already calls it level 1 (it's the document's own tallest
    // recurring band), exactly like a part is -- no separate detection
    // needed for it.
    const density = new Map([[1, 900], [2, 5], [3, 500]]);
    const headers = [
      H(1, 100), // front-matter section title: legacy already calls this level 1
      H(1, 20),  // its own subheading
      H(2, 100, { labelText: 'Part One' }), // part-opener (recognized via label)
      H(3, 30),  // chapter-opener within the part
    ];
    const result = inferHeadingLevels(headers, density);
    expect(result.hasParts).toBe(true);
    expect(result.levels).toEqual([1, 2, 1, 2]);
    expect(result.cappedHeadings).toEqual([]);
  });

  it('does not mistake a one-off sparse, oversized page (a title page) for a part', () => {
    // Regression for a measured false-positive on Q2: a lone sparse+
    // oversized page (the book's own title page) satisfied the old
    // per-instance size test exactly like a genuine, recurring part-divider
    // template would. Requiring the sparse-page size band to itself recur
    // (same minRecurrence gate as chapter-title size) excludes a one-off.
    const density = new Map([[1, 5], [2, 500], [3, 520], [5, 480]]);
    const headers = [
      H(1, 100), // title page: sparse, huge, but occurs exactly once
      H(2, 30), H(3, 30), H(5, 30), // ordinary recurring chapter-openers
    ];
    const { hasParts, levels } = inferHeadingLevels(headers, density);
    expect(hasParts).toBe(false);
    // No parts -> byte-identical to the untouched legacy result: the title
    // page is legacy-level 1, the 3 chapters are legacy-level 2.
    expect(levels).toEqual([1, 2, 2, 2]);
  });

  it('does not promote an ordinary page-opening subsection past its own size tier', () => {
    // With no parts, the whole document (including any heading that happens
    // to open its own page) passes straight through the unchanged legacy
    // algorithm -- there is no separate page-opener-based anchor logic left
    // to wrongly promote one.
    const headers = [
      H(1, 30), // chapter 1 opener
      H(1, 18), // its subsection
      H(2, 18), // an ordinary subsection that happens to open page 2
      H(5, 30), // chapter 2 opener
    ];
    const { levels, hasParts } = inferHeadingLevels(headers);
    expect(hasParts).toBe(false);
    expect(levels).toEqual([1, 2, 2, 1]);
  });

  it('never skips a level across an anchor that is not a part (regression, Codex PR #1126)', () => {
    // A heading can be pinned to H1 as an anchor two ways: a real part, or
    // merely sharing the document's own tallest band without being sparse
    // (an ordinary heading reusing the part/front-matter size, on a dense
    // page -- page 5 here). Clamping the non-anchor remainder in true
    // isolation (ignoring where such a non-part anchor falls in reading
    // order) let the heading right after it skip a level in the final,
    // shifted sequence -- H1 on p.5 directly followed by H3, skipping H2.
    const density = new Map([[1, 5], [2, 500], [3, 5], [4, 500], [5, 500]]);
    const headers = [
      H(1, 100), // real part-opener (sparse + oversized/recurring)
      H(2, 30), H(2, 18),
      H(3, 100), // real part-opener 2
      H(4, 30),
      H(5, 100), // NOT sparse -- an ordinary heading sharing the part band, still an anchor via legacy level 1
      H(5, 18),  // must clamp relative to p.5's own anchor, not skip to H3
    ];
    const { levels, hasParts } = inferHeadingLevels(headers, density);
    expect(hasParts).toBe(true);
    expect(levels).toEqual([1, 2, 3, 1, 2, 1, 2]);
  });

  it('reports every heading the H6 cap affects once parts shift the remainder down a level', () => {
    // 6 distinct recurring-enough-to-separate body tiers below the part
    // (50,40,32,25,19,14): in isolation they land on legacy levels 1..6, so
    // after the +1 shift the last one (6+1=7) is capped back down to H6 and
    // must be reported.
    const density = new Map([[1, 5], [2, 900]]);
    const headers = [
      H(1, 100, { labelText: 'Part One' }),
      H(2, 50), H(2, 40), H(2, 32), H(2, 25), H(2, 19), H(2, 14),
    ];
    const result = inferHeadingLevels(headers, density);
    expect(result.hasParts).toBe(true);
    expect(result.levels).toEqual([1, 2, 3, 4, 5, 6, 6]);
    expect(result.cappedHeadings).toEqual([
      { index: 6, pageNumber: 2, from: 7, to: 6 },
    ]);
  });

  it('accepts a short "Part" label as a part-opener signal, same as an oversized numeral', () => {
    const density = new Map([[1, 5], [2, 500], [3, 520], [5, 480]]);
    const headers = [
      H(1, 40, { labelText: 'Part One' }), // sparse, labelled, but NOT oversized vs chapter size
      H(2, 30), H(2, 18),
      H(3, 30),
      H(5, 30),
    ];
    const result = inferHeadingLevels(headers, density);
    expect(result.hasParts).toBe(true);
    expect(result.levels[0]).toBe(1);
  });
});

describe('inferHeadingLevels parity with main (no parts)', () => {
  // Enforces the "no parts -> byte-identical to main" claim against an
  // independent reference copy (see mainInferHeadingLevels above), not just a
  // one-time manual diff -- any future drift in the production no-parts path
  // fails here.
  const expectParity = (headers: HeadingZone[]) => {
    const result = inferHeadingLevels(headers);
    expect(result.hasParts).toBe(false);
    expect(result.levels).toEqual(mainInferHeadingLevels(headers.map((h) => ({ bbox: h.bbox }))));
  };

  it('matches main for a lone header', () => {
    expectParity([H(1, 24)]);
  });

  it('matches main for a simple taller-is-shallower sequence', () => {
    expectParity([H(1, 30), H(1, 20), H(1, 12)]);
  });

  it('matches main when a deep heading comes before a shallow one (no-skip clamp)', () => {
    expectParity([H(1, 12), H(1, 30), H(1, 20)]);
  });

  it('matches main for a deep, capped-at-H6 hierarchy', () => {
    expectParity([60, 50, 40, 30, 20, 15, 10, 5].map((h) => H(1, h)));
  });

  it('matches main for a multi-chapter, multi-section book with no parts (Q2 shape)', () => {
    expectParity([
      H(1, 30), H(1, 18), H(5, 30), H(9, 30), H(9, 18), H(9, 12),
      H(14, 30), H(14, 18), H(14, 18), H(20, 30),
    ]);
  });

  it('matches main across 200 random synthetic headers (seeded, deterministic)', () => {
    const rand = mulberry32(0xC0FFEE);
    const heightPool = [60, 48, 40, 32, 28, 24, 20, 16, 14, 12, 10, 9, 8];
    const headers: HeadingZone[] = [];
    let page = 1;
    for (let i = 0; i < 200; i++) {
      if (rand() < 0.1) page++;
      const h = heightPool[Math.floor(rand() * heightPool.length)];
      headers.push(H(page, h));
    }
    expectParity(headers);
  });
});
