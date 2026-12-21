/**
 * Job External PAC Report Service Tests
 *
 * Job-native counterpart to comparison-study.service.test.ts's own PAC
 * report test block -- same coverage, keyed on jobId instead of trialId,
 * plus a key-prefix assertion confirming the deliberate deviation
 * (job-storage/<jobId>/external-pac-report/... instead of
 * comparison-study/pac-reports/...) that lets deleteJobFiles() sweep it
 * up automatically.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(),
    },
    jobExternalPacReport: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      delete: vi.fn(),
    },
    jobExternalPacWcagReport: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

// The file reading itself is covered by pac-report-parser.test.ts; here it
// returns a chosen result, and pacTotals stays real.
vi.mock('../../../../src/services/pdf/pac-report-parser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/services/pdf/pac-report-parser')>()),
  readPacReport: vi.fn(),
}));

vi.mock('../../../../src/services/s3.service', () => ({
  s3Client: { send: vi.fn() },
  s3Service: {
    getPresignedDownloadUrl: vi.fn(),
  },
}));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(() => Promise.resolve('https://s3.example.com/signed-url')),
}));

vi.mock('../../../../src/services/certification/remediated-file-hash', () => ({
  getCurrentRemediatedFileHash: vi.fn(() => Promise.resolve({ sha256: 'deadbeef', fileRef: 'job-storage/job-1/remediated/x.pdf' })),
}));

vi.mock('../../../../src/services/certification/certification-revoke', () => ({
  revokeActiveCertification: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('../../../../src/config', () => ({
  config: {
    s3Bucket: 'ninja-epub-staging',
  },
}));

vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Prisma } from '@prisma/client';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import prisma from '../../../../src/lib/prisma';
import { s3Client, s3Service } from '../../../../src/services/s3.service';
import { getCurrentRemediatedFileHash } from '../../../../src/services/certification/remediated-file-hash';
import { revokeActiveCertification } from '../../../../src/services/certification/certification-revoke';
import { logger } from '../../../../src/lib/logger';
import { readPacReport } from '../../../../src/services/pdf/pac-report-parser';
import { PAC_CATEGORY_KEYS } from '../../../../src/schemas/pac-categories.schemas';
import {
  getJobPacReportUploadUrl,
  confirmJobPacReportUpload,
  getJobPacReport,
  deleteJobPacReport,
  confirmJobPacWcagReportUpload,
  getJobPacWcagReport,
  deleteJobPacWcagReport,
} from '../../../../src/services/pdf/job-pac-report.service';

/** A PDF/UA report as read from the file: 11 categories, 10 passed each, 3 failed in fonts. */
const PARSED_PDFUA = {
  status: 'parsed' as const,
  kind: 'pdfua' as const,
  standard: 'PDF/UA-1',
  categories: PAC_CATEGORY_KEYS.map((key) => ({ key, passed: 10, warned: key === 'content' ? 1 : 0, failed: key === 'fonts' ? 3 : 0 })),
};
const PARSED_WCAG = {
  status: 'parsed' as const,
  kind: 'wcag' as const,
  standard: 'WCAG 2.2',
  guidelines: [{ id: '1.1', passed: 5, warned: 0, failed: 0 }, { id: '1.4', passed: 8, warned: 0, failed: 2 }],
};

/** S3 that has the staged object: HEAD gives its size and ETag, GET its bytes. */
function s3Ok(size: number, etag?: string) {
  (s3Client.send as ReturnType<typeof vi.fn>).mockImplementation((cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'HeadObjectCommand') return Promise.resolve({ ContentLength: size, ...(etag ? { ETag: etag } : {}) });
    if (cmd.constructor.name === 'GetObjectCommand') return Promise.resolve({ Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([37, 80, 68, 70])) } });
    return Promise.resolve({});
  });
}

const mockPrisma = prisma as unknown as {
  job: { findUnique: ReturnType<typeof vi.fn> };
  jobExternalPacReport: {
    upsert: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readPacReport).mockResolvedValue(PARSED_PDFUA);
});

