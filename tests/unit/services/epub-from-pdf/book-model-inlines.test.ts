/**
 * Inline assembly for the Book Model (EPUB-from-PDF Phase 1, PR 2).
 * Synthetic text only.
 */
import { describe, it, expect } from 'vitest';
import { assembleInlines, buildInlineTree, inlinesToTokens, inlineText, type InlineToken, type Wrapper } from '../../../../src/services/epub-from-pdf/book-model-inlines';

const SHY = String.fromCharCode(0xad);
const NBSP = String.fromCharCode(0xa0);

const t = (text: string, o: { bold?: boolean; italic?: boolean; wrappers?: Wrapper[] } = {}): InlineToken =>
  ({ t: 'text', text, bold: !!o.bold, italic: !!o.italic, wrappers: o.wrappers ?? [] });
const br: InlineToken = { t: 'break' };

describe('assembleInlines', () => {
  it('joins lines with one space, and trusts pdfjs spacing within a line', () => {
    const r = assembleInlines([t('The first'), t(' line'), br, t('and the second.')]);
    expect(r.plainText).toBe('The first line and the second.');
  });

  it('removes a soft hyphen at a line end and joins the halves', () => {
    expect(assembleInlines([t(`accessi${SHY}`), br, t('bility matters')]).plainText).toBe('accessibility matters');
  });

  it('keeps a hard hyphen between letters at a line end, joins without a space, and counts it', () => {
    const r = assembleInlines([t('a well-'), br, t('known case')]);
    expect(r.plainText).toBe('a well-known case');
    expect(r.lineEndHyphens).toBe(1);
  });

  it('joins ranges and capitalised compounds at a line-end hyphen without counting them as ambiguous', () => {
    const r = assembleInlines([t('pages 10-'), br, t('20 and East-'), br, t('West')]);
    expect(r.plainText).toBe('pages 10-20 and East-West');
    expect(r.lineEndHyphens).toBe(0);
  });

  it('keeps a spaced dash at a line end as a word boundary', () => {
    expect(assembleInlines([t('before -'), br, t('after')]).plainText).toBe('before - after');
  });

  it('drops mid-line soft hyphens, collapses whitespace, trims the block and keeps no-break spaces', () => {
    const r = assembleInlines([br, t(`  hy${SHY}phen   and\ttabs `), t(` 10${NBSP}km  `), br]);
    expect(r.plainText).toBe(`hyphen and tabs 10${NBSP}km`);
  });

  it('builds strong and em from the run styles, keeping a space between same-style runs inside them', () => {
    const r = assembleInlines([t('plain '), t('bold', { bold: true }), t(' ', {}), t('words', { bold: true }), t(' and '), t('italic', { italic: true })]);
    expect(r.inlines).toEqual([
      { kind: 'text', text: 'plain ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'bold words' }] },
      { kind: 'text', text: ' and ' },
      { kind: 'em', children: [{ kind: 'text', text: 'italic' }] },
    ]);
  });

  it('nests em inside strong for bold italic', () => {
    expect(assembleInlines([t('x', { bold: true, italic: true })]).inlines).toEqual([
      { kind: 'strong', children: [{ kind: 'em', children: [{ kind: 'text', text: 'x' }] }] },
    ]);
  });

  it('drops bold that covers the whole block when asked (headings), but not partial bold', () => {
    expect(assembleInlines([t('Chapter', { bold: true }), t(' ', { bold: true }), t('One', { bold: true })], { stripWholeBlockBold: true }).inlines)
      .toEqual([{ kind: 'text', text: 'Chapter One' }]);
    expect(assembleInlines([t('Key', { bold: true }), t(' term')], { stripWholeBlockBold: true }).inlines[0].kind).toBe('strong');
  });

  it('wraps link, span and abbr runs, with styles inside the wrappers', () => {
    const link: Wrapper = { kind: 'link', key: 1, target: { kind: 'uri', uri: 'https://example.org/' } };
    const span: Wrapper = { kind: 'span', key: 2, lang: 'de-DE' };
    const r = assembleInlines([t('See '), t('the ', { wrappers: [link] }), t('site', { wrappers: [link], italic: true }), t(' and '), t('Hallo', { wrappers: [span] })]);
    expect(r.inlines).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', target: { kind: 'uri', uri: 'https://example.org/' }, children: [
        { kind: 'text', text: 'the ' },
        { kind: 'em', children: [{ kind: 'text', text: 'site' }] },
      ] },
      { kind: 'text', text: ' and ' },
      { kind: 'span', lang: 'de-DE', children: [{ kind: 'text', text: 'Hallo' }] },
    ]);
    expect(inlineText(r.inlines)).toBe('See the site and Hallo');
  });

  it('keeps a link whole across a line break inside it', () => {
    const link: Wrapper = { kind: 'link', key: 7, target: { kind: 'page', pageIndex: 3 } };
    const r = assembleInlines([t('see the', { wrappers: [link] }), br, t('appendix', { wrappers: [link] })]);
    expect(r.inlines).toEqual([{ kind: 'link', target: { kind: 'page', pageIndex: 3 }, children: [{ kind: 'text', text: 'see the appendix' }] }]);
  });

  it('returns nothing for blank content and does not change the tokens it was given', () => {
    const tokens = [t(`end${SHY}`), br, t('ing')];
    expect(assembleInlines([t('  '), br, t('\n')]).plainText).toBe('');
    assembleInlines(tokens);
    expect((tokens[0] as { text: string }).text).toBe(`end${SHY}`);
  });
});

