/**
 * PR #1186 review findings:
 *  (a) jobOptions (pdf.controller.ts) used to recompute tenantDefault/
 *      effective from the tenant's settings at REQUEST time, so a tenant
 *      config change after a job finished silently rewrote what it's shown
 *      to have run under. writeJobOptionsSnapshot freezes those at analysis
 *      time instead, as its own Job.output key (jsonb_set, not a
 *      whole-output read-modify-write), same shape as writeMemoryHeartbeat.
 *  (b) effectiveAiRemediationModesFirstPass: a job whose first real pass
 *      predates that field existing has effectiveAiRemediationModes but no
 *      ...FirstPass companion -- resolveFirstPassModes must fall back to
 *      the EXISTING effectiveAiRemediationModes, not the freshly computed
 *      one, or the real first pass's modes are silently lost.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockExecuteRaw, mockGetEffectiveAiRemediationConfig } = vi.hoisted(() => ({
  mockExecuteRaw: vi.fn(),
  mockGetEffectiveAiRemediationConfig: vi.fn(),
}));
vi.mock('../../../../src/lib/prisma', () => ({
  default: { $executeRaw: mockExecuteRaw },
}));

vi.mock('../../../../src/services/pdf/ai-remediation-tenant-config.service', () => ({
  getEffectiveAiRemediationConfig: mockGetEffectiveAiRemediationConfig,
}));

vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../../../../src/lib/logger';
import { resolveFirstPassModes, writeJobOptionsSnapshot } from '../../../../src/services/pdf/ai-analysis.service';

describe('resolveFirstPassModes', () => {
  const freshlyComputed = { colorContrastMode: 'apply-to-pdf', linkTextMode: 'apply-to-pdf' };

  it('keeps the existing FirstPass value when one is already stored', () => {
    const storedFirstPass = { colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only' };
    const storedLatest = { colorContrastMode: 'apply-to-pdf', linkTextMode: 'guidance-only' };

    expect(resolveFirstPassModes(storedFirstPass, storedLatest, freshlyComputed)).toBe(storedFirstPass);
  });

  it('falls back to the existing effectiveAiRemediationModes (the real first pass) when FirstPass is missing but a prior pass was recorded', () => {
    // The PR #1186 finding: this job already ran at least one pass (under
    // storedLatest's modes) before effectiveAiRemediationModesFirstPass
    // existed as its own field. THIS pass's freshlyComputed modes are not
    // the first pass's modes -- storedLatest is.
    const storedLatest = { colorContrastMode: 'guidance-only', linkTextMode: 'disabled' };

    expect(resolveFirstPassModes(undefined, storedLatest, freshlyComputed)).toBe(storedLatest);
  });

  it('falls back to the freshly computed value only when there is no prior record at all (a genuine first pass)', () => {
    expect(resolveFirstPassModes(undefined, undefined, freshlyComputed)).toBe(freshlyComputed);
  });
});

describe('writeJobOptionsSnapshot', () => {
  const job = {
    tenantId: 'tenant-1',
    fullAutoMode: null as boolean | null,
    autoEscalateOnStall: null as boolean | null,
    produceAccessibleEpub: null as boolean | null,
    altTextAutoApplyThreshold: null as string | null,
  };

  beforeEach(() => {
    mockExecuteRaw.mockReset().mockResolvedValue(1);
    mockGetEffectiveAiRemediationConfig.mockReset().mockResolvedValue({
      fullAutoModeDefault: false,
      autoEscalateOnStallDefault: false,
      epubFromPdfDefault: false,
      altTextAutoApplyThreshold: 'OFF',
    });
  });

  const write = () => {
    const [strings, payload, jobId] = mockExecuteRaw.mock.calls[0] as [string[], string, unknown];
    return { sql: strings.join('?').replace(/\s+/g, ' '), snapshot: JSON.parse(payload), jobId };
  };

  it('writes only its own key with jsonb_set, and refreshes updatedAt for the stale-job watchdog', async () => {
    await writeJobOptionsSnapshot('job-1', job, 'OFF');

    const { sql, jobId } = write();
    expect(jobId).toBe('job-1');
    expect(sql).toContain('UPDATE "Job"');
    expect(sql).toContain('jsonb_set(');
    expect(sql).toContain("'{jobOptionsSnapshot}'");
    expect(sql).toContain('"updatedAt" = NOW()');
  });

  it('freezes override/tenantDefault/effective for all four fields from the given job row and tenant config', async () => {
    await writeJobOptionsSnapshot(
      'job-1',
      { ...job, fullAutoMode: true, autoEscalateOnStall: null, produceAccessibleEpub: false },
      'HIGH_MEDIUM',
    );

    const { snapshot } = write();
    expect(snapshot.fullAutoMode).toEqual({ override: true, tenantDefault: false, effective: true });
    expect(snapshot.autoEscalateOnStall).toEqual({ override: null, tenantDefault: false, effective: false });
    expect(snapshot.produceAccessibleEpub).toEqual({ override: false, tenantDefault: false, effective: false });
    expect(typeof snapshot.at).toBe('string');
  });

  it('records altTextAutoApplyThreshold.effective as the value that actually governed this pass, not a job-override recomputation', async () => {
    // Job.altTextAutoApplyThreshold isn't wired into analysis yet (see its
    // own doc comment) -- the job's stored override ('NEVER' here) did NOT
    // actually influence this pass. resolvedThreshold ('HIGH') is what did.
    await writeJobOptionsSnapshot('job-1', { ...job, altTextAutoApplyThreshold: 'NEVER' }, 'HIGH');

    const { snapshot } = write();
    expect(snapshot.altTextAutoApplyThreshold).toEqual({
      override: 'NEVER',
      tenantDefault: 'OFF',
      effective: 'HIGH',
    });
  });

  it('is non-fatal: logs and does not throw when the write fails', async () => {
    mockExecuteRaw.mockRejectedValue(new Error('connection reset'));

    await expect(writeJobOptionsSnapshot('job-1', job, 'OFF')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('job-1'));
  });
});
