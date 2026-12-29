/**
 * Carry-over of Tier 2 vision verdicts for ARTIFACT-SWALLOWS-CONTENT-COMPLEX spans (ai-analysis.service.ts's
 * analyzeComplexArtifactAsFigure), across the rounds of one job.
 *
 * A span vision judged decorative stays an Artifact and its issue stays on the manual review list, so the next round's
 * audit raises it again and analysis used to ask vision again, every round. A verdict recorded here (on the issue's
 * AiAnalysis row, `visionVerdicts`) lets a later round skip that repeat call. It never resolves anything: the issue is
 * still reported and still goes to manual review, with the earlier verdict in its guidance, until a person closes it.
 *
 * What is recorded, and when it is reused (matchCarriedVerdict):
 *  - only a real vision answer of "decorative" at CARRY_MIN_CONFIDENCE or more; never a failed call, a span the
 *    path-only rule declined without a call, or a "meaningful" answer (that span is retagged instead);
 *  - reused only for the same page and span key, the identical full content hash, the same colours on every paint
 *    (spanPaintColourHash: a colour inherited from outside the span counts), the same paint count, and the same box
 *    within CARRY_BOX_TOLERANCE_PT on every side. Any difference -- a fix that touched the page included -- means a
 *    fresh vision call. Nothing is matched across pages.
 */

import { createHash } from 'crypto';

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

/** A verdict to record for a vision answer of "decorative", or null when its confidence is too low to carry. */
export function decorativeVerdict(span: ComplexSpanIdentity, confidence: number, model: string, judgedAt: Date): ComplexSpanVisionVerdict | null {
  if (!(confidence >= CARRY_MIN_CONFIDENCE)) return null;
  return { ...span, box: [...span.box] as [number, number, number, number], decorative: true, confidence, model, judgedAt: judgedAt.toISOString() };
}
