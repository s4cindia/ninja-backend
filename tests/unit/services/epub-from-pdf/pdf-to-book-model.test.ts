/**
 * PDF adapter: tagged PDF tree -> Book Model (EPUB-from-PDF Phase 1, PR 2).
 * Trees are built by hand here (plus two end-to-end runs through synthetic
 * tagged PDFs from fixtures/build-tagged-pdf.ts). No real content.
 */
import { describe, it, expect } from 'vitest';
import { buildBookModel, BookModelError } from '../../../../src/services/epub-from-pdf/pdf-to-book-model';
import { inlineText } from '../../../../src/services/epub-from-pdf/book-model-inlines';
import type {
  Block, BookModel, FigureBlock, HeadingBlock, ListBlock, ParaBlock, TableBlock,
} from '../../../../src/services/epub-from-pdf/book-model';
import {
  readTaggedPdfTree,
  type AttributeValue, type TaggedPdfTree, type TreeContent, type TreeElement, type TreeNode, type TreeObjectRef,
} from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { buildTaggedPdf, mc, artifact } from './fixtures/build-tagged-pdf';
import { measureEventLoopLag } from '../../../../src/utils/event-loop-lag';
import { notesBook } from './fixtures/notes-book';

// ─── Tree builders ───────────────────────────────────────────────────────

const REGULAR = 0;
const BOLD = 1;
const ITALIC = 2;
let nextMcid = 0;

/** A marked-content sequence: one line of text by default (eol). */
function txt(text: string, o: { font?: number; eol?: boolean; page?: number } = {}): TreeContent {
  return {
    kind: 'content', pageIndex: o.page ?? 0, mcid: nextMcid++, inXObject: false, found: true,
    runs: [{ text, font: o.font ?? REGULAR, eol: o.eol ?? true }],
  };
}

interface ElOpts {
  raw?: string; standard?: boolean; id?: string; lang?: string; alt?: string; actualText?: string;
  expansion?: string; attrs?: Record<string, AttributeValue>; page?: number;
}

function el(role: string, children: TreeNode[] = [], o: ElOpts = {}): TreeElement {
  return {
    kind: 'element', rawTag: o.raw ?? role, role, standard: o.standard ?? true,
    id: o.id ?? null, lang: o.lang ?? null, alt: o.alt ?? null, actualText: o.actualText ?? null,
    expansion: o.expansion ?? null, title: null, attributes: o.attrs ?? {}, pageIndex: o.page ?? 0, children,
  };
}

const linkTo = (o: { uri?: string; page?: number; contents?: string }): TreeObjectRef => ({
  kind: 'object', pageIndex: 0, subtype: 'Link', uri: o.uri ?? null, destPageIndex: o.page ?? null, contents: o.contents ?? null,
});

function tree(root: TreeNode[], o: Partial<TaggedPdfTree> = {}): TaggedPdfTree {
  return {
    pageCount: 10, marked: true, lang: 'en-GB', infoTitle: 'Synthetic Title', xmpTitle: null, xmpDocumentId: null, xmpCreators: [], pageLabels: null, outline: [],
    root,
    fonts: [
      { name: 'Synth-Regular', bold: false, italic: false, black: false },
      { name: 'Synth-Bold', bold: false, italic: false, black: false },
      { name: 'Synth-Italic', bold: false, italic: false, black: false },
    ],
    stats: { elements: 0, contentRefs: 0, contentRefsFound: 0, objectRefs: 0, maxDepth: 0, nonStandardTags: {}, skipped: 0 },
    ...o,
  };
}

const allBlocks = (m: BookModel): Block[] => m.divisions.flatMap((d) => d.blocks);
const textOf = (b: Block): string => ('inlines' in b ? inlineText(b.inlines) : '');
const issue = (m: BookModel, code: string) => m.report.issues.find((i) => i.code === code);

// ─── Tests ───────────────────────────────────────────────────────────────

describe('buildBookModel: refusals', () => {
  it('refuses an untagged PDF', async () => {
    await expect(buildBookModel(tree([]))).rejects.toMatchObject({ code: 'NOT_TAGGED' });
  });

  it('refuses a PDF with no document language, with a clear message', async () => {
    const err = await buildBookModel(tree([el('P', [txt('Hello')])], { lang: null })).catch((e) => e);
    expect(err).toBeInstanceOf(BookModelError);
    expect(err.code).toBe('LANGUAGE_MISSING');
    expect(err.message).toMatch(/no document language/);
    expect(err.message).toMatch(/re-certify/);
  });

  it('refuses an invalid language tag rather than guessing', async () => {
    await expect(buildBookModel(tree([el('P', [txt('Hello')])], { lang: 'English' }))).rejects.toMatchObject({ code: 'LANGUAGE_INVALID' });
  });

  it('refuses a tree with no content', async () => {
    await expect(buildBookModel(tree([el('Document', [el('P', [txt('   ')])])]))).rejects.toMatchObject({ code: 'NO_CONTENT' });
  });
});

