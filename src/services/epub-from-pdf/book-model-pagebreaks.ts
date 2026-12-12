/**
 * Page-break markers (EPUB-from-PDF Phase 2, PR B).
 *
 * While converting, every flow of text marks where a page's text starts in
 * it: a `pagebreak` inline before the first text from that page. Most
 * pages get several of these candidates (one per paragraph that starts on
 * them, and one per figure). After the book is split into divisions, this
 * pass keeps exactly one marker per labelled page:
 *
 *   1. Hoisting. A candidate inside a heading, at the very start of a
 *      paragraph, or in a figure or table caption moves out, to just before
 *      that block (a figure's own page counts as a candidate before it).
 *      So a page that a chapter opens gets its marker before the chapter's
 *      heading, in the chapter's file, and a page-list jump lands on the
 *      heading. A candidate further into a paragraph stays inline, where
 *      the page turns.
 *   2. Choosing. In reading order, page 1's marker is its first candidate;
 *      each later page's is its first candidate after the previous page's.
 *      So markers run in page order even when the structure tree visits a
 *      page early (a figure placed before the text around it).
 *   3. Stacking. A page with no candidate left (blank, only a dropped
 *      printed TOC, or only content placed out of order) gets its marker
 *      right before the next page's, in page order; pages after the last
 *      marker go at the end of the book.
 *   4. Every other candidate is removed.
 *
 * Markers only ever sit in a list of blocks (a division, aside, quote,
 * list item or table cell) or inline in text, so never directly inside a
 * list or a table row. With no page labels, every candidate is removed and
 * the book has no page-list.
 */

import type { Block, BookDivision, Inline, PageBreakBlock, PageBreakStats } from './book-model';

type InlineBreak = Extract<Inline, { kind: 'pagebreak' }>;

const blockBreak = (pageIndex: number): PageBreakBlock => ({ kind: 'pagebreak', id: null, pageIndex, lang: null });

/** Removes every pagebreak inline, at any depth, and returns their pages in order. */
function extractAll(inlines: Inline[]): number[] {
  const pages: number[] = [];
  for (let i = 0; i < inlines.length; i++) {
    const x = inlines[i];
    if (x.kind === 'pagebreak') {
      pages.push(x.pageIndex);
      inlines.splice(i--, 1);
    } else if (x.kind !== 'text') {
      pages.push(...extractAll(x.children));
    }
  }
  return pages;
}

/** Removes the pagebreak inlines before the first text and returns their pages; `done` once text is reached. */
function extractLeading(inlines: Inline[]): { pages: number[]; done: boolean } {
  const pages: number[] = [];
  while (inlines.length > 0) {
    const x = inlines[0];
    if (x.kind === 'pagebreak') {
      pages.push(x.pageIndex);
      inlines.shift();
    } else if (x.kind === 'text') {
      if (x.text !== '') return { pages, done: true };
      inlines.shift();
    } else {
      const inner = extractLeading(x.children);
      pages.push(...inner.pages);
      if (inner.done) return { pages, done: true };
      inlines.shift(); // a wrapper with nothing left in it
    }
  }
  return { pages, done: false };
}

const withoutRepeats = (pages: number[]) => pages.filter((p, i) => i === 0 || pages[i - 1] !== p);

/** Step 1: candidates out of headings, paragraph starts and captions. */
function hoist(blocks: Block[]): Block[] {
  const out: Block[] = [];
  const before = (pages: number[]) => out.push(...withoutRepeats(pages).map(blockBreak));
  for (const b of blocks) {
    switch (b.kind) {
      case 'heading': before(extractAll(b.inlines)); break;
      case 'para': before(extractLeading(b.inlines).pages); break;
      case 'figure':
        before([...(b.pageIndex !== null ? [b.pageIndex] : []), ...(b.caption ? extractAll(b.caption) : [])]);
        break;
      case 'table':
        if (b.caption) before(extractAll(b.caption));
        for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) c.blocks = hoist(c.blocks);
        break;
      case 'list': for (const it of b.items) it.blocks = hoist(it.blocks); break;
      case 'aside':
      case 'blockquote': b.blocks = hoist(b.blocks); break;
      case 'pagebreak': break;
    }
    out.push(b);
  }
  return out;
}

