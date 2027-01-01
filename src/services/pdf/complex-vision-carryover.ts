/**
 * Carry-over of Tier 2 vision verdicts for ARTIFACT-SWALLOWS-CONTENT-COMPLEX spans (ai-analysis.service.ts's
 * analyzeComplexArtifactAsFigure), across the rounds of one job.
 *
 * A span vision judged decorative stays an Artifact and its issue stays on the manual review list, so the next round's
 * audit raises it again and analysis used to ask vision again, every round. A verdict recorded here (on the issue's
 * AiAnalysis row, `visionVerdicts`) lets a later round skip that repeat call. It never resolves anything: the issue is
 * still reported and still goes to manual review, with the earlier verdict in its guidance, until a person closes it.
 *
 * OFF unless COMPLEX_VISION_CARRYOVER_ENABLED=true (complexVisionCarryOverEnabled). With it off, every span gets a
 * fresh vision call and nothing is recorded.
 *
 * The identity holds the picture vision judged. A verdict is recorded only when vision judged the span's own-paints
 * render (span-own-paints.ts), and that render keeps the page's whole graphics state: line width, dash, caps and joins,
 * the transform, colours, colour spaces and patterns, and any XObject or resource the span draws by name. So every
 * piece of inherited state that changes how the span looks changes the render's pixels (imageHash), and a span
 * whose pixels differ from the judged ones is sent to vision again. What that render does not draw faithfully is never
 * carried at all (below). Annotations are removed from the render, so the annotations over the span's box are held
 * apart (annotationsOverBoxHash).
 *
 * What is recorded, and when it is reused (matchCarriedVerdict), with the flag on:
 *  - only a real vision answer of "decorative" at CARRY_MIN_CONFIDENCE or more; never a failed call, a span the
 *    path-only rule declined without a call, or a "meaningful" answer (that span is retagged instead);
 *  - reused only for the same page and span key, the identical full content hash, the same colours on every paint
 *    (spanPaintColourHash: a colour inherited from outside the span counts), the same paint count, the same box
 *    within CARRY_BOX_TOLERANCE_PT on every side, the identical own-paints pixels (imageHash), and the same
 *    annotations over the box (annotationsHash). Any difference -- a fix that touched the page included -- means a
 *    fresh vision call. Nothing is matched across pages. A verdict recorded before imageHash existed never matches.
 *  - never for a span under a clipping path set before it (clipInEffectAt), whose isolated render is not faithful
 *    (isolatedRenderUnfaithful: text before it in a clipping render mode, an ExtGState), on a page that may use
 *    optional content, or whose own-paints picture is near-uniform: such a span is always sent to vision (judged from
 *    the normal page render where the isolated one is not used), and its answer is neither recorded nor reused.
 */

import { createHash } from 'crypto';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';

/** Whether decorative verdicts are recorded and reused across rounds: only with COMPLEX_VISION_CARRYOVER_ENABLED=true. */
export function complexVisionCarryOverEnabled(): boolean {
  return process.env.COMPLEX_VISION_CARRYOVER_ENABLED === 'true';
}
import { tokenizeSkippingInlineImageData } from './mcid-bounding-box';

/** One span vision judged decorative. */
export interface ComplexSpanVisionVerdict {
  page: number;
  /** artifactSpanKey: the short key the audit lists the span by. */
  spanKey: string;
  /** sha256 of the span's whitespace-normalised content, in full. */
  contentHash: string;
  /** spanPaintColourHash: the colours each paint has on the page, inherited ones included. */
  colourHash: string;
  /** The span's paint count (OversizedArtifactSpan.opCount). */
  paints: number;
  /** The span's device box [minX, minY, maxX, maxY], points. */
  box: [number, number, number, number];
  /** The own-paints picture vision judged (span-own-paints.ts's pixelHash). */
  imageHash: string;
  /** annotationsOverBoxHash: the annotations lying over the span's box. */
  annotationsHash: string;
  decorative: true;
  confidence: number;
  model: string;
  /** ISO time of the vision call. */
  judgedAt: string;
}

/** The fields a span is matched on: everything recorded but the verdict itself. */
export type ComplexSpanIdentity = Pick<ComplexSpanVisionVerdict, 'page' | 'spanKey' | 'contentHash' | 'colourHash' | 'paints' | 'box' | 'imageHash' | 'annotationsHash'>;

/** The lowest vision confidence in "decorative" that is recorded for carry-over. */
export const CARRY_MIN_CONFIDENCE = 0.8;
/** How far, in points, a box edge may move and still match. */
export const CARRY_BOX_TOLERANCE_PT = 1;

/** sha256 (hex) of a span's whitespace-normalised content. */
export function spanContentHash(normalized: string): string {
  return createHash('sha256').update(normalized, 'latin1').digest('hex');
}

const isBox = (b: unknown): b is [number, number, number, number] =>
  Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && Number.isFinite(n));

/** The well-formed verdicts in a stored `visionVerdicts` value (anything else is dropped); [] for none. */
export function parseVisionVerdicts(raw: unknown): ComplexSpanVisionVerdict[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is ComplexSpanVisionVerdict => {
    if (!v || typeof v !== 'object') return false;
    const o = v as Record<string, unknown>;
    return typeof o.page === 'number' && typeof o.spanKey === 'string' && typeof o.contentHash === 'string'
      && typeof o.colourHash === 'string' && typeof o.paints === 'number' && isBox(o.box)
      && typeof o.imageHash === 'string' && o.imageHash.length > 0 && typeof o.annotationsHash === 'string' && o.decorative === true
      && typeof o.confidence === 'number' && o.confidence >= CARRY_MIN_CONFIDENCE && typeof o.model === 'string'
      && typeof o.judgedAt === 'string';
  });
}

