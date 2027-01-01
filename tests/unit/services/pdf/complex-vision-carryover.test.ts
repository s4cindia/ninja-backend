import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  CARRY_BOX_TOLERANCE_PT,
  clipInEffectAt,
  complexVisionCarryOverEnabled,
  isolatedRenderUnfaithful,
  CARRY_MIN_CONFIDENCE,
  decorativeVerdict,
  matchCarriedVerdict,
  parseVisionVerdicts,
  spanContentHash,
  annotationsOverBoxHash,
  type ComplexSpanIdentity,
} from '../../../../src/services/pdf/complex-vision-carryover';
import { PDFDocument, PDFName } from 'pdf-lib';

const SPAN: ComplexSpanIdentity = {
  page: 4,
  spanKey: 'k1',
  contentHash: spanContentHash('0 0 m 10 10 l S'),
  colourHash: 'c1',
  paints: 18,
  box: [10, 20, 110, 220],
  imageHash: 'a'.repeat(64),
  annotationsHash: 'n0',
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
    ['another own-paints picture (inherited state changed how it looks)', { imageHash: 'b'.repeat(64) }],
    ['other annotations over its box', { annotationsHash: 'n1' }],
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

describe('isolatedRenderUnfaithful', () => {
  const span = (c: string) => {
    const start = c.indexOf('/Artifact BMC') + '/Artifact BMC'.length;
    return isolatedRenderUnfaithful(c, { start, end: c.indexOf('EMC', start) });
  };
  it('text before the span in a clipping render mode (4-7)', () => {
    expect(span('BT 7 Tr /F1 10 Tf (I) Tj ET /Artifact BMC 0 0 9 9 re f EMC')).toBe(true);
    expect(span('BT 4 Tr /F1 10 Tf (I) Tj ET q Q /Artifact BMC 0 0 9 9 re f EMC')).toBe(true);
    expect(span('BT 3 Tr /F1 10 Tf (I) Tj ET /Artifact BMC 0 0 9 9 re f EMC')).toBe(false);
  });
  it('an ExtGState in effect at the span, or set inside it', () => {
    expect(span('/GS0 gs /Artifact BMC 0 0 9 9 re f EMC')).toBe(true);
    expect(span('q /GS0 gs q /Artifact BMC 0 0 9 9 re f EMC Q Q')).toBe(true);
    expect(span('/Artifact BMC /GS0 gs 0 0 9 9 re f EMC')).toBe(true);
    expect(span('q /GS0 gs Q /Artifact BMC 0 0 9 9 re f EMC')).toBe(false);
  });
  it('not for a plain clip (the isolated render keeps it), nor for plain state', () => {
    expect(span('0 0 9 9 re W n /Artifact BMC 0 0 9 9 re f EMC')).toBe(false);
    expect(span('q 1 0 0 RG 1 0 0 1 5 5 cm /Artifact BMC 7 Tr 0 0 9 9 re f EMC Q')).toBe(false);
  });
});

describe('complexVisionCarryOverEnabled', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('is off by default, and on only for COMPLEX_VISION_CARRYOVER_ENABLED=true', () => {
    vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', '');
    expect(complexVisionCarryOverEnabled()).toBe(false);
    vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', '1');
    expect(complexVisionCarryOverEnabled()).toBe(false);
    vi.stubEnv('COMPLEX_VISION_CARRYOVER_ENABLED', 'true');
    expect(complexVisionCarryOverEnabled()).toBe(true);
  });
});

describe('parseVisionVerdicts', () => {
  it('keeps well-formed verdicts and drops anything else', () => {
    const noImage: Partial<typeof recorded> = { ...recorded };
    delete noImage.imageHash;
    const raw = [recorded, { ...recorded, confidence: 0.5 }, { ...recorded, decorative: false }, { ...recorded, box: [1, 2, 3] }, noImage, { ...recorded, imageHash: '' }, 'x', null];
    expect(parseVisionVerdicts(raw)).toEqual([recorded]);
  });

  it('reads anything that is not an array as no verdicts', () => {
    expect(parseVisionVerdicts(null)).toEqual([]);
    expect(parseVisionVerdicts({ a: 1 })).toEqual([]);
  });
});

describe('annotationsOverBoxHash', () => {
  async function withAnnots(annots: Array<Record<string, unknown>>): Promise<PDFDocument> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    if (annots.length) page.node.set(PDFName.of('Annots'), doc.context.obj(annots.map((a) => doc.context.obj(a))));
    return doc;
  }
  const BOX: [number, number, number, number] = [100, 100, 200, 200];

  it('ignores annotations away from the box, and matches a page with none', async () => {
    const none = annotationsOverBoxHash(await withAnnots([]), 1, BOX);
    expect(annotationsOverBoxHash(await withAnnots([{ Subtype: 'Square', Rect: [300, 300, 320, 320] }]), 1, BOX)).toBe(none);
  });

  it('changes with an annotation over the box, its rectangle, flags or appearance state', async () => {
    const none = annotationsOverBoxHash(await withAnnots([]), 1, BOX);
    const one = annotationsOverBoxHash(await withAnnots([{ Subtype: 'Square', Rect: [150, 150, 170, 170] }]), 1, BOX);
    expect(one).not.toBe(none);
    expect(annotationsOverBoxHash(await withAnnots([{ Subtype: 'Square', Rect: [150, 150, 171, 170] }]), 1, BOX)).not.toBe(one);
    expect(annotationsOverBoxHash(await withAnnots([{ Subtype: 'Square', Rect: [150, 150, 170, 170], F: 2 }]), 1, BOX)).not.toBe(one);
    expect(annotationsOverBoxHash(await withAnnots([{ Subtype: 'Square', Rect: [150, 150, 170, 170], AS: PDFName.of('On') }]), 1, BOX)).not.toBe(one);
  });
});
