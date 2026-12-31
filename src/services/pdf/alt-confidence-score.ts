/**
 * The confidence of an AI alt-text draft, worked out from signals the code
 * can check rather than taken from the model's own number (which the model
 * reports at 0.9 or more almost every time, so a confidence threshold held
 * nothing). The score goes in the analysis row's `confidence`, so the
 * auto-apply threshold (holdBelowAltAutoApplyThreshold), the stats card and
 * Auto Mode read it unchanged; the breakdown goes in `confidenceSignals`.
 *
 * Signals, each 0..1 or null when it does not apply:
 *   grounding  the share of the draft's meaningful words found in the
 *              figure's page text (heading, item label, nearby text,
 *              caption, overlaid labels); 0.5 when that text has none
 *   caption    1 when the draft shares a word with the caption, 0.4 when
 *              it shares none, 0 when it disagrees with the item label
 *   labels     coverage of the figure's own overlaid labels (3 or more)
 *   classifier the stored figure type: 1 on a listed, simple type; 0.6 for
 *              'other' or a complex figure; 0.3 when none was stored
 *   quality    1, less for generic wording, a redundant prefix or a draft
 *              near or past the length limits
 *   model      the model's own score, on the scale the schemas describe
 *
 * Weighted average over the signals that apply, then capped. Conservative:
 * when unsure, the score comes out lower and the draft is held. For a figure
 * whose content is not text (a photo, an illustration), grounding only adds:
 * it counts only when it raises the score, and no-overlap is not capped.
 *
 * Pure: no I/O, no AI calls. analyzeJob gathers the inputs.
 */
import { ALT_TEXT_MIN_LENGTH, SHORT_ALT_MAX_LENGTH } from './alt-text-length-rules';

/**
 * Bumped whenever the weights, caps or signals change: recorded in each
 * analysis's effectiveAiRemediationModes, and round-1 reuse is refused when
 * it differs (tryReuseFreshAnalysis), so no row scored the old way is reused.
 */
export const ALT_CONFIDENCE_SCORING_VERSION = 1;

/** The `confidence` field's description in every alt-text drafting schema. */
export const ALT_CONFIDENCE_SCALE_DESCRIPTION =
  'How sure you are that the alt text is right, from 0 to 1: 1.0 = everything it names is visible in the image or ' +
  'confirmed by the page text; 0.7 = the main subject is certain but some details are inferred; 0.4 = the subject ' +
  'itself is uncertain; 0.1 = a guess.';

export const ALT_CONFIDENCE_WEIGHTS = {
  grounding: 0.35,
  caption: 0.15,
  labels: 0.15,
  classifier: 0.1,
  quality: 0.15,
  model: 0.1,
} as const;

export type AltConfidenceSignalName = keyof typeof ALT_CONFIDENCE_WEIGHTS;

export type AltConfidenceCap =
  | 'GENERIC_WORDING'
  | 'LABEL_DISAGREES'
  | 'NOT_GROUNDED'
  | 'PASSED_ON_RETRY'
  | 'TYPE_UNCERTAIN'
  | 'DECORATIVE_REDRAFT';

/** The most a draft can score when each cap applies. */
export const ALT_CONFIDENCE_CAPS: Readonly<Record<AltConfidenceCap, number>> = {
  GENERIC_WORDING: 0.3,
  LABEL_DISAGREES: 0.6,
  NOT_GROUNDED: 0.6,
  PASSED_ON_RETRY: 0.85,
  TYPE_UNCERTAIN: 0.85,
  DECORATIVE_REDRAFT: 0.85,
};

export type AltConfidenceBand = 'HIGH' | 'MEDIUM' | 'LOW';

/** The same bands as the stats card and the threshold cut-offs. */
export function altConfidenceBand(score: number): AltConfidenceBand {
  return score >= 0.9 ? 'HIGH' : score >= 0.7 ? 'MEDIUM' : 'LOW';
}

