/**
 * Integration coverage for the claim that a hung Stage A render worker
 * cannot block PdfContrastValidator.validate() -- not just the
 * render-worker-pool.service.ts mechanics in isolation (see
 * render-worker-pool.service.test.ts's own synthetic-worker suite), but
 * the REAL path validate() itself drives: extractSinglePageBuffer (a real
 * pd-lib copyPages) -> colorContrastRenderWorkerPool.run('renderPageForContrast', ...).
 *
 * Real incident, 2026-12-02: a live acceptance run (T1/T3/T6 against real
 * corpus titles) sat silent for 30+ minutes with none of this ever
 * firing. Root cause not yet confirmed (leading theory: a nested-tsx
 * worker-loader interaction specific to the standalone diagnostic script,
 * not the pool itself -- see that investigation's own notes), but
 * whatever the cause, "a worker that doesn't answer must be terminated
 * and replaced, and the call must fail that one item, never wait
 * indefinitely" is a real, independently-testable contract this file
 * pins down at the validate() level, with a SHORT configured timeout so
 * the test itself runs in well under a second if the contract holds.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { pdfContrastValidator } from '../../../../src/services/pdf/validators/pdf-contrast.validator';
import { pdfComprehensiveParserService } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { RenderWorkerPool, colorContrastRenderWorkerPool } from '../../../../src/services/pdf/render-worker-pool.service';

const SYNTHETIC_WORKER_PATH = path.join(__dirname, '../../../fixtures/workers/synthetic-pool-worker.ts');
const TS_EXEC_ARGV = ['--require', 'tsx/cjs'];

describe('PdfContrastValidator -- a hung Stage A render worker cannot block validate()', () => {
  let hangingPool: RenderWorkerPool | null = null;
  let runSpy: ReturnType<typeof vi.spyOn> | null = null;

  afterEach(async () => {
    runSpy?.mockRestore();
    runSpy = null;
    await hangingPool?.terminate();
    hangingPool = null;
  });

  it('times out page 1\'s hung render within the configured timeout, reports page 2\'s real issue, and validate() resolves', async () => {
    // Page 1: low-contrast text -- would normally produce a real issue,
    // proving its ABSENCE below is because rendering never completed
    // (not because this page was never a candidate in the first place).
    // Page 2: also low-contrast -- the sibling page whose own result must
    // survive page 1's hang untouched.
    const src = await PDFDocument.create();
    const font = await src.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2; i++) {
      const page = src.addPage([400, 600]);
      page.drawText('Low contrast text', { x: 100, y: 450, size: 14, font, color: rgb(0.6, 0.6, 0.6) });
    }
    const buffer = Buffer.from(await src.save());
    const parsed = await pdfComprehensiveParserService.parseBuffer(buffer, 'test.pdf');

    try {
      // Substitutes a real RenderWorkerPool, pointed at the synthetic
      // worker (which never replies for 'renderPageForContrast'), for the
      // real singleton -- a SHORT timeout so this test itself stays fast.
      // poolSize: 1 so page 1's own hang can't just get silently absorbed
      // by a second, healthy worker handling page 2 concurrently; it must
      // genuinely time out and the pool must recover to process page 2.
      hangingPool = new RenderWorkerPool({ poolSize: 1, timeoutMs: 150, workerPath: SYNTHETIC_WORKER_PATH, execArgv: TS_EXEC_ARGV });
      const pool = hangingPool;
      const originalRun = colorContrastRenderWorkerPool.run.bind(colorContrastRenderWorkerPool);
      // Keyed by the page's own pageNumber (args[1], the ContrastPageRenderResult's
      // `page` argument), not call order -- contrastRenderConcurrency
      // dispatches both pages' calls near-simultaneously, racing a shared
      // cursor, so "which call happens first" isn't deterministic the way
      // "which page" is. Only page 1 hangs; every other page goes through
      // the REAL pool/worker, rendering for real.
      runSpy = vi.spyOn(colorContrastRenderWorkerPool, 'run').mockImplementation((task: string, args: unknown[]) => {
        const page = args[1] as { pageNumber?: number } | undefined;
        return page?.pageNumber === 1 ? pool.run(task, args) : originalRun(task, args);
      });

      const start = Date.now();
      const issues = await pdfContrastValidator.validate(parsed);
      const elapsedMs = Date.now() - start;

      // Genuinely bounded -- not just "eventually resolved after the
      // original 30-minute incident's own silence". Generous multiple of
      // the 150ms timeout to stay robust under CI load while still
      // catching a real regression back to "waits indefinitely".
      expect(elapsedMs).toBeLessThan(5000);

      const pagesWithIssues = new Set(issues.map((i) => i.pageNumber));
      expect(pagesWithIssues.has(1)).toBe(false); // hung -- never rendered, never scored
      expect(pagesWithIssues.has(2)).toBe(true); // sibling page's real issue survives intact
    } finally {
      if (parsed.parsedPdf) await pdfParserService.close(parsed.parsedPdf).catch(() => {});
    }
  }, 10_000);
});
