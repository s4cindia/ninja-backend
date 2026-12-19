/**
 * Inline image data (BI <dict> ID <data> EI) is image samples, not content:
 * the contrast walkers must not read operator-like bytes in it, and a `(`
 * byte in it must not swallow the operators after the image.
 */
import { describe, it, expect } from 'vitest';
import {
  fillColorStateOpsAt,
  fillColorKeysAtPaintOps,
  textShowOpStarts,
} from '../../../../src/services/pdf/contrast-content-stream';

describe('inline image data is skipped by the contrast content-stream walkers', () => {
  it('ignores operator-like bytes (a colour op, Q, Tj) inside the image data', () => {
    const content = '0.2 g\nBI /W 3 /H 1 /CS /G /BPC 8 ID \n\u0000 Q 1 0 0 rg Tj \u00ff\nEI\nBT (a) Tj ET';
    const show = content.indexOf('(a) Tj') + '(a) '.length;
    expect(textShowOpStarts(content)).toEqual([show]);
    expect(fillColorStateOpsAt(content, show)).toBe('0.2 g');
  });

  it('does not let a ( byte in the image data swallow the operators after it', () => {
    const content = 'BI /W 1 /H 1 /CS /G /BPC 8 ID \n(\u0001\nEI\nBT 1 0 0 rg (a) Tj ET';
    const show = content.indexOf('(a) Tj') + '(a) '.length;
    expect(textShowOpStarts(content)).toEqual([show]);
    expect(fillColorStateOpsAt(content, show)).toBe('1 0 0 rg');
    expect(fillColorKeysAtPaintOps(content)).toEqual([{ start: show, key: 'rgb:1.000,0.000,0.000' }]);
  });

  it('finds ID after a dictionary with a bare keyword (/IM true)', () => {
    const content = '0.5 g\nBI /W 8 /H 1 /IM true ID \n 0 g Tj \nEI\n(a) Tj';
    const show = content.indexOf('(a) Tj') + '(a) '.length;
    expect(textShowOpStarts(content)).toEqual([show]);
    expect(fillColorStateOpsAt(content, show)).toBe('0.5 g');
  });

  it('reads content after several inline images', () => {
    const img = 'BI /W 1 /H 1 /CS /G /BPC 8 ID \n( rg\nEI\n';
    const content = `0.3 g ${img}(a) Tj ${img}0.7 g ${img}(b) Tj`;
    expect(textShowOpStarts(content)).toHaveLength(2);
    expect(fillColorStateOpsAt(content, content.indexOf('(b) Tj') + 4)).toBe('0.7 g');
  });
});
