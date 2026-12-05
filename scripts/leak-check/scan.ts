// CI backstop for the local pre-push leak-check hook (see
// C:\Users\avrve\.git-hooks-shared\README.md for the full mechanism
// this is paired with). Scans the PR's added lines and commit
// messages for any whole-word token OR consecutive-word phrase (up to
// MAX_PHRASE_WORDS long -- a leak-names.txt entry can be a single
// surname or a multi-word title/series name) whose HMAC-SHA256 hash
// matches an entry in the LEAK_NAME_HASHES secret. This process never
// has the plain names available -- only their hashes and the HMAC key
// -- and on a match it prints only the location, never the matched
// text, so a hit can't itself leak the name into CI logs.
import { execFileSync } from 'node:child_process';
import { hmacHex, requireHmacKey, MAX_PHRASE_WORDS } from './hmac';

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 1024 * 1024 * 64 });
}

function loadHashSet(): Set<string> {
  const raw = process.env.LEAK_NAME_HASHES ?? '';
  return new Set(
    raw
      .split(/[\n,]/)
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h.length > 0),
  );
}

function main(): number {
  const hashSet = loadHashSet();
  if (hashSet.size === 0) {
    console.error(
      'leak-check: LEAK_NAME_HASHES secret is empty or unset -- refusing to pass until it is ' +
        'configured. Generate it with scripts/leak-check/hash-names.ts against the real names ' +
        'file (see C:\\Users\\avrve\\.git-hooks-shared\\README.md).',
    );
    return 1;
  }

  let hmacKey: string;
  try {
    hmacKey = requireHmacKey();
  } catch (err) {
    console.error(`leak-check: ${(err as Error).message}`);
    return 1;
  }

  const baseSha = process.env.BASE_SHA;
  const headSha = process.env.HEAD_SHA;
  if (!baseSha || !headSha) {
    console.error('leak-check: BASE_SHA and HEAD_SHA env vars must both be set.');
    return 1;
  }

  const mergeBase = git(['merge-base', baseSha, headSha]).trim();
  const range = `${mergeBase}..${headSha}`;

  let fail = false;
  const flag = (location: string) => {
    console.error(`::error::leak-check: possible corpus-name match at ${location} (hash match, content withheld)`);
    fail = true;
  };

  // Checks every contiguous word-window up to MAX_PHRASE_WORDS long in
  // one line of text, so a multi-word leak-names.txt entry (a title or
  // series name) is caught the same as a single-word one (a surname),
  // without ever knowing which length a given secret hash is for.
  const checkLine = (content: string, location: string) => {
    const words = content.match(/[A-Za-z]+/g) ?? [];
    for (let start = 0; start < words.length; start++) {
      for (let len = 1; len <= MAX_PHRASE_WORDS && start + len <= words.length; len++) {
        const phrase = words.slice(start, start + len).join(' ');
        if (len === 1 && phrase.length < 3) continue; // skip 1-2 letter single words
        if (hashSet.has(hmacHex(hmacKey, phrase))) {
          flag(location);
          return; // one flag per location is enough
        }
      }
    }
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
      '\nPR check failed: a hash-matched corpus name appears above. Use the anonymous T-id ' +
        'instead, fix it (amending history if already committed), and push again.',
    );
    return 1;
  }

  console.log('leak-check: no hash matches found.');
  return 0;
}

process.exit(main());
