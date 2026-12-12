import { describe, it, expect } from 'vitest';
import { normalizeIsbn13, isValidIsbn13 } from '../../../src/services/epub-from-pdf/epub-settings';
import { SYNTHETIC_ISBN_A, SYNTHETIC_ISBN_A_HYPHENATED, SYNTHETIC_ISBN_B, SYNTHETIC_ISBN_B_HYPHENATED, isbn13, withWrongCheckDigit } from './synthetic-isbn';

describe('synthetic ISBN helpers', () => {
  it('build checksum-valid ISBNs, invalid variants and hyphenated forms', () => {
    for (const isbn of [SYNTHETIC_ISBN_A, SYNTHETIC_ISBN_B]) {
      expect(isValidIsbn13(isbn)).toBe(true);
      expect(isValidIsbn13(withWrongCheckDigit(isbn))).toBe(false);
    }
    expect(normalizeIsbn13(SYNTHETIC_ISBN_A_HYPHENATED)).toBe(SYNTHETIC_ISBN_A);
    expect(normalizeIsbn13(SYNTHETIC_ISBN_B_HYPHENATED)).toBe(SYNTHETIC_ISBN_B);
    expect(() => isbn13('97803064061')).toThrow();
  });
});
