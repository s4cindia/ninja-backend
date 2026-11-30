import { describe, it, expect, afterEach, vi } from 'vitest';
import { boundedNumberEnv, epubFromPdfConfig } from '../../../src/config/epub-from-pdf.config';

const NAME = 'EPUB_TEST_BOUNDED_NUMBER';

describe('epub-from-pdf config', () => {
  afterEach(() => { delete process.env[NAME]; });

  it('defaults the figure render scale to 2x and records JPEG quality 85', () => {
    expect(epubFromPdfConfig.figureRenderScale).toBe(2);
    expect(epubFromPdfConfig.figureJpegQuality).toBe(85);
  });

  it('abandons a running build after 30 minutes by default, or EPUB_BUILD_ABANDON_MINUTES (10-240)', async () => {
    expect(epubFromPdfConfig.buildAbandonAfterMinutes).toBe(30);
    try {
      process.env.EPUB_BUILD_ABANDON_MINUTES = '45';
      vi.resetModules();
      const reloaded = await import('../../../src/config/epub-from-pdf.config');
      expect(reloaded.epubFromPdfConfig.buildAbandonAfterMinutes).toBe(45);
      process.env.EPUB_BUILD_ABANDON_MINUTES = '5';
      vi.resetModules();
      await expect(import('../../../src/config/epub-from-pdf.config')).rejects.toThrow(/EPUB_BUILD_ABANDON_MINUTES/);
    } finally {
      delete process.env.EPUB_BUILD_ABANDON_MINUTES;
      vi.resetModules();
    }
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
