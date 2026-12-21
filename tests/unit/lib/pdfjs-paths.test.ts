import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

describe('pdfjs paths', () => {
  const startDir = process.cwd();
  afterEach(() => {
    process.chdir(startDir);
    vi.resetModules();
  });

  it('points the worker at the installed pdfjs-dist legacy build', async () => {
    const { PDFJS_ROOT, PDFJS_LEGACY_WORKER_URL } = await import('../../../src/lib/pdfjs-paths');
    expect(PDFJS_LEGACY_WORKER_URL.startsWith('file://')).toBe(true);
    expect(fs.existsSync(fileURLToPath(PDFJS_LEGACY_WORKER_URL))).toBe(true);
    expect(fs.existsSync(`${PDFJS_ROOT}/package.json`)).toBe(true);
  });

  it('does not depend on the working directory the process starts in', async () => {
    const before = (await import('../../../src/lib/pdfjs-paths')).PDFJS_LEGACY_WORKER_URL;
    process.chdir(os.tmpdir());
    vi.resetModules();
    const after = (await import('../../../src/lib/pdfjs-paths')).PDFJS_LEGACY_WORKER_URL;
    expect(after).toBe(before);
    expect(fs.existsSync(fileURLToPath(after))).toBe(true);
  });
});
