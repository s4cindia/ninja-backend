/**
 * Atomic per-cycle save of the remediated PDF (remediated-save.ts), through
 * the REAL fileStorageService in S3 mode against an in-memory bucket, the
 * REAL certification save hook, hash and read-time check. Only the S3
 * client and Prisma are faked. Synthetic bytes only.
 *
 * The certification half is the guarantee asked for: moving to per-cycle
 * (staged) keys must not make a certified PDF look changed -- neither a
 * staged-but-uncommitted cycle (a shutdown mid-apply) nor a committed cycle
 * whose bytes are identical -- while a genuinely changed PDF is still caught.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory S3/Prisma fakes */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { Readable } from 'stream';

const h = vi.hoisted(() => {
  type Obj = { body: Buffer; etag: string; version: string; lastModified: Date };
  const bucket = new Map<string, Obj>();
  let clock = Date.UTC(2026, 11, 3, 10, 0, 0);
  let version = 0;
  const failNext: Record<string, Error | undefined> = {};
  const db = {
    job: new Map<string, Record<string, any>>(),
    certs: [] as Array<Record<string, any>>,
    acrobat: null as Record<string, any> | null,
    pac: null as Record<string, any> | null,
  };
  return { bucket, db, failNext, tick: () => (clock += 1000), nextVersion: () => `v${++version}` };
});

vi.mock('../../../../src/config', () => ({ config: { s3Bucket: 'test-bucket' } }));
vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../../src/services/s3.service', () => {
  const notFound = (name: string) => Object.assign(new Error(name), { name });
  const put = (key: string, body: Buffer) => {
    const obj = {
      body: Buffer.from(body),
      etag: `"${require('crypto').createHash('md5').update(body).digest('hex')}"`,
      version: h.nextVersion(),
      lastModified: new Date(h.tick()),
    };
    h.bucket.set(key, obj);
    return obj;
  };
  return {
    s3Service: { isConfigured: () => true },
    s3Client: {
      send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
        const kind = cmd.constructor.name;
        const failure = h.failNext[kind];
        if (failure) { h.failNext[kind] = undefined; throw failure; }
        const { Key } = cmd.input;
        switch (kind) {
          case 'PutObjectCommand': {
            const o = put(Key, cmd.input.Body as Buffer);
            return { ETag: o.etag, VersionId: o.version };
          }
          case 'CopyObjectCommand': {
            const src = decodeURIComponent(String(cmd.input.CopySource).replace(/^test-bucket\//, ''));
            const from = h.bucket.get(src);
            if (!from) throw notFound('NoSuchKey');
            const o = put(Key, from.body);
            return { CopyObjectResult: { ETag: o.etag }, VersionId: o.version };
          }
          case 'GetObjectCommand': {
            const o = h.bucket.get(Key);
            if (!o) throw notFound('NoSuchKey');
            return { Body: Readable.from([o.body]), ETag: o.etag, VersionId: o.version };
          }
          case 'HeadObjectCommand': {
            const o = h.bucket.get(Key);
            if (!o) throw notFound('NotFound');
            return { ETag: o.etag, VersionId: o.version, LastModified: o.lastModified };
          }
          case 'DeleteObjectCommand':
            h.bucket.delete(Key);
            return {};
          default:
            throw new Error(`unexpected S3 command ${kind}`);
        }
      }),
    },
  };
});

vi.mock('../../../../src/lib/prisma', () => {
  const pick = (row: Record<string, any> | undefined) => (row ? { ...row } : null);
  const certMatches = (c: Record<string, any>, where: Record<string, any>) =>
    c.jobId === where.jobId &&
    (!('revokedAt' in where) || (where.revokedAt === null ? c.revokedAt === null : true)) &&
    (!where.id || c.id === where.id) &&
    (!where.remediatedFileRef || c.remediatedFileRef === where.remediatedFileRef) &&
    (!where.pdfSha256?.not || c.pdfSha256 !== where.pdfSha256.not);
  return {
    default: {
      job: {
        findUnique: vi.fn(async ({ where }: any) => pick(h.db.job.get(where.id))),
        update: vi.fn(async ({ where, data }: any) => {
          if (h.failNext.jobUpdate) { const e = h.failNext.jobUpdate; h.failNext.jobUpdate = undefined; throw e; }
          const row = h.db.job.get(where.id);
          if (!row) throw new Error('not found');
          Object.assign(row, data);
          return { ...row };
        }),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const row = h.db.job.get(where.id);
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      jobCertification: {
        findFirst: vi.fn(async ({ where }: any) => pick(h.db.certs.find((c) => certMatches(c, where)))),
        findMany: vi.fn(async ({ where }: any) => h.db.certs.filter((c) => c.jobId === where.jobId).map((c) => ({ ...c }))),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const hits = h.db.certs.filter((c) => certMatches(c, where));
          hits.forEach((c) => Object.assign(c, data));
          return { count: hits.length };
        }),
      },
      jobExternalAcrobatReport: { findUnique: vi.fn(async () => h.db.acrobat) },
      jobExternalPacReport: { findUnique: vi.fn(async () => h.db.pac) },
    },
  };
});

