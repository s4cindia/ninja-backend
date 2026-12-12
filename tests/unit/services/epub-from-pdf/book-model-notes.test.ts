/**
 * Note references to notes (EPUB-from-PDF Phase 2, PR D). Divisions are
 * built by hand; no real content.
 */
import { describe, it, expect } from 'vitest';
import { linkNotes, normaliseNoteLabel, type NoteSource, type ReferenceSource } from '../../../../src/services/epub-from-pdf/book-model-notes';
import type { AsideBlock, Block, BookDivision, Inline } from '../../../../src/services/epub-from-pdf/book-model';

const text = (s: string): Inline => ({ kind: 'text', text: s });
const ref = (n: number, label: string): Extract<Inline, { kind: 'noteref' }> => ({ kind: 'noteref', ref: n, note: null, children: [text(label)] });
const para = (...inlines: Inline[]): Block => ({ kind: 'para', id: null, pageIndex: 0, lang: null, inlines });
const heading = (s: string): Block => ({ kind: 'heading', id: null, pageIndex: 0, lang: null, level: 1, inlines: [text(s)] });
const note = (n: number): AsideBlock => ({ kind: 'aside', role: 'note', id: null, pageIndex: 0, lang: null, blocks: [para(text('Note text.'))], note: n });
const division = (id: string, blocks: Block[]): BookDivision => ({ id, title: null, blocks, continuation: false });

function sources(refs: [number, Partial<ReferenceSource>][], notes: [number, Partial<NoteSource>][]) {
  return {
    refs: new Map(refs.map(([n, s]) => [n, { key: null, refs: [], destPageIndex: null, ...s }])),
    notes: new Map(notes.map(([n, s]) => [n, { key: null, refs: [], label: null, pageIndex: 0, ...s }])),
  };
}

describe('linkNotes', () => {
  it('matches by /Ref (either direction) first, then link page + label, then label in the division', () => {
    const r = [ref(1, '1'), ref(2, '2'), ref(3, '3'), ref(4, '4')];
    const n = [note(1), note(2), note(3), note(4)];
    const divisions = [division('d001', [para(...r), ...n])];
    const s = sources(
      [[1, { refs: ['10R'] }], [2, { key: '20R' }], [3, { destPageIndex: 5 }], [4, {}]],
      [[1, { key: '10R', label: '9' }], [2, { refs: ['20R'], label: '9' }], [3, { label: '(3)', pageIndex: 5 }], [4, { label: '4.' }]],
    );
    const stats = linkNotes(divisions, s.refs, s.notes);
    expect(r.map((x) => x.note)).toEqual([1, 2, 3, 4]);
    expect(stats.matched).toEqual({ ref: 2, link: 1, label: 1 });
    expect(n.map((x) => x.backlinkRef)).toEqual([1, 2, 3, 4]);
  });

  it('matches a label to the next unmatched note in its division, else the previous, never one in another division', () => {
    const early = note(1);
    const r = [ref(1, '1'), ref(2, '1'), ref(3, '1'), ref(4, '2')];
    const later = note(2);
    const elsewhere = note(3);
    const divisions = [
      division('d001', [heading('A'), early, para(r[0]), later, para(r[1], r[2], r[3])]),
      division('d002', [heading('B'), para(text('x')), elsewhere]),
    ];
    const s = sources([1, 2, 3, 4].map((i) => [i, {}]), [[1, { label: '1' }], [2, { label: '1' }], [3, { label: '2' }]]);
    const stats = linkNotes(divisions, s.refs, s.notes);
    // Ref 1 takes the note after it; ref 2 finds no later unmatched "1" and takes the earlier one; ref 3 finds none left.
    expect(r.map((x) => x.note)).toEqual([2, 1, null, null]);
    expect(stats).toMatchObject({ unmatchedReferences: 2, unmatchedNotes: 1 });
    // Unmatched references keep only their text.
    expect((divisions[0].blocks[4] as { inlines: Inline[] }).inlines).toEqual([r[1], text('1'), text('2')]);
    expect(elsewhere.placement).toBeUndefined();
  });

  it('places a run of notes ending a division (two or more, or after a heading) as endnotes, others as footnotes; backlinks go to the first reference', () => {
    const fn = note(1);
    const [e1, e2] = [note(2), note(3)];
    const single = note(4);
    const r = [ref(1, '1'), ref(2, '2'), ref(3, '3'), ref(4, '4'), ref(5, '2')];
    const divisions = [
      division('d001', [para(r[0]), fn, para(r[1], r[2], r[3], r[4]), { kind: 'pagebreak', id: null, pageIndex: 1, lang: null }]),
      division('d002', [heading('Notes'), e1, { kind: 'pagebreak', id: null, pageIndex: 2, lang: null }, e2]),
      division('d003', [heading('Note'), single]),
    ];
    const s = sources([1, 2, 3, 4, 5].map((i) => [i, {}]), []);
    for (const [i, n] of [fn, e1, e2, single].entries()) s.notes.set(n.note!, { key: `${i}R`, refs: [], label: null, pageIndex: 0 });
    for (const [i, x] of r.entries()) s.refs.set(x.ref, { key: null, refs: [`${[0, 1, 2, 3, 1][i]}R`], destPageIndex: null });

    // d001 ends with a paragraph (and a page marker), so its note is a footnote.
    const stats = linkNotes(divisions, s.refs, s.notes);
    expect([fn, e1, e2, single].map((n) => n.placement)).toEqual(['footnote', 'endnote', 'endnote', 'endnote']);
    expect(e1.backlinkRef).toBe(2); // refs 2 and 5 both point at it
    expect(r[4].note).toBe(e1.note);
    expect(stats).toMatchObject({ footnotes: 1, endnotes: 3, unmatchedNotes: 0, unmatchedReferences: 0 });
  });

  it('keeps a single note ending a division without a heading before it as a footnote', () => {
    const n = note(1);
    const divisions = [division('d001', [para(ref(1, '1')), n])];
    const s = sources([[1, {}]], [[1, { label: '1' }]]);
    linkNotes(divisions, s.refs, s.notes);
    expect(n.placement).toBe('footnote');
  });

  it('normalises labels', () => {
    expect(['1', ' (1) ', '1.', '[1]', '*'].map(normaliseNoteLabel)).toEqual(['1', '1', '1', '1', '*']);
    expect(normaliseNoteLabel('  ')).toBeNull();
    expect(normaliseNoteLabel(null)).toBeNull();
  });
});
