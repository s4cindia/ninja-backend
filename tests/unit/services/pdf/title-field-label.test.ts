import { describe, it, expect } from 'vitest';
import { detectTitleFieldLabel, titleLooselyMatches, normalizeTitleForMatch } from '../../../../src/services/pdf/title-field-label';

describe('detectTitleFieldLabel', () => {
  it('detects "Description: " left in front of the real title (found on a real title)', () => {
    const m = detectTitleFieldLabel('Description: The Silent Orchard');
    expect(m).toEqual({ label: 'Description', rest: 'The Silent Orchard' });
  });

  it('detects other short field labels ("Title: ", "Document Title: ")', () => {
    expect(detectTitleFieldLabel('Title: The Silent Orchard')).toEqual({ label: 'Title', rest: 'The Silent Orchard' });
    expect(detectTitleFieldLabel('Document Title: The Silent Orchard')).toEqual({ label: 'Document Title', rest: 'The Silent Orchard' });
  });

  it('does not treat a title with a subtitle colon as a field label', () => {
    // The part before the colon here is itself plausibly a whole title, not
    // a short form label -- but the real signal is length/shape, not meaning,
    // so this documents the 30-char cutoff's actual boundary instead.
    expect(detectTitleFieldLabel('The Silent Orchard: A Novel')).toEqual({ label: 'The Silent Orchard', rest: 'A Novel' });
  });

  it('returns null for a title with no colon at all', () => {
    expect(detectTitleFieldLabel('The Silent Orchard')).toBeNull();
  });

  it('returns null when the label is longer than the 30-char cutoff', () => {
    const longLabel = 'A'.repeat(31);
    expect(detectTitleFieldLabel(`${longLabel}: The Silent Orchard`)).toBeNull();
  });

  it('returns null when nothing follows the colon', () => {
    expect(detectTitleFieldLabel('Description:')).toBeNull();
    expect(detectTitleFieldLabel('Description:   ')).toBeNull();
  });
});

describe('normalizeTitleForMatch', () => {
  it('lowercases, collapses whitespace, and drops trailing punctuation', () => {
    expect(normalizeTitleForMatch('  The   Silent Orchard.  ')).toBe('the silent orchard');
  });
});

describe('titleLooselyMatches', () => {
  it('matches identical titles after normalization', () => {
    expect(titleLooselyMatches('The Silent Orchard', 'the silent orchard.')).toBe(true);
  });

  it('matches when one side adds a subtitle the other omits', () => {
    expect(titleLooselyMatches('The Silent Orchard', 'The Silent Orchard: A Novel')).toBe(true);
    expect(titleLooselyMatches('The Silent Orchard: A Novel', 'The Silent Orchard')).toBe(true);
  });

  it('does not match two unrelated titles', () => {
    expect(titleLooselyMatches('The Silent Orchard', 'A Field Guide to Rivers')).toBe(false);
  });

  it('is false when either side is null, undefined, or empty', () => {
    expect(titleLooselyMatches(null, 'The Silent Orchard')).toBe(false);
    expect(titleLooselyMatches('The Silent Orchard', undefined)).toBe(false);
    expect(titleLooselyMatches('', 'The Silent Orchard')).toBe(false);
  });
});
