/**
 * Codex/CodeRabbit finding on PR #1186 round 2: the zero-issues
 * early-return path saved effectiveAiRemediationModes/...FirstPass with a
 * whole-output prisma.job.update, spreading the in-memory `output`
 * captured at the top of the call -- BEFORE appendAltTextAutoApplyPass's
 * own jsonb_set write landed. That whole-output write then overwrote the
 * row with the stale copy, wiping the just-appended altTextAutoApplyLog
 * entry back out.
 *
 * Unlike ai-analysis-zero-issue-alt-log.test.ts (which mocks
 * appendAltTextAutoApplyPass away entirely, so it can't see this), this
 * models Job.output as one shared JSONB column -- jsonb_set merges a
 * single key, a whole-object SET replaces the row, same as real Postgres
 * -- so a regression back to a whole-output write here would fail this.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { row, fakePrisma } = vi.hoisted(() => {
  function lastJsonbPathKey(sqlFragment: string): string | null {
    const matches = [...sqlFragment.matchAll(/'\{(\w+)\}'/g)];
    return matches.length ? matches[matches.length - 1][1] : null;
  }

  const row: { output: Record<string, unknown> } = {
    output: { fileName: 'synthetic.pdf', auditReport: { issues: [] } },
  };

  // Models jsonb_set: only the key named by the '{key}' path literal just
  // before each interpolated value is replaced; every other key survives.
  function executeRawOnRow(strings: TemplateStringsArray, ...values: unknown[]) {
    values.forEach((value, i) => {
      const key = lastJsonbPathKey(strings[i]);
      if (key && typeof value === 'string') {
        row.output = { ...row.output, [key]: JSON.parse(value) };
      }
    });
    return Promise.resolve(1);
  }

  const tx = {
    $queryRaw: vi.fn(async () => [{ log: row.output.altTextAutoApplyLog ?? null }]),
    $executeRaw: vi.fn(executeRawOnRow),
  };

  const fakePrisma = {
    job: {
      findUnique: vi.fn(async () => ({
        id: 'job-1',
        tenantId: 'tenant-1',
        status: 'COMPLETED',
        fullAutoMode: null,
        autoEscalateOnStall: null,
        produceAccessibleEpub: null,
        altTextAutoApplyThreshold: null,
        output: row.output,
      })),
      // Models the OLD, buggy write this guards against: a whole-object
      // SET, same as Prisma's real behaviour on a Json column -- if
      // anything goes back to calling this with the whole output, it
      // genuinely replaces the row, same as Postgres would.
      update: vi.fn(async (args: { data: { output?: Record<string, unknown> } }) => {
        if (args.data.output) row.output = args.data.output;
        return { output: row.output };
      }),
    },
    tenant: {
      findUnique: vi.fn(async () => ({ settings: { aiRemediation: { altTextAutoApplyThreshold: 'HIGH_MEDIUM' } } })),
    },
    aiAnalysis: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: vi.fn(executeRawOnRow),
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };

  return { row, fakePrisma };
});

vi.mock('../../../../src/lib/prisma', () => ({ default: fakePrisma }));

import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';

describe('analyzeJob with zero issues: mode-keys write does not wipe the alt-text log', () => {
  beforeEach(() => {
    row.output = { fileName: 'synthetic.pdf', auditReport: { issues: [] } };
    vi.clearAllMocks();
  });

  it('keeps the just-appended altTextAutoApplyLog entry after writing effectiveAiRemediationModes and the job options snapshot', async () => {
    const result = await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(result.analyzed).toBe(0);
    const log = row.output.altTextAutoApplyLog as { passes: unknown[] } | undefined;
    expect(log?.passes).toHaveLength(1);
    expect(row.output.effectiveAiRemediationModes).toEqual(
      expect.objectContaining({ altTextAutoApplyThreshold: 'HIGH_MEDIUM' }),
    );
    expect(row.output.effectiveAiRemediationModesFirstPass).toEqual(
      expect.objectContaining({ altTextAutoApplyThreshold: 'HIGH_MEDIUM' }),
    );
    expect(row.output.jobOptionsSnapshot).toBeDefined();
  });

  it('keeps the alt-text log across two consecutive zero-issue passes (each pass appends, neither wipes)', async () => {
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');
    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    const log = row.output.altTextAutoApplyLog as { passes: unknown[] } | undefined;
    expect(log?.passes).toHaveLength(2);
    expect(row.output.effectiveAiRemediationModes).toBeDefined();
  });
});
