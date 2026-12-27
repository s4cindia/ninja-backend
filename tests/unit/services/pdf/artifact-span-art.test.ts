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
} from '../../../../src/services/pdf/pdf-artifact-tagger';

/** The art of the first path span in `body` wrapped as one Artifact span, measured at `size`. */
const spanArt = (body: string, size: [number, number] | null = null) => {
  const content = `/Artifact BMC\n${body}EMC\n`;
  return artifactSpanArt(content, findOversizedArtifactSpans(content).find((s) => s.hasPathOps)!, size);
};
const f2 = (v: number) => Math.round(v * 100) / 100;

/** A hand-drawn-like ring of `n` stroked curve pieces, stretched by (sx, sy) and moved by (dx, dy). */
function ring(n: number, sx: number, sy: number, dx: number, dy: number, extraLine = false): string {
  const p = (t: number) => `${f2(dx + sx * Math.cos(t))} ${f2(dy + sy * Math.sin(t))}`;
  const d = (2 * Math.PI) / n;
  let out = '0 G\n';
  for (let i = 0; i < n; i++) {
    const t = i * d;
    out += `${p(t)} m\n${p(t + d / 3)} ${p(t + (2 * d) / 3)} ${p(t + d)} c\n`;
    if (extraLine && i === 0) out += `${p(t + d)} l\n`;
    out += 'S\n';
  }
  return out;
}

/** A small icon: 16 stroked curves around a 20 x 20 box at (dx, dy), scaled by k. */
function icon(dx: number, dy: number, k = 1): string {
  return '0 G\n' + Array.from({ length: 16 }, (_, i) => {
    const x = dx + k * (i % 4) * 5;
    const y = dy + k * Math.floor(i / 4) * 5;
    return `${f2(x)} ${f2(y)} m\n${f2(x + 2 * k)} ${f2(y + 4 * k)} ${f2(x + 3 * k)} ${f2(y + 4 * k)} ${f2(x + 5 * k)} ${f2(y)} c\nS\n`;
  }).join('');
}

/** A line chart of one template: a frame, 20 grid lines, and a curved data line through `data` (0..1 each). */
function chart(data: number[], dx = 0, dy = 0): string {
  let out = `0.9 g 0 G\n${dx} ${dy} 200 100 re\nf\n`;
  for (let i = 0; i < 20; i++) out += `${dx} ${dy + i * 5} m\n${dx + 200} ${dy + i * 5} l\nS\n`;
  const pt = (i: number) => `${f2(dx + (i * 200) / (data.length - 1))} ${f2(dy + data[i] * 100)}`;
  out += `${pt(0)} m\n`;
  for (let i = 1; i < data.length; i++) out += `${pt(i - 1)} ${pt(i)} ${pt(i)} c\n`;
  return out + 'S\n';
}

