/**
 * alt-confidence-score.ts: an AI alt draft's confidence worked out from
 * checkable signals. Pure, so every case is a hand-built input; every text
 * is invented.
 */
import { describe, it, expect } from 'vitest';
import {
  ALT_CONFIDENCE_SCORING_VERSION,
  altConfidenceBand,
  captionSignal,
  classifierSignal,
  confidenceReasonOf,
  countCoveredLabels,
  groundingSignal,
  hasGroundedWordOverlap,
  meaningfulWords,
  wordFoundIn,
  ALT_TEXT_OVERLAP_STOPWORDS,
  labelSignal,
  qualitySignal,
  scoreAltDraftConfidence,
  type AltConfidenceInput,
} from '../../../../src/services/pdf/alt-confidence-score';

/** A clean, classified photo with no page text: every optional signal off. */
const input = (overrides: Partial<AltConfidenceInput> = {}): AltConfidenceInput => ({
  draft: 'A red barn by the river.',
  modelScore: 1,
  contextText: '',
  caption: null,
  labelDisagrees: false,
  labels: [],
  classified: true,
  figureType: 'photo',
  figureComplexity: 'simple',
  textContent: false,
  passedOnRetry: false,
  decorativeRedraft: false,
  generic: false,
  redundantPrefix: false,
  ...overrides,
});

describe('signals', () => {
  it('grounding is the share of the draft\'s words found in the page text, 0.5 with nothing to check', () => {
    expect(groundingSignal('A red barn by the river.', 'The red barn and the river at dawn')).toBe(1);
    expect(groundingSignal('A red barn beside a pond.', 'The red barn at dawn')).toBe(0.5);
    expect(groundingSignal('A red barn.', 'Waves on a shore')).toBe(0);
    expect(groundingSignal('A red barn.', '')).toBe(0.5);
    expect(groundingSignal('A red barn.', '12 % —')).toBe(0.5);
  });

  it('caption is 1 on a shared word, 0.4 on none, 0 on a label disagreement, n/a without a caption', () => {
    expect(captionSignal('A red barn.', 'The barn in spring', false)).toBe(1);
    expect(captionSignal('A red barn.', 'Waves on a shore', false)).toBe(0.4);
    expect(captionSignal('A red barn.', 'The barn in spring', true)).toBe(0);
    expect(captionSignal('A red barn.', null, false)).toBeNull();
    expect(captionSignal('A red barn.', 'No. 3', false)).toBeNull();
  });

  it('labels count only with 3 or more distinct labels, against min(4, distinct)', () => {
    const labels = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
    expect(labelSignal('Alpha leads to beta.', labels)).toBe(0.5);
    expect(labelSignal('Alpha, beta, gamma and delta.', labels)).toBe(1);
    expect(labelSignal('Alpha and beta.', ['Alpha', 'Beta'])).toBeNull();
  });

  it('classifier: 1 listed and simple, 0.6 other or complex, 0.3 nothing stored, n/a when not classified', () => {
    expect(classifierSignal(true, 'photo', 'simple')).toBe(1);
    expect(classifierSignal(true, 'other', 'simple')).toBe(0.6);
    expect(classifierSignal(true, 'diagram', 'complex')).toBe(0.6);
    expect(classifierSignal(true, null, null)).toBe(0.3);
    expect(classifierSignal(false, null, null)).toBeNull();
  });

  it('quality: 0 when generic, less for a redundant prefix and for a draft near the length limit', () => {
    expect(qualitySignal('A red barn.', false, false)).toBe(1);
    expect(qualitySignal('Image', true, false)).toBe(0);
    expect(qualitySignal('Image of a red barn.', false, true)).toBeCloseTo(0.7);
    expect(qualitySignal('x'.repeat(120), false, false)).toBeCloseTo(0.8);
    expect(qualitySignal('x'.repeat(112), false, false)).toBe(1);
  });
});

