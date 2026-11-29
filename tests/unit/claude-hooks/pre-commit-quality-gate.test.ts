/**
 * .claude/hooks/pre-commit-quality-gate.sh -- the Claude Code PreToolUse
 * hook that type-checks and lints before a `git commit`. Run for real under
 * bash against throwaway git repos (and a linked worktree), with a stub `npx`
 * on PATH so no real tsc/eslint is needed and the blocking path is
 * deterministic.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SCRIPT = path.resolve(__dirname, '../../../.claude/hooks/pre-commit-quality-gate.sh');

const norm = (p: string) => fs.realpathSync(p).replace(/\\/g, '/').toLowerCase();

let tmp: string;
let repo: string;
let worktree: string;
let fakeBin: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });

function runHook(command: string, opts: { cwd?: string; tscFails?: boolean; extraEnv?: Record<string, string> } = {}) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: opts.cwd ?? tmp });
  const sep = process.platform === 'win32' ? ';' : ':';
  const r = spawnSync('bash', [SCRIPT], {
    input,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeBin}${sep}${process.env.PATH}`, FAKE_TSC_FAIL: opts.tscFails ? '1' : '', ...opts.extraEnv },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The repo root the gate announced ("Pre-commit quality gate: <root>"), normalised. */
const announcedRoot = (out: string) => {
  const m = /Pre-commit quality gate: (.+)/.exec(out);
  return m ? norm(m[1].trim()) : null;
};

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zzz-gate-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  git(tmp, 'init', '-q', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  worktree = path.join(tmp, 'wt');
  git(repo, 'worktree', 'add', '-q', worktree);
  // tsconfig only in the worktree, so tsc runs there and is skipped in `repo`.
  fs.writeFileSync(path.join(worktree, 'tsconfig.json'), '{}');

  // Stub npx: `npx tsc ...` fails when FAKE_TSC_FAIL is set, passes otherwise.
  fakeBin = path.join(tmp, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(
    path.join(fakeBin, 'npx'),
    '#!/bin/bash\nif [ "$1" = "tsc" ] && [ -n "$FAKE_TSC_FAIL" ]; then echo "src/x.ts(1,1): error TS2322: stub failure"; exit 2; fi\nexit 0\n',
    { mode: 0o755 },
  );
});

afterAll(() => {
  try { git(repo, 'worktree', 'remove', '--force', worktree); } catch { /* best effort */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('pre-commit-quality-gate.sh', () => {
  it('does nothing (exit 0, no output) for a command that is not a git commit', () => {
    const r = runHook(`cd "${repo}" && git status && echo "commit later"`);
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
  });

  it('checks the repo named by a leading `cd <dir> &&`, not the hook cwd', () => {
    const r = runHook(`cd "${path.join(repo, 'src')}" && git add -A && git commit -m x`, { cwd: os.tmpdir() });
    expect(r.code).toBe(0);
    expect(announcedRoot(r.out)).toBe(norm(repo));
    expect(r.out).toContain('No tsconfig.json found');
  });

  it('honours `git -C <dir> commit` and resolves a subdirectory to its repo root', () => {
    const r = runHook(`git -C "${path.join(repo, 'src', 'deep')}" commit -m x`);
    expect(r.code).toBe(0);
    expect(announcedRoot(r.out)).toBe(norm(repo));
  });

  it('runs in a linked git worktree from that worktree\'s own root', () => {
    const r = runHook('git commit -m x', { cwd: worktree });
    expect(r.code).toBe(0);
    expect(announcedRoot(r.out)).toBe(norm(worktree));
    expect(r.out).toContain('No type errors');
  });

  it('blocks the commit (exit 2, errors on stderr) when tsc fails in the commit\'s repo', () => {
    const r = runHook(`cd "${worktree}"; git commit -m x`, { tscFails: true });
    expect(r.code).toBe(2);
    expect(r.err).toContain('COMMIT BLOCKED');
    expect(r.err).toContain('TS2322');
  });

  it('treats the CodeRabbit step as optional: a one-line skip note when the CLI is missing', () => {
    const r = runHook('git commit -m x', { cwd: repo });
    expect(r.code).toBe(0);
    if (!spawnSync('bash', ['-c', 'command -v coderabbit']).stdout?.toString().trim()) {
      expect(r.out).toContain('CodeRabbit CLI not installed — skipped');
    }
  });

  it('skips CodeRabbit with a one-line note when it exceeds the time limit, without blocking', () => {
    // A stub CLI that hangs, in its own PATH dir so the other tests never see it.
    const slowBin = path.join(tmp, 'slow-bin');
    fs.mkdirSync(slowBin, { recursive: true });
    fs.writeFileSync(path.join(slowBin, 'coderabbit'), '#!/bin/bash\nsleep 10\n', { mode: 0o755 });
    const sep = process.platform === 'win32' ? ';' : ':';
    const t0 = Date.now();
    const r = runHook('git commit -m x', {
      cwd: repo,
      extraEnv: { PATH: `${slowBin}${sep}${fakeBin}${sep}${process.env.PATH}`, CODERABBIT_TIMEOUT_SECONDS: '1' },
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('CodeRabbit exceeded 1s — skipped');
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it('ignores a command that is not a repository at all', () => {
    const r = runHook('git commit -m x', { cwd: tmp });
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
  });
});
