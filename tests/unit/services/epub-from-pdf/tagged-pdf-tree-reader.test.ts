/**
 * Tagged PDF tree reader (EPUB-from-PDF Phase 1, PR 1). Synthetic PDFs
 * built in-test only (fixtures/build-tagged-pdf.ts); no real content.
 */
import { describe, it, expect } from 'vitest';
import { buildTaggedPdf, mc, artifact } from './fixtures/build-tagged-pdf';
import {
  readTaggedPdfTree,
  type TreeContent,
  type TreeElement,
  type TreeNode,
  type TreeObjectRef,
} from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';

const el = (n: TreeNode | undefined): TreeElement => {
  if (!n || n.kind !== 'element') throw new Error(`expected an element, got ${n?.kind}`);
  return n;
};
const content = (n: TreeNode | undefined): TreeContent => {
  if (!n || n.kind !== 'content') throw new Error(`expected content, got ${n?.kind}`);
  return n;
};
const textOf = (n: TreeNode): string =>
  n.kind === 'content' ? n.runs.map((r) => r.text).join('') : n.kind === 'element' ? n.children.map(textOf).join('') : '';

describe('readTaggedPdfTree', () => {
  it('reads elements in tag order, resolving roles through the RoleMap and keeping the raw tag', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en-GB',
      pages: [mc('ChapterTitle', 0, 'Chapter One', '{F2}', 720) + mc('BodyText', 1, 'First paragraph.', '{F1}', 700) + mc('Fancy', 2, 'Odd tag', '{F1}', 680)],
      roleMap: { ChapterTitle: 'H1', BodyText: 'Para', Para: 'P', Fancy: 'NotAStandardTag' },
      tree: [{
        tag: 'Document',
        kids: [
          { tag: 'ChapterTitle', kids: [{ mcid: 0 }] },
          { tag: 'BodyText', kids: [{ mcid: 1 }] },
          { tag: 'Fancy', kids: [{ mcid: 2 }] },
        ],
      }],
    });

    const tree = await readTaggedPdfTree(pdf);

    expect(tree.marked).toBe(true);
    expect(tree.lang).toBe('en-GB');
    const doc = el(tree.root[0]);
    expect(doc.role).toBe('Document');
    const [h1, p, odd] = doc.children.map(el);
    expect(h1).toMatchObject({ rawTag: 'ChapterTitle', role: 'H1', standard: true, pageIndex: 0 });
    expect(p).toMatchObject({ rawTag: 'BodyText', role: 'P', standard: true });
    expect(odd).toMatchObject({ rawTag: 'Fancy', role: 'NotAStandardTag', standard: false });
    expect(textOf(h1)).toBe('Chapter One');
    expect(textOf(p)).toBe('First paragraph.');
    expect(tree.stats).toMatchObject({ elements: 4, contentRefs: 3, contentRefsFound: 3, nonStandardTags: { Fancy: 1 } });
  });

  it('gives each content run its text and font (bold, italic), and ignores artifacts', async () => {
    const pdf = await buildTaggedPdf({
      pages: [
        artifact('Running head') +
        mc('P', 0, 'plain ', '{F1}', 700) + mc('P', 1, 'bold ', '{F2}', 690) + mc('P', 2, 'italic', '{F3}', 680),
      ],
      tree: [{ tag: 'P', kids: [{ mcid: 0 }, { mcid: 1 }, { mcid: 2 }] }],
    });

    const tree = await readTaggedPdfTree(pdf);
    // Empty end-of-line runs are kept for line-break information; skip them here.
    const runs = el(tree.root[0]).children.map(content).flatMap((c) => c.runs).filter((r) => r.text !== '');
    const fontOf = (i: number) => tree.fonts[runs[i].font!];

    // Runs come back as pdfjs reports them (edge whitespace trimmed); word
    // boundaries between runs are the converter's job (PR 2), not the reader's.
    expect(runs.map((r) => r.text)).toEqual(['plain', 'bold', 'italic']);
    expect(fontOf(0)).toMatchObject({ bold: false, italic: false });
    expect(fontOf(1).bold || /Bold/.test(fontOf(1).name)).toBe(true);
    expect(fontOf(2).italic || /Oblique|Italic/.test(fontOf(2).name)).toBe(true);
    expect(JSON.stringify(tree.root)).not.toContain('Running head');
  });

  it('follows an element across pages through MCRs with their own /Pg', async () => {
    const pdf = await buildTaggedPdf({
      pages: [mc('P', 0, 'Starts on page one and '), mc('P', 0, 'ends on page two.')],
      tree: [{ tag: 'P', page: 0, kids: [{ mcid: 0 }, { mcid: 0, page: 1 }] }],
    });

    const p = el((await readTaggedPdfTree(pdf)).root[0]);

    expect(p.children.map(content).map((c) => c.pageIndex)).toEqual([0, 1]);
    expect(p.children.map(content).map((c) => c.runs.map((r) => r.text).join(''))).toEqual([
      'Starts on page one and', 'ends on page two.',
    ]);
  });

  it('keeps Alt and ActualText apart, with element Lang, ID, title and expansion', async () => {
    const pdf = await buildTaggedPdf({
      pages: [mc('Figure', 0, '') + mc('Span', 1, 'x2') + mc('Span', 2, 'Hallo') + mc('Span', 3, 'WCAG')],
      tree: [{
        tag: 'Sect', kids: [
          { tag: 'Figure', alt: 'A synthetic bar chart', id: 'fig-1', title: 'Figure 1', kids: [{ mcid: 0 }] },
          { tag: 'Span', actualText: 'x squared', kids: [{ mcid: 1 }] },
          { tag: 'Span', lang: 'de-DE', kids: [{ mcid: 2 }] },
          { tag: 'Span', expansion: 'Web Content Accessibility Guidelines', kids: [{ mcid: 3 }] },
        ],
      }],
    });

    const [fig, formula, german, abbr] = el((await readTaggedPdfTree(pdf)).root[0]).children.map(el);

    expect(fig).toMatchObject({ alt: 'A synthetic bar chart', actualText: null, id: 'fig-1', title: 'Figure 1' });
    expect(formula).toMatchObject({ alt: null, actualText: 'x squared' });
    expect(german.lang).toBe('de-DE');
    expect(abbr.expansion).toBe('Web Content Accessibility Guidelines');
  });

  it('reads table and list attributes from /A (dicts or arrays with revisions) over the ClassMap', async () => {
    const pdf = await buildTaggedPdf({
      pages: [mc('TH', 0, 'Year') + mc('TD', 1, '2026') + mc('LI', 2, 'Item')],
      classMap: { Wide: { O: '/Table', ColSpan: 3, Scope: '/Row' } },
      tree: [{
        tag: 'Sect', kids: [
          { tag: 'Table', kids: [{ tag: 'TR', kids: [
            { tag: 'TH', id: 'h-year', attrs: { O: '/Table', Scope: '/Column' }, classes: ['Wide'], kids: [{ mcid: 0 }] },
            { tag: 'TD', attrs: [{ O: '/Table', Headers: ['h-year'], RowSpan: 2 }, 0], kids: [{ mcid: 1 }] },
          ] }] },
          { tag: 'L', attrs: { O: '/List', ListNumbering: '/Decimal' }, kids: [{ tag: 'LI', kids: [{ mcid: 2 }] }] },
        ],
      }],
    });

    const [table, list] = el((await readTaggedPdfTree(pdf)).root[0]).children.map(el);
    const [th, td] = el(table.children[0]).children.map(el);

    // /A overrides the ClassMap's Scope; ColSpan comes from the class.
    expect(th.attributes).toEqual({ Scope: 'Column', ColSpan: 3 });
    expect(td.attributes).toEqual({ Headers: ['h-year'], RowSpan: 2 });
    expect(list.attributes).toEqual({ ListNumbering: 'Decimal' });
  });

  it('resolves link targets: external URI, internal page, named destination', async () => {
    const pdf = await buildTaggedPdf({
      pages: [mc('Link', 0, 'site') + mc('Link', 1, 'see page 2') + mc('Link', 2, 'see chapter'), mc('P', 0, 'Page two')],
      namedDests: { 'chapter-2': 1 },
      tree: [{
        tag: 'P', kids: [
          { tag: 'Link', kids: [{ mcid: 0 }, { link: { uri: 'https://example.org/synthetic' }, page: 0 }] },
          { tag: 'Link', kids: [{ mcid: 1 }, { link: { destPage: 1 }, page: 0 }] },
          { tag: 'Link', kids: [{ mcid: 2 }, { link: { namedDest: 'chapter-2' }, page: 0 }] },
        ],
      }],
    });

    const links = el((await readTaggedPdfTree(pdf)).root[0]).children.map(el);
    const objr = (l: TreeElement) => l.children.find((c): c is TreeObjectRef => c.kind === 'object')!;

    expect(objr(links[0])).toMatchObject({ subtype: 'Link', uri: 'https://example.org/synthetic', destPageIndex: null });
    expect(objr(links[1])).toMatchObject({ uri: null, destPageIndex: 1 });
    expect(objr(links[2])).toMatchObject({ destPageIndex: 1 });
    expect(textOf(links[0])).toBe('site');
  });

  it('reads page labels, nested bookmarks with pages, and both titles', async () => {
    const pdf = await buildTaggedPdf({
      pages: ['', '', '', ''],
      title: 'Synthetic Info Title',
      xmpTitle: 'Synthetic XMP Title &amp; More',
      pageLabels: [{ start: 0, style: 'r' }, { start: 2, style: 'D' }],
      outline: [
        { title: 'Contents', page: 0 },
        { title: 'Chapter 1', page: 2, children: [{ title: 'Section 1.1', page: 3 }] },
      ],
      tree: [],
    });

    const tree = await readTaggedPdfTree(pdf);

    expect(tree.pageLabels).toEqual(['i', 'ii', '1', '2']);
    expect(tree.infoTitle).toBe('Synthetic Info Title');
    expect(tree.xmpTitle).toBe('Synthetic XMP Title & More');
    expect(tree.outline).toEqual([
      { title: 'Contents', pageIndex: 0, children: [] },
      { title: 'Chapter 1', pageIndex: 2, children: [{ title: 'Section 1.1', pageIndex: 3, children: [] }] },
    ]);
  });

  it('reads the XMP document id, else the instance id, as attribute or element (Phase 2, PR B)', async () => {
    const read = async (xmpIds: { documentId?: string; instanceId?: string; asElements?: boolean } | undefined) =>
      (await readTaggedPdfTree(await buildTaggedPdf({ pages: [''], tree: [], xmpIds }))).xmpDocumentId;
    expect(await read({ documentId: 'xmp.did:synthetic-1', instanceId: 'xmp.iid:synthetic-2' })).toBe('xmp.did:synthetic-1');
    expect(await read({ documentId: 'uuid:synthetic-3', asElements: true })).toBe('uuid:synthetic-3');
    expect(await read({ instanceId: 'xmp.iid:synthetic-4' })).toBe('xmp.iid:synthetic-4');
    expect(await read({})).toBeNull();
    expect(await read(undefined)).toBeNull();
  });

  it('reads the XMP dc:creator entries in order, unescaped (Phase 2, PR E)', async () => {
    const read = async (xmpCreators?: string[]) =>
      (await readTaggedPdfTree(await buildTaggedPdf({ pages: [''], tree: [], ...(xmpCreators && { xmpCreators }), xmpIds: {} }))).xmpCreators;
    expect(await read(['Ada Example', 'Ben &amp; Sample', ' '])).toEqual(['Ada Example', 'Ben & Sample']);
    expect(await read()).toEqual([]);
  });

  it('reads each element\'s object key and its /Ref targets (Phase 2, PR D)', async () => {
    const tree = await readTaggedPdfTree(await buildTaggedPdf({
      pages: [mc('Reference', 0, '1') + mc('P', 1, 'Note text')],
      tree: [{ tag: 'Document', kids: [
        { tag: 'Reference', refs: ['n'], kids: [{ mcid: 0 }] },
        { tag: 'Note', name: 'n', kids: [{ mcid: 1 }] },
      ] }],
    }));
    const doc = tree.root[0] as TreeElement;
    const [ref, note] = doc.children as TreeElement[];
    expect(note.key).toMatch(/^\d+R$/);
    expect(ref.refs).toEqual([note.key]);
    expect(note.refs).toEqual([]);
  });

  it('reports an untagged PDF as an empty tree with no language, labels or bookmarks', async () => {
    const tree = await readTaggedPdfTree(await buildTaggedPdf({ pages: ['BT {F1} 12 Tf 72 700 Td (Hello) Tj ET'], untagged: true }));

    expect(tree).toMatchObject({ marked: false, lang: null, root: [], pageLabels: null, outline: [], pageCount: 1 });
  });

  it('survives a cycle in the structure tree and counts what it skipped', async () => {
    const pdf = await buildTaggedPdf({
      pages: [mc('P', 0, 'Once')],
      cycle: true,
      tree: [{ tag: 'Sect', kids: [{ tag: 'P', kids: [{ mcid: 0 }] }] }],
    });

    const tree = await readTaggedPdfTree(pdf);

    expect(tree.stats.skipped).toBeGreaterThanOrEqual(1);
    expect(textOf(tree.root[0])).toBe('Once');
  });

  it('reads a large tree (2,000 paragraphs) completely', async () => {
    const n = 2000;
    let page = '';
    for (let i = 0; i < n; i++) page += mc('P', i, `p${i}`, '{F1}', 700 - (i % 60) * 10);
    const pdf = await buildTaggedPdf({
      pages: [page],
      tree: [{ tag: 'Document', kids: Array.from({ length: n }, (_, i) => ({ tag: 'P', kids: [{ mcid: i }] })) }],
    });

    const tree = await readTaggedPdfTree(pdf);
    const paras = el(tree.root[0]).children.map(el);

    expect(paras).toHaveLength(n);
    expect(textOf(paras[0])).toBe('p0');
    expect(textOf(paras[n - 1])).toBe(`p${n - 1}`);
    expect(tree.stats.contentRefsFound).toBe(n);
  }, 60_000);
});
