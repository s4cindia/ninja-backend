/**
 * The staging deploy workflows skip merges that only touch docs, tests, dev
 * scripts, .claude or Markdown. These tests keep that filter honest: anything
 * the Dockerfile copies into the image must still trigger a deploy, and the
 * web and worker workflows must filter identically.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const WORKFLOWS = ['deploy-backend-staging.yml', 'deploy-backend-worker-staging.yml'];

/** The `on.push.paths` list of a workflow, in order. */
function pushPaths(workflow: string): string[] {
  const lines = fs.readFileSync(path.join(ROOT, '.github/workflows', workflow), 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {4}paths:\s*$/.test(l));
  expect(start, `${workflow} has on.push.paths`).toBeGreaterThan(-1);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#/.test(line)) continue;
    const m = /^ {6}- '([^']+)'/.exec(line);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

/** GitHub's glob subset used here: `**` any depth, `*` within one segment. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** A path triggers the workflow if the last pattern matching it is not a negation. */
function triggersDeploy(patterns: string[], file: string): boolean {
  let included = false;
  for (const p of patterns) {
    const negated = p.startsWith('!');
    if (globToRegExp(negated ? p.slice(1) : p).test(file)) included = !negated;
  }
  return included;
}

/** Build-context paths the Dockerfile copies (multi-stage `--from` copies excluded). */
function dockerfileSources(): string[] {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const sources: string[] = [];
  for (const line of dockerfile.split(/\r?\n/)) {
    const m = /^COPY\s+(?!--from)(.+)$/.exec(line.trim());
    if (!m) continue;
    const parts = m[1].split(/\s+/).filter((p) => !p.startsWith('--'));
    for (const src of parts.slice(0, -1)) {
      const rel = src.replace(/^\.\//, '');
      const full = path.join(ROOT, rel.replace(/\*.*$/, ''));
      const isDir = fs.existsSync(full) && fs.statSync(full).isDirectory();
      // A directory (e.g. src) is checked through a file inside it.
      sources.push(isDir ? `${rel.replace(/\/$/, '')}/index.ts` : rel.replace(/\*/g, 'x'));
    }
  }
  return sources;
}

describe('staging deploy path filters', () => {
  it('are identical for the web and worker workflows', () => {
    expect(pushPaths(WORKFLOWS[1])).toEqual(pushPaths(WORKFLOWS[0]));
  });

  it('still deploy for everything the Dockerfile copies into the image', () => {
    const patterns = pushPaths(WORKFLOWS[0]);
    const sources = dockerfileSources();
    expect(sources).toContain('scripts/install-verapdf.sh');
    const skipped = sources.filter((s) => !triggersDeploy(patterns, s));
    expect(skipped).toEqual([]);
  });

  it('skip docs, tests, dev scripts, .claude and Markdown, and deploy everything else', () => {
    const patterns = pushPaths(WORKFLOWS[0]);
    for (const file of [
      'docs/design.md', 'tests/unit/a.test.ts', 'scripts/qc-regression/run.ts', '.claude/settings.json',
      'README.md', 'src/services/pdf/validators/README.md',
    ]) {
      expect(triggersDeploy(patterns, file), file).toBe(false);
    }
    for (const file of [
      'src/index.ts', 'prisma/schema.prisma', 'prisma/migrations/x/migration.sql', 'Dockerfile', 'package.json',
      'package-lock.json', 'infrastructure/ecs/ninja-backend-worker-task-definition.json',
      '.github/workflows/deploy-backend-staging.yml', 'scripts/spot-check-ecs.js',
    ]) {
      expect(triggersDeploy(patterns, file), file).toBe(true);
    }
  });
});
