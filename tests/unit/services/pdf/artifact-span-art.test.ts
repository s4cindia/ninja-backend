/**
 * Recurring decorative art matched by shape: the same paint count and nearly the same operator mix, and, for small
 * art, the same size. Synthetic content only.
 */
import { describe, it, expect } from 'vitest';
import {
  artifactSpanArt,
  artifactSpanKey,
  findOversizedArtifactSpans,
  listedArtifactSpanKeys,
  sameArtifactArt,
  type ArtifactSpanArt,
} from '../../../../src/services/pdf/pdf-artifact-tagger';

const art = (paints: number, ops: Record<string, number>, size: [number, number] | null = null): ArtifactSpanArt =>
  ({ paints, ops: new Map(Object.entries(ops)), size });

describe('sameArtifactArt', () => {
  it('matches a large hand-drawn mark stretched to different sizes when its operator counts differ by one or two', () => {
    const a = art(240, { m: 260, c: 1466, l: 344, h: 54, re: 1, Q: 244 }, [50, 240]);
    const b = art(240, { m: 259, c: 1467, l: 346, h: 55, Q: 245 }, [75, 270]);
    expect(sameArtifactArt(a, b)).toBe(true);
  });

  it('matches a small mark only at its own size', () => {
    const a = art(16, { m: 20, c: 22, l: 40, f: 16 }, [47, 47]);
    expect(sameArtifactArt(a, art(16, { m: 20, c: 22, l: 40, f: 16 }, [48, 46]))).toBe(true);
    expect(sameArtifactArt(a, art(16, { m: 20, c: 22, l: 40, f: 16 }, [190, 280]))).toBe(false);
    expect(sameArtifactArt(a, art(16, { m: 20, c: 22, l: 40, f: 16 }, null))).toBe(false);
  });

  it('does not match two charts of one template with different data', () => {
    // Same frame and axes, a different number of bars: different paint and operator counts.
    expect(sameArtifactArt(art(130, { re: 12, f: 12, l: 118, S: 118 }), art(136, { re: 18, f: 18, l: 118, S: 118 }))).toBe(false);
    // Same paint count, but the curves and lines are traded: an operator count is off by more than the slack.
    expect(sameArtifactArt(art(150, { c: 300, l: 100, f: 150 }), art(150, { c: 200, l: 200, f: 150 }))).toBe(false);
  });
});

describe('artifactSpanArt', () => {
  it('counts operators in the span and skips an inline image body', () => {
    const body = Array.from({ length: 17 }, () => '0 0 m\n100 0 l\nS\n').join('');
    const content = `/Artifact BMC\n${body}BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI\nEMC\n`;
    const span = findOversizedArtifactSpans(content).find((s) => s.hasPathOps)!;
    const a = artifactSpanArt(content, span);
    expect(a.ops.get('m')).toBe(17);
    expect(a.ops.get('S')).toBe(17);
    expect(a.ops.get('BI')).toBe(1);
    expect(a.ops.has('ID')).toBe(false);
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
