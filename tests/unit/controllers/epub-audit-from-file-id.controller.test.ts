/**
 * auditFromFileId hands the audit to the worker (PR 5a): same 202 response,
 * then an accessibility-queue job, or the same steps in-process without Redis.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';

const add = vi.fn();
let queuesAvailable = true;

vi.mock('../../../src/queues', async (orig) => {
  const actual = await orig<typeof import('../../../src/queues')>();
  return { ...actual, areQueuesAvailable: () => queuesAvailable, getAccessibilityQueue: () => ({ add }) };
});
vi.mock('../../../src/services/epub/epub-audit-job.service', () => ({ runEpubAuditInProcess: vi.fn(async () => undefined) }));
vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../src/lib/prisma', () => ({
  default: {
    file: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => ({ id: 'file-1', originalName: 'synthetic.epub', mimeType: 'application/epub+zip', size: 1024, storageType: 'S3', storagePath: 'uploads/x.epub', path: null })),
      findFirst: vi.fn(),
      update: vi.fn(async () => ({})),
    },
    job: {
      create: vi.fn(async (args: { data: { id: string } }) => ({ id: args.data.id, tenantId: 't-1', userId: 'u-1' })),
      update: vi.fn(async () => ({})),
    },
  },
}));

import prisma from '../../../src/lib/prisma';
import { epubController } from '../../../src/controllers/epub.controller';
import { runEpubAuditInProcess } from '../../../src/services/epub/epub-audit-job.service';
import type { AuthenticatedRequest } from '../../../src/types/authenticated-request';

function call() {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response;
  const req = { body: { fileId: 'file-1' }, user: { id: 'u-1', tenantId: 't-1', role: 'USER' } } as unknown as AuthenticatedRequest;
  return { req, res, done: epubController.auditFromFileId(req, res) };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('auditFromFileId', () => {
  beforeEach(() => { vi.clearAllMocks(); queuesAvailable = true; });

  it('answers 202 and enqueues the audit on the accessibility queue, once, under the job id', async () => {
    const { res, done } = call();
    await done;
    await flush();

    expect(res.status).toHaveBeenCalledWith(202);
    const jobId = (vi.mocked(res.json).mock.calls[0][0] as { data: { jobId: string } }).data.jobId;
    expect(add).toHaveBeenCalledWith(
      'epub-audit',
      { type: 'EPUB_ACCESSIBILITY', tenantId: 't-1', userId: 'u-1', fileId: 'file-1', options: { dbJobId: jobId, fileName: 'synthetic.epub' } },
      { jobId, attempts: 1 },
    );
    expect(runEpubAuditInProcess).not.toHaveBeenCalled();
  });

  it('runs the audit in this process when Redis is not available', async () => {
    queuesAvailable = false;
    const { done } = call();
    await done;
    await flush();
    expect(add).not.toHaveBeenCalled();
    expect(runEpubAuditInProcess).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ id: 'file-1' }));
  });

  it('marks the job FAILED and the file ERROR when the audit cannot be enqueued', async () => {
    add.mockRejectedValueOnce(new Error('Redis down'));
    const { done } = call();
    await done;
    await flush();
    await flush();
    expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED', error: 'Redis down' }) }));
    expect(prisma.file.update).toHaveBeenCalledWith({ where: { id: 'file-1' }, data: { status: 'ERROR' } });
  });
});
