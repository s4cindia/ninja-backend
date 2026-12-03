/**
 * A small pool of real worker_threads for CPU-bound PDF page
 * rendering/sampling (pdfjs-dist + @napi-rs/canvas), so that work never
 * blocks the MAIN thread's event loop -- the thread that answers BullMQ
 * heartbeats, the ECS health check, and every OTHER concurrent job's own
 * async work in this same process.
 *
 * Item 4 of the 2026-12-02 build sequence (see
 * project_t6_bullmq_redelivery_eventloop_lock memory). Confirmed root
 * cause: pdfjs-dist + @napi-rs/canvas rendering is CPU-bound and doesn't
 * reliably yield to the event loop mid-render -- PdfContrastValidator's
 * own render loop alone measured 1.3s-50s of max event-loop lag on real
 * corpus titles, and because Node's event loop is process-wide (shared
 * across every concurrently-running job, not just the one doing the
 * rendering), one job's render can stall every OTHER job's own async work
 * in the same process. pLimit-based concurrency (contrastRenderConcurrency,
 * applyPageConcurrency) only interleaves async/await points on that SAME
 * event loop -- it does not move the synchronous render work off it.
 * A real OS thread is the only thing that does.
 *
 * Deliberately NOT a generic/arbitrary-code worker pool: each worker runs
 * color-contrast-render.worker.ts, which has a small, fixed registry of
 * task handlers (see its own header comment) -- callers name a task and
 * pass plain, structured-clone-able arguments, never code.
 */

import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { logger } from '../../lib/logger';
import { pdfConfig } from '../../config/pdf.config';

/**
 * True when THIS process was itself launched via the tsx CLI (`npx tsx
 * ...`) -- detected from its own loader paths in execArgv (e.g.
 * `.../node_modules/tsx/dist/preflight.cjs`), confirmed live by probing
 * `process.execArgv` under `npx tsx`. Spawning a worker_thread with
 * `--require tsx/cjs` from such a process is a confirmed hang: the
 * item-4 acceptance run on 2026-12-02 hung silent for 30+ minutes on
 * T1/T3/T6 this way, while the identical rendering code ran clean in
 * under 90s/title against a compiled dist/ build (plain node, no tsx
 * anywhere) -- see RenderWorkerPool's constructor. Exported for its own
 * unit test; parameterized so the test doesn't need to mutate the real
 * process.execArgv.
 */
export function isLaunchedViaTsxCli(execArgv: string[] = process.execArgv): boolean {
  return execArgv.some((arg) => /[\\/]node_modules[\\/]tsx[\\/]/.test(arg));
}

interface WorkerResponseMessage {
  requestId: number;
  result?: unknown;
  error?: { message: string; stack?: string };
}

interface InFlightCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface QueuedCall {
  task: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * One real OS thread per slot, each handling at most one call at a time
 * (every call here is already a single-page/single-region render -- fast
 * enough that per-worker queuing, not per-worker concurrency, is the
 * right granularity). Extra calls beyond poolSize queue and are dispatched
 * to the next worker that frees up, FIFO.
 */
export class RenderWorkerPool {
  private readonly poolSize: number;
  private readonly timeoutMs: number;
  private readonly workerPath: string;
  private readonly execArgv: string[];
  private workers: Worker[] = [];
  private idleWorkers: Worker[] = [];
  private readonly inFlight = new Map<Worker, InFlightCall>();
  private readonly queue: QueuedCall[] = [];
  private nextRequestId = 0;
  private started = false;
  private readonly renderInProcess: boolean;

