/**
 * 5b-2: an Ace failure is recorded as "not run" and is never a pass.
 * runAudit's other checks are stubbed; only the Ace outcome varies.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ace = vi.hoisted(() => ({ runAce: vi.fn() }));
vi.mock('../../../../src/services/epub/ace-client.service', () => ({ runAce: ace.runAce }));
vi.mock('../../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../src/lib/prisma', () => ({ default: {} }));
vi.mock('../../../../src/services/epub/epub-js-auditor.service', () => ({ epubJSAuditor: { audit: vi.fn(async () => ({ issues: [] })) } }));
vi.mock('../../../../src/services/epub/profiles/profile-detector.service', () => ({ detectPublisherProfile: vi.fn(async () => ({ publisher: null })) }));
vi.mock('../../../../src/services/epub/profiles/prh-uk', () => ({ runPrhUkValidators: vi.fn(async () => []) }));
vi.mock('../../../../src/services/artifact.service', () => ({ artifactService: { saveArtifact: vi.fn(async () => undefined) } }));
vi.mock('../../../../src/services/issues/issue-dismissal.service', () => ({ attachDismissals: vi.fn(async (_id: string, issues: unknown[]) => issues) }));

import { epubAuditService } from '../../../../src/services/epub/epub-audit.service';

const CLEAN_EPUBCHECK = { isValid: true, epubVersion: '3.0', errors: [], warnings: [], fatalErrors: [] };
const ACE_RESULT = {
  score: 100, violations: [],
  metadata: { conformsTo: [], accessMode: [], accessibilityFeature: [], accessibilityHazard: [] },
  outlines: { toc: [], headings: [] },
};

type Audit = Awaited<ReturnType<typeof epubAuditService.runAudit>>;

async function audit(): Promise<Audit> {
  return (await epubAuditService.runAudit(Buffer.from('PK synthetic'), 'job-1', 'synthetic.epub')) as Audit;
}

describe('runAudit: the Ace limit', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const svc = epubAuditService as unknown as Record<string, unknown>;
    vi.spyOn(svc as never, 'runEpubCheck' as never).mockResolvedValue(CLEAN_EPUBCHECK as never);
    vi.spyOn(svc as never, 'storeResult' as never).mockResolvedValue(undefined as never);
    ace.runAce.mockReset();
    ace.runAce.mockResolvedValue({ status: 'ran', result: ACE_RESULT, durationMs: 1200 });
  });

  it('asks for the large-EPUB limit only when the caller heartbeats the job (allowLongAce)', async () => {
    await epubAuditService.runAudit(Buffer.from('PK synthetic'), 'job-1', 'synthetic.epub', { allowLongAce: true });
    expect(ace.runAce).toHaveBeenLastCalledWith(expect.any(Buffer), 'synthetic.epub', { allowLargeLimit: true });

    await epubAuditService.runAudit(Buffer.from('PK synthetic'), 'job-1', 'synthetic.epub');
    expect(ace.runAce).toHaveBeenLastCalledWith(expect.any(Buffer), 'synthetic.epub', { allowLargeLimit: false });
  });
});

describe('runAudit: the Ace outcome', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const svc = epubAuditService as unknown as Record<string, unknown>;
    vi.spyOn(svc as never, 'runEpubCheck' as never).mockResolvedValue(CLEAN_EPUBCHECK as never);
    vi.spyOn(svc as never, 'storeResult' as never).mockResolvedValue(undefined as never);
  });

  it('records that Ace ran, and a clean book can be accessible', async () => {
    ace.runAce.mockResolvedValue({ status: 'ran', result: ACE_RESULT, durationMs: 1200 });
    const result = await audit();
    expect(result.aceRun).toEqual({ status: 'ran', durationMs: 1200 });
    expect(result.aceResult).toEqual(ACE_RESULT);
    expect(result.isAccessible).toBe(true);
    expect(result.scoreComplete).toBe(true);
    expect(result).not.toHaveProperty('scoreIncompleteReason');
  });

  it('records "not run" with its reason, and the same clean book is never accessible', async () => {
    ace.runAce.mockResolvedValue({
      status: 'not-run', reason: 'service-error', message: 'ACE microservice returned status 500', durationMs: 600000, httpStatus: 500, serviceReason: 'timeout',
    });
    const result = await audit();
    expect(result.aceRun).toEqual({
      status: 'not-run', reason: 'service-error', message: 'ACE microservice returned status 500', durationMs: 600000, httpStatus: 500, serviceReason: 'timeout',
    });
    expect(result.aceResult).toBeNull();
    expect(result.isAccessible).toBe(false);
    // The score is still computed, but marked incomplete, with the reason.
    expect(typeof result.score).toBe('number');
    expect(result.scoreComplete).toBe(false);
    expect(result.scoreIncompleteReason).toBe('Ace not run (service-error)');
  });
});