describe('scoreAltDraftConfidence', () => {
  it('scores a grounded figure whose caption agrees as High (0.988)', () => {
    const s = scoreAltDraftConfidence(input({
      modelScore: 0.9, contextText: 'The red barn and the river at dawn', caption: 'Red barn by the river',
    }));
    expect(s.signals).toEqual({ grounding: 1, caption: 1, labels: null, classifier: 1, quality: 1, model: 0.9 });
    expect(s.score).toBe(0.988);
    expect(s.band).toBe('HIGH');
    expect(s.reason).toBeNull();
    expect(s.version).toBe(ALT_CONFIDENCE_SCORING_VERSION);
  });

  it('for a photo, grounding only adds: no page text, or no overlap, does not lower the score', () => {
    const noText = scoreAltDraftConfidence(input());
    expect(noText.signals.grounding).toBeNull();
    expect(noText.score).toBe(1);

    const noOverlap = scoreAltDraftConfidence(input({ contextText: 'Waves on a shore at night' }));
    expect(noOverlap.signals.grounding).toBeNull();
    expect(noOverlap.capsApplied).toEqual([]);
    expect(noOverlap.score).toBe(1);
  });

  it('for a chart, no page text counts as unknown (0.5): Medium, 0.75', () => {
    const s = scoreAltDraftConfidence(input({ figureType: 'bar-chart', textContent: true }));
    expect(s.signals.grounding).toBe(0.5);
    expect(s.score).toBe(0.75);
    expect(s.band).toBe('MEDIUM');
    expect(s.reason).toBe('not grounded in nearby text');
  });

  it('for a chart whose page text shares no word, grounding sinks it and caps it at 0.60', () => {
    const plain = scoreAltDraftConfidence(input({ figureType: 'bar-chart', textContent: true, contextText: 'Waves on a shore' }));
    expect(plain.signals.grounding).toBe(0);
    expect(plain.capsApplied).toEqual(['NOT_GROUNDED']);
    expect(plain.score).toBe(0.5);
    expect(plain.band).toBe('LOW');

    // A caption and full label coverage would lift it to 0.65; the cap holds it at 0.60.
    const capped = scoreAltDraftConfidence(input({
      figureType: 'bar-chart', textContent: true, contextText: 'Waves on a shore',
      caption: 'Red barn totals', labels: ['red', 'barn', 'river'], draft: 'Red barn by the river.',
    }));
    expect(capped.raw).toBe(0.65);
    expect(capped.score).toBe(0.6);
    expect(capped.reason).toBe('not grounded in nearby text');
  });

  it('caps a label disagreement at 0.60 and generic wording at 0.30', () => {
    const label = scoreAltDraftConfidence(input({ labelDisagrees: true }));
    expect(label.capsApplied).toContain('LABEL_DISAGREES');
    expect(label.score).toBeLessThanOrEqual(0.6);
    expect(label.reason).toBe("disagrees with the figure's label");

    const generic = scoreAltDraftConfidence(input({ draft: 'Image', generic: true }));
    expect(generic.score).toBe(0.3);
    expect(generic.band).toBe('LOW');
    expect(generic.reason).toBe('generic wording');
  });

  it('caps a draft that passed only on a retry at 0.85', () => {
    const s = scoreAltDraftConfidence(input({ passedOnRetry: true }));
    expect(s.score).toBe(0.85);
    expect(s.band).toBe('MEDIUM');
    expect(s.reason).toBe('needed a retry to pass a check');
  });

  it('scores a decorative redraft on the usual rule, capped at Medium (0.85)', () => {
    const s = scoreAltDraftConfidence(input({ decorativeRedraft: true }));
    expect(s.capsApplied).toEqual(['DECORATIVE_REDRAFT']);
    expect(s.score).toBe(0.85);
    expect(s.reason).toBe('first judged decorative');
  });

  it('an unclassified figure scores low on the classifier and is capped at 0.85', () => {
    const s = scoreAltDraftConfidence(input({ figureType: null, figureComplexity: null }));
    expect(s.signals.classifier).toBe(0.3);
    expect(s.capsApplied).toEqual(['TYPE_UNCERTAIN']);
    expect(s.score).toBe(0.8);
    expect(s.reason).toBe('image type uncertain');
  });

  it('a text-only draft has no classifier signal and is scored on the rest', () => {
    const s = scoreAltDraftConfidence(input({
      classified: false, figureType: null, figureComplexity: null, textContent: true,
      modelScore: 0.9, contextText: 'The red barn and the river',
    }));
    expect(s.signals.classifier).toBeNull();
    expect(s.capsApplied).toEqual([]);
    expect(s.score).toBe(0.983);
  });

  it('the model score is a small weight: a sure model cannot lift a capped draft, a doubtful one moves a photo to Medium', () => {
    expect(scoreAltDraftConfidence(input({ passedOnRetry: true, modelScore: 1 })).score).toBe(0.85);
    const doubtful = scoreAltDraftConfidence(input({ modelScore: 0.2 }));
    expect(doubtful.score).toBe(0.771);
    expect(doubtful.reason).toBe('the AI was unsure');
    expect(scoreAltDraftConfidence(input({ modelScore: 7 })).modelScore).toBe(1);
  });
});

