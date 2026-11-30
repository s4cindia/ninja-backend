/**
 * The accessibility processor's EPUB branch runs the real audit (PR 5a),
 * replacing the old simulated stub.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';

vi.mock('../../../src/services/queue.service');
vi.mock('../../../src/services/pdf/pdf-audit.service');
vi.mock('../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../src/services/pdf/ai-analysis.service');
vi.mock('../../../src/services/pdf/pdf-modifier.service');
vi.mock('../../../src/services/pdf/pdf-structure-writer.service');
vi.mock('../../../src/services/storage/file-storage.service');
vi.mock('../../../src/lib/prisma', () => ({ default: {} }));
vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../src/services/epub/epub-audit-job.service', () => ({
  loadEpubAuditFile: vi.fn(async (id: string) => ({ id, originalName: 'synthetic.epub', storageType: 'S3', storagePath: 'k', path: null })),
  runEpubAuditForJob: vi.fn(async () => ({ score: 72, combinedIssues: [{ code: 'EPUB-001' }] })),
  runEpubReauditForJob: vi.fn(async () => ({ score: 90, reaudit: { resolved: 3 } })),
  REAUDIT_AUDIT_TYPE: 'reaudit',
}));

import { processAccessibilityJob } from '../../../src/workers/processors/accessibility.processor';
import { JOB_TYPES, ACCESSIBILITY_LOCK_DURATION_MS, type JobData, type JobResult } from '../../../src/queues';
import { loadEpubAuditFile, runEpubAuditForJob, runEpubReauditForJob } from '../../../src/services/epub/epub-audit-job.service';

function job(data: Partial<JobData>, id = 'job-epub-1'): Job<JobData, JobResult> {
  return {
    id,
    name: 'epub-audit',
    data: { type: JOB_TYPES.EPUB_ACCESSIBILITY, tenantId: 't-1', userId: 'u-1', ...data } as JobData,
    updateProgress: vi.fn(async () => undefined),
    extendLock: vi.fn(async () => 1),
  } as unknown as Job<JobData, JobResult>;
}

describe('processAccessibilityJob: EPUB', () => {
  beforeEach(() => vi.clearAllMocks());

  it('runs the real audit for the job\'s file and returns its output for the base worker to store', async () => {
    const result = await processAccessibilityJob(job({ fileId: 'file-9', options: { dbJobId: 'db-job-9', fileName: 'synthetic.epub' } }));

    expect(loadEpubAuditFile).toHaveBeenCalledWith('file-9');
    expect(runEpubAuditForJob).toHaveBeenCalledWith('db-job-9', expect.objectContaining({ id: 'file-9' }), { onHeartbeat: expect.any(Function) });
    expect(result).toEqual({ success: true, data: { score: 72, combinedIssues: [{ code: 'EPUB-001' }] } });
  });

  it('uses the BullMQ job id when no dbJobId is given', async () => {
    await processAccessibilityJob(job({ fileId: 'file-9' }, 'job-epub-2'));
    expect(runEpubAuditForJob).toHaveBeenCalledWith('job-epub-2', expect.anything(), expect.anything());
  });

  it('renews its own lock with its token, for the full lock duration, on every audit heartbeat', async () => {
    vi.mocked(runEpubAuditForJob).mockImplementationOnce(async (_id, _file, options) => {
      for (let i = 0; i < 3; i++) await options?.onHeartbeat?.();
      return { score: 90 };
    });
    const j = job({ fileId: 'file-9' });

    await processAccessibilityJob(j, 'lock-token-1');

    expect(j.extendLock).toHaveBeenCalledTimes(3);
    expect(j.extendLock).toHaveBeenCalledWith('lock-token-1', ACCESSIBILITY_LOCK_DURATION_MS);
    expect(j.updateProgress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'auditing', elapsedSeconds: expect.any(Number) }));
  });

  it('still reports progress when run without a lock token', async () => {
    vi.mocked(runEpubAuditForJob).mockImplementationOnce(async (_id, _file, options) => {
      await options?.onHeartbeat?.();
      return { score: 90 };
    });
    const j = job({ fileId: 'file-9' });
    await processAccessibilityJob(j);
    expect(j.extendLock).not.toHaveBeenCalled();
    expect(j.updateProgress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'auditing' }));
  });

  it('runs a re-audit (5a-2) from its own job, with the same lock renewal, and needs no fileId', async () => {
    vi.mocked(runEpubReauditForJob).mockImplementationOnce(async (_id, options) => {
      await options?.onHeartbeat?.();
      return { score: 90, reaudit: { resolved: 3 } };
    });
    const j = job({ options: { dbJobId: 'reaudit-1', auditType: 'reaudit', sourceJobId: 'src-1', fileName: 'b.epub' } });

    const result = await processAccessibilityJob(j, 'lock-token-2');

    expect(runEpubReauditForJob).toHaveBeenCalledWith('reaudit-1', { onHeartbeat: expect.any(Function) });
    expect(runEpubAuditForJob).not.toHaveBeenCalled();
    expect(j.extendLock).toHaveBeenCalledWith('lock-token-2', ACCESSIBILITY_LOCK_DURATION_MS);
    expect(result).toEqual({ success: true, data: { score: 90, reaudit: { resolved: 3 } } });
  });

  it('fails instead of reporting a made-up result when there is no file', async () => {
    await expect(processAccessibilityJob(job({}))).rejects.toThrow(/has no fileId/);
    expect(runEpubAuditForJob).not.toHaveBeenCalled();
  });
});
