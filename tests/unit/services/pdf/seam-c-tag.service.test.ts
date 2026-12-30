import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, StandardFonts, PDFName, PDFDict, rgb } from 'pdf-lib';
import { SeamCTagService, type SeamCDeps } from '../../../../src/services/pdf/seam-c-tag.service';

const H = 600;
async function makeUntaggedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([450, H]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Heading', { x: 50, y: 558, size: 16, font });   // baseline in [550,570]
  page.drawText('Body paragraph.', { x: 50, y: 520, size: 12, font }); // baseline in [510,530]
  return Buffer.from(await doc.save());
}

// zones the (mocked) detector returns — bands chosen to contain the baselines above
const DETECT_RESPONSE = {
  zones: [
    { page: 1, bbox: { x: 50, y: 30, w: 400, h: 20 }, label: 'section-header' }, // band [550,570]
    { page: 1, bbox: { x: 50, y: 70, w: 400, h: 20 }, label: 'paragraph' },      // band [510,530]
  ],
};

function mockDeps(overrides: Partial<SeamCDeps> = {}): SeamCDeps {
  return {
    ensureUp: vi.fn(async () => 'mock-lease-id'),
    touchIdle: vi.fn(),
    detect: vi.fn(async () => DETECT_RESPONSE),
    uploadTemp: vi.fn(async () => 's3://bucket/seam-c-temp/job.pdf'),
    deleteTemp: vi.fn(async () => {}),
    cacheLookup: vi.fn(async () => ({ hit: false, cacheKeyPrefix: 'default-key' })),
    cacheStore: vi.fn(async () => ({ outcome: 'stored' as const, cacheKeyPrefix: 'default-key' })),
    ...overrides,
  };
}