import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { commitRemediatedSave, promotePendingRemediatedSave } from '../../../../src/services/pdf/remediated-save';
import {
  registerRemediatedFileSaveHook,
  unregisterRemediatedFileSaveHook,
} from '../../../../src/services/certification/remediated-file-save-hook';
import { getCertificationState } from '../../../../src/services/certification/certification.service';
import { getCurrentRemediatedFileHash } from '../../../../src/services/certification/remediated-file-hash';

const JOB = 'job-1';
const FILE = 'book.pdf';
const CANONICAL = `job-storage/${JOB}/remediated/${FILE}`;
const staged = (n: number) => `job-storage/${JOB}/remediated/cycle-${n}/${FILE}`;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const pdf = (label: string) => Buffer.from(`%PDF-1.7\n% synthetic remediated bytes: ${label}\n%%EOF\n`);
const stored = (key: string) => h.bucket.get(key)?.body.toString();

beforeEach(() => {
  h.bucket.clear();
  h.db.job.clear();
  h.db.certs.length = 0;
  Object.keys(h.failNext).forEach((k) => { h.failNext[k] = undefined; });
  h.db.job.set(JOB, {
    id: JOB,
    output: { fileName: FILE, auditReport: { issues: [] } },
    input: { fileName: FILE },
    remediatedSha256: null, remediatedSha256Ref: null, remediatedSha256Fingerprint: null,
  });
  registerRemediatedFileSaveHook();
});

afterEach(() => unregisterRemediatedFileSaveHook());

describe('commitRemediatedSave', () => {
  it('stages to remediated/cycle-<n>/, commits with ONE job.output write, then promotes to the canonical key', async () => {
    const bytes = pdf('cycle 4');
    const ref = await commitRemediatedSave({ jobId: JOB, cycleNumber: 4, fileName: FILE, buffer: bytes });

    expect(ref).toBe(CANONICAL);
    expect(stored(CANONICAL)).toBe(bytes.toString());
    expect(h.bucket.has(staged(4))).toBe(false); // staged copy removed once promoted
    const output = h.db.job.get(JOB)!.output;
    expect(output).toMatchObject({
      fileName: FILE,
      remediatedFileUrl: CANONICAL,
      postRemediationStatus: 'pending',
      remediatedSave: { cycleNumber: 4, fileName: FILE, savedAt: expect.any(String) },
    });
  });

  it('a staging failure commits nothing: job.output and the stored file are unchanged', async () => {
    await fileStorageService.saveRemediatedFile(JOB, FILE, pdf('cycle 3'));
    h.failNext.PutObjectCommand = new Error('S3 unavailable');

    await expect(commitRemediatedSave({ jobId: JOB, cycleNumber: 4, fileName: FILE, buffer: pdf('cycle 4') }))
      .rejects.toThrow('S3 unavailable');

    expect(stored(CANONICAL)).toBe(pdf('cycle 3').toString());
    expect(h.db.job.get(JOB)!.output.remediatedSave).toBeUndefined();
  });

  it('a failed commit write leaves the canonical file untouched (the cycle is not saved)', async () => {
    await fileStorageService.saveRemediatedFile(JOB, FILE, pdf('cycle 3'));
    h.failNext.jobUpdate = new Error('connection reset');

    await expect(commitRemediatedSave({ jobId: JOB, cycleNumber: 4, fileName: FILE, buffer: pdf('cycle 4') }))
      .rejects.toThrow('connection reset');

    expect(stored(CANONICAL)).toBe(pdf('cycle 3').toString());
    expect(h.db.job.get(JOB)!.output.postRemediationStatus).toBeUndefined();
  });

  it('a promotion failure after the commit does not throw; promotePendingRemediatedSave finishes it, once', async () => {
    await fileStorageService.saveRemediatedFile(JOB, FILE, pdf('cycle 3'));
    h.failNext.CopyObjectCommand = new Error('copy timed out');

    await expect(commitRemediatedSave({ jobId: JOB, cycleNumber: 4, fileName: FILE, buffer: pdf('cycle 4') }))
      .resolves.toBe(CANONICAL);
    expect(stored(CANONICAL)).toBe(pdf('cycle 3').toString()); // one cycle behind the database
    expect(stored(staged(4))).toBe(pdf('cycle 4').toString());

    expect(await promotePendingRemediatedSave(JOB)).toBe(true);
    expect(stored(CANONICAL)).toBe(pdf('cycle 4').toString());
    expect(h.bucket.has(staged(4))).toBe(false);
    expect(await promotePendingRemediatedSave(JOB)).toBe(false);
  });

  it('never overwrites a canonical file written after the staged one (e.g. a later manual save)', async () => {
    h.failNext.CopyObjectCommand = new Error('copy timed out');
    await commitRemediatedSave({ jobId: JOB, cycleNumber: 4, fileName: FILE, buffer: pdf('cycle 4') });
    await fileStorageService.saveRemediatedFile(JOB, FILE, pdf('manual edit'));

    expect(await promotePendingRemediatedSave(JOB)).toBe(false);
    expect(stored(CANONICAL)).toBe(pdf('manual edit').toString());
  });

  it('is a no-op for a job with no commit record', async () => {
    expect(await promotePendingRemediatedSave(JOB)).toBe(false);
  });
});