describe('buildBookModel: text', () => {
  it('converts headings and paragraphs, joining lines and dropping whole-heading bold', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('Chapter', { font: BOLD, eol: false }), txt(' One', { font: BOLD })]),
      el('P', [txt('The first line of the'), txt('paragraph, with a '), txt('key', { font: BOLD, eol: false }), txt(' term.')]),
    ])]));

    const [h1, p] = allBlocks(m) as [HeadingBlock, ParaBlock];
    expect(h1).toMatchObject({ kind: 'heading', level: 1, inlines: [{ kind: 'text', text: 'Chapter One' }] });
    expect(h1.id).toMatch(/^h-\d{4}$/);
    expect(p.inlines).toEqual([
      { kind: 'text', text: 'The first line of the paragraph, with a ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'key' }] },
      { kind: 'text', text: ' term.' },
    ]);
    expect(m.metadata).toEqual({ title: 'Synthetic Title', language: 'en-GB' });
  });

  it('applies /ActualText in place of the content, and Em/Strong tags', async () => {
    const m = await buildBookModel(tree([el('P', [
      txt('Value ', { eol: false }),
      el('Span', [txt('x2', { eol: false })], { actualText: 'x squared' }),
      txt(' is ', { eol: false }),
      el('Em', [txt('small', { eol: false })]),
      txt('.', { eol: false }),
    ])]));
    expect((allBlocks(m)[0] as ParaBlock).inlines).toEqual([
      { kind: 'text', text: 'Value x squared is ' },
      { kind: 'em', children: [{ kind: 'text', text: 'small' }] },
      { kind: 'text', text: '.' },
    ]);
    expect(m.report.stats.coverage.ratio).toBe(1);
  });

  it('marks language changes: a span inline, a lang on a block, nothing when unchanged', async () => {
    const m = await buildBookModel(tree([
      el('P', [txt('Say ', { eol: false }), el('Span', [txt('Guten Tag', { eol: false })], { lang: 'de-DE' }), txt('.', { eol: false })]),
      el('P', [txt('Bonjour à tous.')], { lang: 'fr' }),
      el('P', [txt('Same language.')], { lang: 'EN-gb' }),
    ]));
    const [a, b, c] = allBlocks(m) as ParaBlock[];
    expect(a.inlines[1]).toEqual({ kind: 'span', lang: 'de-DE', children: [{ kind: 'text', text: 'Guten Tag' }] });
    expect(b.lang).toBe('fr');
    expect(c.lang).toBeNull();
  });

  it('reads italic from the font', async () => {
    const m = await buildBookModel(tree([el('P', [txt('See ', { eol: false }), txt('Title', { font: ITALIC, eol: false })])]));
    expect((allBlocks(m)[0] as ParaBlock).inlines[1]).toEqual({ kind: 'em', children: [{ kind: 'text', text: 'Title' }] });
  });

  it('turns an expansion into an abbreviation', async () => {
    const m = await buildBookModel(tree([el('P', [txt('Follow ', { eol: false }), el('Span', [txt('WCAG', { eol: false })], { expansion: 'Web Content Accessibility Guidelines' })])]));
    expect((allBlocks(m)[0] as ParaBlock).inlines[1]).toEqual({
      kind: 'abbr', title: 'Web Content Accessibility Guidelines', children: [{ kind: 'text', text: 'WCAG' }],
    });
  });

  it('converts links to web addresses and pages, and falls back to the annotation text', async () => {
    const m = await buildBookModel(tree([el('P', [
      el('Link', [txt('the site', { eol: false }), linkTo({ uri: 'https://example.org/synthetic' })]),
      txt(', ', { eol: false }),
      el('Link', [txt('chapter 2', { eol: false }), linkTo({ page: 5 })]),
      txt(' and ', { eol: false }),
      el('Link', [linkTo({ uri: 'https://example.org/empty', contents: 'Example site' })]),
    ])]));
    const inl = (allBlocks(m)[0] as ParaBlock).inlines;
    expect(inl[0]).toEqual({ kind: 'link', target: { kind: 'uri', uri: 'https://example.org/synthetic' }, children: [{ kind: 'text', text: 'the site' }] });
    expect(inl[2]).toEqual({ kind: 'link', target: { kind: 'page', pageIndex: 5 }, children: [{ kind: 'text', text: 'chapter 2' }] });
    expect(inl[4]).toMatchObject({ kind: 'link', children: [{ kind: 'text', text: 'Example site' }] });
    expect(m.report.stats.links).toBe(3);
  });

  it('puts a note after the paragraph it interrupts', async () => {
    const m = await buildBookModel(tree([el('P', [
      txt('A claim', { eol: false }),
      el('Note', [el('P', [txt('The source.')])]),
      txt(' continues here.'),
    ])]));
    const [p, note] = allBlocks(m);
    expect(textOf(p)).toBe('A claim continues here.');
    expect(note).toMatchObject({ kind: 'aside', role: 'note' });
  });

  it('drops the printed TOC and artifact elements, and excludes them from coverage', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('TOC', [el('TOCI', [txt('Chapter 1 .... 5')])]),
      el('Artifact', [txt('Running head')]),
      el('P', [txt('Body text.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['Body text.']);
    expect(issue(m, 'TOC_DROPPED')).toBeDefined();
    expect(m.report.stats.coverage).toMatchObject({ droppedChars: 'Chapter1....5Runninghead'.length, ratio: 1 });
  });

  it('converts an unknown tag as a paragraph at block level and keeps it inline inside a paragraph, reporting both', async () => {
    const m = await buildBookModel(tree([
      el('BodyCopy', [txt('Custom block.')], { standard: false }),
      el('P', [el('Fancy', [txt('Lead-in', { eol: false })], { standard: false }), txt(' rest of the paragraph.')]),
    ]));
    expect(allBlocks(m).map((b) => [b.kind, textOf(b)])).toEqual([
      ['para', 'Custom block.'],
      ['para', 'Lead-in rest of the paragraph.'],
    ]);
    expect(m.report.stats.unknownTags).toEqual({ BodyCopy: 1, Fancy: 1 });
    expect(issue(m, 'UNKNOWN_TAG_AS_PARAGRAPH')?.samples).toEqual(['BodyCopy']);
    expect(issue(m, 'UNKNOWN_TAG_INLINE')?.samples).toEqual(['Fancy']);
  });

  it('levels a generic H heading by section depth and says so', async () => {
    const m = await buildBookModel(tree([el('Sect', [el('H', [txt('Top')]), el('Sect', [el('H', [txt('Nested')])])])]));
    expect(allBlocks(m).map((b) => (b as HeadingBlock).level)).toEqual([1, 2]);
    expect(issue(m, 'HEADING_LEVEL_GUESSED')?.severity).toBe('warning');
  });

  it('raises an error when text coverage is below the threshold', async () => {
    const ok = await buildBookModel(tree([el('P', [txt('Kept.')])]));
    expect(ok.report.stats.coverage).toMatchObject({ sourceChars: 5, convertedChars: 5, ratio: 1 });
    expect(issue(ok, 'TEXT_COVERAGE_LOW')).toBeUndefined();

    // Full coverage can't fall below a threshold above 100%: proves the check is wired.
    const strict = await buildBookModel(tree([el('P', [txt('Kept.')])]), { minTextCoverage: 1.01 });
    expect(issue(strict, 'TEXT_COVERAGE_LOW')).toMatchObject({ severity: 'error' });
  });

  it('reports content references pdfjs could not find', async () => {
    const m = await buildBookModel(tree([el('P', [txt('Text.')])], {
      stats: { elements: 1, contentRefs: 3, contentRefsFound: 1, objectRefs: 0, maxDepth: 1, nonStandardTags: {}, skipped: 0 },
    }));
    expect(issue(m, 'CONTENT_NOT_FOUND')).toMatchObject({ severity: 'warning', count: 2 });
  });
});

