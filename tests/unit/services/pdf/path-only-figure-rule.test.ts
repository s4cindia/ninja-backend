import { describe, it, expect } from 'vitest';
import {
  classifyPathOnlyFigureGeometry,
  countPathOnlyKinds,
  addPathOnlyKindCounts,
  leadingTextByMcid,
  pageBackdropBoxes,
  type Box,
  type PathOnlyFigureText,
} from '../../../../src/services/pdf/path-only-figure-rule';
import { CAPTION_LEAD } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';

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
  describe('a panel: backdrop with prose over it, an icon set on it', () => {
    const backdrop: Box = [50, 500, 400, 620];
    const icon: Box[] = [0, 1, 2, 3, 4, 5].map((k) => [60 + 3 * k, 590, 63 + 3 * k, 610] as Box);
    const prose = [0, 1, 2].map((k) => text([60, 560 - k * 14, 380, 570 - k * 14]));
    const head = (over: Partial<PathOnlyFigureText> = {}) => text([90, 594, 300, 608], { size: 16, glyphs: 15, heading: true, ...over });

    it('judges the icon apart from the backdrop: backdrop-text and icon, decorative', () => {
      const v = classify([backdrop, ...icon], [head(), ...prose]);
      expect(v.clusters.map((c) => c.kind).sort()).toEqual(['backdrop-text', 'icon']);
      expect(v.decorative).toBe(true);
    });

    it('a fill and the stroke around it are one backdrop', () => {
      const v = classify([backdrop, [49, 499, 401, 621], ...icon], [head(), ...prose]);
      expect(v.clusters.filter((c) => c.kind === 'backdrop-text')).toHaveLength(1);
      expect(v.decorative).toBe(true);
    });

    it('a box with no prose over it is not split off', () => {
      const v = classify([backdrop, ...icon], [head()]);
      expect(v.clusters).toHaveLength(1);
    });

    it('a Caption role on the panel\'s own line does not veto it; a caption word does', () => {
      expect(classify([backdrop, ...icon], [head({ caption: true }), ...prose]).decorative).toBe(true);
      const worded = classify([backdrop, ...icon], [head({ caption: true, captionWord: true }), ...prose]);
      expect(worded.decorative).toBe(false);
      expect(worded.vetoes).toContain('caption');
    });

    it('Caption-tagged lines of the panel\'s own, inside its backdrop, do not veto it', () => {
      // The first line runs past the backdrop's right edge, as set text can; most of it is still over the backdrop.
      const tagged = [text([60, 560, 414, 570], { caption: true }), ...prose.slice(1).map((t) => ({ ...t, caption: true }))];
      const v = classify([backdrop, ...icon], [head({ caption: true }), ...tagged]);
      expect(v.vetoes).not.toContain('caption');
      expect(v.decorative).toBe(true);
    });

    it('a Caption outside the backdrop still vetoes the panel', () => {
      const v = classify([backdrop, ...icon], [head(), ...prose, text([50, 470, 300, 480], { caption: true })]);
      expect(v.vetoes).toContain('caption');
      expect(v.decorative).toBe(false);
    });

    it('a lone icon (no backdrop) with a separate Caption below it, no lead word: the Caption vetoes it', () => {
      const v = classify(icon, [head(), text([60, 570, 300, 580], { caption: true })]);
      expect(v.clusters.map((c) => c.kind)).toEqual(['icon']);
      expect(v.vetoes).toContain('caption');
      expect(v.decorative).toBe(false);
      expect(classify(icon, [head()]).decorative).toBe(true);
    });

    it('a Caption role still vetoes a Figure that is not only a panel', () => {
      const v = classify([[100, 300, 160, 360], [100, 300, 101, 400]], [text([100, 280, 300, 290], { caption: true })]);
      expect(v.vetoes).toContain('caption');
    });

    describe('an icon split from its panel: the backdrop is drawn outside the Figure', () => {
      const onPage = (t: PathOnlyFigureText[], pageBackdrops: Box[], paths: Box[] = icon) =>
        classifyPathOnlyFigureGeometry({ paths, text: t, imageFigureBoxes: [], bodySize: BODY, pageBackdrops });
      const tagged = prose.map((t) => ({ ...t, caption: true }));

      it('Caption-tagged panel lines inside the page backdrop that holds the icon do not veto it', () => {
        expect(onPage([head(), ...tagged], []).vetoes).toContain('caption');
        const v = onPage([head(), ...tagged], [backdrop]);
        expect(v.vetoes).not.toContain('caption');
        expect(v).toMatchObject({ decorative: true, kind: 'icon' });
      });

      it('a Caption outside that backdrop still vetoes the icon', () => {
        // Beside the icon, left of the panel's edge.
        const v = onPage([head(), ...prose, text([0, 592, 45, 604], { caption: true, glyphs: 8 })], [backdrop]);
        expect(v.vetoes).toContain('caption');
        expect(v.decorative).toBe(false);
      });

      it('a page-sized background holding the panel is not the icon\'s host: a Caption outside the panel still vetoes it', () => {
        const background: Box = [0, 0, 600, 800];
        const v = onPage([head(), ...prose, text([0, 592, 45, 604], { caption: true, glyphs: 8 })], [background, backdrop]);
        expect(v.vetoes).toContain('caption');
        expect(v.decorative).toBe(false);
        // The panel itself is still the host: its own Caption-tagged lines do not veto it.
        expect(onPage([head(), ...tagged], [background, backdrop])).toMatchObject({ decorative: true, kind: 'icon' });
      });

      it('a caption lead word inside the backdrop still vetoes the icon', () => {
        const v = onPage([head(), { ...prose[0], caption: true, captionWord: true }, ...prose.slice(1)], [backdrop]);
        expect(v.vetoes).toContain('caption');
        expect(v.decorative).toBe(false);
      });

      it('a backdrop beside the icon, not holding it, leaves the Caption veto', () => {
        const beside: Box = [100, 500, 400, 620];
        const v = onPage([head(), ...tagged], [beside]);
        expect(v.vetoes).toContain('caption');
        expect(v.decorative).toBe(false);
      });

      it('only a Figure of icons only uses a page backdrop', () => {
        const line: Box = [60, 520, 380, 521];
        const v = onPage([text([60, 524, 300, 534], { caption: true })], [backdrop], [line]);
        expect(v.clusters.map((c) => c.kind)).toEqual(['rule']);
        expect(v.vetoes).toContain('caption');
      });

      it('pageBackdropBoxes: a path holding a smaller path, with prose mostly inside', () => {
        expect(pageBackdropBoxes([backdrop, ...icon], prose, BODY)).toEqual([backdrop]);
        expect(pageBackdropBoxes([backdrop, ...icon], [head()], BODY)).toEqual([]);
        expect(pageBackdropBoxes([backdrop], prose, BODY)).toEqual([]);
      });
    });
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

describe('leadingTextByMcid', () => {
  it('joins an MCID\'s text across its shows, so a caption word split over two shows reads whole', () => {
    const lead = leadingTextByMcid([
      { kind: 'text', mcid: 4, raw: 'F' },
      { kind: 'path', mcid: 4 },
      { kind: 'text', mcid: 5, raw: 'Aaaa' },
      { kind: 'text', mcid: 4, raw: 'igure 2 ' },
      { kind: 'text', mcid: null, raw: 'x' },
    ]);
    expect(lead.get(4)).toBe('Figure 2 ');
    expect(CAPTION_LEAD.test(lead.get(4)!)).toBe(true);
    expect(CAPTION_LEAD.test(lead.get(5)!)).toBe(false);
  });

  it('keeps only the opening bytes', () => {
    const lead = leadingTextByMcid(Array.from({ length: 40 }, () => ({ kind: 'text', mcid: 1, raw: 'abcd' })));
    expect(lead.get(1)!.length).toBe(64);
  });
});
