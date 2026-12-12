/**
 * Page-break marker placement (EPUB-from-PDF Phase 2, PR B). Divisions are
 * built by hand; no real content.
 */
import { describe, it, expect } from 'vitest';
import { placePageBreaks } from '../../../../src/services/epub-from-pdf/book-model-pagebreaks';
import type { Block, BookDivision, Inline } from '../../../../src/services/epub-from-pdf/book-model';

const pb = (pageIndex: number): Inline => ({ kind: 'pagebreak', pageIndex });
const text = (s: string): Inline => ({ kind: 'text', text: s });
const para = (pageIndex: number, ...inlines: Inline[]): Block => ({ kind: 'para', id: null, pageIndex, lang: null, inlines });
const heading = (pageIndex: number, ...inlines: Inline[]): Block => ({ kind: 'heading', id: null, pageIndex, lang: null, level: 1, inlines });
const division = (id: string, blocks: Block[]): BookDivision => ({ id, title: null, blocks, continuation: false });
const labels = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));

/** Pages of the markers in a list of blocks, flattened, in reading order ("b3": block marker, "i3": inline). */
function markers(blocks: Block[]): string[] {
  const out: string[] = [];
  const inl = (xs: Inline[]) => {
    for (const x of xs) {
      if (x.kind === 'pagebreak') out.push(`i${x.pageIndex}`);
      else if ('children' in x) inl(x.children);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'pagebreak') out.push(`b${b.pageIndex}`);
    else if (b.kind === 'heading' || b.kind === 'para') inl(b.inlines);
    else if (b.kind === 'list') for (const it of b.items) out.push(...markers(it.blocks));
    else if (b.kind === 'table') { if (b.caption) inl(b.caption); for (const r of b.body) for (const c of r.cells) out.push(...markers(c.blocks)); }
    else if (b.kind === 'figure' && b.caption) inl(b.caption);
    else if (b.kind === 'aside' || b.kind === 'blockquote') out.push(...markers(b.blocks));
  }
  return out;
}