export interface AltConfidenceInput {
  /** The drafted short alt. */
  draft: string;
  /** The model's own confidence. */
  modelScore: number;
  /** The figure's page text: heading, item label, nearby text, caption and overlaid labels, joined. */
  contextText: string;
  caption: string | null;
  /** The draft disagrees with the figure's item label (itemLabelDisagreement). */
  labelDisagrees: boolean;
  /** The figure's own overlaid labels (extractFigureOverlaidLabels). */
  labels: readonly string[];
  /** Whether this path classifies the figure; false for text-only drafts. */
  classified: boolean;
  /** The stored figure type, null when none was stored. */
  figureType: string | null;
  figureComplexity: string | null;
  /** A chart, a diagram, or a text-only figure: content that is text, so a draft must share its words. */
  textContent: boolean;
  /** The draft passed only on a retry (re-grounding, caption overlap, language or safety). */
  passedOnRetry: boolean;
  /** A photo the model first called decorative, described on a second call. */
  decorativeRedraft: boolean;
  /** isGenericAltText(draft). */
  generic: boolean;
  /** The draft starts with a redundant prefix ("image of", ...). */
  redundantPrefix: boolean;
}

export interface AltConfidenceSignals {
  version: number;
  signals: Record<AltConfidenceSignalName, number | null>;
  capsApplied: AltConfidenceCap[];
  /** The weighted average before caps. */
  raw: number;
  score: number;
  band: AltConfidenceBand;
  modelScore: number;
  /** Why the score is what it is, in a few words: the cap that bit, else the weakest signal. Null when nothing pulled it down. */
  reason: string | null;
}

// Whole-word overlap, shared with the grounding guard (hasGroundedWordOverlap
// in ai-analysis.service.ts): words of 3 or more letters or digits, without
// these common ones, so a shared "the" or "and" can't make a false match.
// The last line holds common Hindi function words ("in", "are", "for",
// "with") for the same reason.
export const ALT_TEXT_OVERLAP_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'her', 'was',
  'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'man', 'new',
  'now', 'old', 'see', 'two', 'way', 'who', 'boy', 'did', 'its', 'let', 'put',
  'say', 'she', 'too', 'use', 'with', 'this', 'that', 'from', 'have', 'been',
  'into', 'over', 'under', 'between',
  '\u092e\u0947\u0902', '\u0939\u0948\u0902', '\u0932\u093f\u090f', '\u0938\u093e\u0925',
]);

/** Scripts written without spaces between words, matched by pairs of characters instead. */
const UNSPACED_SCRIPT = '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}';
/** A run of letters, combining marks (Devanagari and Tamil vowel signs, for example) and digits. */
const WORD_RUN = /[\p{L}\p{M}\p{N}]+/gu;
const SCRIPT_SPLIT = new RegExp(`[${UNSPACED_SCRIPT}]+|[^${UNSPACED_SCRIPT}]+`, 'gu');
const UNSPACED_RUN = new RegExp(`^[${UNSPACED_SCRIPT}]`, 'u');
/** One character with any combining marks after it. */
const CHARACTER = /\P{M}\p{M}*/gu;
const HIRAGANA_ONLY = /^\p{scx=Hiragana}+$/u;
const HAN = /^\p{scx=Han}/u;

/**
 * The tokens of a run in an unspaced script: each pair of neighbouring
 * characters, except pairs that are all Hiragana (particles and endings,
 * which nearly every Japanese text shares); a lone Han character is a word
 * on its own.
 */
function characterPairs(run: string): string[] {
  const chars = run.match(CHARACTER) ?? [];
  if (chars.length === 1) return HAN.test(chars[0]) ? [chars[0]] : [];
  const pairs: string[] = [];
  for (let i = 0; i + 1 < chars.length; i++) {
    const pair = chars[i] + chars[i + 1];
    if (!HIRAGANA_ONLY.test(pair)) pairs.push(pair);
  }
  return pairs;
}

/**
 * The words of `text` to match on. In scripts that put spaces between
 * words, a word is a run of letters, combining marks and digits of 3 or
 * more characters, without the stop words. In Han, Hiragana, Katakana and
 * Thai text, pairs of characters stand in for words (characterPairs). On
 * plain ASCII text this gives the same words as before.
 */
export function meaningfulWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const run of text.normalize('NFC').toLowerCase().match(WORD_RUN) ?? []) {
    for (const part of run.match(SCRIPT_SPLIT) ?? []) {
      if (UNSPACED_RUN.test(part)) {
        for (const pair of characterPairs(part)) out.add(pair);
      } else if (part.length >= 3 && !ALT_TEXT_OVERLAP_STOPWORDS.has(part)) {
        out.add(part);
      }
    }
  }
  return out;
}

