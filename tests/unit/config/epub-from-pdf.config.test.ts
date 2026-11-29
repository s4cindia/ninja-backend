import { describe, it, expect, afterEach } from 'vitest';
import { boundedNumberEnv, epubFromPdfConfig } from '../../../src/config/epub-from-pdf.config';

const NAME = 'EPUB_TEST_BOUNDED_NUMBER';

describe('epub-from-pdf config', () => {
  afterEach(() => { delete process.env[NAME]; });

  it('defaults the figure render scale to 2x and records JPEG quality 85', () => {
    expect(epubFromPdfConfig.figureRenderScale).toBe(2);
    expect(epubFromPdfConfig.figureJpegQuality).toBe(85);
  });

  it('reads a number within its range, including decimals', () => {
    process.env[NAME] = ' 3.5 ';
    expect(boundedNumberEnv(NAME, 2, 1, 4)).toBe(3.5);
  });

  it('falls back when unset or blank', () => {
    expect(boundedNumberEnv(NAME, 2, 1, 4)).toBe(2);
    process.env[NAME] = '';
    expect(boundedNumberEnv(NAME, 2, 1, 4)).toBe(2);
  });

  it('fails fast on a malformed or out-of-range value', () => {
    process.env[NAME] = 'abc';
    expect(() => boundedNumberEnv(NAME, 2, 1, 4)).toThrow(/must be a number from 1 to 4/);
    process.env[NAME] = '8';
    expect(() => boundedNumberEnv(NAME, 2, 1, 4)).toThrow(/Invalid EPUB_TEST_BOUNDED_NUMBER/);
  });
});
