/**
 * A synthetic tagged book with notes (EPUB-from-PDF Phase 2, PR D), for the
 * converter and writer tests. No real content.
 *
 *   Chapter One (page 1)
 *     P: text, Reference "1", text, Note[Lbl "1", P]   route 3: label in the division -> footnote
 *     P: Reference "2" (/Ref to the note "2")          route 1
 *        Reference "3" (link annotation to page 3)     route 2: link page + label
 *        Reference "9"                                 unmatched -> plain text
 *     Note[Lbl "7", P]                                 unmatched -> role="note"
 *   Chapter Two (page 2)
 *   Notes (page 3): Note "2", Note "3"                 a run of notes ending the division -> endnotes
 */
import { mc, type SynthPdf } from './build-tagged-pdf';

export function notesBook(): SynthPdf {
  return {
    lang: 'en-GB',
    title: 'A Synthetic Book',
    pages: [
      mc('H1', 0, 'Chapter One', '{F2}', 740) + mc('P', 1, 'Text with a note', '{F1}', 720) + mc('Reference', 2, '1', '{F1}', 715)
        + mc('P', 3, 'and more text.', '{F1}', 710) + mc('Lbl', 4, '1', '{F1}', 690) + mc('P', 5, 'The first footnote.', '{F1}', 690)
        + mc('P', 6, 'Second paragraph', '{F1}', 670) + mc('Reference', 7, '2', '{F1}', 665) + mc('P', 8, 'then', '{F1}', 660)
        + mc('Reference', 9, '3', '{F1}', 655) + mc('P', 10, 'and', '{F1}', 650) + mc('Reference', 11, '9', '{F1}', 645)
        + mc('Lbl', 12, '7', '{F1}', 620) + mc('P', 13, 'A note nothing refers to.', '{F1}', 620),
      mc('H1', 0, 'Chapter Two', '{F2}', 740) + mc('P', 1, 'Plain text.', '{F1}', 720),
      mc('H1', 0, 'Notes', '{F2}', 740) + mc('Lbl', 1, '2.', '{F1}', 720) + mc('P', 2, 'The second note.', '{F1}', 720)
        + mc('Lbl', 3, '3.', '{F1}', 700) + mc('P', 4, 'The third note.', '{F1}', 700),
    ],
    tree: [{
      tag: 'Document', kids: [
        { tag: 'H1', page: 0, kids: [{ mcid: 0 }] },
        { tag: 'P', page: 0, kids: [
          { mcid: 1 }, { tag: 'Reference', kids: [{ mcid: 2 }] }, { mcid: 3 },
          { tag: 'Note', kids: [{ tag: 'Lbl', kids: [{ mcid: 4 }] }, { tag: 'P', kids: [{ mcid: 5 }] }] },
        ] },
        { tag: 'P', page: 0, kids: [
          { mcid: 6 }, { tag: 'Reference', refs: ['note-2'], kids: [{ mcid: 7 }] }, { mcid: 8 },
          { tag: 'Reference', kids: [{ tag: 'Link', kids: [{ mcid: 9 }, { link: { destPage: 2 }, page: 0 }] }] }, { mcid: 10 },
          { tag: 'Reference', kids: [{ mcid: 11 }] },
        ] },
        { tag: 'Note', page: 0, kids: [{ tag: 'Lbl', kids: [{ mcid: 12 }] }, { tag: 'P', kids: [{ mcid: 13 }] }] },
        { tag: 'H1', page: 1, kids: [{ mcid: 0 }] },
        { tag: 'P', page: 1, kids: [{ mcid: 1 }] },
        { tag: 'H1', page: 2, kids: [{ mcid: 0 }] },
        { tag: 'Note', page: 2, name: 'note-2', kids: [{ tag: 'Lbl', kids: [{ mcid: 1 }] }, { tag: 'P', kids: [{ mcid: 2 }] }] },
        { tag: 'Note', page: 2, kids: [{ tag: 'Lbl', kids: [{ mcid: 3 }] }, { tag: 'P', kids: [{ mcid: 4 }] }] },
      ],
    }],
  };
}