describe('word matching across scripts', () => {
  /** The ASCII-only matcher these helpers used before. */
  const asciiWords = (text: string) => new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 3 && !ALT_TEXT_OVERLAP_STOPWORDS.has(w)),
  );

  it('gives the same words as the ASCII matcher on ASCII text', () => {
    for (const text of [
      'A red barn beside the river, with two cows.',
      'Figure 3: Sales (2019-2021) by REGION_NORTH and region-south.',
      "It's a bar chart; values: 12%, 7.5, x2, abc123def.",
      'THE AND FOR with this that between under over',
      '',
    ]) {
      expect(meaningfulWords(text)).toEqual(asciiWords(text));
    }
    // Overlap is exact on Latin words: no stem matching.
    expect(hasGroundedWordOverlap('A red barn', 'Barns beside a road')).toBe(false);
    expect(hasGroundedWordOverlap('A red barn', 'The barn at dusk')).toBe(true);
  });

  // Each case: page text, a draft that matches it, and a draft that does not.
  const cases: Array<[string, string, string, string]> = [
    ['Hindi', 'नदी पर पुल का चित्र', 'नदी के ऊपर पुराना पुल', 'पहाड़ों के बीच सूरज'],
    ['Tamil', 'ஆற்றின் மேல் பாலம்', 'பழைய பாலம்', 'மலைகளுக்கு இடையே சூரியன்'],
    ['Japanese', '川にかかる古い橋の写真', '古い橋', '山の間の太陽'],
    ['English with Hindi', 'Bridge over the नदी', 'पुराना bridge', 'सूरज and mountains'],
    ['Thai', 'สะพานข้ามแม่น้ำ', 'สะพานเก่า', 'ภูเขากับดวงอาทิตย์'],
  ];

  it.each(cases)('%s: a matching draft overlaps, a different one does not', (_script, page, match, other) => {
    expect(meaningfulWords(page).size).toBeGreaterThan(0);
    expect(hasGroundedWordOverlap(match, page)).toBe(true);
    expect(hasGroundedWordOverlap(other, page)).toBe(false);
    expect(groundingSignal(match, page)).toBeGreaterThan(0);
    expect(groundingSignal(other, page)).toBe(0);
    expect(countCoveredLabels(match, [page]).coveredCount).toBe(1);
    expect(countCoveredLabels(other, [page]).coveredCount).toBe(0);
  });

  it('matches a Tamil word with a suffix to its stem, but not two unrelated words', () => {
    // bird / birds: the stem has 3 letters, each with its vowel sign.
    expect(hasGroundedWordOverlap('பறவைகள்', 'ஒரு பறவை')).toBe(true);
    expect(hasGroundedWordOverlap('பறவை', 'பறவைகள் பறக்கின்றன')).toBe(true);
    expect(groundingSignal('பறவைகள்', 'பறவை')).toBe(1);
    expect(hasGroundedWordOverlap('மலைகள்', 'ஒரு பறவை')).toBe(false);
  });

  it('needs a whole letter and 3 of them for a stem match, and only in a suffixing script', () => {
    // A prefix that ends inside a letter (before its vowel sign) is not a stem.
    expect(wordFoundIn('பறவ', new Set(['பறவை']))).toBe(false);
    expect(wordFoundIn('பற', new Set(['பறவை']))).toBe(false);
    expect(wordFoundIn('bird', new Set(['birds']))).toBe(false);
    expect(wordFoundIn('पुल', new Set(['पुलों']))).toBe(false);
  });

  it('keeps vowel signs inside a word, so a Hindi word is not cut into pieces', () => {
    expect(meaningfulWords('पुराना पुल')).toEqual(new Set(['पुराना', 'पुल']));
  });

  it('does not match on Hiragana-only pairs or common Hindi function words', () => {
    expect(hasGroundedWordOverlap('山があります', '川があります')).toBe(false);
    expect(hasGroundedWordOverlap('पहाड़ में', 'नदी में')).toBe(false);
  });

  it('lets a draft in another script score grounded on the same chart', () => {
    const input = (draft: string, context: string): AltConfidenceInput => ({
      draft, modelScore: 1, contextText: context, caption: null, labelDisagrees: false, labels: [],
      classified: true, figureType: 'bar-chart', figureComplexity: 'simple', textContent: true,
      passedOnRetry: false, decorativeRedraft: false, generic: false, redundantPrefix: false,
    });
    expect(scoreAltDraftConfidence(input('古い橋', '古い橋の写真')).band).toBe('HIGH');
    expect(scoreAltDraftConfidence(input('山の間の太陽', '古い橋の写真')).capsApplied).toContain('NOT_GROUNDED');
  });
});

describe('bands and the stored reason', () => {
  it('maps 0.90 and up to High, 0.70-0.89 to Medium, below to Low', () => {
    expect(altConfidenceBand(0.9)).toBe('HIGH');
    expect(altConfidenceBand(0.899)).toBe('MEDIUM');
    expect(altConfidenceBand(0.7)).toBe('MEDIUM');
    expect(altConfidenceBand(0.699)).toBe('LOW');
  });

  it('reads the reason from a stored breakdown, null for anything else', () => {
    expect(confidenceReasonOf({ reason: 'generic wording' })).toBe('generic wording');
    expect(confidenceReasonOf({ reason: null })).toBeNull();
    expect(confidenceReasonOf(null)).toBeNull();
    expect(confidenceReasonOf('x')).toBeNull();
  });
});
