/**
 * Division semantics (EPUB-from-PDF Phase 2, PR A): type from tag name or
 * English heading text, and front/body/back matter. Synthetic divisions only.
 */
import { describe, it, expect } from 'vitest';
import {
  classifyDivisions, typeFromHeadingText, typeFromTagName,
} from '../../../../src/services/epub-from-pdf/book-model-semantics';
import type { BookDivision } from '../../../../src/services/epub-from-pdf/book-model';

let seq = 0;
function div(heading: string | null, opts: { tags?: string[]; continuation?: boolean } = {}): BookDivision {
  const id = `d${String(++seq).padStart(3, '0')}`;
  const blocks: BookDivision['blocks'] = [{ kind: 'para', id: null, pageIndex: null, lang: null, inlines: [{ kind: 'text', text: 'Body text.' }] }];
  if (heading !== null && !opts.continuation) {
    blocks.unshift({ kind: 'heading', level: 1, id: `h-${id}`, pageIndex: null, lang: null, inlines: [{ kind: 'text', text: heading }], ...(opts.tags ? { sectionTags: opts.tags } : {}) });
  }
  return { id, title: opts.continuation ? null : heading, continuation: !!opts.continuation, startPageIndex: null, blocks };
}

const summary = (ds: BookDivision[]) => ds.map((d) => `${d.type ?? '-'}/${d.matter}`);

describe('typeFromHeadingText', () => {
  it.each([
    ['Preface', 'preface'], ["Author's Preface", 'preface'], ['Foreword', 'foreword'], ['Introduction', 'introduction'],
    ['Acknowledgements', 'acknowledgments'], ['Acknowledgments', 'acknowledgments'], ['Prologue', 'prologue'], ['Dedication', 'dedication'],
    ['Part II', 'part'], ['Part One: Beginnings', 'part'], ['Chapter 3: A Title', 'chapter'], ['CHAPTER THREE', 'chapter'],
    ['3 A Title', 'chapter'], ['3. A Title', 'chapter'], ['12: A Title', 'chapter'],
    ['Conclusion', 'conclusion'], ['Conclusions', 'conclusion'], ['Concluding Remarks', 'conclusion'], ['Epilogue', 'epilogue'], ['Afterword', 'afterword'],
    ['Appendix A', 'appendix'], ['Appendices', 'appendix'], ['Glossary', 'glossary'],
    ['References', 'bibliography'], ['Bibliography', 'bibliography'], ['Works Cited', 'bibliography'], ['Further Reading', 'bibliography'],
    ['Index', 'index'], ['Subject Index', 'index'], ['Colophon', 'colophon'],
  ])('%s -> %s', (text, type) => {
    expect(typeFromHeadingText(text)).toBe(type);
  });

  it.each([
    'About the Author', 'Description', 'A Synthetic Book', '1.2 A Subsection', '2026 in Review', 'Partial Results',
    'Indexing Methods', 'Chapters of Life', 'Prefaces Considered', '',
  ])('%s -> no type', (text) => {
    expect(typeFromHeadingText(text)).toBeNull();
  });
});

describe('typeFromTagName', () => {
  it('reads a tag name that is the term itself, ignoring case, separators and a trailing number', () => {
    expect(typeFromTagName('Chapter')).toBe('chapter');
    expect(typeFromTagName('CHAPTER')).toBe('chapter');
    expect(typeFromTagName('Chapter2')).toBe('chapter');
    expect(typeFromTagName('Bibliography')).toBe('bibliography');
    expect(typeFromTagName('Index')).toBe('index');
    expect(typeFromTagName('Front_Preface')).toBeNull();
    expect(typeFromTagName('Story')).toBeNull();
    expect(typeFromTagName('BackMatterIndex')).toBeNull();
  });
});

describe('classifyDivisions', () => {
  it('types a typical book and splits it into front, body and back matter', () => {
    const ds = [
      div('A Synthetic Book'), div('Description'), div('Introduction'),
      div('1 First Steps'), div('2 Next Steps'), div('Conclusion'),
      div('References'), div('About the Author'), div('Index'),
    ];
    const counts = classifyDivisions(ds);
    expect(summary(ds)).toEqual([
      '-/front', '-/front', 'introduction/front',
      'chapter/body', 'chapter/body', 'conclusion/body',
      'bibliography/back', '-/back', 'index/back',
    ]);
    expect(counts).toEqual({ none: 3, introduction: 1, chapter: 2, conclusion: 1, bibliography: 1, index: 1 });
    expect(ds.map((d) => d.typeSource)).toEqual([null, null, 'heading', 'heading', 'heading', 'heading', 'heading', null, 'heading']);
  });

  it('prefers the innermost meaningful tag name, skipping generic standard tags; a custom name that says nothing falls back to the heading', () => {
    const ds = [
      div('Notes on Method', { tags: ['Sect', 'Chapter', 'Document'] }),
      div('Chapter 2', { tags: ['Story', 'Chapter'] }),
      div('Chapter 3', { tags: ['Sect', 'Part', 'Document'] }),
      div('Register', { tags: ['Index'] }),
    ];
    classifyDivisions(ds);
    expect(ds.map((d) => [d.type, d.typeSource])).toEqual([
      ['chapter', 'tag'], ['chapter', 'heading'], ['chapter', 'heading'], ['index', 'tag'],
    ]);
  });

  it('gives a continuation no type but keeps it in the matter of the division it continues', () => {
    const ds = [div('Preface'), div('1 Only Chapter'), div(null, { continuation: true }), div('Index')];
    const counts = classifyDivisions(ds);
    expect(summary(ds)).toEqual(['preface/front', 'chapter/body', '-/body', 'index/back']);
    expect(counts).toEqual({ preface: 1, chapter: 1, index: 1 });
  });

  it('without chapters, starts the body after front-matter types and keeps trailing back-matter types out of it', () => {
    const ds = [div('Preface'), div('On Rivers'), div('On Hills'), div('Glossary'), div('Index')];
    classifyDivisions(ds);
    expect(summary(ds)).toEqual(['preface/front', '-/body', '-/body', 'glossary/back', 'index/back']);
  });

  it('treats a book of front-matter types only as all body', () => {
    const ds = [div('Preface'), div('Foreword')];
    classifyDivisions(ds);
    expect(summary(ds)).toEqual(['preface/body', 'foreword/body']);
  });

  it('handles a division with no heading (front matter before any heading)', () => {
    const ds = [div(null), div('Chapter 1'), div('Chapter 2')];
    classifyDivisions(ds);
    expect(summary(ds)).toEqual(['-/front', 'chapter/body', 'chapter/body']);
  });
});