  constructor(options?: { poolSize?: number; timeoutMs?: number; workerPath?: string; execArgv?: string[] }) {
    this.poolSize = Math.max(1, options?.poolSize ?? pdfConfig.renderWorkerPoolSize);
    this.timeoutMs = options?.timeoutMs ?? pdfConfig.renderWorkerTimeoutMs;
    // Running from compiled dist/ (production) loads the compiled sibling
    // .js directly, no special loader needed. Running from .ts source
    // (ts-node-dev in dev, or a test that spawns a REAL worker against
    // this real file) needs tsx's own CJS register hook inside the
    // worker's own isolate -- a worker thread does not inherit whatever
    // transpilation hook the spawning process itself is running under.
    const runningCompiled = __filename.endsWith('.js');
    // Nested-tsx guard: only relevant to the DEFAULT, no-overrides
    // construction (the real production/dev singleton below) -- a test
    // that explicitly wires its own workerPath/execArgv (e.g. against the
    // synthetic fixture worker) is deliberately choosing its own loading
    // strategy and must not be redirected into the in-process fallback.
    const noExplicitWiring = !options?.workerPath && !options?.execArgv;
    this.renderInProcess = !runningCompiled && noExplicitWiring && isLaunchedViaTsxCli();
    if (this.renderInProcess) {
      logger.warn(
        '[RenderWorkerPool] parent process is running under the tsx CLI -- spawning a worker with a nested tsx loader is a confirmed hang (item 4, 2026-12-02 build sequence). Falling back to in-process rendering instead; never hit in production, which always runs compiled.'
      );
    }
    this.workerPath = options?.workerPath ?? path.join(__dirname, `color-contrast-render.worker.${runningCompiled ? 'js' : 'ts'}`);
    this.execArgv = options?.execArgv ?? (runningCompiled ? [] : ['--require', 'tsx/cjs']);
  }

  /** Lazy -- most processes that import this module never call run() at all (most tests, any job with no color-contrast-fix work), so nothing is spawned until actually needed. */
  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    for (let i = 0; i < this.poolSize; i++) this.spawnWorker();
  }

  private spawnWorker(): Worker {
    const worker = new Worker(this.workerPath, { execArgv: this.execArgv });
    worker.on('message', (msg: WorkerResponseMessage) => this.handleMessage(worker, msg));
    worker.on('error', (err) => this.handleWorkerDeath(worker, err));
    // No code !== 0 guard -- an idle worker in this pool never exits on its
    // own, by design (it just waits for the next message), so ANY exit
    // while the pool is still started is unexpected. Also covers
    // worker.terminate()'s own exit here even though the timeout path
    // below already cleans up directly: handleWorkerDeath is idempotent
    // (a no-op if this worker was already removed), so there's no harm in
    // both paths potentially firing for the same worker.
    worker.on('exit', (code) => {
      this.handleWorkerDeath(worker, new Error(`render worker exited with code ${code}`));
    });
    this.workers.push(worker);
    this.idleWorkers.push(worker);
    return worker;
  }

  /**
   * A dead/crashed/timed-out worker fails only the ONE call it was running
   * (if any) -- every other in-flight or queued call is unaffected, and a
   * fresh replacement worker takes its place so the pool keeps its
   * configured size. Idempotent: a worker already removed from `workers`
   * (e.g. by dispatchToWorker's own timeout path) is a no-op here, since
   * the SAME worker's eventual real 'exit' event calls this again.
   */
  private handleWorkerDeath(worker: Worker, err: Error): void {
    if (!this.workers.includes(worker)) return;
    const call = this.inFlight.get(worker);
    this.inFlight.delete(worker);
    this.workers = this.workers.filter((w) => w !== worker);
    this.idleWorkers = this.idleWorkers.filter((w) => w !== worker);
    if (call) {
      clearTimeout(call.timer);
      logger.error('[RenderWorkerPool] worker died mid-call, failing that call and respawning', err);
      call.reject(err);
    } else {
      logger.warn('[RenderWorkerPool] an idle worker died unexpectedly, respawning', err);
    }
    if (this.started) {
      this.spawnWorker();
      this.pumpQueue();
    }
  }

