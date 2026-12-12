/**
 * Note references to notes (EPUB-from-PDF Phase 2, PR D).
 *
 * The converter turns each Reference element into a `noteref` inline and
 * numbers each Note/FENote aside. After the division split, this pass
 * matches every reference to a note, trying these routes in order:
 *
 *   1. /Ref (PDF 2.0): the Reference names the note, or the note names
 *      the Reference.
 *   2. A link annotation inside the Reference: a note on the link's
 *      destination page whose label (Lbl) equals the reference's text.
 *   3. The label: the first unmatched note in the same division with that
 *      label after the reference (else before it).
 *
 * Several references may point at one note; its backlink goes to the
 * first. An unmatched reference keeps only its text; an unmatched note
 * stays a plain role="note" aside. Both are counted.
 *
 * Placement of a matched note: a run of matched notes that ends its
 * division (page-break markers aside), with at least two notes or right
 * after a heading, is an endnotes section; any other matched note is a
 * footnote (the converter already puts a note after the paragraph it
 * interrupts).
 */

import type { AsideBlock, Block, BookDivision, Inline, NoteStats } from './book-model';
import { inlineText } from './book-model-inlines';

export interface ReferenceSource {
  /** The Reference element's object, and its /Ref targets. */
  key: string | null;
  refs: string[];
  /** The page of a link annotation inside the Reference, if any. */
  destPageIndex: number | null;
}

export interface NoteSource {
  key: string | null;
  refs: string[];
  /** The note's Lbl text, if it has one. */
  label: string | null;
  pageIndex: number | null;
}

/** Labels compare without surrounding space, brackets or a trailing full stop: "1", "(1)", "1." and "[1]" are one label. */
export function normaliseNoteLabel(s: string | null): string | null {
  const l = (s ?? '').trim().replace(/^[([{<\s]+/, '').replace(/[)\]}>.\s]+$/, '');
  return l === '' ? null : l;
}

type RefEvent = { inline: Extract<Inline, { kind: 'noteref' }>; parent: Inline[]; division: number; order: number; label: string | null };
type NoteEvent = { block: AsideBlock; division: number; order: number; source: NoteSource; label: string | null };

function collect(divisions: BookDivision[], notes: Map<number, NoteSource>): { refs: RefEvent[]; noteEvents: NoteEvent[] } {
  const refs: RefEvent[] = [];
  const noteEvents: NoteEvent[] = [];
  let order = 0;
  let division = 0;
  const inl = (xs: Inline[]) => {
    for (const x of xs) {
      if (x.kind === 'noteref') refs.push({ inline: x, parent: xs, division, order: order++, label: normaliseNoteLabel(inlineText(x.children)) });
      if ('children' in x) inl(x.children);
    }
  };
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      switch (b.kind) {
        case 'heading':
        case 'para': inl(b.inlines); break;
        case 'figure': if (b.caption) inl(b.caption); break;
        case 'table':
          if (b.caption) inl(b.caption);
          for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) visit(c.blocks);
          break;
        case 'list': for (const it of b.items) visit(it.blocks); break;
        case 'blockquote': visit(b.blocks); break;
        case 'aside': {
          const source = b.note !== undefined ? notes.get(b.note) : undefined;
          if (source) noteEvents.push({ block: b, division, order: order++, source, label: normaliseNoteLabel(source.label) });
          visit(b.blocks);
          break;
        }
        case 'pagebreak': break;
      }
    }
  };
  divisions.forEach((d, i) => { division = i; visit(d.blocks); });
  return { refs, noteEvents };
}

/** Matches references to notes and places the notes (see the file comment). Mutates the divisions. */
export function linkNotes(divisions: BookDivision[], references: Map<number, ReferenceSource>, notes: Map<number, NoteSource>): NoteStats {
  const { refs, noteEvents } = collect(divisions, notes);
  const stats: NoteStats = {
    notes: noteEvents.length, references: refs.length, matched: { ref: 0, link: 0, label: 0 },
    unmatchedReferences: 0, unmatchedNotes: 0, footnotes: 0, endnotes: 0,
  };
  const match = new Map<RefEvent, NoteEvent>();
  const linked = new Set<NoteEvent>();
  const take = (r: RefEvent, n: NoteEvent, route: keyof NoteStats['matched']) => {
    match.set(r, n);
    linked.add(n);
    stats.matched[route]++;
  };

  // 1. /Ref, either way.
  for (const r of refs) {
    const src = references.get(r.inline.ref);
    if (!src) continue;
    const n = noteEvents.find((e) => (e.source.key !== null && src.refs.includes(e.source.key)) || (src.key !== null && e.source.refs.includes(src.key)));
    if (n) take(r, n, 'ref');
  }
  // 2. A link annotation to the note's page, with the note's label.
  for (const r of refs) {
    if (match.has(r) || r.label === null) continue;
    const page = references.get(r.inline.ref)?.destPageIndex ?? null;
    if (page === null) continue;
    const n = noteEvents.find((e) => e.source.pageIndex === page && e.label === r.label);
    if (n) take(r, n, 'link');
  }
  // 3. The label, within the division: the next unmatched note with it, else the previous.
  for (const r of refs) {
    if (match.has(r) || r.label === null) continue;
    const same = noteEvents.filter((e) => e.division === r.division && e.label === r.label && !linked.has(e));
    const n = same.find((e) => e.order > r.order) ?? same.reverse().find((e) => e.order < r.order);
    if (n) take(r, n, 'label');
  }

  // Apply: references link to their note's number; the rest keep only their text.
  for (const r of refs) {
    const n = match.get(r);
    if (n) {
      r.inline.note = n.block.note!;
      if (n.block.backlinkRef === undefined) n.block.backlinkRef = r.inline.ref;
    } else {
      stats.unmatchedReferences++;
      const at = r.parent.indexOf(r.inline);
      if (at >= 0) r.parent.splice(at, 1, ...r.inline.children);
    }
  }
  stats.unmatchedNotes = noteEvents.length - linked.size;

  // Placement.
  const endnotes = new Set<AsideBlock>();
  for (const d of divisions) {
    const run: AsideBlock[] = [];
    let i = d.blocks.length - 1;
    for (; i >= 0; i--) {
      const b = d.blocks[i];
      if (b.kind === 'pagebreak') continue;
      if (b.kind === 'aside' && b.backlinkRef !== undefined) run.push(b);
      else break;
    }
    let before = i;
    while (before >= 0 && d.blocks[before].kind === 'pagebreak') before--;
    if (run.length >= 2 || (run.length === 1 && before >= 0 && d.blocks[before].kind === 'heading')) for (const b of run) endnotes.add(b);
  }
  for (const n of linked) {
    n.block.placement = endnotes.has(n.block) ? 'endnote' : 'footnote';
    stats[n.block.placement === 'endnote' ? 'endnotes' : 'footnotes']++;
  }
  return stats;
}