interface Candidate {
  page: number;
  /** The array that holds it: blocks for a block marker, inlines for an inline one. */
  arr: (Block | Inline)[];
  item: PageBreakBlock | InlineBreak;
  level: 'block' | 'inline';
}

/** Step 2's input: every candidate, in reading order. */
function collect(blocks: Block[], out: Candidate[]): void {
  const inl = (inlines: Inline[]) => {
    for (const x of inlines) {
      if (x.kind === 'pagebreak') out.push({ page: x.pageIndex, arr: inlines, item: x, level: 'inline' });
      else if (x.kind !== 'text') inl(x.children);
    }
  };
  for (const b of blocks) {
    switch (b.kind) {
      case 'pagebreak': out.push({ page: b.pageIndex, arr: blocks, item: b, level: 'block' }); break;
      case 'heading':
      case 'para': inl(b.inlines); break;
      case 'table': for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) collect(c.blocks, out); break;
      case 'list': for (const it of b.items) collect(it.blocks, out); break;
      case 'aside':
      case 'blockquote': collect(b.blocks, out); break;
      case 'figure': break;
    }
  }
}

function remove(c: Candidate): void {
  const i = c.arr.indexOf(c.item);
  if (i >= 0) c.arr.splice(i, 1);
}

/** Places one marker per labelled page (see the file comment). Mutates the divisions. */
export function placePageBreaks(divisions: BookDivision[], pageLabels: string[] | null): PageBreakStats {
  for (const d of divisions) d.blocks = hoist(d.blocks);
  const candidates: Candidate[] = [];
  for (const d of divisions) collect(d.blocks, candidates);

  const pageCount = pageLabels?.length ?? 0;
  const stats: PageBreakStats = { markers: 0, atContent: 0, stacked: 0, atEnd: 0 };
  if (pageCount === 0 || divisions.length === 0) {
    for (const c of candidates) remove(c);
    return stats;
  }

  // Step 2: each page's first candidate after the previous page's.
  const byPage = new Map<number, number[]>();
  candidates.forEach((c, i) => {
    if (c.page < 0 || c.page >= pageCount) return;
    const list = byPage.get(c.page);
    if (list) list.push(i);
    else byPage.set(c.page, [i]);
  });
  const chosen = new Map<number, number>();
  let pos = -1;
  for (let p = 0; p < pageCount; p++) {
    const idx = byPage.get(p)?.find((i) => i > pos);
    if (idx === undefined) continue;
    chosen.set(p, idx);
    pos = idx;
  }

  // Step 4 (before 3, so stacked markers are not removed again): drop the rest.
  const keep = new Set(chosen.values());
  candidates.forEach((c, i) => { if (!keep.has(i)) remove(c); });

  // Step 3: stack the pages without a marker before the next page's.
  let pending: number[] = [];
  for (let p = 0; p < pageCount; p++) {
    const idx = chosen.get(p);
    if (idx === undefined) {
      pending.push(p);
      continue;
    }
    if (pending.length > 0) {
      const c = candidates[idx];
      const at = c.arr.indexOf(c.item);
      const stack = pending.map((q) => (c.level === 'block' ? blockBreak(q) : { kind: 'pagebreak' as const, pageIndex: q }));
      c.arr.splice(at, 0, ...stack);
      stats.stacked += pending.length;
      pending = [];
    }
    stats.atContent++;
  }
  if (pending.length > 0) {
    divisions[divisions.length - 1].blocks.push(...pending.map(blockBreak));
    stats.stacked += pending.length;
    stats.atEnd = pending.length;
  }
  stats.markers = stats.atContent + stats.stacked;
  return stats;
}
