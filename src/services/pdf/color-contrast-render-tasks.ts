/**
 * Task registry shared between color-contrast-render.worker.ts (the real
 * worker_threads entry point) and render-worker-pool.service.ts's own
 * in-process fallback (used only when RenderWorkerPool's nested-tsx guard
 * trips -- see that file's constructor). Kept in its own module rather
 * than either of those two, specifically to avoid a circular import: both
 * of this registry's own dependencies (color-contrast-verification.ts and
 * pdf-contrast.validator.ts) already import FROM render-worker-pool.service.ts.
 */
import {
  verifyContrastInRegionImpl,
  verifyStillNoDetectableInkImpl,
  verifyBackplateContrastImpl,
  measureAgainstSurroundingsImpl,
} from './color-contrast-verification';
import { renderPageForContrastFromBuffer } from './validators/pdf-contrast.validator';

export type RenderTaskHandler = (...args: unknown[]) => Promise<unknown>;

export const RENDER_TASKS: Record<string, RenderTaskHandler> = {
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
  measureAgainstSurroundings: (...args) =>
    measureAgainstSurroundingsImpl(
      ...(args as Parameters<typeof measureAgainstSurroundingsImpl>)
    ),
  renderPageForContrast: (...args) =>
    renderPageForContrastFromBuffer(
      ...(args as Parameters<typeof renderPageForContrastFromBuffer>)
    ),
};
