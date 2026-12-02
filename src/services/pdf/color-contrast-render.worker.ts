/**
 * render-worker-pool.service.ts's own worker-thread entry point. Runs in a
 * SEPARATE V8 isolate from the main thread/Express process -- no Prisma, no
 * Express, no shared module-level state with anything on the main thread
 * (a worker thread never shares memory with its parent except what crosses
 * via postMessage). Only the pure, already-standalone verification logic
 * (color-contrast-verification.ts's own *Impl functions, which take a
 * buffer + plain params and return plain data, no DB/network/filesystem)
 * is safe to run here.
 *
 * Fixed, small task registry -- callers (render-worker-pool.service.ts's
 * `run(task, args)`) name a task, never send code, so adding a task here
 * is the only way to extend what a worker can do.
 */
import { parentPort } from 'node:worker_threads';
import {
  verifyContrastInRegionImpl,
  verifyStillNoDetectableInkImpl,
  verifyBackplateContrastImpl,
} from './color-contrast-verification';

if (!parentPort) {
  throw new Error('color-contrast-render.worker.ts must be run as a worker_threads Worker, not imported directly');
}

type TaskHandler = (...args: unknown[]) => Promise<unknown>;

const TASKS: Record<string, TaskHandler> = {
  verifyContrastInRegion: (...args) =>
    verifyContrastInRegionImpl(
      ...(args as Parameters<typeof verifyContrastInRegionImpl>)
    ),
  verifyStillNoDetectableInk: (...args) =>
    verifyStillNoDetectableInkImpl(
      ...(args as Parameters<typeof verifyStillNoDetectableInkImpl>)
    ),
  verifyBackplateContrast: (...args) =>
    verifyBackplateContrastImpl(
      ...(args as Parameters<typeof verifyBackplateContrastImpl>)
    ),
};

parentPort.on('message', (msg: { requestId: number; task: string; args: unknown[] }) => {
  const { requestId, task, args } = msg;
  const handler = TASKS[task];
  if (!handler) {
    parentPort!.postMessage({ requestId, error: { message: `Unknown render worker task: ${task}` } });
    return;
  }
  handler(...args)
    .then((result) => {
      parentPort!.postMessage({ requestId, result });
    })
    .catch((err: unknown) => {
      // Full message + stack -- this is the one place that failure can
      // still be logged with real context; the pool's own caller only
      // ever sees the reconstructed Error render-worker-pool.service.ts
      // builds from these two fields.
      parentPort!.postMessage({
        requestId,
        error: {
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
      });
    });
});
