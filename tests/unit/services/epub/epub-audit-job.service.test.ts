/**
 * EPUB audit moved to the worker (EPUB-from-PDF Phase 1, PR 5a): the job
 * service keeps the old in-process steps and their order.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';

const calls: string[] = [];
const queue = vi.hoisted(() => ({ add: vi.fn(), available: true }));

vi.mock('../../../../src/queues', async (orig) => {
  const actual = await orig<typeof import('../../../../src/queues')>();
  return { ...actual, areQueuesAvailable: () => queue.available, getAccessibilityQueue: () => ({ add: queue.add }) };
});

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { update: vi.fn(async (args: { data: Record<string, unknown> }) => { calls.push(`job.update:${Object.keys(args.data).sort().join(',')}`); }) },
    file: {
      findUnique: vi.fn(),
      update: vi.fn(async (args: { data: { status: string } }) => { calls.push(`file.update:${args.data.status}`); }),
    },
  },
}));
vi.mock('../../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../src/services/s3.service', () => ({
  s3Service: { getFileBuffer: vi.fn(async () => { calls.push('s3.get'); return Buffer.from('epub-s3'); }) },
}));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: { saveFile: vi.fn(async () => { calls.push('storage.save'); }) },
}));
vi.mock('../../../../src/services/epub/epub-audit.service', () => ({
  epubAuditService: { runAudit: vi.fn(async () => { calls.push('runAudit'); return { score: 80, combinedIssues: [{ code: 'X', note: undefined }], when: new Date('2026-11-30T00:00:00Z') }; }) },
}));
vi.mock('../../../../src/services/epub/remediation.service', () => ({
  remediationService: { createRemediationPlan: vi.fn(async () => { calls.push('plan'); }) },
}));
vi.mock('fs', async (orig) => {
  const actual = await orig<typeof import('fs')>();
  return { ...actual, default: { ...actual, promises: { ...actual.promises, readFile: vi.fn(async () => { calls.push('fs.read'); return Buffer.from('epub-local'); }) } } };
});

import prisma from '../../../../src/lib/prisma';
import { epubAuditService } from '../../../../src/services/epub/epub-audit.service';
import { remediationService } from '../../../../src/services/epub/remediation.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import {
  loadEpubAuditFile, runEpubAuditForJob, runEpubAuditInProcess, enqueueEpubAudit, EPUB_AUDIT_HEARTBEAT_MS, type EpubAuditFile,
} from '../../../../src/services/epub/epub-audit-job.service';

const S3_FILE: EpubAuditFile = { id: 'file-1', originalName: 'synthetic.epub', storageType: 'S3', storagePath: 'uploads/synthetic.epub', path: null };
const LOCAL_FILE: EpubAuditFile = { id: 'file-2', originalName: 'local.epub', storageType: 'LOCAL', storagePath: null, path: '/tmp/local.epub' };

describe('runEpubAuditForJob', () => {
  beforeEach(() => { calls.length = 0; vi.clearAllMocks(); });

  it('reads from S3, saves to job storage, audits, writes the output, then creates the plan', async () => {
    const output = await runEpubAuditForJob('job-1', S3_FILE);

    expect(calls).toEqual(['s3.get', 'storage.save', 'runAudit', 'job.update:output', 'plan']);
    expect(fileStorageService.saveFile).toHaveBeenCalledWith('job-1', 'synthetic.epub', Buffer.from('epub-s3'));
    expect(epubAuditService.runAudit).toHaveBeenCalledWith(Buffer.from('epub-s3'), 'job-1', 'synthetic.epub', { allowLongAce: true });
    // JSON round trip, as before: undefined dropped, dates as strings.
    // Plus the sha256 of the exact bytes audited (5b-3: release refuses a file changed since).
    expect(output).toEqual({
      score: 80, combinedIssues: [{ code: 'X' }], when: '2026-11-30T00:00:00.000Z',
      auditedFileSha256: createHash('sha256').update('epub-s3').digest('hex'),
    });
    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { output } });
    expect(remediationService.createRemediationPlan).toHaveBeenCalledWith('job-1');
  });

  it('reads a local file when the upload is not in S3', async () => {
    await runEpubAuditForJob('job-2', LOCAL_FILE);
    expect(calls[0]).toBe('fs.read');
  });

  it('fails when the file has no S3 key and no local path', async () => {
    await expect(runEpubAuditForJob('job-3', { ...S3_FILE, storagePath: null })).rejects.toThrow(/No valid file path/);
    expect(epubAuditService.runAudit).not.toHaveBeenCalled();
  });

  it('keeps the audit when the remediation plan fails, as before', async () => {
    vi.mocked(remediationService.createRemediationPlan).mockRejectedValueOnce(new Error('plan broke'));
    await expect(runEpubAuditForJob('job-4', S3_FILE)).resolves.toMatchObject({ score: 80 });
  });
});

describe('runEpubAuditInProcess (no Redis)', () => {
  beforeEach(() => { calls.length = 0; vi.clearAllMocks(); });

  it('moves the job PROCESSING -> COMPLETED and the file to PROCESSED', async () => {
    await runEpubAuditInProcess('job-5', S3_FILE);
    expect(calls).toEqual([
      'job.update:startedAt,status', 's3.get', 'storage.save', 'runAudit', 'job.update:output', 'plan',
      'job.update:completedAt,output,status', 'file.update:PROCESSED',
    ]);
  });

  it('marks the job FAILED and the file ERROR when the audit throws', async () => {
    vi.mocked(epubAuditService.runAudit).mockRejectedValueOnce(new Error('Ace unreachable'));
    await runEpubAuditInProcess('job-6', S3_FILE);
    expect(prisma.job.update).toHaveBeenLastCalledWith({
      where: { id: 'job-6' },
      data: { status: 'FAILED', error: 'Ace unreachable', completedAt: expect.any(Date) },
    });
    expect(calls[calls.length - 1]).toBe('file.update:ERROR');
  });
});

describe('loadEpubAuditFile', () => {
  it('loads the file fields the audit needs, or fails clearly', async () => {
    vi.mocked(prisma.file.findUnique).mockResolvedValueOnce(S3_FILE as never).mockResolvedValueOnce(null);
    await expect(loadEpubAuditFile('file-1')).resolves.toEqual(S3_FILE);
    await expect(loadEpubAuditFile('missing')).rejects.toThrow('File missing not found');
  });
});

describe('enqueueEpubAudit', () => {
  beforeEach(() => { calls.length = 0; vi.clearAllMocks(); queue.available = true; });
  const job = { id: 'job-1', tenantId: 't-1', userId: 'u-1' };

  it('queues the audit on the accessibility queue, once, under the job id', async () => {
    await enqueueEpubAudit(job, S3_FILE);
    expect(queue.add).toHaveBeenCalledWith(
      'epub-audit',
      { type: 'EPUB_ACCESSIBILITY', tenantId: 't-1', userId: 'u-1', fileId: 'file-1', options: { dbJobId: 'job-1', fileName: 'synthetic.epub' } },
      { jobId: 'job-1', attempts: 1 },
    );
    expect(epubAuditService.runAudit).not.toHaveBeenCalled();
  });

  it('runs the audit in this process when Redis is not available', async () => {
    queue.available = false;
    await enqueueEpubAudit(job, S3_FILE);
    expect(queue.add).not.toHaveBeenCalled();
    expect(epubAuditService.runAudit).toHaveBeenCalledWith(Buffer.from('epub-s3'), 'job-1', 'synthetic.epub', { allowLongAce: true });
  });

  it('passes a queue failure to the caller', async () => {
    queue.add.mockRejectedValueOnce(new Error('Redis down'));
    await expect(enqueueEpubAudit(job, S3_FILE)).rejects.toThrow('Redis down');
  });
});

describe('runEpubAuditForJob: progress while a long audit runs', () => {
  beforeEach(() => { calls.length = 0; vi.clearAllMocks(); });

  it('touches the job and calls onHeartbeat every 30 s through an 11-minute EPUBCheck + Ace wait, then stops', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: unknown) => void;
      vi.mocked(epubAuditService.runAudit).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
      const beats: number[] = [];
      const onHeartbeat = vi.fn(async () => { beats.push(Date.now()); });
      const started = Date.now();

      const running = runEpubAuditForJob('job-1', S3_FILE, { onHeartbeat });
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      finish({ score: 80 });
      await running;

      expect(EPUB_AUDIT_HEARTBEAT_MS).toBeLessThanOrEqual(60_000);
      expect(onHeartbeat).toHaveBeenCalledTimes(22);
      // Never more than one interval without a beat (so never a minute without progress,
      // and the 10-minute lock is renewed long before it could lapse).
      const gaps = beats.map((t, i) => t - (i === 0 ? started : beats[i - 1]));
      expect(Math.max(...gaps)).toBe(EPUB_AUDIT_HEARTBEAT_MS);
      const touches = vi.mocked(prisma.job.update).mock.calls.filter(([args]) => 'updatedAt' in (args as { data: object }).data);
      expect(touches).toHaveLength(22);
      expect(touches[0][0]).toEqual({ where: { id: 'job-1' }, data: { updatedAt: expect.any(Date) } });

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(onHeartbeat).toHaveBeenCalledTimes(22);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the stale-job watchdog satisfied through a large EPUB 46-minute Ace wait', async () => {
    // The watchdog (workers/index.ts cleanupStalePdfJobs) fails a PROCESSING
    // EPUB job whose updatedAt is older than 20 minutes. Check it at every
    // minute of a 46-minute wait: the job is never older than one interval.
    const originalUpdate = vi.mocked(prisma.job.update).getMockImplementation();
    vi.useFakeTimers();
    try {
      let finish!: (value: unknown) => void;
      vi.mocked(epubAuditService.runAudit).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
      const WATCHDOG_MS = 20 * 60 * 1000;
      let lastTouch = Date.now();
      vi.mocked(prisma.job.update).mockImplementation((async (args: { data: Record<string, unknown> }) => {
        if ('updatedAt' in args.data) lastTouch = Date.now();
        return {};
      }) as never);
      const onHeartbeat = vi.fn(async () => {});

      const running = runEpubAuditForJob('job-1', S3_FILE, { onHeartbeat });
      let oldest = 0;
      for (let minute = 1; minute <= 46; minute++) {
        await vi.advanceTimersByTimeAsync(60 * 1000);
        oldest = Math.max(oldest, Date.now() - lastTouch);
      }
      finish({ score: 80 });
      await running;

      expect(oldest).toBeLessThanOrEqual(EPUB_AUDIT_HEARTBEAT_MS);
      expect(oldest).toBeLessThan(WATCHDOG_MS);
      // One beat per interval for the whole wait: the queue lock is renewed throughout too.
      expect(onHeartbeat).toHaveBeenCalledTimes(Math.floor((46 * 60 * 1000) / EPUB_AUDIT_HEARTBEAT_MS));
    } finally {
      vi.mocked(prisma.job.update).mockImplementation(originalUpdate as never);
      vi.useRealTimers();
    }
  });

  it('keeps the audit when a heartbeat fails', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: unknown) => void;
      vi.mocked(epubAuditService.runAudit).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
      const onHeartbeat = vi.fn(async () => { throw new Error('lock lost'); });

      const running = runEpubAuditForJob('job-1', S3_FILE, { onHeartbeat });
      await vi.advanceTimersByTimeAsync(2 * EPUB_AUDIT_HEARTBEAT_MS);
      finish({ score: 80 });

      await expect(running).resolves.toMatchObject({ score: 80 });
      expect(onHeartbeat).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
