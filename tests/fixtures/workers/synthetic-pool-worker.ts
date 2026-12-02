/**
 * A minimal worker_threads entry point for testing render-worker-pool.
 * service.ts's own pool mechanics (queueing, crash recovery, timeout,
 * event-loop-lag isolation) deterministically and fast -- NOT the real
 * color-contrast-render.worker.ts, so these tests never depend on pdfjs-
 * dist/canvas rendering timing or correctness, only on the pool itself.
 */
import { parentPort } from 'node:worker_threads';

if (!parentPort) {
  throw new Error('synthetic-pool-worker.ts must be run as a worker_threads Worker');
}

parentPort.on('message', (msg: { requestId: number; task: string; args: unknown[] }) => {
  const { requestId, task, args } = msg;

  if (task === 'echo') {
    parentPort!.postMessage({ requestId, result: args[0] });
    return;
  }

  if (task === 'busyWaitMs') {
    // A deliberately synchronous, CPU-bound busy-loop -- simulates the
    // real render work's own failure to yield to the event loop, without
    // needing a real PDF/canvas to reproduce that shape.
    const ms = args[0] as number;
    const start = Date.now();
    while (Date.now() - start < ms) {
      /* intentionally busy */
    }
    parentPort!.postMessage({ requestId, result: ms });
    return;
  }

  if (task === 'throwError') {
    parentPort!.postMessage({ requestId, error: { message: 'synthetic task failure' } });
    return;
  }

  if (task === 'crashProcess') {
    // Simulates a worker dying mid-call (an uncaught native crash, OOM,
    // etc.) rather than responding at all -- never posts a message back.
    process.exit(1);
  }

  if (task === 'hangForever' || task === 'renderPageForContrast') {
    // 'renderPageForContrast' is also treated as a permanent hang -- lets
    // an integration test substitute THIS synthetic worker in for the
    // real color-contrast-render.worker.ts under the validator's own
    // exact task name, to prove the pool's timeout fires even when
    // dispatched through PdfContrastValidator.validate() itself, not just
    // through the pool in isolation.
    return; // deliberately never responds -- exercises the pool's own timeout
  }

  parentPort!.postMessage({ requestId, error: { message: `unknown synthetic task: ${task}` } });
});
