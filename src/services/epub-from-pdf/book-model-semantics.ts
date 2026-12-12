/**
 * Division semantics (EPUB-from-PDF Phase 2, PR A): what kind of section
 * each division is (chapter, preface, bibliography, index...) and whether it
 * is front, body or back matter. The writer turns this into DPUB-ARIA roles,
 * epub:type and the landmarks nav.
 *
 * Sources, in order:
 *   1. The tag name of the innermost grouping element around the division's
 *      first heading, skipping the generic standard ones (Sect, Div, Part...),
 *      when that name itself says what the section is ("Chapter",
 *      "Bibliography", the standard "Index"...). A custom name that says
 *      nothing ("Story") ends the search: tags further out describe larger
 *      units, not this section.
 *   2. The text of that heading, in English ("Preface", "Chapter 3",
 *      "References"...).
 * A division neither names is left without a type: no role is better than
 * a wrong one. A continuation (a chapter split by the size cap) gets no
 * type of its own; it is part of the division before it.
 *
 * Matter: body runs from the first chapter or part to the last chapter,
 * part, conclusion, epilogue or afterword (with their continuations); what
 * comes before is front matter and what comes after is back matter. A book
 * with no chapter or part starts its body at the first division that isn't
 * a front-matter type and ends it before any trailing back-matter types
 * (appendix, glossary, bibliography, index, colophon).
 */

import type { BookDivision, DivisionType } from './book-model';
import { inlineText } from './book-model-inlines';

/** DPUB-ARIA role and EPUB Structural Semantics term for each type. */
export const DIVISION_SEMANTICS: Record<DivisionType, { role: string; epubType: string }> = {
  preface: { role: 'doc-preface', epubType: 'preface' },
  foreword: { role: 'doc-foreword', epubType: 'foreword' },
  introduction: { role: 'doc-introduction', epubType: 'introduction' },
  prologue: { role: 'doc-prologue', epubType: 'prologue' },
  acknowledgments: { role: 'doc-acknowledgments', epubType: 'acknowledgments' },
  dedication: { role: 'doc-dedication', epubType: 'dedication' },
  part: { role: 'doc-part', epubType: 'part' },
  chapter: { role: 'doc-chapter', epubType: 'chapter' },
  conclusion: { role: 'doc-conclusion', epubType: 'conclusion' },
  epilogue: { role: 'doc-epilogue', epubType: 'epilogue' },
  afterword: { role: 'doc-afterword', epubType: 'afterword' },
  appendix: { role: 'doc-appendix', epubType: 'appendix' },
  glossary: { role: 'doc-glossary', epubType: 'glossary' },
  bibliography: { role: 'doc-bibliography', epubType: 'bibliography' },
  index: { role: 'doc-index', epubType: 'index' },
  colophon: { role: 'doc-colophon', epubType: 'colophon' },
};

const FRONT_TYPES = new Set<DivisionType>(['preface', 'foreword', 'introduction', 'prologue', 'acknowledgments', 'dedication']);
const BODY_START = new Set<DivisionType>(['part', 'chapter']);
const BODY_END = new Set<DivisionType>(['part', 'chapter', 'conclusion', 'epilogue', 'afterword']);
const BACK_TYPES = new Set<DivisionType>(['appendix', 'glossary', 'bibliography', 'index', 'colophon']);

