/**
 * analyzeJob's per-issue dispatch loop (Promise.all over pLimit) chains every
 * issue's suggestion/write-path work via Promise microtasks with no yield
 * point -- real incident, 2026-12-24 (Q1 rerun, 805 pages, round 1
 * ai_analysis): this starved the worker's own raw health-check listener
 * (same single-threaded event loop, same process -- see
 * auto-remediation-loop.service.ts's own health-check doc comments) long
 * enough for ECS to replace the task. Exit code 0, not OOM.
 *
 * Proves the per-issue `finally` yield (setImmediate) actually hands control
 * back to the event loop's macrotask/check phase before analyzeJob's own
 * promise resolves: a macrotask scheduled before the call only gets a
 * chance to run if something inside the call yields first -- every mocked
 * dependency here resolves via Promise microtasks, which always fully drain
 * before Node ever visits the check phase where setImmediate callbacks run.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({
        id: 'job-1',
        status: 'COMPLETED',
        output: {
          fileName: 'synthetic.pdf',
          auditReport: {
            issues: [
              { id: 'issue-1', source: 'pdf-structure', severity: 'serious', code: 'HEADING-MISSING', message: 'x', pageNumber: 1 },
            ],
          },
        },
      })),
      update: vi.fn(async () => ({})),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    figureImageClassification: {
      upsert: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
    },
  },
}));

vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn(async () => null),
    getFile: vi.fn(async () => Buffer.alloc(0)),
  },
}));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';

const svc = aiAnalysisService as any;

async function syntheticPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  return Buffer.from(await doc.save());
}

describe('analyzeJob per-issue dispatch loop yields the event loop', () => {
  beforeEach(async () => {
    vi.mocked(fileStorageService.getFile).mockResolvedValue(await syntheticPdf());
  });

  it('lets a macrotask scheduled before the call run before analyzeJob resolves', async () => {
    // The "no suggestion" (skip) branch -- the simplest path through the
    // loop, exercising only the shared try/finally this fix touches, not
    // any particular suggestionType's own logic.
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue(null);

    let markerFired = false;
    setImmediate(() => { markerFired = true; });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(markerFired).toBe(true);
  });
});
