/**
 * Worker-thread entry for readTaggedPdfTreeInThread (tree-reader-thread.ts).
 *
 * pdfjs parses each page's content stream synchronously (127 ms of
 * event-loop lag measured on one 2,000-run page), so reading a whole book
 * on the worker process's main thread would starve BullMQ's lock renewal
 * and the health check. Here it blocks only this thread.
 */
import { parentPort, workerData } from 'worker_threads';
import { readTaggedPdfTree } from './tagged-pdf-tree-reader';

const { bytes } = workerData as { bytes: Uint8Array };

readTaggedPdfTree(bytes).then(
  (tree) => parentPort!.postMessage({ ok: true, tree }),
  (error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    parentPort!.postMessage({
      ok: false,
      error: { name: err.name, message: err.message, code: (err as { code?: unknown }).code ?? null },
    });
  },
);