describe('buildBookModel: lists, tables, figures', () => {
  it('builds ordered and unordered lists from ListNumbering or labels, with nesting', async () => {
    const li = (label: string, body: string, extra: TreeNode[] = []) =>
      el('LI', [el('Lbl', [txt(label, { eol: false })]), el('LBody', [txt(body), ...extra])]);
    const m = await buildBookModel(tree([
      el('L', [li('1.', 'First'), li('2.', 'Second', [el('L', [li('•', 'Inner')])])]),
      el('L', [li('a)', 'Alpha')], { attrs: { ListNumbering: 'Disc' } }),
    ]));
    const [ol, ul] = allBlocks(m) as ListBlock[];
    expect(ol).toMatchObject({ ordered: true, numbering: null });
    expect(ol.items.map((i) => i.label)).toEqual(['1.', '2.']);
    expect(textOf(ol.items[0].blocks[0])).toBe('First');
    const nested = ol.items[1].blocks[1] as ListBlock;
    expect(nested).toMatchObject({ kind: 'list', ordered: false });
    expect(textOf(nested.items[0].blocks[0])).toBe('Inner');
    expect(ul).toMatchObject({ ordered: false, numbering: 'disc' });
  });

  it('builds a table with head and body, scope, headers, spans, caption and summary', async () => {
    const m = await buildBookModel(tree([el('Table', [
      el('Caption', [txt('Table 1: Synthetic results', { font: BOLD })]),
      el('THead', [el('TR', [
        el('TH', [txt('Year', { font: BOLD })], { id: 'h year', attrs: { Scope: 'Column' } }),
        el('TH', [txt('Value')], { id: 'h-value', attrs: { Scope: 'Column', ColSpan: 2 } }),
      ])]),
      el('TBody', [el('TR', [
        el('TH', [txt('2026')], { attrs: { Scope: 'Row', RowSpan: 2 } }),
        el('TD', [txt('10')], { attrs: { Headers: ['h year', 'h-value', 'missing'] } }),
      ])]),
    ], { attrs: { Summary: 'Values by year' } })]));

    const table = allBlocks(m)[0] as TableBlock;
    expect(inlineText(table.caption!)).toBe('Table 1: Synthetic results');
    expect(table.summary).toBe('Values by year');
    expect(table.head[0].cells.map((c) => [c.header, c.scope, c.colSpan, c.id])).toEqual([
      [true, 'col', 1, 'h-year'], [true, 'col', 2, 'h-value'],
    ]);
    expect(textOf(table.head[0].cells[0].blocks[0])).toBe('Year');
    expect((table.head[0].cells[0].blocks[0] as ParaBlock).inlines).toEqual([{ kind: 'text', text: 'Year' }]);
    expect(table.body[0].cells[0]).toMatchObject({ header: true, scope: 'row', rowSpan: 2 });
    expect(table.body[0].cells[1]).toMatchObject({ header: false, headers: ['h-year', 'h-value'] });
    expect(issue(m, 'TABLE_HEADER_ID_UNKNOWN')).toBeDefined();
  });

  it('keeps figure alt text, takes a caption from inside or beside the figure, and replaces figure text', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('Figure', [txt('chart label'), el('Caption', [txt('Figure 1: Inside')])], { alt: 'A synthetic bar chart' }),
      el('Figure', [txt('')], { alt: 'A second chart', page: 2 }),
      el('Caption', [txt('Figure 2: Beside')]),
      el('Formula', [txt('E=mc2')], { actualText: 'E equals m c squared' }),
    ])]));
    const [f1, f2, f3] = allBlocks(m) as FigureBlock[];
    expect(f1).toMatchObject({ kind: 'figure', alt: 'A synthetic bar chart', formula: false });
    expect(inlineText(f1.caption!)).toBe('Figure 1: Inside');
    expect(f1.image.id).toBe('img-0001');
    expect(f1.image.content).toHaveLength(1);
    expect(inlineText(f2.caption!)).toBe('Figure 2: Beside');
    expect(f2.pageIndex).toBe(2);
    expect(f3).toMatchObject({ formula: true, alt: 'E equals m c squared' });
    expect(allBlocks(m)).toHaveLength(3);
    expect(m.report.stats.coverage).toMatchObject({ figureChars: 'chartlabelE=mc2'.length, ratio: 1 });
  });

  it('attaches a caption one grouping level up without reporting it as unattached', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('Figure', [txt('')], { alt: 'A synthetic diagram', page: 4 }),
      el('Sect', [el('Caption', [txt('A caption in its own section', { page: 4 })], { page: 4 })], { page: 4 }),
    ])]));
    const [fig] = allBlocks(m) as FigureBlock[];
    expect(inlineText(fig.caption!)).toBe('A caption in its own section');
    expect(allBlocks(m)).toHaveLength(1);
    expect(issue(m, 'CAPTION_UNATTACHED')).toBeUndefined();
  });

  it('reports a caption still a paragraph at the end exactly once, with its page', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('P', [txt('Text before.')]),
      el('Sect', [el('Caption', [txt('A caption with nothing beside it', { page: 6 })], { page: 6 })], { page: 6 }),
      el('P', [txt('Text after.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['Text before.', 'A caption with nothing beside it', 'Text after.']);
    expect(issue(m, 'CAPTION_UNATTACHED')).toMatchObject({ severity: 'warning', count: 1, samples: ['page 7'] });
  });

  it('reports a figure without alt text as an error', async () => {
    const m = await buildBookModel(tree([el('Figure', [txt('')], { page: 3, id: 'fig-x' }), el('P', [txt('Text.')])]));
    expect(issue(m, 'FIGURE_WITHOUT_ALT')).toMatchObject({ severity: 'error', count: 1, samples: ['Figure on page 4 (id fig-x)'] });
    expect(m.report.issues[0].severity).toBe('error');
  });
});

