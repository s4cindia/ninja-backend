/**
 * Splits a book's block flow into divisions, one XHTML file each
 * (EPUB-from-PDF Phase 1, PR 2).
 *
 * The rule, as decided: split at the highest heading level that occurs
 * more than once. A book with one H1 (its title) and many H2s splits at H2.
 * A book with many H1s splits at H1. Only headings in the main flow count;
 * a heading inside a sidebar, list or quote never starts a file. Content
 * before the first split heading is its own division (front matter).
 *
 * Then a size cap per file: a division over `maxDivisionChars` is split
 * again at its next heading level down, recursively. A part with no
 * headings left is split between blocks, never inside one; a single huge
 * block stays whole. Parts that don't start with a heading are marked
 * `continuation`.
 */

import type { Block, BookDivision, HeadingBlock, HeadingLevel } from './book-model';
import { inlineText } from './book-model-inlines';

/** ~120k characters of text keeps each XHTML file well under 300 KB, a limit some reading systems still have. */
export const DEFAULT_MAX_DIVISION_CHARS = 120_000;

const BLOCK_OVERHEAD = 40;

/** Approximate size of a block's XHTML, in characters. */
export function blockSize(block: Block): number {
  switch (block.kind) {
    case 'heading':
    case 'para':
      return BLOCK_OVERHEAD + inlineText(block.inlines).length;
    case 'blockquote':
    case 'aside':
      return BLOCK_OVERHEAD + block.blocks.reduce((n, b) => n + blockSize(b), 0);
    case 'list':
      return BLOCK_OVERHEAD + block.items.reduce((n, it) => n + BLOCK_OVERHEAD + (it.label?.length ?? 0) + it.blocks.reduce((m, b) => m + blockSize(b), 0), 0);
    case 'table': {
      let n = BLOCK_OVERHEAD + (block.caption ? inlineText(block.caption).length : 0);
      for (const row of [...block.head, ...block.body, ...block.foot]) {
        for (const cell of row.cells) n += BLOCK_OVERHEAD + cell.blocks.reduce((m, b) => m + blockSize(b), 0);
      }
      return n;
    }
    case 'figure':
      return 300 + (block.alt?.length ?? 0) + (block.caption ? inlineText(block.caption).length : 0);
    case 'pagebreak':
      return BLOCK_OVERHEAD;
  }
}

const sizeOf = (blocks: Block[]) => blocks.reduce((n, b) => n + blockSize(b), 0);

const isHeading = (b: Block): b is HeadingBlock => b.kind === 'heading';

function firstPageIndex(blocks: Block[]): number | null {
  for (const b of blocks) {
    if (b.pageIndex !== null) return b.pageIndex;
    const inner = b.kind === 'blockquote' || b.kind === 'aside' ? firstPageIndex(b.blocks)
      : b.kind === 'list' ? firstPageIndex(b.items.flatMap((i) => i.blocks)) : null;
    if (inner !== null) return inner;
  }
  return null;
}

/** Cuts before every main-flow heading at `level` or above (index > 0). */
function cutAtHeadings(blocks: Block[], level: number): Block[][] {
  const parts: Block[][] = [];
  let current: Block[] = [];
  for (const b of blocks) {
    if (isHeading(b) && b.level <= level && current.length > 0) {
      parts.push(current);
      current = [];
    }
    current.push(b);
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

interface Part { blocks: Block[]; continuation: boolean }

/** Splits between blocks, greedily, each part at least one block. */
function cutBySize(blocks: Block[], max: number): Block[][] {
  const parts: Block[][] = [];
  let current: Block[] = [];
  let size = 0;
  for (const b of blocks) {
    const s = blockSize(b);
    if (current.length > 0 && size + s > max) {
      parts.push(current);
      current = [];
      size = 0;
    }
    current.push(b);
    size += s;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function capSize(blocks: Block[], fromLevel: number, max: number, continuation: boolean): Part[] {
  if (sizeOf(blocks) <= max) return [{ blocks, continuation }];
  // The shallowest heading level below the split level that occurs inside (after the first block).
  let next: number | null = null;
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    if (isHeading(b) && b.level >= fromLevel && (next === null || b.level < next)) next = b.level;
  }
  if (next !== null) {
    return cutAtHeadings(blocks, next).flatMap((part, i) =>
      capSize(part, next! + 1, max, i === 0 ? continuation : !isHeading(part[0])));
  }
  return cutBySize(blocks, max).map((part, i) => ({ blocks: part, continuation: i === 0 ? continuation : true }));
}

export interface DivisionSplit {
  divisions: BookDivision[];
  splitLevel: HeadingLevel | null;
  /** Divisions that exist only because of the size cap. */
  sizeSplits: number;
}

export function splitIntoDivisions(blocks: Block[], maxDivisionChars = DEFAULT_MAX_DIVISION_CHARS): DivisionSplit {
  const counts = new Map<number, number>();
  for (const b of blocks) if (isHeading(b)) counts.set(b.level, (counts.get(b.level) ?? 0) + 1);
  let splitLevel: HeadingLevel | null = null;
  for (const level of [1, 2, 3, 4, 5, 6] as HeadingLevel[]) {
    if ((counts.get(level) ?? 0) > 1) { splitLevel = level; break; }
  }

  const chapters = splitLevel === null ? [blocks] : cutAtHeadings(blocks, splitLevel);
  const parts = chapters.flatMap((chapter) => capSize(chapter, (splitLevel ?? 0) + 1, maxDivisionChars, false));

  const divisions: BookDivision[] = parts
    .filter((p) => p.blocks.length > 0)
    .map((p, i) => ({
      id: `d${String(i + 1).padStart(3, '0')}`,
      title: isHeading(p.blocks[0]) ? inlineText(p.blocks[0].inlines) : null,
      continuation: p.continuation,
      startPageIndex: firstPageIndex(p.blocks),
      blocks: p.blocks,
    }));
  return { divisions, splitLevel, sizeSplits: divisions.length - chapters.filter((c) => c.length > 0).length };
}
