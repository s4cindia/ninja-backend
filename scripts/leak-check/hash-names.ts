// Reads a plain-text names file (one real corpus title, author or
// series name/phrase per line, kept outside any repo) and prints the
// HMAC-SHA256 hex digest(s) of each entry, one per line -- the format
// the LEAK_NAME_HASHES repo secret expects. See hmac.ts (entryHashes)
// for the actual per-entry hashing, and match.ts for the Unicode-
// aware tokenization both this and scan.ts share. The plain names
// themselves never need to leave the machine that runs this; only the
// hashes and the key (LEAK_CHECK_HMAC_KEY) go into the repo secrets.
//
// Usage: LEAK_CHECK_HMAC_KEY=<key> npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>
import { readFileSync } from 'node:fs';
import { requireHmacKey, entryHashes } from './hmac';

const namesFile = process.argv[2];
if (!namesFile) {
  console.error('Usage: LEAK_CHECK_HMAC_KEY=<key> npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>');
  process.exit(1);
}

const key = requireHmacKey();

const lines = readFileSync(namesFile, 'utf-8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0);

const hashes = Array.from(new Set(lines.flatMap((line) => entryHashes(key, line))));

console.log(hashes.join('\n'));