describe('buildBookModel: table titles tagged P', () => {
  const rows = () => [el('TR', [el('TD', [txt('Cell A')]), el('TD', [txt('Cell B')])])];

  it('makes a short, entirely bold P alone with a table its title, before the source-note caption', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('P', [txt('An invented grid of values', { font: BOLD })]),
      el('Table', [...rows(), el('Caption', [el('P', [txt('Source: an invented survey.')])])], { attrs: { Summary: 'Two invented cells' } }),
    ])]));
    expect(allBlocks(m)).toHaveLength(1);
    const table = allBlocks(m)[0] as TableBlock;
    expect(table.caption).toEqual([
      { kind: 'text', text: 'An invented grid of values' }, { kind: 'break', children: [] }, { kind: 'text', text: 'Source: an invented survey.' },
    ]);
    expect(inlineText(table.caption!)).toBe('An invented grid of values Source: an invented survey.');
    expect(issue(m, 'TABLE_TITLE_INFERRED')).toMatchObject({ severity: 'info', count: 1 });
    expect(m.report.stats.coverage.ratio).toBe(1);
  });

  it('makes the title the whole caption when the table has none', async () => {
    const m = await buildBookModel(tree([el('Sect', [el('P', [txt('Invented totals', { font: BOLD })]), el('Table', rows())])]));
    expect(allBlocks(m)).toHaveLength(1);
    expect(inlineText((allBlocks(m)[0] as TableBlock).caption!)).toBe('Invented totals');
  });

  it('leaves a short P that is not entirely bold as a paragraph', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('P', [txt('Partly bold ', { font: BOLD, eol: false }), txt('lead-in')]),
      el('Table', rows()),
    ])]));
    const [p, table] = allBlocks(m);
    expect(p.kind).toBe('para');
    expect((table as TableBlock).caption).toBeNull();
    expect(issue(m, 'TABLE_TITLE_INFERRED')).toBeUndefined();
  });

  it('does not add a second title to a table with a title caption', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('P', [txt('A bold line', { font: BOLD })]),
      el('Table', [el('Caption', [txt('The tagged title')]), ...rows()]),
    ])]));
    const [p, table] = allBlocks(m);
    expect(textOf(p)).toBe('A bold line');
    expect(inlineText((table as TableBlock).caption!)).toBe('The tagged title');
    expect(issue(m, 'TABLE_TITLE_INFERRED')).toBeUndefined();
  });

  it('keeps the title paragraph\'s own language in the caption', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('P', [txt('Ein erfundener Titel', { font: BOLD })], { lang: 'de-DE' }),
      el('Table', rows()),
    ])]));
    const table = allBlocks(m)[0] as TableBlock;
    expect(table.caption).toEqual([{ kind: 'span', lang: 'de-DE', children: [{ kind: 'text', text: 'Ein erfundener Titel' }] }]);
  });

  it('infers no title from a bold P that holds a nested table', async () => {
    const m = await buildBookModel(tree([el('Sect', [
      el('P', [txt('A bold line', { font: BOLD }), el('Table', rows())]),
      el('Table', rows()),
    ])]));
    expect(allBlocks(m).filter((b) => b.kind === 'table').every((b) => (b as TableBlock).caption === null)).toBe(true);
    expect(issue(m, 'TABLE_TITLE_INFERRED')).toBeUndefined();
  });

  it('infers nothing when the group holds more than the P and the table, or the P is long', async () => {
    const long = 'An invented bold sentence that goes on '.repeat(5);
    const m = await buildBookModel(tree([el('Document', [
      el('Sect', [el('P', [txt('A bold line', { font: BOLD })]), el('Table', rows()), el('P', [txt('After the table.')])]),
      el('Sect', [el('P', [txt(long, { font: BOLD })]), el('Table', rows())]),
    ])]));
    expect(allBlocks(m).map((b) => b.kind)).toEqual(['para', 'table', 'para', 'para', 'table']);
    expect(issue(m, 'TABLE_TITLE_INFERRED')).toBeUndefined();
  });
});

