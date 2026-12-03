/**
 * 5a-2: the EPUB re-audit runs on the worker as its own job, with the audit
 * heartbeat, instead of inside the web request.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';

const h = vi.hoisted(() => ({
  jobs: new Map<string, Record<string, unknown>>(),
  saved: new Map<string, Buffer>(),
  queueAdd: vi.fn(),
  queuesAvailable: true,
  reauditEpub: vi.fn(),
}));

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => h.jobs.get(where.id) ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> & { id: string } }) => { h.jobs.set(data.id, { ...data }); return data; }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = h.jobs.get(where.id);
        if (!row) throw new Error(`job ${where.id} not found`);
        Object.assign(row, data);
        return row;
      }),
    },
    file: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
  },
}));
vi.mock('../../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../src/services/s3.service', () => ({ s3Service: { getFileBuffer: vi.fn() } }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    saveFile: vi.fn(async (jobId: string, name: string, buffer: Buffer) => { h.saved.set(`${jobId}/${name}`, buffer); return `${jobId}/${name}`; }),
    getFile: vi.fn(async (jobId: string, name: string) => h.saved.get(`${jobId}/${name}`) ?? null),
  },
}));
vi.mock('../../../../src/services/epub/epub-audit.service', () => ({ epubAuditService: { runAudit: vi.fn() } }));
vi.mock('../../../../src/services/epub/remediation.service', () => ({
  remediationService: { createRemediationPlan: vi.fn(), reauditEpub: h.reauditEpub },
}));
vi.mock('../../../../src/queues', async (orig) => {
  const actual = await orig<typeof import('../../../../src/queues')>();
  return { ...actual, areQueuesAvailable: () => h.queuesAvailable, getAccessibilityQueue: () => ({ add: h.queueAdd }) };
});

import prisma from '../../../../src/lib/prisma';
import { s3Service } from '../../../../src/services/s3.service';
import {
  startEpubReaudit, runEpubReauditForJob, runEpubReauditInProcess, getEpubReauditState, EPUB_AUDIT_HEARTBEAT_MS,
  loadReauditUpload, ReauditFileError,
} from '../../../../src/services/epub/epub-audit-job.service';

const UPLOAD = { buffer: Buffer.from('PK remediated epub'), originalname: 'dir/Book-fixed.epub' };
const COMPARISON = { originalIssues: 5, newIssues: 1, resolved: 4, newIssuesFound: [], score: 88, scoreComplete: true };

beforeEach(() => {
  h.jobs.clear();
  h.saved.clear();
  vi.clearAllMocks();
  h.queuesAvailable = true;
  h.queueAdd.mockResolvedValue({});
  h.jobs.set('src-1', { id: 'src-1', tenantId: 't-1', userId: 'u-1', type: 'EPUB_ACCESSIBILITY', status: 'COMPLETED' });
  // runAudit stores the new audit's own output on the re-audit job.
  h.reauditEpub.mockImplementation(async (_src: string, _file: unknown, opts: { reauditJobId: string }) => {
    Object.assign(h.jobs.get(opts.reauditJobId)!, { status: 'COMPLETED', output: { score: 88, combinedIssues: [{ code: 'X' }] } });
    return COMPARISON;
  });
});

describe('startEpubReaudit', () => {
  it('creates a QUEUED re-audit job, keeps the upload in its storage and queues it once', async () => {
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);

    expect(h.jobs.get(reauditJobId)).toMatchObject({
      tenantId: 't-1', userId: 'u-1', type: 'EPUB_ACCESSIBILITY', status: 'QUEUED',
      input: { sourceJobId: 'src-1', fileName: 'Book-fixed.epub', auditType: 'reaudit' },
    });
    expect(h.saved.get(`${reauditJobId}/Book-fixed.epub`)).toEqual(UPLOAD.buffer);
    expect(h.queueAdd).toHaveBeenCalledWith(
      'epub-reaudit',
      {
        type: 'EPUB_ACCESSIBILITY', tenantId: 't-1', userId: 'u-1',
        options: { dbJobId: reauditJobId, auditType: 'reaudit', sourceJobId: 'src-1', fileName: 'Book-fixed.epub' },
      },
      { jobId: reauditJobId, attempts: 1 },
    );
  });

  it('marks the re-audit job FAILED and reports the error when it cannot be queued', async () => {
    h.queueAdd.mockRejectedValueOnce(new Error('Redis down'));
    await expect(startEpubReaudit('src-1', UPLOAD)).rejects.toThrow('Redis down');
    const failed = [...h.jobs.values()].find((j) => j.id !== 'src-1')!;
    expect(failed).toMatchObject({ status: 'FAILED', error: 'Redis down' });
  });

  it('runs in this process when Redis is not available', async () => {
    h.queuesAvailable = false;
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
    await vi.waitFor(() => expect(h.jobs.get(reauditJobId)!.status).toBe('COMPLETED'));
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect((h.jobs.get(reauditJobId)!.output as { reaudit: unknown }).reaudit).toEqual(COMPARISON);
  });

  it('refuses an unknown source job', async () => {
    await expect(startEpubReaudit('nope', UPLOAD)).rejects.toThrow('Original job not found');
  });
});

describe('runEpubReauditForJob', () => {
  it('re-audits the stored upload into its own job and adds the comparison to the audit output', async () => {
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
    const output = await runEpubReauditForJob(reauditJobId);

    expect(h.reauditEpub).toHaveBeenCalledWith('src-1', { buffer: UPLOAD.buffer, originalname: 'Book-fixed.epub' }, { reauditJobId, allowLongAce: true });
    expect(output).toEqual({
      score: 88, combinedIssues: [{ code: 'X' }],
      auditedFileSha256: createHash('sha256').update(UPLOAD.buffer).digest('hex'),
      reaudit: COMPARISON,
    });
    expect(h.jobs.get(reauditJobId)!.output).toEqual(output);
  });

  it('beats every 30 s while it runs: touches the job and calls onHeartbeat', async () => {
    vi.useFakeTimers();
    try {
      const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
      let finish!: () => void;
      h.reauditEpub.mockImplementationOnce(async (_s: string, _f: unknown, opts: { reauditJobId: string }) => {
        await new Promise<void>((r) => { finish = r; });
        Object.assign(h.jobs.get(opts.reauditJobId)!, { output: {} });
        return COMPARISON;
      });
      const onHeartbeat = vi.fn(async () => {});
      const running = runEpubReauditForJob(reauditJobId, { onHeartbeat });
      await vi.advanceTimersByTimeAsync(3 * EPUB_AUDIT_HEARTBEAT_MS);
      finish();
      await running;

      expect(onHeartbeat).toHaveBeenCalledTimes(3);
      const touches = vi.mocked(prisma.job.update).mock.calls.filter(([a]) => 'updatedAt' in (a as { data: object }).data && Object.keys((a as { data: object }).data).length === 1);
      expect(touches).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails clearly when the job is not a re-audit or its upload is gone', async () => {
    await expect(runEpubReauditForJob('src-1')).rejects.toThrow('is not an EPUB re-audit');
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
    h.saved.clear();
    await expect(runEpubReauditForJob(reauditJobId)).rejects.toThrow('missing from storage');
  });

  it('in-process: a failure marks the re-audit job FAILED', async () => {
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
    h.reauditEpub.mockRejectedValueOnce(new Error('Original remediation plan not found'));
    await runEpubReauditInProcess(reauditJobId);
    expect(h.jobs.get(reauditJobId)).toMatchObject({ status: 'FAILED', error: 'Original remediation plan not found' });
  });
});

describe('getEpubReauditState', () => {
  async function reaudit(over: Record<string, unknown>) {
    const { reauditJobId } = await startEpubReaudit('src-1', UPLOAD);
    Object.assign(h.jobs.get(reauditJobId)!, over);
    return reauditJobId;
  }

  it('is COMPLETED only once the comparison is written, not when runAudit first marks the job done', async () => {
    const id = await reaudit({ status: 'COMPLETED', output: { score: 88 } });
    expect(await getEpubReauditState('src-1', id)).toEqual({ status: 'PROCESSING' });

    h.jobs.get(id)!.output = { score: 88, reaudit: COMPARISON };
    expect(await getEpubReauditState('src-1', id)).toEqual({ status: 'COMPLETED', result: COMPARISON });
  });

  it('reports QUEUED, and FAILED with its error', async () => {
    expect(await getEpubReauditState('src-1', await reaudit({}))).toEqual({ status: 'QUEUED' });
    expect(await getEpubReauditState('src-1', await reaudit({ status: 'FAILED', error: 'boom' }))).toEqual({ status: 'FAILED', error: 'boom' });
  });

  it('is null for a job that is not a re-audit of that source job', async () => {
    const id = await reaudit({});
    expect(await getEpubReauditState('other-job', id)).toBeNull();
    expect(await getEpubReauditState('src-1', 'src-1')).toBeNull();
    expect(await getEpubReauditState('src-1', 'missing')).toBeNull();
  });
});

describe('loadReauditUpload (a re-audit sent as { fileId } after a presigned upload)', () => {
  const S3_FILE = { id: 'file-9', originalName: 'Book-fixed.epub', storageType: 'S3', storagePath: 'uploads/t-1/k.epub', path: null };

  it('reads a confirmed EPUB of the caller’s tenant from S3', async () => {
    vi.mocked(prisma.file.findFirst).mockResolvedValue({ ...S3_FILE, status: 'UPLOADED' } as never);
    vi.mocked(s3Service.getFileBuffer).mockResolvedValue(Buffer.from('PK from s3'));

    const upload = await loadReauditUpload('file-9', 't-1');

    expect(prisma.file.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'file-9', tenantId: 't-1' } }));
    expect(s3Service.getFileBuffer).toHaveBeenCalledWith('uploads/t-1/k.epub');
    expect(upload).toEqual({ buffer: Buffer.from('PK from s3'), originalname: 'Book-fixed.epub' });
  });

  it('404s a file of another tenant (looked up with the caller’s tenant, so it is not found)', async () => {
    vi.mocked(prisma.file.findFirst).mockResolvedValue(null);
    const error = await loadReauditUpload('file-of-t-2', 't-1').catch((e) => e);
    expect(error).toBeInstanceOf(ReauditFileError);
    expect(error).toMatchObject({ status: 404, message: 'File not found' });
    expect(s3Service.getFileBuffer).not.toHaveBeenCalled();
  });

  it('400s an upload that was never confirmed, and a file that is not an EPUB', async () => {
    vi.mocked(prisma.file.findFirst).mockResolvedValueOnce({ ...S3_FILE, status: 'PENDING_UPLOAD' } as never);
    await expect(loadReauditUpload('file-9', 't-1')).rejects.toMatchObject({ status: 400, message: 'File upload not confirmed (status PENDING_UPLOAD)' });

    vi.mocked(prisma.file.findFirst).mockResolvedValueOnce({ ...S3_FILE, originalName: 'Book.pdf', status: 'UPLOADED' } as never);
    await expect(loadReauditUpload('file-9', 't-1')).rejects.toMatchObject({ status: 400, message: 'The file is not an EPUB' });
    expect(s3Service.getFileBuffer).not.toHaveBeenCalled();
  });
});
