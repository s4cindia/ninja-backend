import { describe, it, expect } from 'vitest';
import {
  CARRY_BOX_TOLERANCE_PT,
  clipInEffectAt,
  CARRY_MIN_CONFIDENCE,
  decorativeVerdict,
  matchCarriedVerdict,
  parseVisionVerdicts,
  spanContentHash,
  type ComplexSpanIdentity,
} from '../../../../src/services/pdf/complex-vision-carryover';

const SPAN: ComplexSpanIdentity = {
  page: 4,
  spanKey: 'k1',
  contentHash: spanContentHash('0 0 m 10 10 l S'),
  colourHash: 'c1',
  paints: 18,
  box: [10, 20, 110, 220],
};
const JUDGED = new Date('2026-01-02T03:04:05Z');
const recorded = decorativeVerdict(SPAN, 0.9, 'gemini-flash', JUDGED)!;

describe('decorativeVerdict', () => {
  it('records a confident "decorative" answer with the span\'s identity', () => {
    expect(recorded).toEqual({ ...SPAN, decorative: true, confidence: 0.9, model: 'gemini-flash', judgedAt: JUDGED.toISOString() });
  });

  it('does not record an answer below the carry threshold', () => {
    expect(decorativeVerdict(SPAN, CARRY_MIN_CONFIDENCE - 0.01, 'gemini-flash', JUDGED)).toBeNull();
    expect(decorativeVerdict(SPAN, Number.NaN, 'gemini-flash', JUDGED)).toBeNull();
  });
});

describe('matchCarriedVerdict', () => {
  it('matches the identical span', () => {
    expect(matchCarriedVerdict([recorded], SPAN)).toBe(recorded);
  });

  it('matches a box within the tolerance, and not past it', () => {
    const near: ComplexSpanIdentity = { ...SPAN, box: [10 + CARRY_BOX_TOLERANCE_PT, 20, 110, 220 - CARRY_BOX_TOLERANCE_PT] };
    expect(matchCarriedVerdict([recorded], near)).toBe(recorded);
    expect(matchCarriedVerdict([recorded], { ...SPAN, box: [10 + CARRY_BOX_TOLERANCE_PT + 0.5, 20, 110, 220] })).toBeNull();
  });

  it.each([
    ['another page', { page: 5 }],
    ['another span key', { spanKey: 'k2' }],
    ['other content', { contentHash: spanContentHash('0 0 m 10 11 l S') }],
    ['other colours (an inherited colour changed)', { colourHash: 'c2' }],
    ['another paint count', { paints: 19 }],
  ])('does not match %s', (_label, change) => {
    expect(matchCarriedVerdict([recorded], { ...SPAN, ...change })).toBeNull();
  });
});

describe('clipInEffectAt', () => {
  const at = (c: string) => clipInEffectAt(c, c.indexOf('/Artifact'));
  it('is set by W or W* before the span, at its level or an outer one', () => {
    expect(at('0 0 9 9 re W n /Artifact BMC EMC')).toBe(true);
    expect(at('q 0 0 9 9 re W* n q /Artifact BMC EMC Q Q')).toBe(true);
  });
  it('is not set with no clip, after the Q that closes the clip\'s level, or by a clip after the span', () => {
    expect(at('q 1 0 0 1 5 5 cm /Artifact BMC EMC Q')).toBe(false);
    expect(at('q 0 0 9 9 re W n Q /Artifact BMC EMC')).toBe(false);
    expect(at('/Artifact BMC EMC 0 0 9 9 re W n')).toBe(false);
  });
});

describe('parseVisionVerdicts', () => {
  it('keeps well-formed verdicts and drops anything else', () => {
    const raw = [recorded, { ...recorded, confidence: 0.5 }, { ...recorded, decorative: false }, { ...recorded, box: [1, 2, 3] }, 'x', null];
    expect(parseVisionVerdicts(raw)).toEqual([recorded]);
  });

  it('reads anything that is not an array as no verdicts', () => {
    expect(parseVisionVerdicts(null)).toEqual([]);
    expect(parseVisionVerdicts({ a: 1 })).toEqual([]);
  });
});
