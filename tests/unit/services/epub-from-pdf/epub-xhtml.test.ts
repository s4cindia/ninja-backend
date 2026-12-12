/**
 * Book Model -> XHTML serialisation (EPUB-from-PDF Phase 1, PR 4). Synthetic blocks only.
 */
import { describe, it, expect } from 'vitest';
import { blockToXhtml, inlinesToXhtml, EpubWriterError, type XhtmlContext } from '../../../../src/services/epub-from-pdf/epub-xhtml';
import type { Block, Inline, ListBlock, TableBlock } from '../../../../src/services/epub-from-pdf/book-model';
import type { ImageAsset } from '../../../../src/services/epub-from-pdf/figure-images';

function ctx(over: Partial<XhtmlContext> = {}): XhtmlContext & { reported: string[] } {
  const reported: string[] = [];
  let n = 0;
  return {
    reported,
    assets: {},
    newId: (p) => `${p}-${++n}`,
    report: (code) => { reported.push(code); },
    resolvePage: () => null,
    ...over,
  };
}

const t = (text: string): Inline => ({ kind: 'text', text });
const para = (text: string): Block => ({ kind: 'para', id: null, pageIndex: null, lang: null, inlines: [t(text)] });
const list = (ordered: boolean, labels: (string | null)[], numbering: ListBlock['numbering'] = null): ListBlock => ({
  kind: 'list', id: null, pageIndex: null, lang: null, ordered, numbering,
  items: labels.map((label, i) => ({ label, blocks: [para(`Item ${i + 1}`)] })),
});

describe('inlinesToXhtml', () => {
  it('escapes markup characters and drops characters XML forbids', () => {
    const bad = `a${String.fromCharCode(1)}b${String.fromCharCode(0xfffe)}c`;
    expect(inlinesToXhtml([t('<x> & "y"'), t(bad)], ctx())).toBe('&lt;x&gt; &amp; "y"abc');
  });

  it('writes em, strong, lang spans, abbreviations and safe links', () => {
    const c = ctx();
    const html = inlinesToXhtml([
      { kind: 'strong', children: [{ kind: 'em', children: [t('both')] }] },
      { kind: 'span', lang: 'de-DE', children: [t('Hallo')] },
      { kind: 'abbr', title: 'Web "Content"', children: [t('WC')] },
      { kind: 'link', target: { kind: 'uri', uri: 'https://example.org/a b?q=1&r=2' }, children: [t('site')] },
      { kind: 'link', target: { kind: 'uri', uri: 'javascript:alert(1)' }, children: [t('bad')] },
    ], c);
    expect(html).toBe(
      '<strong><em>both</em></strong><span lang="de-DE" xml:lang="de-DE">Hallo</span>' +
      '<abbr title="Web &quot;Content&quot;">WC</abbr>' +
      '<a href="https://example.org/a%20b?q=1&amp;r=2">site</a>bad',
    );
    expect(c.reported).toEqual(['LINK_URI_DROPPED']);
  });

  it('resolves page links through the writer, and keeps the text when it cannot', () => {
    const c = ctx({ resolvePage: (p) => (p === 4 ? 'd002.xhtml#page-5' : null) });
    expect(inlinesToXhtml([{ kind: 'link', target: { kind: 'page', pageIndex: 4 }, children: [t('ch 2')] }], c))
      .toBe('<a href="d002.xhtml#page-5">ch 2</a>');
    expect(inlinesToXhtml([{ kind: 'link', target: { kind: 'page', pageIndex: 9 }, children: [t('gone')] }], c)).toBe('gone');
    expect(c.reported).toEqual(['LINK_TARGET_UNRESOLVED']);
  });

  it('writes a line break as <br />', () => {
    expect(inlinesToXhtml([t('Title'), { kind: 'break', children: [] }, t('Source: invented')], ctx()))
      .toBe('Title<br />Source: invented');
  });
});

