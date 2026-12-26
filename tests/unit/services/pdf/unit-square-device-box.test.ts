/**
 * unitSquareDeviceBox: where the unit square (an image's drawing area) lands under a CTM, from all four transformed
 * corners, so mirrored and rotated placements get their real box. Synthetic transforms only.
 */
import { describe, it, expect } from 'vitest';
import { unitSquareDeviceBox } from '../../../../src/services/pdf/mcid-bounding-box';

describe('unitSquareDeviceBox', () => {
  it('boxes an upright placement from its origin and scale', () => {
    expect(unitSquareDeviceBox({ a: 100, b: 0, c: 0, d: 80, e: 200, f: 400 })).toEqual({ minX: 200, minY: 400, maxX: 300, maxY: 480 });
  });

  it('boxes a horizontally mirrored placement on the left of its origin', () => {
    // a = -100: the image runs from x 300 back to x 200.
    expect(unitSquareDeviceBox({ a: -100, b: 0, c: 0, d: 80, e: 300, f: 400 })).toEqual({ minX: 200, minY: 400, maxX: 300, maxY: 480 });
  });

  it('boxes a vertically mirrored placement below its origin', () => {
    // d = -80: the image runs from y 480 down to y 400.
    expect(unitSquareDeviceBox({ a: 100, b: 0, c: 0, d: -80, e: 200, f: 480 })).toEqual({ minX: 200, minY: 400, maxX: 300, maxY: 480 });
  });

  it('boxes a placement rotated 90 degrees from all four corners', () => {
    // (1,0) maps to (200, 500) and (0,1) to (120, 400): x runs 120..200, y 400..500.
    expect(unitSquareDeviceBox({ a: 0, b: 100, c: -80, d: 0, e: 200, f: 400 })).toEqual({ minX: 120, minY: 400, maxX: 200, maxY: 500 });
  });
});