describe('buildBookModel: printed lists dropped with their headings and labels', () => {
  const tocItem = (s: string) => el('TOCI', [txt(s)]);

  it('drops the heading of a printed contents and of a list of lists with its labels, reporting them', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('An Invented Book')]),
      el('P', [txt('An invented subtitle')]),
      el('Sect', [
        el('H2', [txt('Invented contents')]),
        el('TOC', [tocItem('One .... 1'), tocItem('Two .... 2')]),
        el('H2', [txt('Invented lists')]),
        el('P', [txt('Charts')]),
        el('TOC', [tocItem('Chart A .... 1')]),
        el('P', [txt('Grids')]),
        el('TOC', [tocItem('Grid A .... 2')]),
      ]),
      el('H1', [txt('Chapter one')]),
      el('P', [txt('Body text.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['An Invented Book', 'An invented subtitle', 'Chapter one', 'Body text.']);
    expect(issue(m, 'TOC_LEFTOVERS_DROPPED')).toMatchObject({ severity: 'info', count: 4 });
    expect(issue(m, 'TOC_DROPPED')).toMatchObject({ count: 3 });
    expect(m.report.stats.coverage.ratio).toBe(1);
  });

  it('drops a heading whose section is only a group holding the printed list', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H2', [txt('Invented contents')]),
      el('Div', [el('P', [txt('Chapters')]), el('TOC', [tocItem('One .... 1')])]),
      el('H2', [txt('A real section')]),
      el('P', [txt('Body text.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['A real section', 'Body text.']);
  });

  it('keeps a part heading followed by its part contents and a deeper chapter heading', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('Invented part')]),
      el('TOC', [tocItem('Chapter one .... 1'), tocItem('Chapter two .... 9')]),
      el('H2', [txt('Chapter one')]),
      el('P', [txt('Body text.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['Invented part', 'Chapter one', 'Body text.']);
    expect(issue(m, 'TOC_DROPPED')).toMatchObject({ count: 1 });
    expect(issue(m, 'TOC_LEFTOVERS_DROPPED')).toBeUndefined();
  });

  it('ends a generic H heading\'s section at any heading', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H', [txt('Invented contents')]),
      el('TOC', [tocItem('One .... 1')]),
      el('H2', [txt('A real section')]),
      el('P', [txt('Body text.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['A real section', 'Body text.']);
  });

  it('keeps a P before a printed list when its ActualText is long', async () => {
    const spoken = 'An invented replacement text that is far longer than any label would be.';
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('Invented part')]),
      el('P', [txt('X')], { actualText: spoken }),
      el('TOC', [tocItem('One .... 1')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['Invented part', spoken]);
    expect(issue(m, 'TOC_LEFTOVERS_DROPPED')).toBeUndefined();
  });

  it('keeps a heading with other content beside the printed list, and a long paragraph before it', async () => {
    const long = 'An invented paragraph of real prose that introduces the chapter in more than a few words.';
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('Invented part')]),
      el('P', [txt(long)]),
      el('TOC', [tocItem('One .... 1')]),
      el('P', [txt('More prose after the list.')]),
    ])]));
    expect(allBlocks(m).map(textOf)).toEqual(['Invented part', long, 'More prose after the list.']);
    expect(issue(m, 'TOC_LEFTOVERS_DROPPED')).toBeUndefined();
  });
});

