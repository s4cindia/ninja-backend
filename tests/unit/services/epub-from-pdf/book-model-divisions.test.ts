/**
 * Chapter split and size cap for the Book Model (EPUB-from-PDF Phase 1, PR 2).
 * Synthetic blocks only.
 */
import { describe, it, expect } from 'vitest';
import { splitIntoDivisions } from '../../../../src/services/epub-from-pdf/book-model-divisions';
import type { Block, HeadingLevel } from '../../../../src/services/epub-from-pdf/book-model';

const h = (level: HeadingLevel, text: string, pageIndex: number | null = null): Block =>
  ({ kind: 'heading', level, id: `h-${text.replace(/\W+/g, '')}`, pageIndex, lang: null, inlines: [{ kind: 'text', text }] });
const p = (text: string, pageIndex: number | null = null): Block =>
  ({ kind: 'para', id: null, pageIndex, lang: null, inlines: [{ kind: 'text', text }] });

const titles = (r: ReturnType<typeof splitIntoDivisions>) => r.divisions.map((d) => d.title);

describe('splitIntoDivisions', () => {
  it('splits at H1 when H1 occurs more than once, with front matter before the first', () => {
    const r = splitIntoDivisions([p('Copyright line', 1), h(1, 'Chapter 1', 4), p('a'), h(2, 'Section'), p('b'), h(1, 'Chapter 2', 9), p('c')]);
    expect(r.splitLevel).toBe(1);
    expect(titles(r)).toEqual([null, 'Chapter 1', 'Chapter 2']);
    expect(r.divisions.map((d) => d.id)).toEqual(['d001', 'd002', 'd003']);
    expect(r.divisions.map((d) => d.startPageIndex)).toEqual([1, 4, 9]);
    expect(r.divisions[1].blocks).toHaveLength(4);
  });

  it('splits at H2 when the only H1 is the book title', () => {
    const r = splitIntoDivisions([h(1, 'Book Title'), p('by someone'), h(2, 'Preface'), p('x'), h(2, 'Chapter 1'), h(3, 'Part a'), p('y')]);
    expect(r.splitLevel).toBe(2);
    expect(titles(r)).toEqual(['Book Title', 'Preface', 'Chapter 1']);
  });

  it('keeps one division when no level occurs more than once', () => {
    const r = splitIntoDivisions([h(1, 'Only'), p('a'), h(2, 'Sub'), p('b')]);
    expect(r.splitLevel).toBeNull();
    expect(r.divisions).toHaveLength(1);
  });

  it('ignores headings inside asides and other containers', () => {
    const aside: Block = { kind: 'aside', role: 'sidebar', id: null, pageIndex: null, lang: null, blocks: [h(1, 'Box'), p('z')] };
    const r = splitIntoDivisions([h(1, 'Chapter 1'), aside, p('a')]);
    expect(r.splitLevel).toBeNull();
    expect(r.divisions).toHaveLength(1);
  });

  it('splits an over-long chapter at its next heading level down', () => {
    const long = 'x'.repeat(400);
    const r = splitIntoDivisions(
      [h(1, 'Chapter 1'), p(long), h(2, 'A'), p(long), h(2, 'B'), p(long), h(1, 'Chapter 2'), p('short')],
      1000,
    );
    expect(titles(r)).toEqual(['Chapter 1', 'A', 'B', 'Chapter 2']);
    expect(r.divisions.map((d) => d.continuation)).toEqual([false, false, false, false]);
    expect(r.sizeSplits).toBe(2);
  });

  it('splits between blocks when no headings are left, marking continuations, and never splits a block', () => {
    const r = splitIntoDivisions([h(1, 'Chapter 1'), p('a'.repeat(500)), p('b'.repeat(500)), p('c'.repeat(3000)), h(1, 'Chapter 2'), p('d')], 1000);
    expect(titles(r)).toEqual(['Chapter 1', null, null, 'Chapter 2']);
    expect(r.divisions.map((d) => d.continuation)).toEqual([false, true, true, false]);
    expect(r.divisions[2].blocks).toHaveLength(1); // the 3000-char block stays whole
  });
});
