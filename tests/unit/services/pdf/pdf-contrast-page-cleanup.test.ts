/**
 * Regression coverage for a real production incident: T2.pdf (377
 * pages) OOM-killed the ECS task (exit 137, "OutOfMemoryError: container
 * killed due to memory usage") during PdfContrastValidator's per-page render
 * loop -- see maxContrastPages' doc comment in pdf.config.ts for the full
 * incident. Fixed primarily by bumping the ECS task's memory (an infra
 * change, not testable here), plus calling pdfjsPage.cleanup() after every
 * page to release pdfjs-dist's own internal per-page render caches instead
 * of leaving that entirely to GC timing.
 *
 * Item 4 of the 2026-12-02 build sequence moved this render off the main
 * thread onto a worker_threads pool, replacing the old private
 * renderPageForContrast(pdfjsDoc, pdfLibDoc, page) -- which took the
 * already-shared, already-live pdfjs/pd-lib documents as injectable
 * parameters -- with renderPageForContrastFromBuffer(buffer, page), which
 * builds its own fresh pdfjs document internally (so it has no shared
 * state to inject a fake into via parameters). These tests exercise it the
 * same way color-contrast-verification.test.ts's own destroy()-safety
 * suite does: mocking pdfjs-dist's getDocument itself to return a
 * controllable fake document/page, with no real rendering.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { renderPageForContrastFromBuffer } from '../../../../src/services/pdf/validators/pdf-contrast.validator';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>();
  return { ...actual, getDocument: vi.fn() };
});

function buildFakePage(overrides: Record<string, unknown> = {}) {
  return {
    getViewport: () => ({ width: 10, height: 10, transform: [1, 0, 0, -1, 0, 10] }),
    render: () => ({ promise: Promise.resolve() }),
    getTextContent: async () => ({ items: [], styles: {} }),
    cleanup: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function mockFakeDocument(fakePage: ReturnType<typeof buildFakePage>, destroy = vi.fn().mockResolvedValue(undefined)) {
  const fakeDoc = { getPage: vi.fn().mockResolvedValue(fakePage), destroy };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(pdfjsLib.getDocument).mockReturnValue({ promise: Promise.resolve(fakeDoc) } as any);
  return fakeDoc;
}

const FAKE_PAGE_INFO = { pageNumber: 1 } as PdfParseResult['pages'][0];
// renderPageForContrastFromBuffer also decodes the single-page buffer's raw
// content stream (for the clip-exclusion check) via pd-lib's own
// PDFDocument.load, independent of the mocked pdfjs-dist above --
// unrelated to this file's own cleanup-contract tests. That decode already
// swallows a parse failure and returns null (contentStream), so a buffer
// that isn't a real PDF at all is enough: it exercises that failure path
// safely without needing a real single-page PDF.
const FAKE_BUFFER = Buffer.from('not a real pdf');

describe('PdfContrastValidator -- per-page pdfjs cleanup (renderPageForContrastFromBuffer)', () => {
  beforeEach(() => {
    vi.mocked(pdfjsLib.getDocument).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls pdfjsPage.cleanup() after successfully processing a page', async () => {
    const fakePage = buildFakePage();
    mockFakeDocument(fakePage);

    const rendered = await renderPageForContrastFromBuffer(FAKE_BUFFER, FAKE_PAGE_INFO);

    // No text items on this fake page, so nothing for Stage B to score --
    // the real assertion here is the cleanup contract below.
    expect(rendered.textItems).toEqual([]);
    expect(fakePage.cleanup).toHaveBeenCalledTimes(1);
  });

  it('still calls pdfjsPage.cleanup() when page processing throws, and re-throws the real error', async () => {
    const fakePage = buildFakePage({
      getTextContent: async () => {
        throw new Error('pdfjs internal render failure');
      },
    });
    mockFakeDocument(fakePage);

    await expect(renderPageForContrastFromBuffer(FAKE_BUFFER, FAKE_PAGE_INFO)).rejects.toThrow(
      'pdfjs internal render failure'
    );
    expect(fakePage.cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not let a cleanup() failure mask a successful page result', async () => {
    const fakePage = buildFakePage({
      cleanup: vi.fn().mockRejectedValue(new Error('cleanup exploded')),
    });
    mockFakeDocument(fakePage);

    // Resolves normally (empty text items) -- the cleanup failure must not
    // propagate or replace this result.
    await expect(renderPageForContrastFromBuffer(FAKE_BUFFER, FAKE_PAGE_INFO)).resolves.toMatchObject({
      textItems: [],
    });
  });

  it('does not let a cleanup() failure mask a real error from page processing either', async () => {
    const fakePage = buildFakePage({
      getTextContent: async () => {
        throw new Error('pdfjs internal render failure');
      },
      cleanup: vi.fn().mockRejectedValue(new Error('cleanup exploded')),
    });
    mockFakeDocument(fakePage);

    // The ORIGINAL error must win -- not the cleanup failure.
    await expect(renderPageForContrastFromBuffer(FAKE_BUFFER, FAKE_PAGE_INFO)).rejects.toThrow(
      'pdfjs internal render failure'
    );
  });

  it('does not let a pdfjsDoc.destroy() failure mask a successful page result', async () => {
    const fakePage = buildFakePage();
    mockFakeDocument(fakePage, vi.fn().mockRejectedValue(new Error('destroy exploded')));

    await expect(renderPageForContrastFromBuffer(FAKE_BUFFER, FAKE_PAGE_INFO)).resolves.toMatchObject({
      textItems: [],
    });
  });
});
