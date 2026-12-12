/**
 * Index locators to page links (EPUB-from-PDF Phase 2, PR C).
 *
 * In the divisions typed "index" (PR A; their size-split continuations
 * too), every entry paragraph is read as "term, locator, locator...":
 *
 *   - Only the locator list after the term is linked: commas split the
 *     entry, and locators are read backwards from its end, stopping at the
 *     first part that is not a locator. So a number inside the term (a
 *     year, "Chapter 6", "(T4)") is never linked; nor is the first part of
 *     an entry, which is the term.
 *   - Semicolons start a new run ("term, 12; subterm, 14" or "term, 12;
 *     45"). A cross-reference ("see", "see also", after punctuation or at
 *     the start of a run) and everything after it in that run stays text.
 *   - A locator is a page number or Roman numeral, a range ("45-47",
 *     "45-7"; the whole range text becomes one link to its start page) and
 *     optionally a suffix ("103n3", "45f", "45ff", "12t", "passim"; the
 *     suffix stays text after the link).
 *   - A locator is linked only when its start label is exactly one printed
 *     page label, case included ("II" never links to a page labelled "ii",
 *     so a list like "Phases I, II" in a term stays text); the link
 *     target is that page, which the writer resolves to its page-break
 *     marker (PR B). Unmatched locators stay text and are counted by shape.
 *
 * Text that is already a link is left alone.
 */

import type { BookDivision, Block, IndexLinkStats, Inline, ParaBlock } from './book-model';
import { buildInlineTree, inlinesToTokens, type TextToken } from './book-model-inlines';

