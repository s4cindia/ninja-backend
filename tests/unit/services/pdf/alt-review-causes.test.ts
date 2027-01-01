/**
 * The review cause a held alt-text item gets when the step that held it
 * names none: read from its guidance, with the causes added for items that
 * used to read as OTHER coming after every older cause. Synthetic text only.
 */
import { describe, it, expect } from 'vitest';
import {
  altReviewCauseFor,
  overLimitDraft,
  NEEDS_EXPERT_GUIDANCE,
  SAFETY_FILTER_GUIDANCE,
  DRAFTING_FAILED_GUIDANCE,
  NO_SHORT_ALT_DRAFTED_GUIDANCE,
  NO_ALT_DRAFTED_GUIDANCE,
  JOINED_FIGURE_RENDER_FAILED_GUIDANCE,
  LONG_DESCRIPTION_CUT_GUIDANCE,
  NO_LONG_DESCRIPTION_GUIDANCE,
  LOW_CONFIDENCE_GUIDANCE,
} from '../../../../src/services/pdf/ai-analysis.service';

type ExplicitCause = Parameters<typeof altReviewCauseFor>[0]['reviewCause'];

const held = (suggestionType: string, guidance: string, reviewCause?: ExplicitCause) =>
  altReviewCauseFor({ suggestionType, requiresManualReview: true, guidance, reviewCause });

describe('altReviewCauseFor: causes for items that read as OTHER', () => {
  it('a complex chart or diagram that needs an expert, on the drafting and the improvement paths', () => {
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}.`)).toBe('NEEDS_EXPERT');
    expect(held('alt-text-improvement', `This chart ${NEEDS_EXPERT_GUIDANCE}.`)).toBe('NEEDS_EXPERT');
  });

  it('a draft over the length limits, as overLimitDraft words it', () => {
    const over = overLimitDraft({ shortAlt: 'x'.repeat(400) }, 'apply-to-pdf')!;
    expect(held('alt-text', over.guidance)).toBe('OVER_LENGTH');
  });

  it('a draft the content filter blocked: drafting, a multi-panel group and an improvement', () => {
    expect(held('alt-text', `AI declined to generate alt text for this image (${SAFETY_FILTER_GUIDANCE} -- retried) -- needs manual alt.`)).toBe('SAFETY_BLOCKED');
    expect(held('alt-text-group', `AI declined for this multi-panel figure (${SAFETY_FILTER_GUIDANCE}).`)).toBe('SAFETY_BLOCKED');
    expect(held('alt-text-improvement', `Improvement was blocked by a ${SAFETY_FILTER_GUIDANCE} for this image.`)).toBe('SAFETY_BLOCKED');
  });

  it('no usable draft: a failed call, no short alt, no alt at all, or a joined figure that could not be rendered', () => {
    expect(held('alt-text', `${DRAFTING_FAILED_GUIDANCE} for this image.`)).toBe('DRAFT_FAILED');
    expect(held('alt-text-group', `${NO_SHORT_ALT_DRAFTED_GUIDANCE} for this multi-panel figure.`)).toBe('DRAFT_FAILED');
    expect(held('alt-text-improvement', `${NO_ALT_DRAFTED_GUIDANCE} for this image.`)).toBe('DRAFT_FAILED');
    expect(held('alt-text', JOINED_FIGURE_RENDER_FAILED_GUIDANCE)).toBe('DRAFT_FAILED');
  });

  it('keeps an older, more specific cause the guidance also carries', () => {
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}. ${LONG_DESCRIPTION_CUT_GUIDANCE}`)).toBe('LONG_DESCRIPTION_CUT');
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}. ${NO_LONG_DESCRIPTION_GUIDANCE}`)).toBe('LONG_DESCRIPTION_MISSING');
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}. ${LOW_CONFIDENCE_GUIDANCE}`)).toBe('LOW_CONFIDENCE');
  });

  it('prefers a block or a failure to the expert note, and over-length to the expert note', () => {
    const over = overLimitDraft({ shortAlt: 'x'.repeat(400) }, 'apply-to-pdf')!;
    expect(held('alt-text', `${DRAFTING_FAILED_GUIDANCE} for this image. A subject matter expert should write the description manually.`)).toBe('DRAFT_FAILED');
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}. ${over.guidance}`)).toBe('OVER_LENGTH');
  });

  it('takes the cause the holding step set over any read from its guidance', () => {
    expect(held('alt-text', `This diagram ${NEEDS_EXPERT_GUIDANCE}.`, 'NOT_GROUNDED')).toBe('NOT_GROUNDED');
    expect(held('alt-text-long-description', 'A drafted long description is waiting in the Figures panel.', 'LONG_DESCRIPTION_REVIEW')).toBe('LONG_DESCRIPTION_REVIEW');
  });

  it('still falls back to OTHER for guidance it does not know', () => {
    expect(held('alt-text', 'Something else.')).toBe('OTHER');
  });
});