/** The recorded verdict for this span, or null when none matches every field (see the module comment). */
export function matchCarriedVerdict(prior: readonly ComplexSpanVisionVerdict[], span: ComplexSpanIdentity): ComplexSpanVisionVerdict | null {
  return prior.find((v) =>
    v.page === span.page
    && v.spanKey === span.spanKey
    && v.contentHash === span.contentHash
    && v.colourHash === span.colourHash
    && v.paints === span.paints
    && v.imageHash === span.imageHash
    && v.annotationsHash === span.annotationsHash
    && v.box.every((n, i) => Math.abs(n - span.box[i]) <= CARRY_BOX_TOLERANCE_PT),
  ) ?? null;
}

/**
 * Whether a clipping path (`W` or `W*`) set before `offset` in `content` is still in effect there: set at the same
 * q/Q depth or an outer one, and not yet undone by the `Q` that closes its level.
 */
export function clipInEffectAt(content: string, offset: number): boolean {
  const clipped: boolean[] = [false];
  for (const tk of tokenizeSkippingInlineImageData(content)) {
    if (tk.start >= offset) break;
    if (tk.t !== 'op') continue;
    if (tk.v === 'q') clipped.push(clipped[clipped.length - 1]);
    else if (tk.v === 'Q') { if (clipped.length > 1) clipped.pop(); }
    else if (tk.v === 'W' || tk.v === 'W*') clipped[clipped.length - 1] = true;
  }
  return clipped[clipped.length - 1];
}

/**
 * Whether the span at `range` in `content` may not render faithfully on its own (span-own-paints.ts): a text render
 * mode of 4-7 (text that adds to the clip) set anywhere before it, whose glyphs the isolated render drops and with
 * them their clip; or an ExtGState in effect at it (a `gs` before it at its q/Q level or an outer one) or set inside
 * it, whose alpha, blend or soft mask is not accounted for. A plain clip is kept by the isolated render (a path still
 * clips), so it is not counted here.
 */
export function isolatedRenderUnfaithful(content: string, range: { start: number; end: number }): boolean {
  const withGs: boolean[] = [false];
  let lastNumber: number | null = null;
  for (const tk of tokenizeSkippingInlineImageData(content)) {
    if (tk.start >= range.end) break;
    if (tk.t === 'n') {
      lastNumber = parseFloat(tk.v);
      continue;
    }
    if (tk.t !== 'op') continue;
    const before = tk.start < range.start;
    if (tk.v === 'gs' && !before) return true;
    if (before) {
      if (tk.v === 'Tr' && lastNumber !== null && lastNumber >= 4 && lastNumber <= 7) return true;
      if (tk.v === 'q') withGs.push(withGs[withGs.length - 1]);
      else if (tk.v === 'Q') { if (withGs.length > 1) withGs.pop(); }
      else if (tk.v === 'gs') withGs[withGs.length - 1] = true;
    }
    lastNumber = null;
  }
  return withGs[withGs.length - 1];
}

/** A verdict to record for a vision answer of "decorative", or null when its confidence is too low to carry. */
export function decorativeVerdict(span: ComplexSpanIdentity, confidence: number, model: string, judgedAt: Date): ComplexSpanVisionVerdict | null {
  if (!(confidence >= CARRY_MIN_CONFIDENCE)) return null;
  return { ...span, box: [...span.box] as [number, number, number, number], decorative: true, confidence, model, judgedAt: judgedAt.toISOString() };
}

const num = (o: PDFObject | undefined): number | null => (o instanceof PDFNumber ? o.asNumber() : null);

/**
 * sha256 of the annotations on page `pageNumber` whose /Rect meets `box` ([minX, minY, maxX, maxY], the page's user
 * space): each one's subtype, rectangle, flags, appearance state and normal appearance stream bytes, in page order. The own-paints render
 * draws no annotation, so a change here is caught only by this. The hash of no annotations when the page has none.
 */
export function annotationsOverBoxHash(doc: PDFDocument, pageNumber: number, box: readonly [number, number, number, number]): string {
  const h = createHash('sha256');
  const annots = doc.getPage(pageNumber - 1).node.lookup(PDFName.of('Annots'));
  const list = annots instanceof PDFArray ? annots.asArray() : [];
  for (const entry of list) {
    const a = entry instanceof PDFRef ? doc.context.lookup(entry) : entry;
    if (!(a instanceof PDFDict)) continue;
    const rect = a.lookup(PDFName.of('Rect'));
    const r = rect instanceof PDFArray ? rect.asArray().map((o) => num(doc.context.lookup(o) ?? o)) : [];
    if (r.length !== 4 || r.some((n) => n === null)) {
      h.update('annot:no-rect;'); // unreadable geometry: counted, so any change to it still shows
      continue;
    }
    const [x1, y1, x2, y2] = r as number[];
    if (Math.max(x1, x2) < box[0] || Math.min(x1, x2) > box[2] || Math.max(y1, y2) < box[1] || Math.min(y1, y2) > box[3]) continue;
    const ap = a.lookup(PDFName.of('AP'));
    const n = ap instanceof PDFDict ? ap.lookup(PDFName.of('N')) : undefined;
    const apBytes = n instanceof PDFRawStream ? createHash('sha256').update(n.getContents()).digest('hex') : n ? 'ap:other' : 'ap:none';
    h.update(`annot:${String(a.lookup(PDFName.of('Subtype')) ?? '')}|${[x1, y1, x2, y2].map((v) => v.toFixed(2)).join(',')}|${num(a.lookup(PDFName.of('F'))) ?? ''}|${String(a.lookup(PDFName.of('AS')) ?? '')}|${apBytes};`);
  }
  return h.digest('hex');
}