const PAGE = String.raw`(\d{1,4}|[ivxlcdm]{1,10})`;
const DASH = '[-‐‑‒–—]';
const SUFFIX = String.raw`(?:\s?nn?\.?\s?\d{0,3}|ff?\.?|t|\s+passim)`;
const LOCATOR = new RegExp(String.raw`^${PAGE}(?:${DASH}${PAGE})?(${SUFFIX})?\.?$`, 'i');
/** The page or range part of a locator: what becomes the link. */
const LINKED_PART = new RegExp(String.raw`^${PAGE}(?:${DASH}${PAGE})?`, 'i');
const ROMAN = /^(?=[mdclxvi])m{0,4}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
/** "see"/"see also" followed by whitespace or the end (so a term like "See-saw" is not a cross-reference). */
const SEE = /(^\s*|[.,;(]\s*)\(?see(\s+also)?(?=\s|$)/i;

export type LocatorShape = 'arabic' | 'roman' | 'range' | 'suffix';

export interface LocatorMatch {
  /** Offsets in the entry's plain text of the linked part (the page or range, without a suffix). */
  start: number;
  end: number;
  /** The start page's label as printed in the locator. */
  label: string;
  shape: LocatorShape;
}

/** The locators of one index entry's text (see the file comment), in text order. */
export function findLocators(text: string): LocatorMatch[] {
  const found: LocatorMatch[] = [];
  let runStart = 0;
  const runs = text.split(';');
  runs.forEach((run0, runIndex) => {
    const offset = runStart;
    runStart += run0.length + 1;
    const see = SEE.exec(run0);
    const run = see ? run0.slice(0, see.index) : run0;
    const parts: { text: string; at: number }[] = [];
    let at = 0;
    for (const p of run.split(',')) {
      parts.push({ text: p, at });
      at += p.length + 1;
    }
    const inRun: LocatorMatch[] = [];
    // The first part of the entry is the term; in a later run it may be a locator.
    const first = runIndex === 0 ? 1 : 0;
    for (let i = parts.length - 1; i >= first; i--) {
      const raw = parts[i].text;
      const trimmed = raw.trim();
      if (trimmed === '' && i === parts.length - 1) continue; // a trailing comma
      const m = LOCATOR.exec(trimmed);
      if (!m) break;
      const startLabel = m[1];
      const endLabel = m[2];
      const suffix = m[3];
      const roman = !/^\d/.test(startLabel);
      if (roman && !ROMAN.test(startLabel)) break;
      if (endLabel && /^\d/.test(endLabel) !== !roman) break; // "12-iv" is not a range
      if (endLabel && !/^\d/.test(endLabel) && !ROMAN.test(endLabel)) break;
      const lead = raw.length - raw.trimStart().length;
      const start = offset + parts[i].at + lead;
      inRun.unshift({
        start, end: start + LINKED_PART.exec(trimmed)![0].length, label: startLabel,
        shape: suffix ? 'suffix' : endLabel ? 'range' : roman ? 'roman' : 'arabic',
      });
    }
    found.push(...inRun);
  });
  return found;
}

/** Label -> page index, for labels that name exactly one page. */
function labelIndex(pageLabels: string[]): (label: string) => number | null {
  const pages = new Map<string, number | null>();
  pageLabels.forEach((raw, i) => {
    const l = raw.trim();
    if (l) pages.set(l, pages.has(l) ? null : i);
  });
  return (label) => pages.get(label) ?? null;
}

/** Splits the entry's tokens at the match boundaries and wraps each matched part in a page link. */
function linkTokens(tokens: TextToken[], links: { start: number; end: number; pageIndex: number; key: number }[]): TextToken[] {
  const out: TextToken[] = [];
  let pos = 0;
  for (const tok of tokens) {
    const tokStart = pos;
    const tokEnd = pos + tok.text.length;
    pos = tokEnd;
    const cuts = new Set<number>([tokStart, tokEnd]);
    for (const l of links) for (const c of [l.start, l.end]) if (c > tokStart && c < tokEnd) cuts.add(c);
    const sorted = [...cuts].sort((a, b) => a - b);
    if (tok.text === '') { out.push(tok); continue; }
    for (let i = 0; i < sorted.length - 1; i++) {
      const [a, b] = [sorted[i], sorted[i + 1]];
      const piece: TextToken = { ...tok, text: tok.text.slice(a - tokStart, b - tokStart) };
      if (i > 0) delete piece.pagesBefore;
      const l = links.find((x) => a >= x.start && b <= x.end);
      if (l) piece.wrappers = [...tok.wrappers, { kind: 'link', key: l.key, target: { kind: 'page', pageIndex: l.pageIndex } }];
      out.push(piece);
    }
  }
  return out;
}

/** Links the locators of every index entry (see the file comment). Mutates the divisions. */
export function linkIndexLocators(divisions: BookDivision[], pageLabels: string[] | null): IndexLinkStats {
  const stats: IndexLinkStats = { divisions: 0, entries: 0, locators: 0, linked: 0, unmatched: {} };
  const lookup = labelIndex(pageLabels ?? []);
  let key = 1;
  const nextKey = () => key++;

  const entry = (p: ParaBlock) => {
    const tokens = inlinesToTokens(p.inlines, nextKey);
    const text = tokens.map((t) => t.text).join('');
    if (text.trim() === '') return;
    stats.entries++;
    const links: { start: number; end: number; pageIndex: number; key: number }[] = [];
    for (const m of findLocators(text)) {
      stats.locators++;
      const pageIndex = lookup(m.label);
      // Already a link (a tagged one from the PDF): left as it is.
      let pos = 0;
      const linkedAlready = tokens.some((t) => {
        const s = pos;
        pos += t.text.length;
        return s < m.end && pos > m.start && t.wrappers.some((w) => w.kind === 'link');
      });
      if (pageIndex === null || linkedAlready) {
        const shape = pageIndex === null ? m.shape : 'already-linked';
        stats.unmatched[shape] = (stats.unmatched[shape] ?? 0) + 1;
        continue;
      }
      links.push({ start: m.start, end: m.end, pageIndex, key: nextKey() });
    }
    if (links.length === 0) return;
    stats.linked += links.length;
    p.inlines = buildInlineTree(linkTokens(tokens, links));
  };

  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.kind === 'para') entry(b);
      else if (b.kind === 'list') for (const it of b.items) visit(it.blocks);
      else if (b.kind === 'table') for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks);
      else if (b.kind === 'aside' || b.kind === 'blockquote') visit(b.blocks);
    }
  };

  let inIndex = false;
  for (const d of divisions) {
    inIndex = d.type === 'index' || (inIndex && !!d.continuation);
    if (!inIndex) continue;
    stats.divisions++;
    visit(d.blocks);
  }
  return stats;
}

/** True when the division list has a page link inside an index division (for the "index" accessibility feature). */
export function indexHasLinks(divisions: BookDivision[]): boolean {
  const inl = (xs: Inline[]): boolean => xs.some((x) => (x.kind === 'link' && x.target.kind === 'page') || ('children' in x && inl(x.children)));
  const visit = (blocks: Block[]): boolean => blocks.some((b) =>
    (b.kind === 'para' || b.kind === 'heading') ? inl(b.inlines)
      : b.kind === 'list' ? b.items.some((it) => visit(it.blocks))
        : b.kind === 'table' ? [...b.head, ...b.body, ...b.foot].some((r) => r.cells.some((c) => visit(c.blocks)))
          : (b.kind === 'aside' || b.kind === 'blockquote') ? visit(b.blocks) : false);
  let inIndex = false;
  return divisions.some((d) => {
    inIndex = d.type === 'index' || (inIndex && !!d.continuation);
    return inIndex && visit(d.blocks);
  });
}
