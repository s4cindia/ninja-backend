/**
 * CodeRabbit finding on PR #1186: the zero-issues early-return path read
 * output.effectiveAiRemediationModesFirstPass/.effectiveAiRemediationModes
 * without the optional chaining the rest of this function already uses for
 * `output` (job.output?.auditReport, job.output?.fileName) -- a completed
 * job whose output is null (Prisma Json column, never backfilled, or wiped
 * by an earlier failure) threw instead of returning cleanly.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({
        id: 'job-1',
        tenantId: 'tenant-1',
        status: 'COMPLETED',
        fullAutoMode: null,
        autoEscalateOnStall: null,
        produceAccessibleEpub: null,
        altTextAutoApplyThreshold: null,
        output: null,
      })),
      update: vi.fn(async (args: { data: unknown }) => args.data),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: vi.fn(async () => 1),
  },
}));
vi.mock('../../../../src/services/pdf/alt-text-auto-apply-log-store', () => ({
  appendAltTextAutoApplyPass: vi.fn(async () => null),
}));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';

describe('analyzeJob with zero issues: null Job.output', () => {
  it('does not throw for a completed job whose output is null, and still reports zero analyzed/skipped', async () => {
    await expect(aiAnalysisService.analyzeJob('job-1', 'tenant-1')).resolves.toMatchObject({
      analyzed: 0,
      skipped: 0,
    });
  });
});
