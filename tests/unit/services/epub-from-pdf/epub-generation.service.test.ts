/**
 * B4 generation gate: requested (job flag, else tenant default) AND an
 * active, still-valid certification; then the converter (unavailable until
 * Phase 1). Automatic triggers never throw.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({ default: { job: { findUnique: vi.fn() } } }));
vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: vi.fn(),
}));
vi.mock('../../../../src/services/certification/certification.service', () => ({
  getCertificationState: vi.fn(),
}));

import prisma from '../../../../src/lib/prisma';
import { getEffectiveAiRemediationConfig } from '../../../../src/services/pdf/ai-remediation-tenant-config.service';
import { getCertificationState } from '../../../../src/services/certification/certification.service';
import {
  getEpubGenerationState,
  requestEpubGeneration,
  requestEpubGenerationSafely,
  setEpubConverter,
  type EpubConverter,
} from '../../../../src/services/epub-from-pdf/epub-generation.service';

const findJob = vi.mocked(prisma.job.findUnique);
const tenantConfig = vi.mocked(getEffectiveAiRemediationConfig);
const certState = vi.mocked(getCertificationState);

function given({ flag = true as boolean | null, tenantDefault = false, certified = true, type = 'PDF_ACCESSIBILITY' } = {}) {
  findJob.mockResolvedValue({ id: 'job-1', type, tenantId: 'tenant-1', produceAccessibleEpub: flag } as never);
  tenantConfig.mockResolvedValue({ epubFromPdfDefault: tenantDefault } as never);
  certState.mockResolvedValue({ active: certified ? { id: 'cert-1' } : null, history: [] } as never);
}

function fakeConverter(): EpubConverter & { start: ReturnType<typeof vi.fn> } {
  return { isAvailable: () => true, start: vi.fn().mockResolvedValue(undefined) };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => setEpubConverter(null));

describe('getEpubGenerationState', () => {
  it('is blocked only by the missing converter for a requested, certified job (Phase 0)', async () => {
    given();
    await expect(getEpubGenerationState('job-1')).resolves.toEqual({
      requested: true,
      certificationId: 'cert-1',
      converterAvailable: false,
      canGenerate: false,
      blockers: [{ code: 'CONVERTER_NOT_AVAILABLE', message: expect.any(String) }],
    });
  });

  it('lists every blocker: not requested, not certified, no converter', async () => {
    given({ flag: false, certified: false });
    const state = await getEpubGenerationState('job-1');
    expect(state.blockers.map((b) => b.code)).toEqual(['NOT_REQUESTED', 'NOT_CERTIFIED', 'CONVERTER_NOT_AVAILABLE']);
  });

  it('inherits the tenant default when the job has no override', async () => {
    given({ flag: null, tenantDefault: true });
    setEpubConverter(fakeConverter());
    await expect(getEpubGenerationState('job-1')).resolves.toMatchObject({ requested: true, canGenerate: true, blockers: [] });
  });

  it('refuses a non-PDF job and a missing job', async () => {
    given({ type: 'EPUB_ACCESSIBILITY' });
    await expect(getEpubGenerationState('job-1')).rejects.toMatchObject({ code: 'NOT_A_PDF_JOB' });
    findJob.mockResolvedValue(null as never);
    await expect(getEpubGenerationState('job-x')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('requestEpubGeneration', () => {
  it('hands a requested, certified job to the converter with the certification and trigger', async () => {
    given();
    const converter = fakeConverter();
    setEpubConverter(converter);

    const outcome = await requestEpubGeneration('job-1', 'certification', 'user-1');

    expect(outcome.started).toBe(true);
    expect(converter.start).toHaveBeenCalledWith({
      pdfJobId: 'job-1', certificationId: 'cert-1', trigger: 'certification', requestedById: 'user-1',
    });
  });

  it('starts nothing when the gate is closed, and says why', async () => {
    given({ certified: false });
    const converter = fakeConverter();
    setEpubConverter(converter);

    const outcome = await requestEpubGeneration('job-1', 'manual', 'user-1');

    expect(outcome.started).toBe(false);
    expect(outcome.state.blockers.map((b) => b.code)).toEqual(['NOT_CERTIFIED']);
    expect(converter.start).not.toHaveBeenCalled();
  });

  it('starts nothing in Phase 0 (no converter registered)', async () => {
    given();
    await expect(requestEpubGeneration('job-1', 'flag-enabled', null)).resolves.toMatchObject({ started: false });
  });
});

describe('requestEpubGenerationSafely', () => {
  it('never throws, whatever fails underneath', async () => {
    given();
    setEpubConverter({ isAvailable: () => true, start: vi.fn().mockRejectedValue(new Error('converter crashed')) });
    await expect(requestEpubGenerationSafely('job-1', 'certification', 'user-1')).resolves.toBeUndefined();

    findJob.mockRejectedValue(new Error('db down'));
    await expect(requestEpubGenerationSafely('job-1', 'flag-enabled', null)).resolves.toBeUndefined();
  });
});
