import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { execExternalChecker } from '../../../../src/services/pdf/external-checker-exec';

/**
 * Real incident, 2026-12-06 (T6, second-baseline capture): veraPDF ships
 * as a shell wrapper around a JVM (scripts/install-verapdf.sh) that may
 * launch java as an ordinary child rather than via `exec`. The OLD
 * execFileAsync-based code only ever killed the ONE process it directly
 * spawned (the wrapper) on timeout -- a surviving, orphaned java process
 * in the same shape would keep running indefinitely, explaining a ~15min
 * silent gap after a supposed 120s timeout. This proves the real fix:
 * killing the whole process TREE, not just the direct child.
 */

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

const WRAPPER_SCRIPT = path.join(__dirname, '../../../fixtures/pdf/fake-wrapper-long-lived-child.js');

describe('execExternalChecker — process-tree kill on timeout', () => {
  it('kills the grandchild a non-exec wrapper forked, not just the wrapper itself', async () => {
    const result = await execExternalChecker('fake-wrapper', process.execPath, [WRAPPER_SCRIPT], {
      timeoutMs: 500,
    });

    expect(result.timedOut).toBe(true);
    expect(result.pid).toBeDefined();

    const match = /GRANDCHILD_PID:(\d+)/.exec(result.stdout);
    expect(match).not.toBeNull();
    const grandchildPid = parseInt(match![1], 10);

    try {
      // The wrapper itself (the direct child) must be dead -- this alone
      // is also true of the old, buggy direct-kill-only code.
      const wrapperDead = await waitUntilDead(result.pid!, 3000);
      expect(wrapperDead).toBe(true);

      // The real regression: the grandchild must ALSO be dead. The old
      // code (direct kill on the wrapper's pid only) would leave this
      // process running forever.
      const grandchildDead = await waitUntilDead(grandchildPid, 3000);
      expect(grandchildDead).toBe(true);
    } finally {
      // Best-effort cleanup in case an assertion failed before confirming
      // death -- never leave a hung process behind from a failed test run.
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        /* already dead */
      }
      if (result.pid) {
        try {
          process.kill(result.pid, 'SIGKILL');
        } catch {
          /* already dead */
        }
      }
    }
  });

  it('resolves on exit (not stdio close) and reports code/signal for a normal, fast-exiting process', async () => {
    const result = await execExternalChecker(
      'fake-fast-exit',
      process.execPath,
      ['-e', 'process.stdout.write("hello"); process.exit(0);'],
      { timeoutMs: 5000 },
    );

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('hello');
  });

  it('rejects when the binary itself fails to spawn', async () => {
    await expect(
      execExternalChecker('fake-missing-binary', path.join(__dirname, 'this-binary-does-not-exist'), [], {
        timeoutMs: 5000,
      }),
    ).rejects.toThrow();
  });
});
