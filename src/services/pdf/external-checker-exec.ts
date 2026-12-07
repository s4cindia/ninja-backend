/**
 * Hardened external-CLI-checker invocation, shared by veraPDF and pdfa11y.
 *
 * Real incident, 2026-12-06 (T6, second-baseline capture): a staging
 * re-audit logged veraPDF's own 120s timeout firing, then sat silent for a
 * further ~15 minutes until the OUTER 900s watchdog finally killed the
 * whole audit. Root cause: veraPDF ships as a shell wrapper around a JVM
 * (scripts/install-verapdf.sh), and the OLD code (execFileAsync + a plain
 * `timeout` option) only ever kills the ONE process Node directly spawned
 * -- the wrapper. If that wrapper forked `java` as an ordinary child
 * (rather than via `exec`, which would have replaced the wrapper's own PID
 * with java's), a kill signal to the wrapper does nothing to the orphaned
 * java process, which can keep running AND keep holding the wrapper's own
 * inherited stdout/stderr file descriptor open. Node's execFile/exec
 * callback only resolves once the child's stdio streams actually CLOSE --
 * so a surviving grandchild holding that fd means the "120s timeout" never
 * actually ends the await, no matter how aggressively it kills the direct
 * child.
 *
 * Fix: spawn with `detached: true` on POSIX (makes the child the leader of
 * its own new process group) and, on timeout, kill the WHOLE group/tree
 * rather than just the direct child; resolve on the child's own 'exit'
 * event (which only needs OUR process to die) rather than waiting on
 * stdio 'close' (which needs every process sharing that fd to die). Every
 * call logs its own start, finish, and (if it fires) kill -- so the next
 * real hang is diagnosable without the multi-hour local reproduction
 * effort this incident required.
 */
import { spawn, execFile } from 'child_process';
import { logger } from '../../lib/logger';

export interface ExternalCheckerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True if stdout or stderr hit maxBufferBytes and further output was dropped. */
  truncated: boolean;
  /** pid of the directly-spawned process (the wrapper, not any grandchild it forks). */
  pid: number | undefined;
}

export interface ExternalCheckerOptions {
  timeoutMs: number;
  maxBufferBytes?: number;
}

const DEFAULT_MAX_BUFFER_BYTES = 50 * 1024 * 1024;

/** Kills the ENTIRE process tree rooted at pid, not just that one process. */
function killProcessTree(pid: number, label: string): void {
  if (process.platform === 'win32') {
    // No POSIX process groups on Windows; /T kills the whole tree rooted
    // at pid, /F forces it.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], (err) => {
      if (err) {
        logger.warn(`[ExternalChecker] ${label}: taskkill failed for pid ${pid}`, err);
      }
    });
    return;
  }
  try {
    // detached:true made `pid` the leader of its OWN new process group; a
    // negative pid sends the signal to every process in that group, not
    // just `pid` itself -- this is what actually reaches an orphaned
    // grandchild the direct child forked without `exec`.
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    logger.warn(`[ExternalChecker] ${label}: process-group kill failed for pid ${pid}, falling back to direct kill`, err);
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already dead -- nothing left to kill.
    }
  }
}

/**
 * Runs an external CLI checker with a hard wall-clock deadline that kills
 * its ENTIRE process tree on timeout, and resolves on the process's own
 * 'exit' (never on stdio 'close' -- see this file's header comment).
 * Never rejects for a timeout or non-zero exit -- callers get `code`/
 * `signal`/`timedOut` back and decide for themselves what counts as
 * failure. Only rejects if the binary itself fails to spawn (e.g. ENOENT).
 */
export function execExternalChecker(
  label: string,
  command: string,
  args: string[],
  opts: ExternalCheckerOptions
): Promise<ExternalCheckerResult> {
  const startedAt = Date.now();
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  logger.info(`[ExternalChecker] ${label} starting: ${command} ${args.join(' ')}`);

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      logger.warn(`[ExternalChecker] ${label} timed out after ${opts.timeoutMs}ms -- killing process tree (pid=${child.pid})`);
      if (child.pid) killProcessTree(child.pid, label);
    }, opts.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxBufferBytes) {
        stdout += chunk.toString();
      } else if (!truncated) {
        truncated = true;
        logger.warn(`[ExternalChecker] ${label}: output exceeded ${maxBufferBytes} bytes, truncating`);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBufferBytes) {
        stderr += chunk.toString();
      } else if (!truncated) {
        truncated = true;
        logger.warn(`[ExternalChecker] ${label}: stderr exceeded ${maxBufferBytes} bytes, truncating`);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      logger.warn(`[ExternalChecker] ${label} failed to start: ${err.message}`);
      reject(err);
    });

    // 'exit' only needs THIS process to die -- unlike 'close', it does not
    // wait for stdio streams to drain, so a grandchild still holding an
    // inherited fd open cannot block it. See header comment.
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      logger.info(
        `[ExternalChecker] ${label} finished in ${durationMs}ms (code=${code}, signal=${signal}, timedOut=${timedOut}, truncated=${truncated})`
      );
      resolve({ code, signal, stdout, stderr, timedOut, truncated, pid: child.pid });
    });
  });
}