/** Standard grouping types: they say a section exists, not what it is. ("Index" is not generic.) */
const GENERIC_TAGS = new Set(['Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'NonStruct', 'Private']);

/**
 * Tag names that say what a section is. Matched against the whole name with
 * case and non-letters ignored ("BackMatter_Index" -> "backmatterindex"
 * doesn't match: only a name that IS the term, or the term plus digits,
 * counts, so it stays unambiguous).
 */
const TAG_NAMES: Record<string, DivisionType> = {
  preface: 'preface', foreword: 'foreword', introduction: 'introduction', intro: 'introduction',
  prologue: 'prologue', acknowledgments: 'acknowledgments', acknowledgements: 'acknowledgments', dedication: 'dedication',
  part: 'part', chapter: 'chapter', chap: 'chapter', conclusion: 'conclusion', epilogue: 'epilogue', afterword: 'afterword',
  appendix: 'appendix', glossary: 'glossary', bibliography: 'bibliography', references: 'bibliography',
  index: 'index', colophon: 'colophon',
};

/** English heading text, matched at the start of the heading. */
const HEADING_TEXT: [RegExp, DivisionType][] = [
  [/^(author'?s\s+|translator'?s\s+)?preface\b/i, 'preface'],
  [/^foreword\b/i, 'foreword'],
  [/^introduction\b/i, 'introduction'],
  [/^prologue\b/i, 'prologue'],
  [/^acknowledge?ments?\b/i, 'acknowledgments'],
  [/^dedication\b/i, 'dedication'],
  [/^part\s+([0-9]+|[ivxlc]+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i, 'part'],
  [/^chapter\b/i, 'chapter'],
  // "3 Title", "3. Title", "3: Title": a numbered chapter.
  [/^[0-9]{1,3}(\.|:)?\s+\S/, 'chapter'],
  [/^conclusions?\b/i, 'conclusion'],
  [/^(concluding\s+remarks|final\s+thoughts)\b/i, 'conclusion'],
  [/^epilogue\b/i, 'epilogue'],
  [/^afterword\b/i, 'afterword'],
  [/^appendi(x|ces)\b/i, 'appendix'],
  [/^glossary\b/i, 'glossary'],
  [/^(references|bibliography|works\s+cited|select(ed)?\s+bibliography|further\s+reading)\b/i, 'bibliography'],
  [/^(subject\s+|author\s+|name\s+|general\s+)?index\b/i, 'index'],
  [/^colophon\b/i, 'colophon'],
];

export function typeFromTagName(tag: string): DivisionType | null {
  const key = tag.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/[0-9]+$/, '');
  return TAG_NAMES[key] ?? null;
}

export function typeFromHeadingText(text: string): DivisionType | null {
  const t = text.replace(/\s+/g, ' ').trim();
  return HEADING_TEXT.find(([re]) => re.test(t))?.[1] ?? null;
}

/** Sets `type`, `typeSource` and `matter` on every division; returns the counts by type ("none" for no type). */
export function classifyDivisions(divisions: BookDivision[]): Record<string, number> {
  for (const d of divisions) {
    d.type = null;
    d.typeSource = null;
    if (d.continuation) continue;
    const heading = d.blocks.find((b) => b.kind === 'heading');
    if (!heading || heading.kind !== 'heading') continue;
    // The innermost grouping tag that isn't a generic standard one decides;
    // outer ones describe larger units (a whole part, the whole book).
    const tag = (heading.sectionTags ?? []).find((s) => !GENERIC_TAGS.has(s));
    const fromTag = tag ? typeFromTagName(tag) : null;
    if (fromTag) { d.type = fromTag; d.typeSource = 'tag'; }
    if (!d.type) {
      const t = typeFromHeadingText(inlineText(heading.inlines));
      if (t) { d.type = t; d.typeSource = 'heading'; }
    }
  }

  // A continuation belongs to the division it continues.
  const owner: number[] = [];
  divisions.forEach((d, i) => owner.push(d.continuation && i > 0 ? owner[i - 1] : i));
  const typeAt = (i: number) => divisions[owner[i]].type ?? null;

  let first = divisions.findIndex((_, i) => { const t = typeAt(i); return t !== null && BODY_START.has(t); });
  let last = -1;
  if (first >= 0) {
    divisions.forEach((_, i) => { const t = typeAt(i); if (t !== null && BODY_END.has(t)) last = i; });
  } else {
    first = divisions.findIndex((_, i) => { const t = typeAt(i); return t === null || !FRONT_TYPES.has(t); });
    // Front-matter types only: the whole book is its body.
    if (first < 0) first = 0;
    // Trailing back-matter types (bibliography, index...) stay back matter.
    last = divisions.length - 1;
    while (last > first) { const t = typeAt(last); if (t === null || !BACK_TYPES.has(t)) break; last--; }
  }
  // Continuations of the last body division stay in the body.
  while (last + 1 < divisions.length && owner[last + 1] === owner[last]) last++;

  const counts: Record<string, number> = {};
  divisions.forEach((d, i) => {
    d.matter = i < first ? 'front' : i > last ? 'back' : 'body';
    if (!d.continuation) counts[d.type ?? 'none'] = (counts[d.type ?? 'none'] ?? 0) + 1;
  });
  return counts;
}
