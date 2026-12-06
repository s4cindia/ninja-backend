// CI backstop for the local pre-push leak-check hook (see
// C:\Users\avrve\.git-hooks-shared\README.md for the full mechanism
// this is paired with). Scans the PR's added lines and commit
// messages for:
//  - any whole-word token OR consecutive-word phrase (up to
//    MAX_PHRASE_WORDS long -- a leak-names.txt entry can be a single
//    surname or a multi-word title/series name) whose HMAC-SHA256
//    hash matches an entry in the LEAK_NAME_HASHES secret. This
//    process never has the plain names available -- only their
//    hashes and the HMAC key -- and on a match it prints only the
//    location, never the matched text, so a hit can't itself leak
//    the name into CI logs.
//  - any ISBN-13-shaped digit run (978/979 prefix), unconditionally --
//    no names list needed, so this still runs even if the hash
//    secret above is missing.
import { execFileSync } from 'node:child_process';
import { requireHmacKey, matchesPhraseWindow } from './hmac';
import { containsIsbn13 } from './match';

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 1024 * 1024 * 64 });
}

function loadHashSet(): Set<string> {
  // Trimmed defensively -- a secret loaded via `Get-Content -Raw | gh
  // secret set` can carry a trailing newline the GitHub secret then
  // stores verbatim.
  const raw = (process.env.LEAK_NAME_HASHES ?? '').trim();
  return new Set(
    raw
      .split(/[\n,]/)
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h.length > 0),
  );
}

function main(): number {
  const baseSha = process.env.BASE_SHA;
  const headSha = process.env.HEAD_SHA;
  if (!baseSha || !headSha) {
    console.error('leak-check: BASE_SHA and HEAD_SHA env vars must both be set.');
    return 1;
  }

  const mergeBase = git(['merge-base', baseSha, headSha]).trim();
  const range = `${mergeBase}..${headSha}`;

  let fail = false;
  const flag = (reason: string, location: string) => {
    console.error(`::error::leak-check: ${reason} at ${location} (content withheld)`);
    fail = true;
  };

  // Hash-based name check -- fails closed if unconfigured, but that
  // alone doesn't skip the unconditional ISBN check below.
  const hashSet = loadHashSet();
  let hmacKey: string | null = null;
  if (hashSet.size === 0) {
    console.error(
      'leak-check: LEAK_NAME_HASHES secret is empty or unset -- refusing to pass until it is ' +
        'configured. Generate it with scripts/leak-check/hash-names.ts against the real names ' +
        'file (see C:\\Users\\avrve\\.git-hooks-shared\\README.md).',
    );
    fail = true;
  } else {
    try {
      hmacKey = requireHmacKey();
    } catch (err) {
      console.error(`leak-check: ${(err as Error).message}`);
      fail = true;
    }
  }

  // Checks every contiguous word-window up to MAX_PHRASE_WORDS long in
  // one line of text, so a multi-word leak-names.txt entry (a title or
  // series name) is caught the same as a single-word one (a surname),
  // without ever knowing which length a given secret hash is for.
  const checkNameMatch = (content: string, location: string) => {
    if (!hmacKey) return;
    if (matchesPhraseWindow(hashSet, hmacKey, content)) {
      flag('possible corpus-name match (hash match)', location);
    }
  };

  const checkIsbn = (content: string, location: string) => {
    if (containsIsbn13(content)) {
      flag('possible ISBN-13 (978/979 prefix)', location);
    }
  };

  const checkLine = (content: string, location: string) => {
    checkNameMatch(content, location);
    checkIsbn(content, location);
  };

  const commitShas = git(['rev-list', range]).trim().split('\n').filter(Boolean);
  for (const sha of commitShas) {
    const msg = git(['log', '-1', '--format=%B', sha]);
    for (const line of msg.split('\n')) checkLine(line, `commit ${sha}`);
  }

  const diff = git(['diff', '--unified=0', range]);
  let currentFile = '';
  let lineNo = 0;
  for (const diffLine of diff.split('\n')) {
    if (diffLine.startsWith('+++ ')) {
      currentFile = diffLine.slice(6).replace(/^b\//, '');
      continue;
    }
    if (diffLine.startsWith('@@ ')) {
      const m = diffLine.match(/\+(\d+)/);
      lineNo = m ? parseInt(m[1], 10) : 0;
      continue;
    }
    if (diffLine.startsWith('+') && !diffLine.startsWith('+++')) {
      checkLine(diffLine.slice(1), `${currentFile}:${lineNo}`);
      lineNo++;
    }
  }

  if (fail) {
    console.error(
      '\nPR check failed: a hash-matched corpus name or ISBN-shaped number appears above (or the ' +
        'leak-check secrets are misconfigured). Use the anonymous T-id instead, fix it (amending ' +
        'history if already committed), and push again.',
    );
    return 1;
  }

  console.log('leak-check: no hash matches or ISBNs found.');
  return 0;
}

process.exit(main());
