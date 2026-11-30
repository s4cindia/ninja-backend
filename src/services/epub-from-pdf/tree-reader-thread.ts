/**
 * Runs readTaggedPdfTree in a worker thread, so the synchronous parts of
 * pdfjs never block the calling process's event loop (see
 * tree-reader.worker.ts).
 */
import { Worker } from 'worker_threads';
import path from 'path';
import type { TaggedPdfTree } from './tagged-pdf-tree-reader';

export class TreeReaderThreadError extends Error {
  constructor(message: string, readonly code: string | null, readonly originalName: string) {
    super(message);
    this.name = 'TreeReaderThreadError';
  }
}

/**
 * The compiled build starts tree-reader.worker.js directly. From TypeScript
 * sources (tests, ts-node-dev) the .ts entry is required through tsx's
 * CommonJS hook, so it resolves its imports the way the build does.
 */
function startWorker(bytes: Uint8Array): Worker {
  const options = { workerData: { bytes }, transferList: [bytes.buffer as ArrayBuffer] };
  if (!__filename.endsWith('.ts')) return new Worker(path.join(__dirname, 'tree-reader.worker.js'), options);
  const entry = path.join(__dirname, 'tree-reader.worker.ts');
  return new Worker(`require('tsx/cjs'); require(${JSON.stringify(entry)});`, { ...options, eval: true });
}

type WorkerReply =
  | { ok: true; tree: TaggedPdfTree }
  | { ok: false; error: { name: string; message: string; code: string | null } };

export async function readTaggedPdfTreeInThread(pdfBytes: Uint8Array): Promise<TaggedPdfTree> {
  // A private copy, transferred (not cloned) to the thread; the caller keeps its own bytes.
  const bytes = new Uint8Array(pdfBytes);
  const worker = startWorker(bytes);

  try {
    return await new Promise<TaggedPdfTree>((resolve, reject) => {
      let settled = false;
      worker.once('message', (reply: WorkerReply) => {
        settled = true;
        if (reply.ok) resolve(reply.tree);
        else reject(new TreeReaderThreadError(reply.error.message, reply.error.code, reply.error.name));
      });
      worker.once('error', (error) => {
        settled = true;
        reject(error);
      });
      worker.once('exit', (code) => {
        if (!settled) reject(new TreeReaderThreadError(`The PDF reader thread exited with code ${code}`, 'THREAD_EXITED', 'Error'));
      });
    });
  } finally {
    await worker.terminate();
  }
}
