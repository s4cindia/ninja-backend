// Reads a plain-text names file (one real corpus title, author or
// series name/phrase per line, kept outside any repo) and prints the
// HMAC-SHA256 hex digest of each entry, one per line -- the format
// the LEAK_NAME_HASHES repo secret expects. See hmac.ts for why this
// is HMAC-keyed rather than a plain hash. The plain names themselves
// never need to leave the machine that runs this; only the hashes and
// the key (LEAK_CHECK_HMAC_KEY) go into the repo secrets.
//
// An entry longer than MAX_PHRASE_WORDS (a long title) can never be
// matched whole by scan.ts's own up-to-MAX_PHRASE_WORDS sliding
// window, so it's hashed here as every overlapping MAX_PHRASE_WORDS-
// word window instead -- never as any SHORTER window, which would
// turn an individual word inside a long title into its own blocking
// token (exactly what skipping generic single words is meant to
// avoid).
//
// Usage: LEAK_CHECK_HMAC_KEY=<key> npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>
import { readFileSync } from 'node:fs';
import { hmacHex, requireHmacKey, MAX_PHRASE_WORDS } from './hmac';

const namesFile = process.argv[2];
if (!namesFile) {
  console.error('Usage: LEAK_CHECK_HMAC_KEY=<key> npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>');
  process.exit(1);
}

const key = requireHmacKey();

function entryHashes(line: string): string[] {
  const words = line.match(/[A-Za-z]+/g) ?? [];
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

const lines = readFileSync(namesFile, 'utf-8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0);

const hashes = Array.from(new Set(lines.flatMap(entryHashes)));

console.log(hashes.join('\n'));