  private handleMessage(worker: Worker, msg: WorkerResponseMessage): void {
    const call = this.inFlight.get(worker);
    if (!call) return; // a stray/duplicate message for a call that already timed out
    this.inFlight.delete(worker);
    clearTimeout(call.timer);
    this.idleWorkers.push(worker);
    if (msg.error) {
      const err = new Error(msg.error.message);
      if (msg.error.stack) err.stack = msg.error.stack;
      call.reject(err);
    } else {
      call.resolve(msg.result);
    }
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.queue.length > 0 && this.idleWorkers.length > 0) {
      const worker = this.idleWorkers.shift()!;
      const queued = this.queue.shift()!;
      this.dispatchToWorker(worker, queued.task, queued.args, queued.resolve, queued.reject);
    }
  }

  private dispatchToWorker(
    worker: Worker,
    task: string,
    args: unknown[],
    resolve: (value: unknown) => void,
    reject: (err: Error) => void
  ): void {
    const requestId = this.nextRequestId++;
    const timer = setTimeout(() => {
      // Assumed hung, not just slow -- see renderWorkerTimeoutMs's own doc
      // comment. Cleaned up directly and immediately here (removed from
      // the pool, replacement spawned, queue pumped) rather than waiting
      // on worker.terminate()'s own eventual 'exit' event: that event's
      // exit code isn't guaranteed non-zero for a deliberate termination
      // across Node versions, and handleWorkerDeath's own idempotence
      // means there's no harm if that event also fires later for this
      // same worker.
      this.handleWorkerDeath(worker, new Error(`render worker timed out after ${this.timeoutMs}ms (task: ${task})`));
      void worker.terminate();
    }, this.timeoutMs);
    this.inFlight.set(worker, { resolve, reject, timer });
    worker.postMessage({ requestId, task, args });
  }

  /**
   * Runs `task` (one of color-contrast-render.worker.ts's own registered
   * handlers) with `args` on a worker thread, returning its result. `args`
   * must be structured-clone-able (plain objects/arrays/numbers/strings/
   * Buffers) -- never a function, class instance, or anything else that
   * can't cross the thread boundary. Deliberately clones Buffer args
   * rather than transferring them: a Buffer under Node's own small-buffer
   * pooling (Buffer.poolSize, default 8KB) can share its underlying
   * ArrayBuffer with OTHER, unrelated Buffers, and transferring that
   * would detach memory they still need -- a clone is one extra copy of
   * an already-small, already-single-page buffer, not worth that risk.
   */
  run<T>(task: string, args: unknown[]): Promise<T> {
    if (this.renderInProcess) return runTaskInProcess<T>(task, args);
    this.ensureStarted();
    return new Promise<T>((resolve, reject) => {
      const idle = this.idleWorkers.shift();
      if (idle) {
        this.dispatchToWorker(idle, task, args, resolve as (value: unknown) => void, reject);
      } else {
        this.queue.push({ task, args, resolve: resolve as (value: unknown) => void, reject });
      }
    });
  }

  /** Test/shutdown only -- terminates every worker and clears pool state. */
  async terminate(): Promise<void> {
    // Set FIRST, before awaiting any termination -- each worker's own
    // 'exit' event (fired by its terminate() below) reaches
    // handleWorkerDeath, whose respawn guard checks this flag. Setting it
    // after awaiting left a real window where every terminated worker got
    // immediately replaced by a freshly-spawned orphan that this method's
    // own `this.workers = []` below then lost track of -- a genuine leak,
    // confirmed live (every terminate() in testing left "an idle worker
    // died unexpectedly, respawning" warnings for workers nothing then
    // held a reference to).
    this.started = false;
    const workers = this.workers;
    this.workers = [];
    this.idleWorkers = [];
    // Reject, not just clear the timer -- an in-flight call's caller is
    // awaiting this promise, and clearing the timer alone left it settled
    // by NOTHING: handleWorkerDeath's own respawn guard is a no-op by the
    // time each worker's 'exit' event fires below (this.workers is already
    // []), so a caller mid-call when terminate() runs hung forever instead
    // of ever seeing a result. Queued calls already got this treatment.
    for (const call of this.inFlight.values()) {
      clearTimeout(call.timer);
      call.reject(new Error('render worker pool terminated'));
    }
    this.inFlight.clear();
    for (const queued of this.queue) queued.reject(new Error('render worker pool terminated'));
    this.queue.length = 0;
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

/**
 * Runs a render task on THIS thread instead of a worker -- only reachable
 * via RenderWorkerPool's own nested-tsx guard (see its constructor). A
 * dynamic import, not a top-level one: color-contrast-render-tasks.ts's
 * own dependencies (color-contrast-verification.ts, pdf-contrast.
 * validator.ts) already import FROM this module, so a top-level import
 * here would be a real circular dependency. By the time run() is ever
 * actually called, module initialization has long finished, so this
 * resolves from the ordinary require cache, not mid-cycle.
 */
async function runTaskInProcess<T>(task: string, args: unknown[]): Promise<T> {
  const { RENDER_TASKS } = await import('./color-contrast-render-tasks');
  const handler = RENDER_TASKS[task];
  if (!handler) throw new Error(`Unknown render worker task: ${task}`);
  return handler(...args) as Promise<T>;
}

export const colorContrastRenderWorkerPool = new RenderWorkerPool();