describe('inlinesToTokens (Phase 2, PR C)', () => {
  it('round-trips an assembled inline tree, wrappers, styles and page markers included', () => {
    const link: Wrapper = { kind: 'link', key: 1, target: { kind: 'uri', uri: 'https://example.org/synthetic' } };
    const span: Wrapper = { kind: 'span', key: 2, lang: 'de' };
    const { inlines } = assembleInlines([
      { t: 'page', pageIndex: 0 }, t('Plain '), t('bold', { bold: true }), t(' and '), t('both', { bold: true, italic: true }), t(' '),
      t('linked', { wrappers: [link] }), t(' ', { wrappers: [link] }), t('Tag', { wrappers: [link, span], italic: true }), br, { t: 'page', pageIndex: 1 }, t('end'),
    ]);
    let key = 10;
    const tokens = inlinesToTokens(inlines, () => key++);
    expect(tokens.map((x) => x.text).join('')).toBe(inlineText(inlines));
    expect(buildInlineTree(tokens)).toEqual(inlines);
  });
});

describe('assembleInlines: page-break markers (Phase 2, PR B)', () => {
  const pg = (pageIndex: number): InlineToken => ({ t: 'page', pageIndex });
  const pb = (pageIndex: number) => ({ kind: 'pagebreak', pageIndex });
  const text = (s: string) => ({ kind: 'text', text: s });

  it('puts a marker before the first text from its page, after the space between the lines', () => {
    const r = assembleInlines([pg(0), t('The end of a page'), br, pg(1), t('and the next.')]);
    expect(r.inlines).toEqual([pb(0), text('The end of a page '), pb(1), text('and the next.')]);
    expect(r.plainText).toBe('The end of a page and the next.');
    expect(inlineText(r.inlines)).toBe(r.plainText);
  });

  it('never splits a word hyphenated across the page turn: the marker goes after the word', () => {
    expect(assembleInlines([t(`a hyphen${SHY}`), br, pg(4), t('ated word')]).inlines).toEqual([text('a hyphenated '), pb(4), text('word')]);
    const hard = assembleInlines([t('East-'), br, pg(5), t('West'), t(' side')]);
    expect(hard.inlines).toEqual([text('East-West '), pb(5), text('side')]);
    // No space after the word in this block: the marker ends the block.
    expect(assembleInlines([t(`hyphen${SHY}`), br, pg(6), t('ated')]).inlines).toEqual([text('hyphenated'), pb(6)]);
  });

  it('keeps a marker with no text after it at the end, and a marker inside a style only when the text on both sides shares it', () => {
    expect(assembleInlines([t('Last words'), br, pg(2), t('  ')]).inlines).toEqual([text('Last words'), pb(2)]);
    expect(assembleInlines([t('plain '), pg(3), t('italic', { italic: true })]).inlines)
      .toEqual([text('plain '), pb(3), { kind: 'em', children: [text('italic')] }]);
    expect(assembleInlines([t('one ', { italic: true }), pg(3), t('two', { italic: true })]).inlines)
      .toEqual([{ kind: 'em', children: [text('one '), pb(3), text('two')] }]);
  });

  it('gives only markers (no text) for a block with no visible text', () => {
    const r = assembleInlines([pg(1), t('  ')]);
    expect(r.plainText).toBe('');
    expect(r.inlines).toEqual([pb(1)]);
  });
});