describe('buildBookModel: divisions and stats', () => {
  it('splits chapters at the highest level occurring more than once and counts blocks', async () => {
    const m = await buildBookModel(tree([el('Document', [
      el('H1', [txt('Book Title')]),
      el('H2', [txt('Chapter 1', { page: 3 })], { page: 3 }), el('P', [txt('a', { page: 3 })]),
      el('H2', [txt('Chapter 2', { page: 7 })], { page: 7 }), el('P', [txt('b', { page: 7 })]),
    ])]));
    expect(m.divisions.map((d) => [d.title, d.startPageIndex])).toEqual([['Book Title', 0], ['Chapter 1', 3], ['Chapter 2', 7]]);
    expect(m.report.stats).toMatchObject({ splitLevel: 2, divisions: 3, headingsByLevel: { 1: 1, 2: 2 }, paragraphs: 2 });
  });

  it('keeps generated heading ids clear of the PDF\'s own', async () => {
    const m = await buildBookModel(tree([el('H1', [txt('A')], { id: 'h-0007' }), el('H1', [txt('B')])]));
    expect(allBlocks(m).map((b) => b.id)).toEqual(['h-0007', 'h-0008']);
  });

  it('converts a large tree without blocking the event loop', async () => {
    const n = 20_000;
    const big = tree([el('Document', Array.from({ length: n }, (_, i) => (i % 500 === 0 ? el('H1', [txt(`Chapter ${i}`)]) : el('P', [txt(`Paragraph ${i}.`)]))))]);
    const { result, maxEventLoopLagMs } = await measureEventLoopLag('test-book-model', () => buildBookModel(big));
    expect(result.divisions).toHaveLength(n / 500);
    expect(maxEventLoopLagMs).toBeLessThan(250);
  }, 60_000);
});

