// CI backstop for the local pre-push leak-check hook (see
// C:\Users\avrve\.git-hooks-shared\README.md for the full mechanism
// this is paired with). Scans the PR's added lines and commit
// messages for any whole-word token whose SHA-256 hash matches an
// entry in the LEAK_NAME_HASHES secret. This process never has the
// plain corpus names available -- only their hashes -- and on a
// match it prints only the location, never the matched token, so a
// hit can't itself leak the name into CI logs.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

function sha256(input: string): string {
  return createHash('sha256').update(input.toLowerCase()).digest('hex');
}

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
  const checkToken = (token: string, location: string) => {
    if (token.length < 3) return;
    if (hashSet.has(sha256(token))) flag(location);
  };

  const commitShas = git(['rev-list', range]).trim().split('\n').filter(Boolean);
  for (const sha of commitShas) {
    const msg = git(['log', '-1', '--format=%B', sha]);
    for (const token of msg.match(/[A-Za-z]+/g) ?? []) checkToken(token, `commit ${sha}`);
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
      const content = diffLine.slice(1);
      for (const token of content.match(/[A-Za-z]+/g) ?? []) checkToken(token, `${currentFile}:${lineNo}`);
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
