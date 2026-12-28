/**
 * buildLabelLongDescription: a long description laid out from a figure's own
 * labels, with no AI call. Labels are neutral letters and shapes.
 */
import { describe, it, expect } from 'vitest';
import {
  buildLabelLongDescription,
  radialLayout,
  rowLayout,
  type LabelPiece,
} from '../../../../src/services/pdf/alt-label-long-description';

const at = (text: string, x: number, y: number): LabelPiece => ({ text, x, y, width: 0, height: 0 });

describe('buildLabelLongDescription', () => {
  it('reads a figure arranged around a centre as the centre, then clockwise from the top', () => {
    const pieces = [at('Left', 200, 300), at('Hub', 300, 300), at('Bottom', 300, 400), at('Top', 300, 200), at('Right', 400, 300)];

    expect(buildLabelLongDescription(pieces, 1000)).toBe('Centre: Hub. Around it, clockwise from the top: Top; Right; Bottom; Left.');
  });

  it('reads anything else by rows, top to bottom, each row left to right', () => {
    const pieces = [at('D', 100, 200), at('C', 300, 100), at('A', 100, 100), at('B', 200, 101)];

    expect(buildLabelLongDescription(pieces, 1000)).toBe('Labels, top to bottom: A, B, C; D.');
  });

  it('is not radial when the labels around the middle sit in fewer than three quarters', () => {
    // Two up and to the left, one down and to the right: only two quarters.
    const pieces = [at('Hub', 300, 300), at('P', 200, 200), at('Q', 210, 200), at('R', 400, 400)];

    expect(radialLayout(pieces)).toBeNull();
    expect(buildLabelLongDescription(pieces, 1000)).toMatch(/^Labels, top to bottom: /);
  });

  it('needs at least three distinct labels', () => {
    expect(buildLabelLongDescription([at('A', 0, 0), at('B', 10, 0)], 1000)).toBeNull();
    expect(buildLabelLongDescription([at('A', 0, 0), at('a', 0, 50), at('B', 10, 0)], 1000)).toBeNull();
    expect(buildLabelLongDescription([at('  ', 0, 0), at('A', 0, 50), at('B', 10, 0)], 1000)).toBeNull();
  });

  it('drops whole rows from the end to stay within the limit, never cutting a label', () => {
    const pieces = [at('Alpha', 0, 0), at('Beta', 0, 20), at('Gamma', 0, 40), at('Delta', 0, 60)];

    const text = buildLabelLongDescription(pieces, 45);

    expect(text).toBe('Labels, top to bottom: Alpha; Beta; Gamma.');
    expect(text!.length).toBeLessThanOrEqual(45);
  });

  it('collapses whitespace in a label', () => {
    const pieces = [at('First  \n label', 0, 0), at('Second', 0, 20), at('Third', 0, 40)];

    expect(buildLabelLongDescription(pieces, 1000)).toBe('Labels, top to bottom: First label; Second; Third.');
  });
});

describe('rowLayout', () => {
  it('groups labels whose tops are within 6 points into one row', () => {
    const rows = rowLayout([at('B', 50, 104), at('A', 10, 100), at('C', 10, 120)]);

    expect(rows.map((r) => r.map((p) => p.text))).toEqual([['A', 'B'], ['C']]);
  });
});
