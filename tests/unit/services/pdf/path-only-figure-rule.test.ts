import { describe, it, expect } from 'vitest';
import {
  classifyPathOnlyFigureGeometry,
  countPathOnlyKinds,
  addPathOnlyKindCounts,
  type Box,
  type PathOnlyFigureText,
} from '../../../../src/services/pdf/path-only-figure-rule';

const BODY = 10;
const text = (box: Box, over: Partial<PathOnlyFigureText> = {}): PathOnlyFigureText => ({ box, size: BODY, glyphs: 30, ...over });
const classify = (paths: Box[], t: PathOnlyFigureText[] = [], imageFigureBoxes: Box[] = []) =>
  classifyPathOnlyFigureGeometry({ paths, text: t, imageFigureBoxes, bodySize: BODY });
/** n small squares in a row, touching, filling [x, y, x + n*side, y + side]. */
const row = (x: number, y: number, n: number, side = 3): Box[] =>
  Array.from({ length: n }, (_, i) => [x + i * side, y, x + (i + 1) * side, y + side] as Box);

describe('classifyPathOnlyFigureGeometry', () => {
  it('a thin line is a rule, decorative', () => {
    const v = classify([[50, 400, 550, 401]]);
    expect(v).toMatchObject({ decorative: true, kind: 'rule', vetoes: [] });
  });

  it('a short wide band with heading-size text on it is a banner, decorative', () => {
    const v = classify([[50, 700, 300, 720]], [text([60, 704, 200, 716], { size: 14, glyphs: 12 })]);
    expect(v).toMatchObject({ decorative: true, kind: 'banner' });
  });

  it('a frame around an image Figure is frame-image, decorative', () => {
    const v = classify([[90, 290, 310, 510]], [], [[100, 300, 300, 500]]);
    expect(v).toMatchObject({ decorative: true, kind: 'frame-image' });
  });

  it('a box behind prose is backdrop-text, decorative', () => {
    const prose = [0, 1, 2].map((i) => text([60, 600 - i * 14, 380, 610 - i * 14]));
    const v = classify([[50, 560, 400, 620]], prose);
    expect(v).toMatchObject({ decorative: true, kind: 'backdrop-text' });
  });

  it('a small shape beside a heading is an icon, decorative', () => {
    const v = classify([[50, 700, 70, 720]], [text([80, 704, 300, 718], { size: 16, glyphs: 15, heading: true })]);
    expect(v).toMatchObject({ decorative: true, kind: 'icon' });
  });

  it('a small shape with no heading near it is a drawing, kept', () => {
    const v = classify([[50, 300, 70, 320]], [text([300, 700, 500, 710])]);
    expect(v).toMatchObject({ decorative: false, kind: 'drawing' });
  });

  it('labels on a cluster keep it a Figure (labelled diagram)', () => {
    const labels = [text([110, 410, 140, 418], { glyphs: 6 }), text([160, 450, 190, 458], { glyphs: 7 })];
    const v = classify([[100, 400, 300, 500]], labels);
    expect(v.decorative).toBe(false);
    expect(v.clusters[0].signals).toContain('labels');
  });

  it('more than 40 paths keep it a Figure, even next to a heading', () => {
    const v = classify(row(50, 700, 41, 0.5).map((b) => [b[0], b[1], b[2], b[1] + 20] as Box),
      [text([80, 724, 300, 738], { size: 16, heading: true })]);
    expect(v.decorative).toBe(false);
    expect(v.clusters.some((c) => c.signals.includes('many-paths'))).toBe(true);
  });

  it('a caption near the Figure vetoes it (an informative figure)', () => {
    const v = classify([[50, 400, 550, 401]], [text([50, 380, 200, 390], { caption: true, glyphs: 10 })]);
    expect(v.decorative).toBe(false);
    expect(v.vetoes).toContain('caption');
  });

  it('several boxed texts read as a diagram (several-backdrops veto)', () => {
    const box = (x: number) => [0, 1].map((i) => text([x + 10, 600 - i * 14, x + 230, 610 - i * 14]));
    const v = classify([[50, 570, 260, 620], [300, 570, 510, 620]], [...box(50), ...box(300)]);
    expect(v.vetoes).toContain('several-backdrops');
    expect(v.decorative).toBe(false);
  });

  it('one drawing cluster keeps the whole Figure, even beside decorative ones', () => {
    const v = classify([[50, 400, 550, 401], [50, 100, 70, 120]]);
    expect(v.kinds).toEqual(expect.arrayContaining(['rule', 'drawing']));
    expect(v).toMatchObject({ decorative: false, kind: 'drawing' });
  });

  it('paths within 2 pt join one cluster', () => {
    const v = classify([[50, 400, 60, 410], [61.5, 400, 70, 410], [200, 400, 210, 410]]);
    expect(v.clusters.map((c) => c.paths).sort()).toEqual([1, 2]);
  });
});

describe('path-only kind counts', () => {
  it('counts and adds by kind', () => {
    const into = countPathOnlyKinds(['icon', 'icon', 'rule']);
    expect(into).toEqual({ icon: 2, rule: 1 });
    expect(addPathOnlyKindCounts(into, { rule: 2, banner: 1 })).toEqual({ icon: 2, rule: 3, banner: 1 });
    expect(addPathOnlyKindCounts({}, undefined)).toEqual({});
  });
});
