/**
 * EPUB-from-certified-PDF converter settings.
 *
 * figureRenderScale (EPUB_FIGURE_RENDER_SCALE, default 2): the scale at
 * which vector and composite figures are rendered from the page, as a
 * multiple of 72 dpi (2 = 144 dpi). Raise it (up to 4) when small diagram
 * labels come out too soft; files grow with the square of the scale, and the
 * long-side and pixel-area caps in figure-images.ts still apply.
 *
 * figureJpegQuality (85): the JPEG quality used for photographic figures
 * (extracted opaque rasters, and renders whose PNG would be large). It is
 * recorded on every JPEG asset and in the image stage's stats, so a build's
 * output says what it was made with.
 */

/** Parses a number env var within [min, max], failing fast on a malformed or out-of-range value. */
export function boundedNumberEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: "${raw}" must be a number from ${min} to ${max}`);
  }
  return value;
}

export const epubFromPdfConfig = {
  figureRenderScale: boundedNumberEnv('EPUB_FIGURE_RENDER_SCALE', 2, 1, 4),
  figureJpegQuality: 85,
} as const;
