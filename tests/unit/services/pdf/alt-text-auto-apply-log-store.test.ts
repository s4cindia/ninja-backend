/**
 * appendAltTextAutoApplyPass: the alt-draft record is written as its own
 * Job.output key under a row lock, never as a whole-output rewrite.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const tx = { $queryRaw: vi.fn(), $executeRaw: vi.fn() };
vi.mock('../../../../src/lib/prisma', () => ({
  default: { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) },
}));

import prisma from '../../../../src/lib/prisma';
import { appendAltTextAutoApplyPass } from '../../../../src/services/pdf/alt-text-auto-apply-log-store';

const sql = (call: any[]): string => (call[0] as string[]).join('?').replace(/\s+/g, ' ');
const PASS = { at: '2026-01-01T00:00:00.000Z', threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 0 };
const decision = { fingerprint: 'A', issueId: 'id-A', suggestionType: 'alt-text', model: 'gemini-flash', confidence: 0.95, decision: 'applied' as const, reviewCause: null };

describe('appendAltTextAutoApplyPass', () => {
  beforeEach(() => {
    tx.$queryRaw.mockReset();
    tx.$executeRaw.mockReset().mockResolvedValue(1);
  });

  it('locks the job row, merges with the locked copy, and sets only that key', async () => {
    const earlier = { passes: [{ pass: 1, at: 'x', threshold: 'HIGH_MEDIUM', cutoff: 0.7, lowConfidenceHeld: 1, drafts: 1 }], drafts: {} };
    tx.$queryRaw.mockResolvedValueOnce([{ log: earlier }]);

    const merged = await appendAltTextAutoApplyPass('job-1', PASS, [decision]);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const read = sql(tx.$queryRaw.mock.calls[0]);
    expect(read).toContain('FOR UPDATE');
    expect(read).toContain("\"output\"->'altTextAutoApplyLog'");
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['job-1']);

    const write = sql(tx.$executeRaw.mock.calls[0]);
    expect(write).toContain('jsonb_set(');
    expect(write).toContain("'{altTextAutoApplyLog}'");
    expect(write).toContain('"output" ELSE \'{}\'::jsonb END');
    const [payload, id] = tx.$executeRaw.mock.calls[0].slice(1);
    expect(id).toBe('job-1');
    // Only the log is sent, built on the locked copy: pass 2 after pass 1.
    expect(JSON.parse(payload)).toEqual(merged);
    expect(merged?.passes.map((p) => p.pass)).toEqual([1, 2]);
    expect(Object.keys(JSON.parse(payload))).toEqual(['passes', 'drafts']);
  });

  it('writes nothing for a job that no longer exists', async () => {
    tx.$queryRaw.mockResolvedValueOnce([]);
    expect(await appendAltTextAutoApplyPass('gone', PASS, [decision])).toBeNull();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});