describe('getJobPacReportUploadUrl', () => {
  it('presigns a per-upload staging key under job-storage and returns its uploadId', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });

    const result = await getJobPacReportUploadUrl('job-1', 'PAC Report Final.pdf', 'application/pdf');

    expect(result.uploadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(getSignedUrl).toHaveBeenCalledWith(
      s3Client,
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: 'ninja-epub-staging',
          Key: `job-storage/job-1/external-pac-report/uploads/${result.uploadId}/pac-report-final.pdf`,
        }),
      }),
      { expiresIn: 30 * 60 },
    );
    expect(result.uploadUrl).toBe('https://s3.example.com/signed-url');
  });

  it('issues a different uploadId (and staging key) per upload of the same file name', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    const a = await getJobPacReportUploadUrl('job-1', 'pac.pdf', 'application/pdf');
    const b = await getJobPacReportUploadUrl('job-1', 'pac.pdf', 'application/pdf');
    expect(a.uploadId).not.toBe(b.uploadId);
  });

  it('throws a 404 AppError when the job does not exist', async () => {
    mockPrisma.job.findUnique.mockResolvedValue(null);

    await expect(getJobPacReportUploadUrl('missing-job', 'report.pdf', 'application/pdf')).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('confirmJobPacReportUpload', () => {
  const baseInput = {
    originalFileName: 'PAC Report Final.pdf',
    mimeType: 'application/pdf',
    summary: { pass: 40, fail: 2, untested: 5, humanRequired: 1, notApplicable: 0 },
    uploadedById: 'user-1',
  };

  it('legacy (no uploadId): regenerates the deterministic key server-side, verifies via HeadObjectCommand, and upserts the report', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(12345);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1', jobId: 'job-1', ...baseInput, size: 12345 });

    const result = await confirmJobPacReportUpload('job-1', baseInput);

    expect(s3Client.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: 'ninja-epub-staging',
          Key: 'job-storage/job-1/external-pac-report/pac-report-final.pdf',
        }),
      }),
    );
    expect(mockPrisma.jobExternalPacReport.upsert).toHaveBeenCalledWith({
      where: { jobId: 'job-1' },
      create: expect.objectContaining({
        jobId: 'job-1',
        s3Key: 'job-storage/job-1/external-pac-report/pac-report-final.pdf',
        size: 12345,
        // Read from the file; the counts this client sent are ignored.
        pass: 110,
        warned: 1,
        fail: 3,
        untested: null,
        humanRequired: null,
        notApplicable: null,
        countsStatus: 'parsed',
        reportStandard: 'PDF/UA-1',
        uploadedById: 'user-1',
        remediatedSha256: 'deadbeef',
      }),
      update: expect.objectContaining({ size: 12345, remediatedSha256: 'deadbeef' }),
    });
    expect(result.id).toBe('report-1');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Legacy confirm without uploadId'));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Ignoring client-sent counts'));
  });

  it('upserts (not creates) so a re-upload after a mistake never requires a manual delete first', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(1);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });

    await confirmJobPacReportUpload('job-1', baseInput);
    await confirmJobPacReportUpload('job-1', baseInput);

    expect(mockPrisma.jobExternalPacReport.upsert).toHaveBeenCalledTimes(2);
  });

  it('records a null remediatedSha256 when the job has no remediated file yet', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(1);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });
    vi.mocked(getCurrentRemediatedFileHash).mockResolvedValueOnce(null);

    await confirmJobPacReportUpload('job-1', baseInput);

    expect(mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0].create.remediatedSha256).toBeNull();
  });

  it('throws a 404 AppError when the job does not exist', async () => {
    mockPrisma.job.findUnique.mockResolvedValue(null);

    await expect(confirmJobPacReportUpload('missing-job', baseInput)).rejects.toMatchObject({ statusCode: 404 });
    expect(s3Client.send).not.toHaveBeenCalled();
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
  });

  it('throws a 400 AppError (not a raw S3 error) when the object never actually landed in S3', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    (s3Client.send as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('NotFound'));

    await expect(confirmJobPacReportUpload('job-1', baseInput)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
  });

  it('stores the counts read from the file on create and on re-upload, never the counts the client sent', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(1);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });
    const clientCategories = [{ key: 'fonts' as const, passed: 0, warned: 0, failed: 0 }];

    await confirmJobPacReportUpload('job-1', { ...baseInput, summary: { fail: 0, categories: clientCategories } });

    const args = mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0];
    expect(args.create.categories).toEqual(PARSED_PDFUA.categories);
    expect(args.update.categories).toEqual(PARSED_PDFUA.categories);
    expect(args.create.fail).toBe(3);
  });

  it('a report whose counts cannot be read is stored as unreadable: null counts, never zeros', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(1);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });
    vi.mocked(readPacReport).mockResolvedValue({ status: 'unreadable', reason: 'no-counts-table', kind: 'pdfua', standard: 'PDF/UA-1' });

    await confirmJobPacReportUpload('job-1', { ...baseInput, summary: { pass: 0, fail: 0 } });

    const args = mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0];
    expect(args.create).toMatchObject({ pass: null, warned: null, fail: null, countsStatus: 'unreadable', countsError: 'no-counts-table' });
    expect(args.create.categories).toBe(Prisma.DbNull);
    expect(args.update.categories).toBe(Prisma.DbNull);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not read counts'));
  });

  it('a staged object with no body is unreadable, without reading', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    (s3Client.send as ReturnType<typeof vi.fn>).mockResolvedValue({ ContentLength: 1 });
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });

    await confirmJobPacReportUpload('job-1', baseInput);

    expect(readPacReport).not.toHaveBeenCalled();
    expect(mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0].create).toMatchObject({ fail: null, countsStatus: 'unreadable', countsError: 'pdf-error' });
  });

  it('a file far larger than a PAC report is not downloaded, and is unreadable', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(30 * 1024 * 1024);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });

    await confirmJobPacReportUpload('job-1', baseInput);

    const names = (s3Client.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].constructor.name);
    expect(names).not.toContain('GetObjectCommand');
    expect(mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0].create).toMatchObject({ fail: null, countsError: 'too-large' });
  });
});

