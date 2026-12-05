// Reads a plain-text names file (one real corpus title/author/series
// name per line, kept outside any repo) and prints the SHA-256 hex
// digest of each normalized (lowercased, trimmed) name, one per line.
// This is the format the LEAK_NAME_HASHES repo secret expects -- the
// plain names themselves never need to leave the machine that runs
// this.
//
// Usage: npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

const namesFile = process.argv[2];
if (!namesFile) {
  console.error('Usage: npx tsx scripts/leak-check/hash-names.ts <path-to-names-file>');
  process.exit(1);
}

const hashes = readFileSync(namesFile, 'utf-8')
  .split(/\r?\n/)
  .map((line) => line.trim().toLowerCase())
  .filter((line) => line.length > 0)
  .map(sha256);

console.log(hashes.join('\n'));