/** Scripts that add suffixes to a word (case endings and the like): Tamil, Malayalam, Telugu, Kannada. */
const SUFFIXING_WORD = /^[\p{scx=Tamil}\p{scx=Malayalam}\p{scx=Telugu}\p{scx=Kannada}]+$/u;
/** Letters, each with its combining marks, for a stem match: at least this many must be shared. */
const MIN_STEM_LETTERS = 3;

/**
 * True if `word` is one of `words`, or, in a script that adds suffixes,
 * one of the two starts with the other and the shorter has at least 3
 * letters (a letter counted with its combining marks), so a word with a
 * suffix matches its stem.
 */
export function wordFoundIn(word: string, words: ReadonlySet<string>): boolean {
  if (words.has(word)) return true;
  if (!SUFFIXING_WORD.test(word)) return false;
  const letters = word.match(CHARACTER) ?? [];
  for (const other of words) {
    if (!SUFFIXING_WORD.test(other)) continue;
    const otherLetters = other.match(CHARACTER) ?? [];
    const [shorter, longer] = letters.length <= otherLetters.length ? [letters, otherLetters] : [otherLetters, letters];
    if (shorter.length >= MIN_STEM_LETTERS && shorter.every((l, i) => longer[i] === l)) return true;
  }
  return false;
}

/**
 * True if `candidateAlt` shares at least one meaningful word with
 * `groundingText`; true also when the grounding text has none (nothing to
 * check against).
 */
export function hasGroundedWordOverlap(candidateAlt: string, groundingText: string): boolean {
  const groundingWords = meaningfulWords(groundingText);
  if (groundingWords.size === 0) return true;
  for (const w of meaningfulWords(candidateAlt)) {
    if (wordFoundIn(w, groundingWords)) return true;
  }
  return false;
}

/** How many of `labels`' distinct entries the candidate shares a meaningful word with. */
export function countCoveredLabels(candidateAlt: string, labels: readonly string[]): { coveredCount: number; distinctCount: number } {
  const distinct = new Set(labels.map((l) => l.trim().toLowerCase()).filter((l) => l.length > 0));
  let coveredCount = 0;
  for (const label of distinct) {
    if (hasGroundedWordOverlap(candidateAlt, label)) coveredCount++;
  }
  return { coveredCount, distinctCount: distinct.size };
}

/** Grounding: the share of the draft's words in the page text; 0.5 when there is nothing to check against. */
export function groundingSignal(draft: string, contextText: string): number {
  const context = meaningfulWords(contextText);
  const words = meaningfulWords(draft);
  if (context.size === 0 || words.size === 0) return 0.5;
  let found = 0;
  for (const w of words) if (wordFoundIn(w, context)) found++;
  return found / words.size;
}

/** Caption agreement: 0 on an item-label disagreement, 1 or 0.4 against a caption with words, else null. */
export function captionSignal(draft: string, caption: string | null, labelDisagrees: boolean): number | null {
  if (labelDisagrees) return 0;
  if (!caption || meaningfulWords(caption).size === 0) return null;
  return hasGroundedWordOverlap(draft, caption) ? 1 : 0.4;
}

/** Label coverage: covered / min(4, distinct), for 3 or more distinct labels; else null. */
export function labelSignal(draft: string, labels: readonly string[]): number | null {
  const { coveredCount, distinctCount } = countCoveredLabels(draft, labels);
  if (distinctCount < 3) return null;
  return Math.min(1, coveredCount / Math.min(4, distinctCount));
}

/** Classifier: null when the path does not classify; 0.3 when nothing was stored. */
export function classifierSignal(classified: boolean, figureType: string | null, figureComplexity: string | null): number | null {
  if (!classified) return null;
  if (!figureType) return 0.3;
  if (figureType === 'other' || figureComplexity === 'complex') return 0.6;
  return 1;
}