describe('getJobPacReport', () => {
  it('returns null when no report has been uploaded, without calling S3', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue(null);

    const result = await getJobPacReport('job-1');

    expect(result).toBeNull();
    expect(s3Service.getPresignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('returns the report plus a presigned download URL when one exists', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue({
      id: 'report-1',
      jobId: 'job-1',
      s3Key: 'job-storage/job-1/external-pac-report/report.pdf',
    });
    (s3Service.getPresignedDownloadUrl as ReturnType<typeof vi.fn>).mockResolvedValue({
      downloadUrl: 'https://s3.example.com/download-url',
      expiresIn: 3600,
    });

    const result = await getJobPacReport('job-1');

    expect(s3Service.getPresignedDownloadUrl).toHaveBeenCalledWith('job-storage/job-1/external-pac-report/report.pdf');
    expect(result).toMatchObject({ id: 'report-1', downloadUrl: 'https://s3.example.com/download-url' });
  });
});

describe('deleteJobPacReport', () => {
  it('returns true on successful delete, and revokes the active certification', async () => {
    mockPrisma.jobExternalPacReport.delete.mockResolvedValue({ id: 'report-1' });

    await expect(deleteJobPacReport('job-1')).resolves.toBe(true);
    expect(revokeActiveCertification).toHaveBeenCalledWith('job-1', 'pac-report-deleted');
  });

  it('returns false (not a thrown error) when no report exists for that job, so a repeat delete is a no-op', async () => {
    const notFoundError = new Prisma.PrismaClientKnownRequestError('Record not found', {
      code: 'P2025',
      clientVersion: '5.22.0',
    });
    mockPrisma.jobExternalPacReport.delete.mockRejectedValue(notFoundError);

    await expect(deleteJobPacReport('job-1')).resolves.toBe(false);
    expect(revokeActiveCertification).not.toHaveBeenCalled();
  });
});

describe('confirmJobPacReportUpload -- certification evidence', () => {
  const input = {
    originalFileName: 'pac.pdf', mimeType: 'application/pdf', summary: { fail: 0 }, uploadedById: 'user-1',
  };

  it('a first upload revokes nothing; replacing an existing report revokes the active certification', async () => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    s3Ok(1);
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });

    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValueOnce(null);
    await confirmJobPacReportUpload('job-1', input);
    expect(revokeActiveCertification).not.toHaveBeenCalled();

    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValueOnce({ id: 'report-1' });
    await confirmJobPacReportUpload('job-1', input);
    expect(revokeActiveCertification).toHaveBeenCalledWith('job-1', 'pac-report-replaced');
  });
});

