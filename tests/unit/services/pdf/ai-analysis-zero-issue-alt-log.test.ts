/**
 * analyzeJob with zero issues still records its pass in the alt-text
 * auto-apply log (nothing held, the current threshold), non-fatally.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({ id: 'job-1', status: 'COMPLETED', output: { fileName: 'synthetic.pdf', auditReport: { issues: [] } } })),
    },
    tenant: { findUnique: vi.fn(async () => ({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH_MEDIUM' } } })) },
    aiAnalysis: { deleteMany: vi.fn(async () => ({ count: 0 })) },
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

  it('still finishes the pass when recording it fails', async () => {
    vi.mocked(appendAltTextAutoApplyPass).mockRejectedValueOnce(new Error('db down'));

    await expect(aiAnalysisService.analyzeJob('job-1', 'tenant-1')).resolves.toMatchObject({ analyzed: 0 });
  });
});