describe('buildBookModel: end to end from synthetic tagged PDFs', () => {
  it('reads and converts a small book', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en-GB',
      title: 'Synthetic Book',
      pages: [
        artifact('Running head') + mc('H1', 0, 'Chapter One', '{F2}', 720) + mc('P', 1, 'Plain text and', '{F1}', 700) + mc('P', 2, 'emphasis', '{F3}', 690),
        mc('H1', 0, 'Chapter Two', '{F2}', 720) + mc('LI', 1, 'One item', '{F1}', 700),
      ],
      roleMap: { Heading1: 'H1' },
      tree: [{
        tag: 'Document', kids: [
          { tag: 'Heading1', page: 0, kids: [{ mcid: 0 }] },
          { tag: 'P', page: 0, kids: [{ mcid: 1 }, { mcid: 2 }] },
          { tag: 'H1', page: 1, kids: [{ mcid: 0 }] },
          { tag: 'L', page: 1, attrs: { O: '/List', ListNumbering: '/Decimal' }, kids: [{ tag: 'LI', kids: [{ tag: 'LBody', kids: [{ mcid: 1 }] }] }] },
        ],
      }],
    });

    const m = await buildBookModel(await readTaggedPdfTree(pdf));

    expect(m.metadata).toEqual({ title: 'Synthetic Book', language: 'en-GB' });
    expect(m.divisions.map((d) => d.title)).toEqual(['Chapter One', 'Chapter Two']);
    const [, p] = m.divisions[0].blocks as [HeadingBlock, ParaBlock];
    expect(inlineText(p.inlines)).toBe('Plain text and emphasis');
    expect(p.inlines[p.inlines.length - 1]).toEqual({ kind: 'em', children: [{ kind: 'text', text: 'emphasis' }] });
    expect(m.divisions[1].blocks[1]).toMatchObject({ kind: 'list', ordered: true, numbering: 'decimal' });
    expect(JSON.stringify(m)).not.toContain('Running head');
    expect(m.report.stats.coverage.ratio).toBe(1);
  });

  it('records the grouping tags around each heading and types the divisions from tag names, then heading text (Phase 2, PR A)', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en-GB',
      title: 'Synthetic Book',
      pages: [
        mc('H1', 0, 'Description', '{F2}', 720) + mc('P', 1, 'About this book.', '{F1}', 700),
        mc('H1', 0, 'Opening Remarks', '{F2}', 720) + mc('P', 1, 'First chapter text.', '{F1}', 700),
        mc('H1', 0, 'Chapter 2', '{F2}', 720) + mc('P', 1, 'Second chapter text.', '{F1}', 700),
        mc('H1', 0, 'References', '{F2}', 720) + mc('P', 1, 'A reference.', '{F1}', 700),
        mc('H1', 0, 'Register', '{F2}', 720) + mc('P', 1, 'An entry, 3', '{F1}', 700),
      ],
      roleMap: { Story: 'Sect', Chapter: 'Sect' },
      tree: [{
        tag: 'Document', kids: [
          { tag: 'Story', kids: [{ tag: 'H1', page: 0, kids: [{ mcid: 0 }] }, { tag: 'P', page: 0, kids: [{ mcid: 1 }] }] },
          { tag: 'Chapter', kids: [{ tag: 'H1', page: 1, kids: [{ mcid: 0 }] }, { tag: 'P', page: 1, kids: [{ mcid: 1 }] }] },
          { tag: 'Story', kids: [{ tag: 'H1', page: 2, kids: [{ mcid: 0 }] }, { tag: 'P', page: 2, kids: [{ mcid: 1 }] }] },
          { tag: 'Sect', kids: [{ tag: 'H1', page: 3, kids: [{ mcid: 0 }] }, { tag: 'P', page: 3, kids: [{ mcid: 1 }] }] },
          { tag: 'Index', kids: [{ tag: 'H1', page: 4, kids: [{ mcid: 0 }] }, { tag: 'P', page: 4, kids: [{ mcid: 1 }] }] },
        ],
      }],
    });

    const m = await buildBookModel(await readTaggedPdfTree(pdf));

    const headings = m.divisions.map((d) => d.blocks[0] as HeadingBlock);
    expect(headings.map((h) => h.sectionTags)).toEqual([
      ['Story', 'Document'], ['Chapter', 'Document'], ['Story', 'Document'], ['Sect', 'Document'], ['Index', 'Document'],
    ]);
    expect(m.divisions.map((d) => [d.type, d.typeSource, d.matter])).toEqual([
      [null, null, 'front'],
      ['chapter', 'tag', 'body'],
      ['chapter', 'heading', 'body'],
      ['bibliography', 'heading', 'back'],
      ['index', 'tag', 'back'],
    ]);
    expect(m.report.stats.divisionTypes).toEqual({ none: 1, chapter: 2, bibliography: 1, index: 1 });
  });

  it('places one page-break marker per labelled page in a synthetic PDF, stacking a blank page (Phase 2, PR B)', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en-GB',
      pageLabels: [{ start: 0, style: 'r' }, { start: 2, style: 'D' }],
      xmpIds: { documentId: 'xmp.did:synthetic-doc' },
      pages: [
        mc('H1', 0, 'Front Matter', '{F2}', 740) + mc('P', 1, 'Front text.', '{F1}', 720),
        '',
        mc('H1', 0, 'Chapter 1', '{F2}', 740) + mc('P', 1, 'The chapter starts', '{F1}', 720),
        mc('P', 0, 'and ends.', '{F1}', 740),
      ],
      tree: [{
        tag: 'Document', kids: [
          { tag: 'H1', page: 0, kids: [{ mcid: 0 }] },
          { tag: 'P', page: 0, kids: [{ mcid: 1 }] },
          { tag: 'H1', page: 2, kids: [{ mcid: 0 }] },
          { tag: 'P', page: 2, kids: [{ mcid: 1 }, { mcid: 0, page: 3 }] },
        ],
      }],
    });

    const m = await buildBookModel(await readTaggedPdfTree(pdf));

    expect(m.source.pageLabels).toEqual(['i', 'ii', '1', '2']);
    expect(m.source.documentId).toBe('xmp.did:synthetic-doc');
    const kinds = (blocks: Block[]) => blocks.map((b) => (b.kind === 'pagebreak' ? `pagebreak:${b.pageIndex}` : b.kind));
    expect(kinds(m.divisions[0].blocks)).toEqual(['pagebreak:0', 'heading', 'para']);
    // The blank page's marker is stacked before the chapter's, both before its heading, in its file.
    expect(kinds(m.divisions[1].blocks)).toEqual(['pagebreak:1', 'pagebreak:2', 'heading', 'para']);
    const para = m.divisions[1].blocks[3] as ParaBlock;
    expect(para.inlines).toEqual([
      { kind: 'text', text: 'The chapter starts ' }, { kind: 'pagebreak', pageIndex: 3 }, { kind: 'text', text: 'and ends.' },
    ]);
    expect(inlineText(para.inlines)).toBe('The chapter starts and ends.');
    expect(m.report.stats.pageBreaks).toEqual({ markers: 4, atContent: 3, stacked: 1, atEnd: 0 });
  });

  it('links the locators of a tagged Index to their pages in a synthetic PDF, never a number in the term (Phase 2, PR C)', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en-GB',
      pageLabels: [{ start: 0, style: 'r' }, { start: 2, style: 'D' }],
      pages: [
        mc('H1', 0, 'Preface', '{F2}', 740) + mc('P', 1, 'Front text.', '{F1}', 720),
        mc('P', 0, 'More front text.', '{F1}', 740),
        mc('H1', 0, 'Chapter 1', '{F2}', 740) + mc('P', 1, 'Chapter text.', '{F1}', 720),
        mc('H1', 0, 'Index', '{F2}', 740) + mc('LBody', 1, 'Alpha, 1, 2', '{F1}', 720) + mc('LBody', 2, 'Treaty of 1919, i-ii', '{F1}', 700)
          + mc('LBody', 3, 'Beta. See Alpha', '{F1}', 680),
      ],
      tree: [{
        tag: 'Document', kids: [
          { tag: 'H1', page: 0, kids: [{ mcid: 0 }] }, { tag: 'P', page: 0, kids: [{ mcid: 1 }] }, { tag: 'P', page: 1, kids: [{ mcid: 0 }] },
          { tag: 'H1', page: 2, kids: [{ mcid: 0 }] }, { tag: 'P', page: 2, kids: [{ mcid: 1 }] },
          { tag: 'Index', page: 3, kids: [
            { tag: 'H1', page: 3, kids: [{ mcid: 0 }] },
            { tag: 'L', page: 3, kids: [1, 2, 3].map((mcid) => ({ tag: 'LI', page: 3, kids: [{ tag: 'LBody', page: 3, kids: [{ mcid }] }] })) },
          ] },
        ],
      }],
    });

    const m = await buildBookModel(await readTaggedPdfTree(pdf));

    const index = m.divisions[2];
    expect([index.type, index.typeSource]).toEqual(['index', 'tag']);
    const entries = (index.blocks.find((b) => b.kind === 'list') as ListBlock).items.map((i) => (i.blocks[0] as ParaBlock).inlines);
    const page = (pageIndex: number, s: string) => ({ kind: 'link', target: { kind: 'page', pageIndex }, children: [{ kind: 'text', text: s }] });
    expect(entries[0]).toEqual([{ kind: 'text', text: 'Alpha, ' }, page(2, '1'), { kind: 'text', text: ', ' }, page(3, '2')]);
    expect(entries[1]).toEqual([{ kind: 'text', text: 'Treaty of 1919, ' }, page(0, 'i-ii')]);
    expect(entries[2]).toEqual([{ kind: 'text', text: 'Beta. See Alpha' }]);
    expect(m.report.stats.index).toEqual({ divisions: 1, entries: 3, locators: 3, linked: 3, unmatched: {} });
    expect(issue(m, 'INDEX_LOCATORS_UNMATCHED')).toBeUndefined();
  });

  it('links note references to notes by /Ref, link + label and label, and places footnotes and endnotes (Phase 2, PR D)', async () => {
    const m = await buildBookModel(await readTaggedPdfTree(await buildTaggedPdf(notesBook())));

    expect(m.report.stats.notes).toEqual({
      notes: 4, references: 4, matched: { ref: 1, link: 1, label: 1 }, unmatchedReferences: 1, unmatchedNotes: 1, footnotes: 1, endnotes: 2,
    });
    const refs: { ref: number; note: number | null; text: string }[] = [];
    const walk = (xs: import('../../../../src/services/epub-from-pdf/book-model').Inline[]) => {
      for (const x of xs) {
        if (x.kind === 'noteref') refs.push({ ref: x.ref, note: x.note, text: inlineText(x.children) });
        if ('children' in x) walk(x.children);
      }
    };
    for (const b of m.divisions[0].blocks) if (b.kind === 'para') walk(b.inlines);
    // The unmatched reference ("9") is plain text now.
    expect(refs).toEqual([{ ref: 1, note: 1, text: '1' }, { ref: 2, note: 3, text: '2' }, { ref: 3, note: 4, text: '3' }]);
    expect(m.divisions[0].blocks.map((b) => (b.kind === 'aside' ? `note${b.note}:${b.placement ?? 'unmatched'}` : b.kind)))
      .toEqual(['heading', 'para', 'note1:footnote', 'para', 'note2:unmatched']);
    expect(m.divisions[2].blocks.map((b) => (b.kind === 'aside' ? `note${b.note}:${b.placement}:${b.backlinkRef}` : b.kind)))
      .toEqual(['heading', 'note3:endnote:2', 'note4:endnote:3']);
    expect(issue(m, 'NOTE_UNMATCHED')).toMatchObject({ severity: 'warning', count: 1 });
    expect(issue(m, 'NOTE_REFERENCE_UNMATCHED')).toMatchObject({ severity: 'warning', count: 1 });
  });

  it('refuses a synthetic PDF with no language', async () => {
    const pdf = await buildTaggedPdf({ pages: [mc('P', 0, 'Text')], tree: [{ tag: 'P', kids: [{ mcid: 0 }] }] });
    await expect(buildBookModel(await readTaggedPdfTree(pdf))).rejects.toMatchObject({ code: 'LANGUAGE_MISSING' });
  });
});
