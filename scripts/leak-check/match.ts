// Shared tokenization/detection primitives for the leak-check CI
// backstop (hash-names.ts generates from this, scan.ts scans with
// it) -- both must agree on what counts as a "word" or the generator
// and scanner silently drift apart.
//
// Unicode-aware on purpose: leak-names.txt holds German titles
// (umlauts) and may hold entries that mix digits into a word ("5G").
// \p{L}/\p{N} (Unicode letter/number) rather than A-Za-z0-9 so a name
// like "Müller" tokenizes as one word, not "M" + "ller".
export const WORD_RE = /[\p{L}\p{N}]+/gu;

export function extractWords(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

// A real ISBN-13 always starts with the digits 978 or 979, followed
// by 10 more digits -- optionally grouped with hyphens or spaces in
// any pattern (standard ISBN-13 grouping), or run together with no
// separators at all. This checks for that shape directly -- no names
// list involved, so it still catches an ISBN even for a title never
// added to leak-names.txt.
const ISBN13_RE = /97[89](?:[ -]?[0-9]){10}/g;

// 978/979 followed by ten zeros (978-0-00-000000-0, 9790000000000, ...)
// is the standard placeholder shape used in docs, tests and examples --
// never a real ISBN, so it's exempt rather than a false block.
function isPlaceholderIsbn(match: string): boolean {
  const digits = match.replace(/[ -]/g, '');
  return digits.slice(3) === '0000000000';
}

export function containsIsbn13(text: string): boolean {
  const matches = text.match(ISBN13_RE);
  if (!matches) return false;
  return matches.some((m) => !isPlaceholderIsbn(m));
}
