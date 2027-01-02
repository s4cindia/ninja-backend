/**
 * analyzeJob with zero issues still records its pass in the alt-text
 * auto-apply log (nothing held, the current threshold), non-fatally.
 *
 * PR #1186 round-2 CodeRabbit finding: this path used to skip
 * effectiveAiRemediationModes/...FirstPass and the jobOptionsSnapshot
 * entirely, so a zero-issue job's Job options card had no
 * contrastAndLinkAutoApply data and fell back to a live tenant-settings
 * recompute instead of what this pass actually ran under.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockExecuteRaw, mockJobUpdate } = vi.hoisted(() => ({
  mockExecuteRaw: vi.fn(async () => 1),
  mockJobUpdate: vi.fn(async (args: { data: unknown }) => args.data),
}));
vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({ id: 'job-1', status: 'COMPLETED', output: { fileName: 'synthetic.pdf', auditReport: { issues: [] } } })),
      update: mockJobUpdate,
    },
    tenant: { findUnique: vi.fn(async () => ({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH_MEDIUM' } } })) },
    aiAnalysis: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: mockExecuteRaw,
  },
}));
vi.mock('../../../../src/services/pdf/alt-text-auto-apply-log-store', () => ({
  appendAltTextAutoApplyPass: vi.fn(async () => null),
}));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { appendAltTextAutoApplyPass } from '../../../../src/services/pdf/alt-text-auto-apply-log-store';

describe('analyzeJob with zero issues: alt-text auto-apply pass', () => {
  beforeEach(() => {
    vi.mocked(appendAltTextAutoApplyPass).mockReset().mockResolvedValue(null);
    mockJobUpdate.mockClear();
    mockExecuteRaw.mockClear();
  });

  it('appends a pass with nothing held under the current threshold, and no draft decisions', async () => {
    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(result.analyzed).toBe(0);
    expect(appendAltTextAutoApplyPass).toHaveBeenCalledTimes(1);
    expect(appendAltTextAutoApplyPass).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0, at: expect.any(String) }),
      [],
    );
  });

  it('also records effectiveAiRemediationModes (with its first-pass companion) and the job options snapshot, not just the alt-text log', async () => {
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    // Codex/CodeRabbit round-2 finding: these are their own jsonb_set
    // keys now, not a whole-output prisma.job.update -- see
    // ai-analysis-zero-issue-keeps-alt-log.test.ts for why.
    expect(mockJobUpdate).not.toHaveBeenCalled();
    const [modesStrings, modesPayload, firstPassPayload] = mockExecuteRaw.mock.calls[0] as [string[], string, string];
    expect(modesStrings.join('?')).toContain("'{effectiveAiRemediationModes}'");
    expect(modesStrings.join('?')).toContain("'{effectiveAiRemediationModesFirstPass}'");
    expect(JSON.parse(modesPayload)).toEqual(expect.objectContaining({ altTextAutoApplyThreshold: 'HIGH_MEDIUM' }));
    expect(JSON.parse(firstPassPayload)).toEqual(expect.objectContaining({ altTextAutoApplyThreshold: 'HIGH_MEDIUM' }));

    const [snapshotStrings, snapshotPayload] = mockExecuteRaw.mock.calls[1] as [string[], string];
    expect(snapshotStrings.join('?')).toContain("'{jobOptionsSnapshot}'");
    expect(JSON.parse(snapshotPayload).altTextAutoApplyThreshold).toEqual(expect.objectContaining({ effective: 'HIGH_MEDIUM' }));
  });

  it('still finishes the pass when recording it fails', async () => {
    vi.mocked(appendAltTextAutoApplyPass).mockRejectedValueOnce(new Error('db down'));

    await expect(aiAnalysisService.analyzeJob('job-1', 'tenant-1')).resolves.toMatchObject({ analyzed: 0 });
  });
});
