/**
 * Span keys for the COMPLEX issue's listed spans, and the colour guard of the recurring-decoration check.
 * Synthetic content only.
 */
import { describe, it, expect } from 'vitest';
import {
  artifactSpanKey,
  findOversizedArtifactSpans,
  listedArtifactSpanKeys,
  spanUsesInheritedColour,
} from '../../../../src/services/pdf/pdf-artifact-tagger';

/** 16 small curved patches painted with B (fill and stroke), after `setup`. */
const patches = (setup: string, perPatch = '') =>
  `/Artifact BMC\n${setup}\n` + Array.from({ length: 16 }, (_, i) => `${perPatch}${i * 6} 0 m\n${i * 6 + 2} 4 ${i * 6 + 3} 4 ${i * 6 + 5} 0 c\nB\n`).join('') + 'EMC\n';
const inherited = (content: string) => spanUsesInheritedColour(content, findOversizedArtifactSpans(content).find((s) => s.hasPathOps)!);

describe('spanUsesInheritedColour', () => {
  it('is false when the span sets every colour its paints use, in any notation', () => {
    expect(inherited(patches('1 0 0 rg 0 G'))).toBe(false);
    expect(inherited(patches('0 g 0 0 0 1 K'))).toBe(false);
    expect(inherited(patches('/CS0 cs 0.2 0.4 0.6 sc /CS1 CS 0.5 SC'))).toBe(false);
  });

  it('is true when a paint uses a fill or stroke colour set outside the span', () => {
    expect(inherited(patches('0 G'))).toBe(true); // fill inherited
    expect(inherited(patches('1 0 0 rg'))).toBe(true); // stroke inherited
    expect(inherited(patches('0 G 0.5 sc'))).toBe(true); // value set, colour space inherited
  });

  it('restores colours with Q: a colour set inside q ... Q does not carry past it', () => {
    expect(inherited(patches('q 1 0 0 rg 0 G Q'))).toBe(true);
    expect(inherited(patches('0 G', 'q 1 0 0 rg Q 0 g\n'))).toBe(false);
  });
});

describe('artifactSpanKey / listedArtifactSpanKeys', () => {
  it('keys a span by its whitespace-normalised content', () => {
    const body = Array.from({ length: 17 }, () => '0 0 m\n100 0 l\nS\n').join('');
    const a = `/Artifact BMC\n${body}EMC\n`;
    const b = `/Artifact BMC\n${body.replace(/\n/g, '  \n')}EMC\n`;
    const key = (c: string) => artifactSpanKey(c, findOversizedArtifactSpans(c).find((s) => s.hasPathOps)!);
    expect(key(a)).toBe(key(b));
    expect(key(a)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('reads the listed keys, or null for an issue that lists none', () => {
    expect(listedArtifactSpanKeys('["a1","b2"]')).toEqual(new Set(['a1', 'b2']));
    expect(listedArtifactSpanKeys(undefined)).toBeNull();
    expect(listedArtifactSpanKeys('Page 3')).toBeNull();
    expect(listedArtifactSpanKeys('[1,2]')).toBeNull();
  });
});