describe('certified PDF across the per-cycle save', () => {
  const certifiedBytes = pdf('certified');

  async function certifyCurrentFile(): Promise<void> {
    // The pre-PR save path: canonical key + remediatedFileUrl.
    const ref = await fileStorageService.saveRemediatedFile(JOB, FILE, certifiedBytes);
    Object.assign(h.db.job.get(JOB)!.output, { remediatedFileUrl: ref });
    const at = new Date('2026-12-01T00:00:00Z');
    h.db.acrobat = { s3Key: 'acrobat/a.html', updatedAt: at };
    h.db.pac = { s3Key: 'pac/p.pdf', updatedAt: at };
    h.db.certs.push({
      id: 'cert-1', jobId: JOB, revokedAt: null, revokedReason: null, certifiedAt: at,
      pdfSha256: sha(certifiedBytes), remediatedFileRef: ref,
      acrobatReportS3Key: 'acrobat/a.html', acrobatReportUpdatedAt: at,
      pacReportS3Key: 'pac/p.pdf', pacReportUpdatedAt: at,
    });
  }

  /** What the EPUB build processor checks: the certification's own file reference still hashes to the certified hash. */
  async function epubBuildCheckPasses(): Promise<boolean> {
    const cert = h.db.certs[0];
    return sha(await fileStorageService.downloadFile(cert.remediatedFileRef)) === cert.pdfSha256;
  }

  it('a staged but uncommitted cycle (shutdown mid-apply) leaves the certification valid', async () => {
    await certifyCurrentFile();

    await fileStorageService.stageRemediatedCycleFile(JOB, 5, FILE, pdf('cycle 5, never committed'));

    expect((await getCertificationState(JOB)).active?.id).toBe('cert-1');
    expect(h.db.certs[0].revokedAt).toBeNull();
    expect((await getCurrentRemediatedFileHash(JOB))?.sha256).toBe(sha(certifiedBytes));
    expect(await epubBuildCheckPasses()).toBe(true);
  });

  it('a committed cycle with identical bytes keeps the same file reference and the certification stays valid', async () => {
    await certifyCurrentFile();

    const ref = await commitRemediatedSave({ jobId: JOB, cycleNumber: 5, fileName: FILE, buffer: Buffer.from(certifiedBytes) });

    expect(ref).toBe(h.db.certs[0].remediatedFileRef);
    expect((await getCertificationState(JOB)).active?.id).toBe('cert-1');
    expect(await epubBuildCheckPasses()).toBe(true);
  });

  it('a committed cycle with changed bytes still revokes the certification (pdf-changed)', async () => {
    await certifyCurrentFile();

    await commitRemediatedSave({ jobId: JOB, cycleNumber: 5, fileName: FILE, buffer: pdf('cycle 5, changed') });

    // Prompt, save-time revocation through the promotion's listener call ...
    expect(h.db.certs[0]).toMatchObject({ revokedReason: 'pdf-changed' });
    // ... and the read-time check agrees.
    expect((await getCertificationState(JOB)).active).toBeNull();
    expect(await epubBuildCheckPasses()).toBe(false);
  });

  it('committed but not yet promoted: the stored file is still the certified one until promotion, then it is revoked', async () => {
    await certifyCurrentFile();
    h.failNext.CopyObjectCommand = new Error('copy timed out');
    await commitRemediatedSave({ jobId: JOB, cycleNumber: 5, fileName: FILE, buffer: pdf('cycle 5, changed') });

    expect((await getCertificationState(JOB)).active?.id).toBe('cert-1');

    await promotePendingRemediatedSave(JOB);
    expect((await getCertificationState(JOB)).active).toBeNull();
    expect(h.db.certs[0].revokedReason).toBe('pdf-changed');
  });
});
