// Shared between hash-names.ts (generator) and scan.ts (CI scanner) --
// both must normalize and hash identically, or a name one would catch
// silently stops matching for the other.
//
// HMAC, not plain SHA-256: these entries are low-entropy (surnames,
// acronyms, short titles/series names) -- a plain hash list is
// dictionary-attackable (try every English surname and common title
// word, see what matches) by anyone who can read the repo secret or a
// leaked copy of it. HMAC with a key only the generator and the
// scanner know makes that infeasible without the key too.
import { createHmac } from 'node:crypto';
import { extractWords } from './match';

// How many consecutive words a single leak-names.txt entry can span.
// Entries are titles, authors and series names -- almost always one
// to a handful of words. 6 comfortably covers a short subtitle without
// making the scanner's per-line n-gram sweep expensive.
export const MAX_PHRASE_WORDS = 6;

export function requireHmacKey(): string {
  // Trimmed defensively -- a secret loaded via `Get-Content -Raw | gh
  // secret set` (or any file-based load) can carry a trailing newline
  // the GitHub secret then stores verbatim.
  const key = process.env.LEAK_CHECK_HMAC_KEY?.trim();
  if (!key) {
    throw new Error(
      'LEAK_CHECK_HMAC_KEY is not set. Generate one with:\n' +
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    );
  }
  return key;
}

export function hmacHex(key: string, text: string): string {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHmac('sha256', key).update(normalized).digest('hex');
}

// The generator side: one entry (a leak-names.txt line) -> the hash(es)
// it contributes to LEAK_NAME_HASHES. An entry longer than
// MAX_PHRASE_WORDS can never be matched whole by the scanner's own
// up-to-MAX_PHRASE_WORDS sliding window (see matchesPhraseWindow
// below), so it's hashed as every overlapping MAX_PHRASE_WORDS-word
// window instead -- never as any SHORTER window, which would turn an
// individual word inside a long title into its own blocking token.
export function entryHashes(key: string, line: string): string[] {
  const words = extractWords(line);
  if (words.length === 0) return [];
  if (words.length <= MAX_PHRASE_WORDS) {
    return [hmacHex(key, words.join(' '))];
  }
  const hashes: string[] = [];
  for (let start = 0; start + MAX_PHRASE_WORDS <= words.length; start++) {
    hashes.push(hmacHex(key, words.slice(start, start + MAX_PHRASE_WORDS).join(' ')));
  }
  return hashes;
}

// The scanner side: does any contiguous word-window (up to
// MAX_PHRASE_WORDS long) in this content hash to something in the
// secret's hash set? This is the exact inverse of entryHashes above --
// together they're what makes the generator and scanner agree on a
// multi-word phrase without either side knowing the other's intent.
export function matchesPhraseWindow(hashSet: ReadonlySet<string>, key: string, content: string): boolean {
  const words = extractWords(content);
  for (let start = 0; start < words.length; start++) {
    for (let len = 1; len <= MAX_PHRASE_WORDS && start + len <= words.length; len++) {
      const phrase = words.slice(start, start + len).join(' ');
      if (len === 1 && phrase.length < 3) continue; // skip 1-2 letter single words
      if (hashSet.has(hmacHex(key, phrase))) return true;
    }
  }
  return false;
}