describe('SeamCTagService.tagPdf', () => {
  const svc = new SeamCTagService();

  it('detects → builds a StructTree and returns an Adobe-shaped result', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps();
    const res = await svc.tagPdf(buf, 'job1', undefined, deps);

    expect(res.source).toBe('seam-c');
    expect(res.reportBuffer).toBeNull();
    expect(res.wordBuffer).toBeNull();
    expect(res.parsedFlags).toEqual([]);
    expect(res.buildResult.elements).toBeGreaterThan(0);
    expect(res.buildResult.mcids).toBeGreaterThan(0);

    // elementCounts is a real per-zone-type tally from the detector's own
    // classification, keyed by canonical zone type (not Adobe's shape)
    expect(res.elementCounts).toEqual({ 'section-header': 1, paragraph: 1 });

    // the returned buffer is a genuinely tagged PDF
    const reloaded = await PDFDocument.load(res.taggedPdfBuffer);
    expect(reloaded.catalog.get(PDFName.of('StructTreeRoot'))).toBeTruthy();
    expect(reloaded.catalog.get(PDFName.of('MarkInfo'))).toBeTruthy();

    // lifecycle: scaled the GPU up, staged+cleaned a temp object, re-armed idle
    expect(deps.ensureUp).toHaveBeenCalledOnce();
    expect(deps.uploadTemp).toHaveBeenCalledOnce();
    expect(deps.detect).toHaveBeenCalledWith('s3://bucket/seam-c-temp/job.pdf', 'job1');
    expect(deps.deleteTemp).toHaveBeenCalledWith('s3://bucket/seam-c-temp/job.pdf');
    expect(deps.touchIdle).toHaveBeenCalledOnce();
  });

  /**
   * A labelled diagram: a figure zone whose drawing (a box and a diagonal) is
   * painted on the page and whose labels are text, `size` pt, over the same
   * page as makeUntaggedPdf's heading and body line.
   */
  async function labelledDiagramPdf(size: number, drawing: boolean | 'upright' | 'background'): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([450, H]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Heading', { x: 50, y: 558, size: 16, font });
    for (let k = 0; k < 6; k++) page.drawText('Body paragraph line of text.', { x: 50, y: 520 - k * 14, size: 12, font });
    for (let k = 0; k < 3; k++) page.drawText('label aaaa bbbb cccc dddd', { x: 60, y: 380 - k * 30, size, font });
    if (drawing === true) {
      page.drawRectangle({ x: 55, y: 300, width: 150, height: 95, borderWidth: 1 });
      page.drawLine({ start: { x: 205, y: 390 }, end: { x: 380, y: 305 }, thickness: 1 });
    } else if (drawing === 'upright') {
      // Table-like layout only: a shaded cell, rules across and a rule down.
      page.drawRectangle({ x: 55, y: 372, width: 150, height: 20, color: rgb(0.9, 0.9, 0.9) });
      for (const y of [340, 310]) page.drawLine({ start: { x: 55, y }, end: { x: 205, y }, thickness: 0.5 });
      page.drawLine({ start: { x: 210, y: 300 }, end: { x: 210, y: 395 }, thickness: 0.5 });
    } else if (drawing === 'background') {
      // A decorative curve behind the box, most of it outside it.
      page.drawEllipse({ x: 220, y: 330, xScale: 230, yScale: 200, color: rgb(1, 0.95, 0.7) });
    }
    return Buffer.from(await doc.save());
  }
  const diagramDeps = (): SeamCDeps => mockDeps({
    detect: vi.fn(async () => ({
      zones: [
        DETECT_RESPONSE.zones[0],
        { page: 1, bbox: { x: 45, y: 70, w: 360, h: 90 }, label: 'paragraph' },
        { page: 1, bbox: { x: 50, y: 200, w: 340, h: 102 }, label: 'figure' },
      ],
    })),
  });
  const tagsIn = (pdf: Buffer): Promise<string[]> => PDFDocument.load(pdf).then((d) =>
    d.context.enumerateIndirectObjects().map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of('S')) !== undefined && o.get(PDFName.of('Type'))?.toString() !== '/StructTreeRoot').map((o) => o.get(PDFName.of('S'))!.toString()));

  it('keeps a labelled diagram a Figure when its labels are a 60+ character text block (the text-only-figure pass sees the drawing)', async () => {
    const res = await svc.tagPdf(await labelledDiagramPdf(8, true), 'job-d1', undefined, diagramDeps());
    expect(res.buildResult.figuresWithDrawings).toBe(1);
    expect(await tagsIn(res.taggedPdfBuffer)).toContain('/Figure');
  });

  it('keeps a labelled diagram a Figure when its labels are set in the body size (the body-prose retag sees the drawing)', async () => {
    const res = await svc.tagPdf(await labelledDiagramPdf(12, true), 'job-d2', undefined, diagramDeps());
    expect(res.buildResult.proseFigures).toBe(0);
    expect(await tagsIn(res.taggedPdfBuffer)).toContain('/Figure');
  });

  it('still tags the same labels P when nothing is drawn under them', async () => {
    const res = await svc.tagPdf(await labelledDiagramPdf(8, false), 'job-d3', undefined, diagramDeps());
    expect(res.buildResult.figuresWithDrawings ?? 0).toBe(0);
    expect(await tagsIn(res.taggedPdfBuffer)).not.toContain('/Figure');
  });

  it('still tags the labels P when the only paths are upright layout (a shaded cell and rules)', async () => {
    const res = await svc.tagPdf(await labelledDiagramPdf(8, 'upright'), 'job-d4', undefined, diagramDeps());
    expect(res.buildResult.figuresWithDrawings ?? 0).toBe(0);
    expect(await tagsIn(res.taggedPdfBuffer)).not.toContain('/Figure');
  });

  it('still tags the labels P when the only drawing is a background mostly outside the figure box', async () => {
    const res = await svc.tagPdf(await labelledDiagramPdf(8, 'background'), 'job-d5', undefined, diagramDeps());
    expect(res.buildResult.figuresWithDrawings ?? 0).toBe(0);
    expect(await tagsIn(res.taggedPdfBuffer)).not.toContain('/Figure');
  });

  it('does not count a figure zone the struct-tree builder dropped for having no bound content', async () => {
    // Real incident (X3 title page): the detector flagged a "figure" zone
    // over blank page space (no text/image there). struct-tree-builder.ts
    // correctly drops it from the tree, but elementCounts must not still
    // report it -- that would over-count zones that were never actually
    // tagged as structure.
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({
      detect: vi.fn(async () => ({
        zones: [
          ...DETECT_RESPONSE.zones,
          { page: 1, bbox: { x: 50, y: 300, w: 400, h: 20 }, label: 'figure' }, // blank region
        ],
      })),
    });
    const res = await svc.tagPdf(buf, 'job4', undefined, deps);

    expect(res.elementCounts).toEqual({ 'section-header': 1, paragraph: 1 });
    expect(res.elementCounts.figure).toBeUndefined();
  });

  it('throws SEAM_C_NO_ZONES when the detector returns nothing (temp still cleaned)', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({ detect: vi.fn(async () => ({ zones: [] })) });
    await expect(svc.tagPdf(buf, 'job2', undefined, deps)).rejects.toThrow(/SEAM_C_NO_ZONES/);
    expect(deps.deleteTemp).toHaveBeenCalledOnce();
    expect(deps.touchIdle).toHaveBeenCalledOnce();
  });

  it('cleans up the temp object and re-arms idle even if detection throws', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({ detect: vi.fn(async () => { throw new Error('YOLO_TIMEOUT'); }) });
    await expect(svc.tagPdf(buf, 'job3', undefined, deps)).rejects.toThrow(/YOLO_TIMEOUT/);
    expect(deps.deleteTemp).toHaveBeenCalledOnce();
    expect(deps.touchIdle).toHaveBeenCalledOnce();
  });
});