describe('confirmJobPacReportUpload -- staging/confirmed split', () => {
  const UPLOAD_ID = '6f1c2b0e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';
  const STAGING = `job-storage/job-1/external-pac-report/uploads/${UPLOAD_ID}/pac-report-final.pdf`;
  const CONFIRMED_RE = new RegExp(`^job-storage/job-1/external-pac-report/confirmed/${UPLOAD_ID}/[0-9a-f-]{36}\\.pdf$`);
  const CONFIRMED = expect.stringMatching(CONFIRMED_RE);
  const input = {
    uploadId: UPLOAD_ID,
    originalFileName: 'PAC Report Final.pdf',
    mimeType: 'application/pdf',
    summary: { fail: 3 },
    uploadedById: 'user-1',
  };
  const send = s3Client.send as ReturnType<typeof vi.fn>;
  const commands = () => send.mock.calls.map((c) => ({ name: c[0].constructor.name, input: c[0].input }));

  beforeEach(() => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    mockPrisma.jobExternalPacReport.upsert.mockResolvedValue({ id: 'report-1' });
    s3Ok(777, '"e1"');
  });

  it('copies exactly the HEADed version to an immutable confirmed key, records that key, then deletes the staging object', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue(null);

    await confirmJobPacReportUpload('job-1', input);

    const cmds = commands();
    expect(cmds[0]).toEqual({ name: 'HeadObjectCommand', input: { Bucket: 'ninja-epub-staging', Key: STAGING } });
    // The counts are read from exactly the HEADed version too.
    expect(cmds[1]).toEqual({ name: 'GetObjectCommand', input: { Bucket: 'ninja-epub-staging', Key: STAGING, IfMatch: '"e1"' } });
    expect(cmds[2]).toEqual({
      name: 'CopyObjectCommand',
      input: { Bucket: 'ninja-epub-staging', Key: CONFIRMED, CopySource: `ninja-epub-staging/${STAGING}`, CopySourceIfMatch: '"e1"' },
    });
    expect(mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0].create).toMatchObject({ s3Key: CONFIRMED, size: 777, fail: 3 });
    expect(cmds[3]).toEqual({ name: 'DeleteObjectCommand', input: { Bucket: 'ninja-epub-staging', Key: STAGING } });
    expect(cmds).toHaveLength(4);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('replacing a report deletes the previous confirmed object (after the record switched)', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue({
      id: 'report-1', s3Key: 'job-storage/job-1/external-pac-report/confirmed/old.pdf',
    });

    await confirmJobPacReportUpload('job-1', input);

    expect(revokeActiveCertification).toHaveBeenCalledWith('job-1', 'pac-report-replaced');
    const deletes = commands().filter((c) => c.name === 'DeleteObjectCommand').map((c) => c.input.Key);
    expect(deletes).toEqual([STAGING, 'job-storage/job-1/external-pac-report/confirmed/old.pdf']);
  });

  it('the staged file changed between HEAD and copy: 409, nothing recorded', async () => {
    send.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'HeadObjectCommand') return Promise.resolve({ ContentLength: 1, ETag: '"e1"' });
      return Promise.reject(Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 },
      }));
    });

    await expect(confirmJobPacReportUpload('job-1', input)).rejects.toMatchObject({
      statusCode: 409, code: 'PAC_REPORT_UPLOAD_CHANGED',
    });
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
  });

  it('a staging object that never landed: 400 before any copy', async () => {
    send.mockRejectedValue(new Error('NotFound'));
    await expect(confirmJobPacReportUpload('job-1', input)).rejects.toMatchObject({ statusCode: 400 });
    expect(commands().map((c) => c.name)).toEqual(['HeadObjectCommand']);
  });

  it("PAC's WCAG report in the PDF/UA slot is rejected, naming the right report; its upload is deleted and nothing is recorded", async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue(null);
    vi.mocked(readPacReport).mockResolvedValue(PARSED_WCAG);

    await expect(confirmJobPacReportUpload('job-1', input)).rejects.toMatchObject({
      statusCode: 400, code: 'PAC_REPORT_WRONG_STANDARD', message: expect.stringContaining("This is PAC's WCAG report. Upload PAC's PDF/UA report here"),
    });
    expect(commands().map((c) => c.name)).toEqual(['HeadObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand']);
    expect(commands()[2].input.Key).toBe(STAGING);
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
    expect(revokeActiveCertification).not.toHaveBeenCalled();
  });

  it('a WCAG report whose counts cannot be read is still rejected from the PDF/UA slot', async () => {
    vi.mocked(readPacReport).mockResolvedValue({ status: 'unreadable', reason: 'missing-rows', kind: 'wcag', standard: 'WCAG 2.2' });
    await expect(confirmJobPacReportUpload('job-1', input)).rejects.toMatchObject({ code: 'PAC_REPORT_WRONG_STANDARD' });
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
  });

  it('a file name without a usable extension gets a .bin confirmed key', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue(null);
    await confirmJobPacReportUpload('job-1', { ...input, originalFileName: 'report' });
    expect(mockPrisma.jobExternalPacReport.upsert.mock.calls[0][0].create.s3Key)
      .toMatch(new RegExp(`^job-storage/job-1/external-pac-report/confirmed/${UPLOAD_ID}/[0-9a-f-]{36}\\.bin$`));
  });

  it('confirming the same upload twice writes two different confirmed keys, never replacing bytes a record points at', async () => {
    mockPrisma.jobExternalPacReport.findUnique.mockResolvedValue(null);
    await confirmJobPacReportUpload('job-1', input);
    await confirmJobPacReportUpload('job-1', input);

    const copies = commands().filter((c) => c.name === 'CopyObjectCommand').map((c) => c.input.Key as string);
    const recorded = mockPrisma.jobExternalPacReport.upsert.mock.calls.map((c) => c[0].create.s3Key as string);
    expect(copies).toHaveLength(2);
    expect(copies[0]).not.toBe(copies[1]);
    // Each record points at the key its own copy wrote.
    expect(recorded).toEqual(copies);
  });
});