describe('sameArtifactArt', () => {
  it('matches a large hand-drawn mark stretched to other widths and heights, x and y each, and a copy with a stroke more', () => {
    const a = spanArt(ring(120, 25, 120, 300, 400), [50, 240]);
    expect(sameArtifactArt(a, spanArt(ring(120, 37, 135, 100, 200), [74, 270]))).toBe(true);
    expect(sameArtifactArt(a, spanArt(ring(120, 40, 97, 50, 600, true), [80, 194]))).toBe(true);
  });

  it('does not match a large mark of the same counts with another shape', () => {
    // Same 120 pieces, but a figure of eight instead of a ring.
    const eight = ring(120, 25, 120, 300, 400).replace(/(-?[\d.]+) (-?[\d.]+)/g, (_, x, y) => `${f2(300 + (Number(x) - 300) * Math.sin(((Number(y) - 400) / 120) * Math.PI))} ${y}`);
    expect(sameArtifactArt(spanArt(ring(120, 25, 120, 300, 400)), spanArt(eight))).toBe(false);
  });

  it('matches a small mark moved elsewhere, only at its own size', () => {
    const a = spanArt(icon(50, 50), [20, 19]);
    expect(sameArtifactArt(a, spanArt(icon(300, 600), [21, 18]))).toBe(true);
    expect(sameArtifactArt(a, spanArt(icon(300, 600, 4), [80, 76]))).toBe(false);
    expect(sameArtifactArt(a, spanArt(icon(300, 600), null))).toBe(false);
  });

  it('does not match charts of one template with different data, though every count is the same', () => {
    const a = spanArt(chart([0.1, 0.5, 0.3, 0.9, 0.6, 0.2, 0.8]), [200, 100]);
    const b = spanArt(chart([0.7, 0.2, 0.6, 0.1, 0.4, 0.9, 0.3], 150, 300), [200, 100]);
    expect(a.paints).toBe(b.paints);
    expect([...a.ops]).toEqual([...b.ops]);
    expect(sameArtifactArt(a, b)).toBe(false);
    // The same data elsewhere is the same chart (same size: under 100 paints, size is compared too).
    expect(sameArtifactArt(a, spanArt(chart([0.1, 0.5, 0.3, 0.9, 0.6, 0.2, 0.8], 150, 300), [200, 100]))).toBe(true);
  });
});

describe('sameArtifactArt: colours', () => {
  const patches = (fill: string, stroke = '0 G') =>
    `${stroke}\n` + Array.from({ length: 16 }, (_, i) => `${fill}\n${i * 6} 0 m\n${i * 6 + 2} 4 ${i * 6 + 3} 4 ${i * 6 + 5} 0 c\nB\n`).join('');
  const size: [number, number] = [95, 4];

  it('matches the same patches in the same colours, in any colour notation the span sets itself', () => {
    expect(sameArtifactArt(spanArt(patches('1 0 0 rg'), size), spanArt(patches('1 0 0 rg'), size))).toBe(true);
    expect(sameArtifactArt(spanArt(patches('/CS0 cs 0.2 0.4 0.6 sc'), size), spanArt(patches('/CS0 cs 0.2 0.4 0.6 sc'), size))).toBe(true);
  });

  it('does not match the same patches in another fill or stroke colour, space or pattern', () => {
    const a = spanArt(patches('1 0 0 rg'), size);
    expect(sameArtifactArt(a, spanArt(patches('0 0 1 rg'), size))).toBe(false);
    expect(sameArtifactArt(a, spanArt(patches('1 0 0 rg', '1 G'), size))).toBe(false);
    expect(sameArtifactArt(a, spanArt(patches('0 1 1 0 k'), size))).toBe(false);
    expect(sameArtifactArt(spanArt(patches('/CS0 cs 0.5 sc'), size), spanArt(patches('/CS1 cs 0.5 sc'), size))).toBe(false);
    expect(sameArtifactArt(spanArt(patches('/Pattern cs /P0 scn'), size), spanArt(patches('/Pattern cs /P1 scn'), size))).toBe(false);
  });

  it('never matches a span whose paints use a colour set outside it', () => {
    const inherited = spanArt(patches('').replace(/^0 G\n/, ''), size);
    expect(inherited.colours).toBeNull();
    expect(sameArtifactArt(inherited, inherited)).toBe(false);
  });

  it('restores colours with Q', () => {
    const body = (inner: string) => '0 G\n1 0 0 rg\n' + Array.from({ length: 16 }, (_, i) => `q\n${inner}\nQ\n${i * 6} 0 m\n${i * 6 + 2} 4 ${i * 6 + 3} 4 ${i * 6 + 5} 0 c\nB\n`).join('');
    // A colour set inside q ... Q is gone after Q: both paint in the outer red.
    expect(sameArtifactArt(spanArt(body('0 0 1 rg'), size), spanArt(body('0 1 0 rg'), size))).toBe(true);
    expect(spanArt(body('0 0 1 rg'), size).colours).toEqual(spanArt(patches('1 0 0 rg'), size).colours);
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
