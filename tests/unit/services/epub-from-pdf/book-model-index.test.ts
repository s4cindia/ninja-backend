/**
 * Index locators to page links (EPUB-from-PDF Phase 2, PR C). Synthetic
 * entries only.
 */
import { describe, it, expect } from 'vitest';
import { findLocators, indexHasLinks, linkIndexLocators } from '../../../../src/services/epub-from-pdf/book-model-index';
import { inlineText } from '../../../../src/services/epub-from-pdf/book-model-inlines';
import type { Block, BookDivision, Inline, ParaBlock } from '../../../../src/services/epub-from-pdf/book-model';

/** What findLocators links in `text`, as the linked substrings, with their shapes. */
const linked = (text: string) => findLocators(text).map((m) => `${text.slice(m.start, m.end)}:${m.shape}`);

describe('findLocators', () => {
  it('reads the locator list after the term: numbers, ranges, Roman numerals and suffixes', () => {
    expect(linked('Alpha, 12, 45')).toEqual(['12:arabic', '45:arabic']);
    expect(linked('Alpha, 45–47, 103–7')).toEqual(['45–47:range', '103–7:range']);
    expect(linked('Alpha, xii, xiv-xvi')).toEqual(['xii:roman', 'xiv-xvi:range']);
    // The suffix stays out of the link.
    expect(linked('Alpha, 103n3, 45f, 46ff., 12t, 20–30 passim, 7 n. 2'))
      .toEqual(['103:suffix', '45:suffix', '46:suffix', '12:suffix', '20–30:suffix', '7:suffix']);
    expect(linked('Alpha, 12.')).toEqual(['12:arabic']);
  });

  it('never reads a number in the term, or the term itself, as a locator', () => {
    expect(linked('Treaty of 1919, 45')).toEqual(['45:arabic']);
    expect(linked('Chapter 6 of the guide, 12')).toEqual(['12:arabic']);
    expect(linked('Model (T4), 9, 10')).toEqual(['9:arabic', '10:arabic']);
    expect(linked('Acts of 1832, and 1867, 56')).toEqual(['56:arabic']);
    expect(linked('1984')).toEqual([]);
    expect(linked('12, 13')).toEqual(['13:arabic']); // the first part is the term
    expect(linked('Alpha, 12-iv')).toEqual([]);
    expect(linked('Alpha, mixed, 12')).toEqual(['12:arabic']);
  });

  it('keeps "see" and "see also" as text, and reads each semicolon run on its own', () => {
    expect(linked('Alpha. See Beta')).toEqual([]);
    expect(linked('Alpha, 12; see also Beta, 14')).toEqual(['12:arabic']);
    expect(linked('Alpha, 12 (see also Beta)')).toEqual(['12:arabic']);
    expect(linked('Alpha (see Beta)')).toEqual([]);
    // "See-" in a term is not a cross-reference.
    expect(linked('See-saw, 12')).toEqual(['12:arabic']);
    expect(linked('Alpha, 12. See')).toEqual(['12:arabic']);
    expect(linked('Alpha, 12; Beta, 14; 15')).toEqual(['12:arabic', '14:arabic', '15:arabic']);
  });
});

// ─── linkIndexLocators ───────────────────────────────────────────────────

const text = (s: string): Inline => ({ kind: 'text', text: s });
const para = (...inlines: Inline[]): ParaBlock => ({ kind: 'para', id: null, pageIndex: 0, lang: null, inlines });
const list = (...paras: ParaBlock[]): Block => ({
  kind: 'list', id: null, pageIndex: 0, lang: null, ordered: false, numbering: null, items: paras.map((p) => ({ label: null, blocks: [p] })),
});
const division = (id: string, blocks: Block[], o: Partial<BookDivision> = {}): BookDivision => ({ id, title: null, blocks, continuation: false, ...o });
const link = (pageIndex: number, ...children: Inline[]): Inline => ({ kind: 'link', target: { kind: 'page', pageIndex }, children });
const LABELS = ['i', 'ii', '1', '2', '3', '4', '5', '5'];

describe('linkIndexLocators', () => {
  it('links locators whose label names one page, in index divisions only, and counts the rest by shape', () => {
    const entries = [
      para(text('Alpha, 1, 3–4, 2n1')),
      para(text('Beta, ii, 9, 5, II')),
      para(text('Gamma. See Alpha')),
    ];
    const other = para(text('Delta, 1'));
    const divisions = [division('d001', [other]), division('d002', [list(...entries)], { type: 'index' })];

    const stats = linkIndexLocators(divisions, LABELS);

    expect(entries[0].inlines).toEqual([text('Alpha, '), link(2, text('1')), text(', '), link(4, text('3–4')), text(', '), link(3, text('2')), text('n1')]);
    // "9" names no page, "5" names two, "II" is not "ii".
    expect(entries[1].inlines).toEqual([text('Beta, '), link(1, text('ii')), text(', 9, 5, II')]);
    expect(entries[2].inlines).toEqual([text('Gamma. See Alpha')]);
    expect(other.inlines).toEqual([text('Delta, 1')]);
    expect(stats).toEqual({ divisions: 1, entries: 3, locators: 7, linked: 4, unmatched: { arabic: 2, roman: 1 } });
    expect(entries.map((p) => inlineText(p.inlines))).toEqual(['Alpha, 1, 3–4, 2n1', 'Beta, ii, 9, 5, II', 'Gamma. See Alpha']);
    expect(indexHasLinks(divisions)).toBe(true);
  });

  it('keeps styles and page markers inside the entry, links outside the style, and leaves existing links alone', () => {
    const styled = para(text('Alpha, '), { kind: 'em', children: [text('1')] }, text(', '), { kind: 'pagebreak', pageIndex: 3 }, text('2'));
    const tagged = para(text('Beta, '), link(6, text('3')));
    const divisions = [division('d001', [styled, tagged], { type: 'index' })];

    const stats = linkIndexLocators(divisions, LABELS);

    expect(styled.inlines).toEqual([
      text('Alpha, '), link(2, { kind: 'em', children: [text('1')] }), text(', '), { kind: 'pagebreak', pageIndex: 3 }, link(3, text('2')),
    ]);
    expect(tagged.inlines).toEqual([text('Beta, '), link(6, text('3'))]);
    expect(stats.unmatched).toEqual({ 'already-linked': 1 });
  });

  it('follows an index into its size-split continuations, and links nothing without page labels', () => {
    const a = para(text('Alpha, 1'));
    const b = para(text('Beta, 2'));
    const after = para(text('Gamma, 1'));
    const divisions = [
      division('d001', [a], { type: 'index' }), division('d002', [b], { continuation: true }), division('d003', [after], { type: 'colophon' }),
    ];
    expect(linkIndexLocators(divisions, LABELS)).toMatchObject({ divisions: 2, entries: 2, linked: 2 });
    expect(after.inlines).toEqual([text('Gamma, 1')]);

    const plain = [division('d001', [para(text('Alpha, 1'))], { type: 'index' })];
    expect(linkIndexLocators(plain, null)).toMatchObject({ linked: 0, unmatched: { arabic: 1 } });
    expect(indexHasLinks(plain)).toBe(false);
  });
});