describe('blockToXhtml: lists', () => {
  it('uses a native ol when the labels are the plain sequence, with type and start', () => {
    expect(blockToXhtml(list(true, ['1.', '2.', '3.']), ctx())).toBe('<ol><li>Item 1</li><li>Item 2</li><li>Item 3</li></ol>');
    expect(blockToXhtml(list(true, ['(c)', '(d)']), ctx())).toBe('<ol type="a" start="3"><li>Item 1</li><li>Item 2</li></ol>');
    expect(blockToXhtml(list(true, ['iv.', 'v.']), ctx())).toBe('<ol type="i" start="4"><li>Item 1</li><li>Item 2</li></ol>');
    expect(blockToXhtml(list(true, ['A', 'B']), ctx())).toBe('<ol type="A"><li>Item 1</li><li>Item 2</li></ol>');
    expect(blockToXhtml(list(true, [null, null], 'upper-roman'), ctx())).toBe('<ol type="I"><li>Item 1</li><li>Item 2</li></ol>');
  });

  it('keeps printed labels that are not a plain sequence, as a role=list', () => {
    expect(blockToXhtml(list(true, ['1.1', '1.2']), ctx())).toBe(
      '<ol class="labelled" role="list"><li><span class="lbl">1.1</span> Item 1</li><li><span class="lbl">1.2</span> Item 2</li></ol>');
    expect(blockToXhtml(list(true, ['1.', '3.']), ctx())).toContain('class="labelled"');
  });

  it('drops bullet characters for a native ul, but keeps word labels', () => {
    expect(blockToXhtml(list(false, ['•', '-']), ctx())).toBe('<ul><li>Item 1</li><li>Item 2</li></ul>');
    expect(blockToXhtml(list(false, ['Step', 'Note']), ctx())).toContain('<ul class="labelled" role="list"><li><span class="lbl">Step</span>');
  });

  it('puts the label inside the first paragraph of a multi-block item', () => {
    const l: ListBlock = { ...list(true, ['1.1']), items: [{ label: '1.1', blocks: [para('First'), para('Second')] }] };
    expect(blockToXhtml(l, ctx())).toBe('<ol class="labelled" role="list"><li><p><span class="lbl">1.1</span> First</p><p>Second</p></li></ol>');
  });
});

describe('blockToXhtml: tables, figures, asides', () => {
  it('writes caption, sections, scope, spans, headers and a described-by summary', () => {
    const cell = (text: string, o: Partial<TableBlock['body'][0]['cells'][0]> = {}) =>
      ({ header: false, scope: null, rowSpan: 1, colSpan: 1, headers: [], id: null, blocks: [para(text)], ...o });
    const table: TableBlock = {
      kind: 'table', id: 'tbl-1', pageIndex: null, lang: null, caption: [t('Results')], summary: 'Two years',
      head: [{ cells: [cell('Year', { header: true, scope: 'col', id: 'h1' }), cell('Value', { header: true, scope: 'both', colSpan: 2 })] }],
      body: [{ cells: [cell('2026', { header: true, scope: 'row', rowSpan: 2 }), cell('10', { headers: ['h1'] })] }],
      foot: [],
    };
    expect(blockToXhtml(table, ctx())).toBe([
      '<p id="table-summary-1" class="visually-hidden">Two years</p>',
      '<table id="tbl-1" aria-describedby="table-summary-1">',
      '<caption>Results</caption>',
      '<thead>',
      '<tr><th id="h1" scope="col">Year</th><th colspan="2">Value</th></tr>',
      '</thead>',
      '<tbody>',
      '<tr><th scope="row" rowspan="2">2026</th><td headers="h1">10</td></tr>',
      '</tbody>',
      '</table>',
    ].join('\n'));
  });

  it('writes a figure with its alt, size and caption, and refuses one with no image or alt', () => {
    const asset = { imageId: 'img-0001', href: 'images/img-0001.png', mediaType: 'image/png', width: 40, height: 20 } as ImageAsset;
    const fig: Block = {
      kind: 'figure', id: 'fig-1', pageIndex: 2, lang: null, alt: 'A "bar" chart', formula: false, caption: [t('Figure 1')],
      image: { id: 'img-0001', pageIndex: 2, content: [] },
    };
    expect(blockToXhtml(fig, ctx({ assets: { 'img-0001': asset } }))).toBe(
      '<figure id="fig-1"><img src="../images/img-0001.png" alt="A &quot;bar&quot; chart" width="40" height="20"/><figcaption>Figure 1</figcaption></figure>');
    expect(() => blockToXhtml(fig, ctx())).toThrow(EpubWriterError);
    expect(() => blockToXhtml({ ...fig, alt: null }, ctx({ assets: { 'img-0001': asset } }))).toThrow(/no alt text/);
  });

  it('writes notes as visible role=note asides and sidebars as asides', () => {
    expect(blockToXhtml({ kind: 'aside', role: 'note', id: null, pageIndex: null, lang: null, blocks: [para('Source.')] }, ctx()))
      .toBe('<aside class="note" role="note">\n<p>Source.</p>\n</aside>');
    expect(blockToXhtml({ kind: 'aside', role: 'sidebar', id: null, pageIndex: null, lang: 'fr', blocks: [para('Boîte')] }, ctx()))
      .toBe('<aside lang="fr" xml:lang="fr">\n<p>Boîte</p>\n</aside>');
  });

  it('writes certified heading levels as they are', () => {
    expect(blockToXhtml({ kind: 'heading', level: 3, id: 'h-0001', pageIndex: null, lang: null, inlines: [t('Deep')] }, ctx()))
      .toBe('<h3 id="h-0001">Deep</h3>');
  });
});
