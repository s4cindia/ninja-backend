// Covers the Unicode/digit tokenization, ISBN-13 detection, and
// generator<->scanner consistency that both hash-names.ts and scan.ts
// depend on (see scripts/leak-check/match.ts and hmac.ts). None of
// these fixtures are real corpus names -- all synthetic. ISBN-shaped
// test values are built at runtime from parts rather than written as
// a literal digit run in source, so no ISBN-shaped literal sits here
// even as test data.
import { describe, it, expect } from 'vitest';
import { extractWords, containsIsbn13 } from '../../../scripts/leak-check/match';
import { hmacHex, requireHmacKey, entryHashes, matchesPhraseWindow } from '../../../scripts/leak-check/hmac';

describe('extractWords', () => {
  it('keeps a Unicode letter (umlaut) inside a word intact', () => {
    expect(extractWords('Müller')).toEqual(['Müller']);
  });

  it('splits multiple Unicode words on whitespace, not on the letters themselves', () => {
    expect(extractWords('Müller öffnet Tür')).toEqual(['Müller', 'öffnet', 'Tür']);
  });

  it('keeps a digit adjacent to a letter as one word (5G)', () => {
    expect(extractWords('the 5G network')).toEqual(['the', '5G', 'network']);
  });

  it('treats an underscore as a separator but keeps adjacent digits+letters fused', () => {
    expect(extractWords('Zzqname_2E_Comp')).toEqual(['Zzqname', '2E', 'Comp']);
  });

  it('returns an empty array for text with no letters or digits', () => {
    expect(extractWords('--- ___ ...')).toEqual([]);
  });
});

describe('containsIsbn13', () => {
  // Invented digits, built from parts -- not a real ISBN.
  const fakeDigits = '1234567897';
  const plainIsbn978 = '978' + fakeDigits;
  const hyphenatedIsbn979 =
    '979-' + fakeDigits.slice(0, 1) + '-' + fakeDigits.slice(1, 6) + '-' + fakeDigits.slice(6, 9) + '-' + fakeDigits.slice(9);
  const shortRun = '978' + fakeDigits.slice(0, 9); // 12 digits total, one short of ISBN-13
  const unrelated13 = '555' + '1234567890'; // 13 digits, doesn't start 978/979
  const placeholder978 = '978' + '0000000000';
  const placeholderHyphenated = '978-0-00-000000-0';

  it('matches a plain 13-digit 978-prefixed run', () => {
    expect(containsIsbn13(`see ${plainIsbn978} here`)).toBe(true);
  });

  it('matches a hyphenated 979-prefixed ISBN', () => {
    expect(containsIsbn13(`see ${hyphenatedIsbn979} here`)).toBe(true);
  });

  it('does not match a 12-digit run (one short)', () => {
    expect(containsIsbn13(`see ${shortRun} here`)).toBe(false);
  });

  it('does not match an unrelated 13-digit run not starting 978/979', () => {
    expect(containsIsbn13(`see ${unrelated13} here`)).toBe(false);
  });

  it('does not match plain prose with no digit run at all', () => {
    expect(containsIsbn13('nothing numeric in this commit message')).toBe(false);
  });

  it('exempts the plain placeholder shape (978 + ten zeros)', () => {
    expect(containsIsbn13(`example: ${placeholder978}`)).toBe(false);
  });

  it('exempts the hyphenated placeholder shape', () => {
    expect(containsIsbn13(`example: ${placeholderHyphenated}`)).toBe(false);
  });

  it('still matches a real ISBN even when a placeholder appears earlier in the same text', () => {
    expect(containsIsbn13(`placeholder ${placeholderHyphenated} then real ${plainIsbn978}`)).toBe(true);
  });
});

describe('requireHmacKey trimming', () => {
  it('trims surrounding whitespace/newlines from the env var', () => {
    process.env.LEAK_CHECK_HMAC_KEY = '  abc123  \n';
    expect(requireHmacKey()).toBe('abc123');
    delete process.env.LEAK_CHECK_HMAC_KEY;
  });

  it('throws when the trimmed key is empty', () => {
    process.env.LEAK_CHECK_HMAC_KEY = '   \n';
    expect(() => requireHmacKey()).toThrow();
    delete process.env.LEAK_CHECK_HMAC_KEY;
  });
});

describe('generator <-> scanner consistency (entryHashes vs matchesPhraseWindow)', () => {
  const key = 'test-key-not-a-real-secret';

  it('a short Unicode entry matches when the exact phrase appears in scanned content', () => {
    const hashes = new Set(entryHashes(key, 'Müller und Söhne'));
    expect(matchesPhraseWindow(hashes, key, 'see Müller und Söhne mentioned here')).toBe(true);
    expect(matchesPhraseWindow(hashes, key, 'completely unrelated text')).toBe(false);
  });

  it('a digit-letter entry (5G Rollout) matches as a fused word, not split', () => {
    const hashes = new Set(entryHashes(key, '5G Rollout Guide'));
    expect(matchesPhraseWindow(hashes, key, 'the 5G Rollout Guide ships next week')).toBe(true);
  });

  it('a long (>6 word) entry is caught by a middle 6-word fragment, not by any shorter fragment', () => {
    const longTitle = 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India';
    const hashes = new Set(entryHashes(key, longTitle));

    // Middle 6-word window (words 2-7, 0-indexed 1..6).
    expect(matchesPhraseWindow(hashes, key, 'text mentions Bravo Charlie Delta Echo Foxtrot Golf elsewhere')).toBe(true);
    // Trailing 6-word window (words 3-8, 0-indexed).
    expect(matchesPhraseWindow(hashes, key, 'text mentions Delta Echo Foxtrot Golf Hotel India somewhere')).toBe(true);
    // Any single word from the middle of a long title must NOT match alone
    // -- that would make an ordinary word into its own blocking token.
    expect(matchesPhraseWindow(hashes, key, 'Charlie appears by itself in unrelated code')).toBe(false);
  });

  it('a different HMAC key produces no match even for the identical phrase', () => {
    const hashes = new Set(entryHashes(key, 'Scattered Minority Series'));
    expect(matchesPhraseWindow(hashes, 'a-different-key', 'Scattered Minority Series shows up here')).toBe(false);
  });

  it('hmacHex normalizes case and internal whitespace identically on both sides', () => {
    const a = hmacHex(key, 'Some   Title');
    const b = hmacHex(key, 'some title');
    expect(a).toBe(b);
  });
});
