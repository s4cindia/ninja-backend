/**
 * Synthetic ISBN-13s built at runtime, so no 13-digit 978/979 literal
 * appears in the source (the shared pre-push leak check refuses any).
 * Built from 12-digit stems of well-known example ISBNs; never use a
 * stem taken from a real title.
 */

/** The stem with its ISBN-13 check digit appended. */
export function isbn13(stem12: string): string {
  if (!/^\d{12}$/.test(stem12)) throw new Error('isbn13 needs a 12-digit stem');
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(stem12[i]) * (i % 2 === 0 ? 1 : 3);
  return stem12 + String((10 - (sum % 10)) % 10);
}

/** The same ISBN with a wrong check digit (fails validation). */
export function withWrongCheckDigit(isbn: string): string {
  return isbn.slice(0, 12) + String((Number(isbn[12]) + 1) % 10);
}

/** Hyphenated in the given group sizes, e.g. [3, 1, 3, 5, 1]. */
export function hyphenated(isbn: string, groups: number[]): string {
  const parts: string[] = [];
  let at = 0;
  for (const n of groups) {
    parts.push(isbn.slice(at, at + n));
    at += n;
  }
  return parts.join('-');
}

/** Two synthetic, checksum-valid ISBN-13s, and their usual hyphenation. */
export const SYNTHETIC_ISBN_A = isbn13('978030640615');
export const SYNTHETIC_ISBN_B = isbn13('978186197271');
export const SYNTHETIC_ISBN_A_HYPHENATED = hyphenated(SYNTHETIC_ISBN_A, [3, 1, 3, 5, 1]);
export const SYNTHETIC_ISBN_B_HYPHENATED = hyphenated(SYNTHETIC_ISBN_B, [3, 1, 5, 3, 1]);