describe('deleteJobPacReport -- S3 cleanup', () => {
  it('deletes the stored object after the record', async () => {
    mockPrisma.jobExternalPacReport.delete.mockResolvedValue({ id: 'report-1', s3Key: 'job-storage/job-1/external-pac-report/confirmed/x.pdf' });
    (s3Client.send as ReturnType<typeof vi.fn>).mockResolvedValue({});

    await expect(deleteJobPacReport('job-1')).resolves.toBe(true);

    const call = (s3Client.send as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.constructor.name).toBe('DeleteObjectCommand');
    expect(call.input).toEqual({ Bucket: 'ninja-epub-staging', Key: 'job-storage/job-1/external-pac-report/confirmed/x.pdf' });
  });

  it('a failed S3 delete is logged, not thrown (the record is already gone)', async () => {
    mockPrisma.jobExternalPacReport.delete.mockResolvedValue({ id: 'report-1', s3Key: 'k' });
    (s3Client.send as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('AccessDenied'));

    await expect(deleteJobPacReport('job-1')).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not delete deleted report k'));
  });
});

describe('PAC WCAG report slot', () => {
  const UPLOAD_ID = '7a2d3c1f-4e5b-4c6d-9e0f-1a2b3c4d5e6f';
  const STAGING = `job-storage/job-1/external-pac-wcag-report/uploads/${UPLOAD_ID}/pac-wcag.pdf`;
  const CONFIRMED = expect.stringMatching(new RegExp(`^job-storage/job-1/external-pac-wcag-report/confirmed/${UPLOAD_ID}/[0-9a-f-]{36}\\.pdf$`));
  const input = { uploadId: UPLOAD_ID, originalFileName: 'PAC WCAG.pdf', mimeType: 'application/pdf', uploadedById: 'user-1' };
  const send = s3Client.send as ReturnType<typeof vi.fn>;
  const commands = () => send.mock.calls.map((c) => ({ name: c[0].constructor.name, input: c[0].input }));

  beforeEach(() => {
    mockPrisma.job.findUnique.mockResolvedValue({ id: 'job-1' });
    mockPrisma.jobExternalPacWcagReport.upsert.mockResolvedValue({ id: 'wcag-1' });
    mockPrisma.jobExternalPacWcagReport.findUnique.mockResolvedValue(null);
    vi.mocked(readPacReport).mockResolvedValue(PARSED_WCAG);
    s3Ok(555, '"w1"');
  });

  it('presigns under its own folder', async () => {
    const r = await getJobPacReportUploadUrl('job-1', 'PAC WCAG.pdf', 'application/pdf', 'wcag');
    expect(vi.mocked(getSignedUrl).mock.calls[0][1].input.Key).toBe(`job-storage/job-1/external-pac-wcag-report/uploads/${r.uploadId}/pac-wcag.pdf`);
  });

  it('stores the guideline rows and totals in its own row, and revokes nothing', async () => {
    await confirmJobPacWcagReportUpload('job-1', input);

    expect(commands().map((c) => c.name)).toEqual(['HeadObjectCommand', 'GetObjectCommand', 'CopyObjectCommand', 'DeleteObjectCommand']);
    expect(commands()[2].input).toMatchObject({ Key: CONFIRMED, CopySource: `ninja-epub-staging/${STAGING}`, CopySourceIfMatch: '"w1"' });
    const args = mockPrisma.jobExternalPacWcagReport.upsert.mock.calls[0][0];
    expect(args.create).toMatchObject({
      jobId: 'job-1', s3Key: CONFIRMED, guidelines: PARSED_WCAG.guidelines, pass: 13, warned: 0, fail: 2,
      countsStatus: 'parsed', countsError: null, reportStandard: 'WCAG 2.2',
    });
    expect(mockPrisma.jobExternalPacReport.upsert).not.toHaveBeenCalled();
    expect(revokeActiveCertification).not.toHaveBeenCalled();
  });

  it('an unreadable WCAG report has null counts, never zeros', async () => {
    vi.mocked(readPacReport).mockResolvedValue({ status: 'unreadable', reason: 'not-a-pdf' });
    await confirmJobPacWcagReportUpload('job-1', input);
    const args = mockPrisma.jobExternalPacWcagReport.upsert.mock.calls[0][0];
    expect(args.create).toMatchObject({ pass: null, warned: null, fail: null, countsStatus: 'unreadable', countsError: 'not-a-pdf' });
    expect(args.create.guidelines).toBe(Prisma.DbNull);
  });

  it("PAC's PDF/UA report in the WCAG slot is rejected, naming the right slot", async () => {
    vi.mocked(readPacReport).mockResolvedValue(PARSED_PDFUA);
    await expect(confirmJobPacWcagReportUpload('job-1', input)).rejects.toMatchObject({
      statusCode: 400, code: 'PAC_REPORT_WRONG_STANDARD', message: expect.stringContaining("This is PAC's PDF/UA report"),
    });
    expect(commands().map((c) => c.name)).toEqual(['HeadObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand']);
    expect(mockPrisma.jobExternalPacWcagReport.upsert).not.toHaveBeenCalled();
  });

  it('replacing it deletes the previous confirmed object', async () => {
    mockPrisma.jobExternalPacWcagReport.findUnique.mockResolvedValue({ s3Key: 'job-storage/job-1/external-pac-wcag-report/confirmed/old.pdf' });
    await confirmJobPacWcagReportUpload('job-1', input);
    const deletes = commands().filter((c) => c.name === 'DeleteObjectCommand').map((c) => c.input.Key);
    expect(deletes).toEqual([STAGING, 'job-storage/job-1/external-pac-wcag-report/confirmed/old.pdf']);
  });

  it('get returns null without S3 when none exists; delete is a no-op false', async () => {
    mockPrisma.jobExternalPacWcagReport.findUnique.mockResolvedValue(null);
    expect(await getJobPacWcagReport('job-1')).toBeNull();
    expect(s3Service.getPresignedDownloadUrl).not.toHaveBeenCalled();
    mockPrisma.jobExternalPacWcagReport.delete.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'x' }));
    expect(await deleteJobPacWcagReport('job-1')).toBe(false);
  });
});
