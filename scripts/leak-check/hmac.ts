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

// How many consecutive words a single leak-names.txt entry can span.
// Entries are titles, authors and series names -- almost always one
// to a handful of words. 6 comfortably covers a short subtitle without
// making the scanner's per-line n-gram sweep expensive.
export const MAX_PHRASE_WORDS = 6;

export function requireHmacKey(): string {
  const key = process.env.LEAK_CHECK_HMAC_KEY;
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