describe('SeamCTagService.tagPdf -- zone-detection cache', () => {
  // Real bug this closes (2026-11-26, see git log): the SAME source PDF,
  // detected by the SAME model/params, produced a DIFFERENT Figure count
  // across two full-pipeline runs of the identical commit -- GPU inference
  // has no determinism guarantee by default. A cache HIT must skip the GPU
  // path entirely (not just return faster) -- see ensureUp/uploadTemp/
  // detect/deleteTemp/touchIdle's own lifecycle assertions below.
  const svc = new SeamCTagService();

  it('is never consulted when no tenantId is provided (caching is strictly opt-in)', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps();
    await svc.tagPdf(buf, 'job5', undefined, deps);
    expect(deps.cacheLookup).not.toHaveBeenCalled();
    expect(deps.cacheStore).not.toHaveBeenCalled();
    expect(deps.detect).toHaveBeenCalledOnce();
  });

  /**
   * Verified this test fails (ensureUp/detect/etc. still get called) against
   * a version of tagPdf with the cache-hit branch removed (always falls
   * through to detection), before confirming it passes against the real
   * hit-skips-the-GPU-path behavior.
   */
  it('on a cache hit, uses the cached zones, skips the entire GPU lifecycle, and reports outcome "hit"', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({ cacheLookup: vi.fn(async () => ({ hit: true, cacheKeyPrefix: 'abc123', zones: DETECT_RESPONSE.zones })) });

    const res = await svc.tagPdf(buf, 'job6', 'tenant-1', deps);

    expect(res.elementCounts).toEqual({ 'section-header': 1, paragraph: 1 });
    expect(res.zoneDetectionCache).toEqual({ outcome: 'hit', cacheKeyPrefix: 'abc123' });
    expect(deps.cacheLookup).toHaveBeenCalledWith('tenant-1', buf);
    expect(deps.ensureUp).not.toHaveBeenCalled();
    expect(deps.uploadTemp).not.toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
    expect(deps.deleteTemp).not.toHaveBeenCalled();
    expect(deps.touchIdle).not.toHaveBeenCalled();
    expect(deps.cacheStore).not.toHaveBeenCalled();
  });

  it('on a cache miss, detects normally, stores the result under the same tenantId, and reports the stored key', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({
      cacheLookup: vi.fn(async () => ({ hit: false, cacheKeyPrefix: 'miss-key' })),
      detect: vi.fn(async () => ({ ...DETECT_RESPONSE, modelInfo: { weightsSha256: 'sha-of-weights' } })),
      cacheStore: vi.fn(async () => ({ outcome: 'stored' as const, cacheKeyPrefix: 'stored-key' })),
    });

    const res = await svc.tagPdf(buf, 'job7', 'tenant-1', deps);

    expect(deps.cacheLookup).toHaveBeenCalledWith('tenant-1', buf);
    expect(deps.ensureUp).toHaveBeenCalledOnce();
    expect(deps.detect).toHaveBeenCalledOnce();
    expect(deps.cacheStore).toHaveBeenCalledWith('tenant-1', buf, DETECT_RESPONSE.zones, 'sha-of-weights');
    expect(res.zoneDetectionCache).toEqual({ outcome: 'miss', cacheKeyPrefix: 'stored-key' });
  });

  it('keys the cache by cacheKeyBuffer when given: a stripped copy reuses the original\'s cached detection, with no detector call', async () => {
    const buf = await makeUntaggedPdf();
    const original = Buffer.concat([buf, Buffer.from('\n% original bytes differ\n')]);
    const deps = mockDeps({
      cacheLookup: vi.fn(async (_t: string, key: Buffer) => (key === original
        ? { hit: true, cacheKeyPrefix: 'orig-key', zones: DETECT_RESPONSE.zones }
        : { hit: false, cacheKeyPrefix: 'stripped-key' })),
    });

    const res = await svc.tagPdf(buf, 'job7b', 'tenant-1', deps, { cacheKeyBuffer: original });

    expect(deps.cacheLookup).toHaveBeenCalledWith('tenant-1', original);
    expect(res.zoneDetectionCache).toEqual({ outcome: 'hit', cacheKeyPrefix: 'orig-key' });
    expect(deps.ensureUp).not.toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
  });

  it('stores a fresh detection under cacheKeyBuffer when given', async () => {
    const buf = await makeUntaggedPdf();
    const original = Buffer.concat([buf, Buffer.from('\n% original bytes differ\n')]);
    const deps = mockDeps({ detect: vi.fn(async () => ({ ...DETECT_RESPONSE, modelInfo: { weightsSha256: 'w' } })) });

    await svc.tagPdf(buf, 'job7c', 'tenant-1', deps, { cacheKeyBuffer: original });

    expect(deps.detect).toHaveBeenCalledOnce();
    expect(deps.cacheStore).toHaveBeenCalledWith('tenant-1', original, DETECT_RESPONSE.zones, 'w');
  });

  it('degrades gracefully (detects normally) and reports "lookup_failed" when the cache lookup itself throws', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({ cacheLookup: vi.fn(async () => { throw new Error('SSM unreachable'); }) });

    const res = await svc.tagPdf(buf, 'job8', 'tenant-1', deps);

    expect(res.elementCounts).toEqual({ 'section-header': 1, paragraph: 1 });
    expect(res.zoneDetectionCache).toEqual({ outcome: 'lookup_failed', error: 'SSM unreachable' });
    expect(deps.detect).toHaveBeenCalledOnce();
  });

  it('degrades gracefully (still returns the tagged result) and reports "store_failed" when the cache store itself throws', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps({
      cacheLookup: vi.fn(async () => ({ hit: false, cacheKeyPrefix: 'miss-key' })),
      cacheStore: vi.fn(async () => { throw new Error('DB unreachable'); }),
    });

    const res = await svc.tagPdf(buf, 'job9', 'tenant-1', deps);

    expect(res.elementCounts).toEqual({ 'section-header': 1, paragraph: 1 });
    expect(res.zoneDetectionCache).toEqual({ outcome: 'store_failed', error: 'DB unreachable' });
  });

  it('reports outcome "skipped_no_tenant" when no tenantId is provided', async () => {
    const buf = await makeUntaggedPdf();
    const deps = mockDeps();

    const res = await svc.tagPdf(buf, 'job10', undefined, deps);

    expect(res.zoneDetectionCache).toEqual({ outcome: 'skipped_no_tenant' });
    expect(deps.cacheLookup).not.toHaveBeenCalled();
    expect(deps.cacheStore).not.toHaveBeenCalled();
  });
});
