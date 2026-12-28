/**
 * Line moves (Td, TD, T*, ' and ") are in text space: each goes through the
 * current text line matrix, so under a scaled Tm a move of 1.2 units is
 * 12 points on the page. All three MCID/byte-range readers must agree with
 * locateTaggedPlacements, which already followed this rule.
 */
import { describe, it, expect } from 'vitest';
import {
  locateMcidBoundingBoxes,
  locateMcidTextBaselines,
  locateByteRangeBoundingBox,
  locateTaggedPlacements,
  tokenizeContent,
} from '../../../../src/services/pdf/mcid-bounding-box';

const textYs = (content: string): number[] =>
  locateTaggedPlacements(content, () => false).filter((p) => p.kind === 'text').map((p) => p.minY);

describe('line moves under a scaled text matrix', () => {
  it('scales Td by the text matrix, so a three-line block spans its real height', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 50 700 Tm (A)Tj 0 -1.2 Td (B)Tj 0 -1.2 Td (C)Tj ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box?.minX).toBeCloseTo(50);
    expect(box?.maxY).toBeCloseTo(700);
    expect(box?.minY).toBeCloseTo(676);
  });

  it('applies Td x moves through the matrix too', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 50 700 Tm (A)Tj 3 0 Td (B)Tj ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box?.minX).toBeCloseTo(50);
    expect(box?.maxX).toBeCloseTo(80);
  });

  it('places a later element by the scaled moves before it in the same text block', () => {
    const content =
      'BT 11 0 0 11 74 700 Tm ' +
      '<</MCID 1>>BDC (A)Tj EMC ' +
      '0 -10 Td <</MCID 2>>BDC (B)Tj 0 -1 Td (C)Tj EMC ET';

    const boxes = locateMcidBoundingBoxes(content, new Set([1, 2]), { allowSinglePointBoxes: true });

    expect(boxes.get(1)?.maxY).toBeCloseTo(700);
    expect(boxes.get(2)?.maxY).toBeCloseTo(590);
    expect(boxes.get(2)?.minY).toBeCloseTo(579);
  });

  it('TD sets the leading that a later T* uses, both scaled', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 0 500 Tm (A)Tj 0 -2 TD (B)Tj T* (C)Tj ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box?.maxY).toBeCloseTo(500);
    expect(box?.minY).toBeCloseTo(460);
  });

  it("TL, then ' and \" move to the next line before they show", () => {
    const content = '<</MCID 1>>BDC BT 1.5 TL 10 0 0 10 0 500 Tm (A)Tj (B)\' 0 0 (C)" ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box?.maxY).toBeCloseTo(500);
    expect(box?.minY).toBeCloseTo(470);
  });

  it('BT resets the line matrix but keeps the leading', () => {
    const content =
      '<</MCID 1>>BDC BT 2 TL 10 0 0 10 0 500 Tm (A)Tj ET ' +
      'BT 0 300 Td (B)Tj T* (C)Tj ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box?.maxY).toBeCloseTo(500);
    expect(box?.minY).toBeCloseTo(298);
  });

  it('still applies the CTM after the text matrix', () => {
    const content = '<</MCID 1>>BDC q 1 0 0 1 100 0 cm BT 10 0 0 10 0 500 Tm (A)Tj 0 -1 Td (B)Tj ET Q EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box).toEqual({ minX: 100, minY: 490, maxX: 100, maxY: 500 });
  });

  it('gives one scaled baseline per line', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 50 700 Tm (A)Tj 0 -1.2 Td (B)Tj T* (C)Tj ET EMC';

    const ys = locateMcidTextBaselines(content, new Set([1])).get(1) ?? [];

    expect(ys).toHaveLength(3);
    expect(ys[0]).toBeCloseTo(700);
    expect(ys[1]).toBeCloseTo(688);
    // No TL or TD set a leading, so T* stays on the line.
    expect(ys[2]).toBeCloseTo(688);
  });

  it('scales line moves in a byte range the same way', () => {
    const content = 'BT 10 0 0 10 50 700 Tm (A)Tj 0 -1.2 Td (B)Tj 0 -1.2 Td (C)Tj ET';

    const box = locateByteRangeBoundingBox(content, { start: 0, end: content.length });

    expect(box?.maxY).toBeCloseTo(700);
    expect(box?.minY).toBeCloseTo(676);
  });

  it('agrees with locateTaggedPlacements on every line', () => {
    const content =
      '<</MCID 1>>BDC q 1 0 0 1 20 30 cm BT 1.4 TL 11 0 0 11 74 600 Tm (A)Tj ' +
      '0 -1.2 Td (B)Tj 2 -1 TD (C)Tj T* (D)Tj (E)\' ET Q EMC';

    const expected = textYs(content);
    const ys = locateMcidTextBaselines(content, new Set([1])).get(1) ?? [];
    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(ys).toHaveLength(expected.length);
    ys.forEach((y, i) => expect(y).toBeCloseTo(expected[i]));
    expect(box?.minY).toBeCloseTo(Math.min(...expected));
    expect(box?.maxY).toBeCloseTo(Math.max(...expected));
  });

  it('restores the leading on Q: a finished q/Q block does not move later lines', () => {
    for (const leading of [12, 20]) {
      const content = `q BT ${leading} TL ET Q <</MCID 1>>BDC BT 1 0 0 1 50 700 Tm (A)Tj T* (B)Tj ET EMC`;

      expect(locateMcidTextBaselines(content, new Set([1])).get(1)).toEqual([700, 700]);
      expect(locateMcidBoundingBoxes(content, new Set([1]), { allowSinglePointBoxes: true }).get(1)).toEqual({ minX: 50, minY: 700, maxX: 50, maxY: 700 });
      const range = { start: content.indexOf('BT 1 0'), end: content.length };
      expect(locateByteRangeBoundingBox(content, range)?.minY).toBeCloseTo(700);
    }
  });

  it('keeps a leading set outside q/Q, and the line matrix across Q', () => {
    const content = '<</MCID 1>>BDC BT 14 TL 1 0 0 1 50 700 Tm (A)Tj q Q T* (B)Tj ET EMC';

    expect(locateMcidTextBaselines(content, new Set([1])).get(1)).toEqual([700, 686]);
  });

  it('skips comments among Tm operands', () => {
    const content = '<</MCID 1>>BDC BT 1 0 0 1 % a comment\n50 700 Tm (A)Tj 0 -12 Td (B)Tj ET EMC';

    expect(locateMcidTextBaselines(content, new Set([1])).get(1)).toEqual([700, 688]);
    expect(locateMcidBoundingBoxes(content, new Set([1])).get(1)).toEqual({ minX: 50, minY: 688, maxX: 50, maxY: 700 });
    const box = locateByteRangeBoundingBox(content, { start: 0, end: content.length });
    expect(box?.minX).toBeCloseTo(50);
    expect(box?.minY).toBeCloseTo(688);
  });

  it('skips a comment late in the operands, so the scaled move stays 12 points', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 50 %n\n700 Tm (A)Tj 0 -1.2 Td (B)Tj ET EMC';

    expect(locateMcidBoundingBoxes(content, new Set([1])).get(1)).toEqual({ minX: 50, minY: 688, maxX: 50, maxY: 700 });
  });

  it('skips comments in caller-supplied tokens too', () => {
    const content = '<</MCID 1>>BDC BT 10 0 0 10 50 %n\n700 Tm (A)Tj 0 -1.2 Td (B)Tj ET EMC';
    const tokens = tokenizeContent(content);
    expect(tokens.some((t) => t.t === 'c')).toBe(true);

    expect(locateMcidBoundingBoxes(content, new Set([1]), { tokens }).get(1)).toEqual({ minX: 50, minY: 688, maxX: 50, maxY: 700 });
    const ys = locateMcidTextBaselines(content, new Set([1]), { tokens }).get(1) ?? [];
    ys.forEach((y, i) => expect(y).toBeCloseTo([700, 688][i]));
  });

  it('is unchanged for an unscaled text matrix', () => {
    const content = '<</MCID 1>>BDC BT 1 0 0 1 50 700 Tm (A)Tj 0 -12 Td (B)Tj ET EMC';

    const box = locateMcidBoundingBoxes(content, new Set([1])).get(1);

    expect(box).toEqual({ minX: 50, minY: 688, maxX: 50, maxY: 700 });
  });
});