/** Quality and length: 0 for generic wording; less for a redundant prefix, a very short draft, or one within 10% of the limit. */
export function qualitySignal(draft: string, generic: boolean, redundantPrefix: boolean): number {
  if (generic) return 0;
  let q = 1;
  if (redundantPrefix) q -= 0.3;
  const length = draft.trim().length;
  if (length < ALT_TEXT_MIN_LENGTH || length > SHORT_ALT_MAX_LENGTH * 0.9) q -= 0.2;
  return Math.max(0, q);
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

const SIGNAL_REASONS: Readonly<Record<AltConfidenceSignalName, string>> = {
  grounding: 'not grounded in nearby text',
  caption: "doesn't match the caption",
  labels: "names few of the figure's labels",
  classifier: 'image type uncertain',
  quality: 'wording needs a check',
  model: 'the AI was unsure',
};

const CAP_REASONS: Readonly<Record<AltConfidenceCap, string>> = {
  GENERIC_WORDING: 'generic wording',
  LABEL_DISAGREES: "disagrees with the figure's label",
  NOT_GROUNDED: 'not grounded in nearby text',
  PASSED_ON_RETRY: 'needed a retry to pass a check',
  TYPE_UNCERTAIN: 'image type uncertain',
  DECORATIVE_REDRAFT: 'first judged decorative',
};

/** Below this a signal counts as weak enough to name as the reason. */
const WEAK_SIGNAL = 0.7;

function weightedAverage(signals: Record<AltConfidenceSignalName, number | null>): number {
  let sum = 0;
  let weights = 0;
  for (const [name, value] of Object.entries(signals) as Array<[AltConfidenceSignalName, number | null]>) {
    if (value === null) continue;
    sum += ALT_CONFIDENCE_WEIGHTS[name] * value;
    weights += ALT_CONFIDENCE_WEIGHTS[name];
  }
  return weights > 0 ? sum / weights : 0;
}

/** The draft's score, band and breakdown. */
export function scoreAltDraftConfidence(input: AltConfidenceInput): AltConfidenceSignals {
  const modelScore = clamp01(input.modelScore);
  const signals: Record<AltConfidenceSignalName, number | null> = {
    grounding: groundingSignal(input.draft, input.contextText),
    caption: captionSignal(input.draft, input.caption, input.labelDisagrees),
    labels: labelSignal(input.draft, input.labels),
    classifier: classifierSignal(input.classified, input.figureType, input.figureComplexity),
    quality: qualitySignal(input.draft, input.generic, input.redundantPrefix),
    model: modelScore,
  };

  let raw = weightedAverage(signals);
  // Not text content: grounding only adds. Left out when it would lower the score.
  if (!input.textContent) {
    const withoutGrounding = weightedAverage({ ...signals, grounding: null });
    if (withoutGrounding > raw) {
      raw = withoutGrounding;
      signals.grounding = null;
    }
  }

  const caps: AltConfidenceCap[] = [];
  if (input.generic) caps.push('GENERIC_WORDING');
  if (input.labelDisagrees) caps.push('LABEL_DISAGREES');
  if (input.textContent && meaningfulWords(input.contextText).size > 0 && signals.grounding === 0) caps.push('NOT_GROUNDED');
  if (input.passedOnRetry) caps.push('PASSED_ON_RETRY');
  if (input.classified && !input.figureType) caps.push('TYPE_UNCERTAIN');
  if (input.decorativeRedraft) caps.push('DECORATIVE_REDRAFT');

  const score = round3(Math.min(raw, ...caps.map((c) => ALT_CONFIDENCE_CAPS[c])));
  const bitingCap = caps
    .filter((c) => ALT_CONFIDENCE_CAPS[c] < raw)
    .sort((a, b) => ALT_CONFIDENCE_CAPS[a] - ALT_CONFIDENCE_CAPS[b])[0];
  let reason: string | null = bitingCap ? CAP_REASONS[bitingCap] : null;
  if (!reason) {
    let weakest: { name: AltConfidenceSignalName; value: number } | null = null;
    for (const [name, value] of Object.entries(signals) as Array<[AltConfidenceSignalName, number | null]>) {
      if (value === null || value >= WEAK_SIGNAL) continue;
      if (!weakest || value < weakest.value) weakest = { name, value };
    }
    reason = weakest ? SIGNAL_REASONS[weakest.name] : null;
  }

  return {
    version: ALT_CONFIDENCE_SCORING_VERSION,
    signals: Object.fromEntries(
      Object.entries(signals).map(([k, v]) => [k, v === null ? null : round3(v)])
    ) as Record<AltConfidenceSignalName, number | null>,
    capsApplied: caps,
    raw: round3(raw),
    score,
    band: altConfidenceBand(score),
    modelScore: round3(modelScore),
    reason,
  };
}

/** The reason stored in a row's confidenceSignals, or null. */
export function confidenceReasonOf(confidenceSignals: unknown): string | null {
  if (!confidenceSignals || typeof confidenceSignals !== 'object') return null;
  const reason = (confidenceSignals as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : null;
}
