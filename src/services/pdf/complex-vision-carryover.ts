/**
 * Carry-over of Tier 2 vision verdicts for ARTIFACT-SWALLOWS-CONTENT-COMPLEX spans (ai-analysis.service.ts's
 * analyzeComplexArtifactAsFigure), across the rounds of one job.
 *
 * A span vision judged decorative stays an Artifact and its issue stays on the manual review list, so the next round's
 * audit raises it again and analysis used to ask vision again, every round. A verdict recorded here (on the issue's
 * AiAnalysis row, `visionVerdicts`) lets a later round skip that repeat call. It never resolves anything: the issue is
 * still reported and still goes to manual review, with the earlier verdict in its guidance, until a person closes it.
 *
 * OFF for now (complexVisionCarryOverEnabled, default off): the identity below does not yet hold every piece of
 * inherited state that changes how a span looks (stroke styles, for one), so every span gets a fresh vision call and
 * nothing is recorded. The code is kept for when the identity is complete.
 *
 * What is recorded, and when it is reused (matchCarriedVerdict), with the flag on:
 *  - only a real vision answer of "decorative" at CARRY_MIN_CONFIDENCE or more; never a failed call, a span the
 *    path-only rule declined without a call, or a "meaningful" answer (that span is retagged instead);
 *  - reused only for the same page and span key, the identical full content hash, the same colours on every paint
 *    (spanPaintColourHash: a colour inherited from outside the span counts), the same paint count, and the same box
 *    within CARRY_BOX_TOLERANCE_PT on every side. Any difference -- a fix that touched the page included -- means a
 *    fresh vision call. Nothing is matched across pages.
 *  - never for a span under a clipping path set before it (clipInEffectAt), or whose isolated render is not faithful
 *    (isolatedRenderUnfaithful: text before it in a clipping render mode, an ExtGState): such a span is always sent
 *    to vision, and its answer is neither recorded nor reused.
 */

import { createHash } from 'crypto';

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
  decorative: true;
  confidence: number;
  model: string;
  /** ISO time of the vision call. */
  judgedAt: string;
}

/** The fields a span is matched on: everything recorded but the verdict itself. */
export type ComplexSpanIdentity = Pick<ComplexSpanVisionVerdict, 'page' | 'spanKey' | 'contentHash' | 'colourHash' | 'paints' | 'box'>;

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
      && typeof o.colourHash === 'string' && typeof o.paints === 'number' && isBox(o.box) && o.decorative === true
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
