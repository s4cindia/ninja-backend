/**
 * Soft masks for pdfjs rendering on @napi-rs/canvas (Node).
 *
 * pdfjs composes a luminosity soft mask (and an alpha soft mask with a
 * transfer function) through `ctx.filter`, set to an SVG filter that turns
 * the mask's luminosity into alpha. Node has no SVG filters: pdfjs's
 * NodeFilterFactory returns "none", so the mask is applied by its own alpha
 * instead. A luminosity mask is opaque wherever it paints, so the masked
 * artwork is drawn unclipped: a photo cut out by its mask is drawn as its
 * whole rectangle, over any text beside it. Contrast measurement then reads
 * that rectangle as the text's background.
 *
 * Pass both factories to getDocument. The filter factory returns a marker
 * for those two filters instead of "none", and every context the canvas
 * factory creates (pdfjs's mask and layer canvases) does the conversion
 * itself when the marker is set: the same 0.3/0.59/0.11 luminosity and the
 * same transfer table pdfjs's DOM filter uses, so the result matches what
 * pdfjs draws in a browser. Other filters stay "none", as before.
 */
import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas';

/** A pdfjs transfer table: 256 output values for inputs 0..255. */
type TransferMap = ArrayLike<number>;

const MARKER_PREFIX = 'url(#ninja-soft-mask-';

/** Markers handed to pdfjs as filter values, each naming one conversion. */
const conversions = new Map<string, { luminosity: boolean; map: TransferMap | null }>();
/** Marker per conversion, keyed by content so repeated tables share one entry. */
const markersByKey = new Map<string, string>();

function markerFor(luminosity: boolean, map: TransferMap | null): string {
  const key = `${luminosity ? 'L' : 'A'}:${map ? Array.from(map).join(',') : ''}`;
  let marker = markersByKey.get(key);
  if (!marker) {
    marker = `${MARKER_PREFIX}${markersByKey.size})`;
    markersByKey.set(key, marker);
    conversions.set(marker, { luminosity, map: map ? Array.from(map) : null });
  }
  return marker;
}

/** The mask converted to the alpha pdfjs's DOM filter would give it. */
function convertMask(image: Canvas, luminosity: boolean, map: TransferMap | null): Canvas {
  const { width, height } = image;
  const pixels = image.getContext('2d').getImageData(0, 0, width, height);
  const d = pixels.data;
  for (let i = 0; i < d.length; i += 4) {
    let a = luminosity ? Math.round(0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]) : d[i + 3];
    if (map) a = Math.round(map[Math.min(255, Math.max(0, a))]);
    d[i] = 0;
    d[i + 1] = 0;
    d[i + 2] = 0;
    d[i + 3] = a;
  }
  const out = createCanvas(width, height);
  out.getContext('2d').putImageData(pixels, 0, 0);
  return out;
}

/**
 * Lets `ctx` honour the markers: while one is its filter, drawImage draws
 * the converted mask. Patches the instance (pdfjs itself wraps save and
 * restore on the instance later, which calls through to these).
 */
export function enableSoftMasks(ctx: SKRSContext2D): SKRSContext2D {
  const proto = Object.getPrototypeOf(ctx) as SKRSContext2D;
  const filter = Object.getOwnPropertyDescriptor(proto, 'filter');
  if (!filter?.get || !filter.set) return ctx;
  let marker: string | null = null;
  const saved: Array<string | null> = [];
  Object.defineProperty(ctx, 'filter', {
    configurable: true,
    get(this: SKRSContext2D) { return marker ?? filter.get!.call(this); },
    set(this: SKRSContext2D, value: string) {
      marker = conversions.has(value) ? value : null;
      if (!marker) filter.set!.call(this, value);
    },
  });
  ctx.save = function save(this: SKRSContext2D) { saved.push(marker); proto.save.call(this); };
  ctx.restore = function restore(this: SKRSContext2D) { marker = saved.length ? saved.pop()! : null; proto.restore.call(this); };
  const drawImage = proto.drawImage as (...args: unknown[]) => void;
  ctx.drawImage = function patchedDrawImage(this: SKRSContext2D, image: unknown, ...rest: unknown[]) {
    const conversion = marker ? conversions.get(marker) : undefined;
    const source = conversion && image && typeof (image as Canvas).getContext === 'function'
      ? convertMask(image as Canvas, conversion.luminosity, conversion.map)
      : image;
    return drawImage.call(this, source, ...rest);
  } as SKRSContext2D['drawImage'];
  return ctx;
}

/** pdfjs CanvasFactory (getDocument's `CanvasFactory`) whose contexts honour soft masks. */
export class SoftMaskCanvasFactory {
  constructor(_options?: unknown) {}

  create(width: number, height: number): { canvas: Canvas; context: SKRSContext2D } {
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
    const canvas = createCanvas(width, height);
    return { canvas, context: enableSoftMasks(canvas.getContext('2d')) };
  }

  reset(canvasAndContext: { canvas: Canvas | null }, width: number, height: number): void {
    if (!canvasAndContext.canvas) throw new Error('Canvas is not specified');
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
    canvasAndContext.canvas.width = width;
    canvasAndContext.canvas.height = height;
  }

  destroy(canvasAndContext: { canvas: Canvas | null; context: SKRSContext2D | null }): void {
    if (!canvasAndContext.canvas) throw new Error('Canvas is not specified');
    canvasAndContext.canvas.width = 0;
    canvasAndContext.canvas.height = 0;
    canvasAndContext.canvas = null;
    canvasAndContext.context = null;
  }
}

/** pdfjs FilterFactory (getDocument's `FilterFactory`): soft-mask markers, "none" for the rest. */
export class SoftMaskFilterFactory {
  constructor(_options?: unknown) {}
  addFilter(): string { return 'none'; }
  addHCMFilter(): string { return 'none'; }
  addAlphaFilter(map: TransferMap | null): string { return map ? markerFor(false, map) : 'none'; }
  addLuminosityFilter(map: TransferMap | null): string { return markerFor(true, map ?? null); }
  addHighlightHCMFilter(): string { return 'none'; }
  destroy(): void {}
}

/** Spread into getDocument's options. */
export const SOFT_MASK_LOAD_OPTIONS = { CanvasFactory: SoftMaskCanvasFactory, FilterFactory: SoftMaskFilterFactory };
