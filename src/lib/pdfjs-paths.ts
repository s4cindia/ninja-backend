/**
 * Where pdfjs-dist is installed, resolved the way Node resolves the
 * `pdfjs-dist` imports themselves, not from the process's working directory.
 *
 * A path built from process.cwd() + node_modules breaks whenever the process
 * starts somewhere other than the package root: a nested checkout (a git
 * worktree whose node_modules resolve from a parent directory), a test runner
 * started with --root, or a script run from another folder. The worker then
 * fails to load and every pdfjs call fails with it.
 */
import path from 'path';
import { pathToFileURL } from 'url';

/** The pdfjs-dist package directory. */
export const PDFJS_ROOT = path.dirname(require.resolve('pdfjs-dist/package.json'));

/** file:// URL of the legacy build's worker, for GlobalWorkerOptions.workerSrc (a file URL avoids ESM loader errors on Windows). */
export const PDFJS_LEGACY_WORKER_URL = pathToFileURL(path.join(PDFJS_ROOT, 'legacy', 'build', 'pdf.worker.mjs')).href;