describe('placePageBreaks', () => {
  it('puts the marker of a page a chapter opens before the heading, in that chapter, and keeps a mid-paragraph page turn inline', () => {
    const divisions = [
      division('d001', [heading(0, pb(0), text('One')), para(0, pb(0), text('Text '), pb(1), text('continues.'))]),
      division('d002', [heading(2, pb(2), text('Two')), para(2, pb(2), text('More.'))]),
    ];
    const stats = placePageBreaks(divisions, labels(3));
    expect(divisions[0].blocks.map((b) => b.kind)).toEqual(['pagebreak', 'heading', 'para']);
    expect(divisions[1].blocks.map((b) => b.kind)).toEqual(['pagebreak', 'heading', 'para']);
    expect(markers(divisions[0].blocks)).toEqual(['b0', 'i1']);
    expect(markers(divisions[1].blocks)).toEqual(['b2']);
    expect((divisions[0].blocks[2] as { inlines: Inline[] }).inlines).toEqual([text('Text '), pb(1), text('continues.')]);
    expect(stats).toEqual({ markers: 3, atContent: 3, stacked: 0, atEnd: 0 });
  });

  it('moves a marker at the start of a paragraph out before it, and drops later candidates of the same page', () => {
    const divisions = [division('d001', [para(0, pb(0), text('A.')), para(0, pb(0), text('B.')), para(1, { kind: 'em', children: [pb(1), text('C.')] })])];
    placePageBreaks(divisions, labels(2));
    expect(divisions[0].blocks.map((b) => b.kind)).toEqual(['pagebreak', 'para', 'para', 'pagebreak', 'para']);
    expect(markers(divisions[0].blocks)).toEqual(['b0', 'b1']);
    expect((divisions[0].blocks[4] as { inlines: Inline[] }).inlines).toEqual([{ kind: 'em', children: [text('C.')] }]);
  });

  it('stacks pages with no content, in page order, before the next marker (block or inline), and at the end after the last', () => {
    const divisions = [
      division('d001', [para(0, pb(0), text('A '), pb(3), text('B'))]),
      division('d002', [heading(5, pb(5), text('Two')), para(5, text('C.'))]),
    ];
    const stats = placePageBreaks(divisions, labels(8));
    expect(markers(divisions[0].blocks)).toEqual(['b0', 'i1', 'i2', 'i3']);
    expect(markers(divisions[1].blocks)).toEqual(['b4', 'b5', 'b6', 'b7']);
    expect(divisions[1].blocks.map((b) => b.kind)).toEqual(['pagebreak', 'pagebreak', 'heading', 'para', 'pagebreak', 'pagebreak']);
    expect(stats).toEqual({ markers: 8, atContent: 3, stacked: 5, atEnd: 2 });
  });

  it('keeps markers in page order when the structure visits a page early (a figure placed before the text around it)', () => {
    const figure: Block = {
      kind: 'figure', id: null, pageIndex: 2, lang: null, alt: 'A synthetic figure', formula: false, caption: [pb(2), text('Caption')],
      image: { id: 'img-1', pageIndex: 2, kind: 'xobject', name: 'Im1', bbox: null },
    } as unknown as Block;
    const divisions = [division('d001', [para(0, pb(0), text('A.')), figure, para(0, text('B '), pb(1), text('C.')), para(2, pb(2), text('D.'))])];
    placePageBreaks(divisions, labels(3));
    expect(markers(divisions[0].blocks)).toEqual(['b0', 'i1', 'b2']);
    expect(divisions[0].blocks.map((b) => b.kind)).toEqual(['pagebreak', 'para', 'figure', 'para', 'pagebreak', 'para']);
    expect((figure as { caption: Inline[] }).caption).toEqual([text('Caption')]);
  });

  it('keeps markers inside list items and table cells, never directly in the list or row; captions move before the table', () => {
    const list: Block = { kind: 'list', id: null, pageIndex: 0, lang: null, ordered: false, numbering: null, items: [
      { label: null, blocks: [para(0, pb(0), text('One'))] },
      { label: null, blocks: [para(1, pb(1), text('Two'))] },
    ] };
    const table: Block = {
      kind: 'table', id: null, pageIndex: 2, lang: null, caption: [pb(2), text('Table caption')], summary: null, head: [], foot: [],
      body: [{ cells: [{ header: false, scope: null, rowSpan: 1, colSpan: 1, headers: [], id: null, blocks: [para(3, pb(3), text('Cell'))] }] }],
    } as unknown as Block;
    const divisions = [division('d001', [list, table])];
    const stats = placePageBreaks(divisions, labels(4));
    expect(divisions[0].blocks.map((b) => b.kind)).toEqual(['list', 'pagebreak', 'table']);
    const items = (list as { items: { blocks: Block[] }[] }).items;
    expect(items.map((i) => i.blocks.map((b) => b.kind))).toEqual([['pagebreak', 'para'], ['pagebreak', 'para']]);
    expect(markers([table])).toEqual(['b3']);
    expect(stats).toEqual({ markers: 4, atContent: 4, stacked: 0, atEnd: 0 });
  });

  it('removes every candidate when the PDF has no page labels, and ignores candidates past the last page', () => {
    const none = [division('d001', [heading(0, pb(0), text('One')), para(0, text('A '), pb(1), text('B'))])];
    expect(placePageBreaks(none, null)).toEqual({ markers: 0, atContent: 0, stacked: 0, atEnd: 0 });
    expect(markers(none[0].blocks)).toEqual([]);
    expect(none[0].blocks.map((b) => b.kind)).toEqual(['heading', 'para']);

    const past = [division('d001', [para(0, pb(0), text('A '), pb(9), text('B'))])];
    expect(placePageBreaks(past, labels(1))).toEqual({ markers: 1, atContent: 1, stacked: 0, atEnd: 0 });
    expect(markers(past[0].blocks)).toEqual(['b0']);
  });
});
