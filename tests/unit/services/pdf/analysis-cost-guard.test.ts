/**
 * The Auto Mode budget checked during an analysis pass
 * (AnalysisBudgetTracker), and the round's spend shown while it runs
 * (LiveSpendRecorder, liveSpendUsd).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/services/pdf/job-output-key', () => ({ writeJobOutputKey: vi.fn(async () => undefined) }));

import { AnalysisBudgetTracker } from '../../../../src/services/pdf/analysis-cost-guard';
import { LiveSpendRecorder, clearLiveSpend, liveSpendUsd, LIVE_SPEND_MIN_INTERVAL_MS } from '../../../../src/services/pdf/live-spend';
import { writeJobOutputKey } from '../../../../src/services/pdf/job-output-key';

describe('AnalysisBudgetTracker', () => {
  it('admits issues while the next one fits, counting what is in flight, then refuses every later one', () => {
    let spent = 0;
    const t = new AnalysisBudgetTracker({ remainingUsd: 1, fallbackPerIssueUsd: 0.3 }, () => spent);
    expect(t.admit()).toBe(true); // 0 + 1 x 0.3
    expect(t.admit()).toBe(true); // 0 + 2 x 0.3
    expect(t.admit()).toBe(true); // 0 + 3 x 0.3
    expect(t.admit()).toBe(false); // 0 + 4 x 0.3 > 1
    // Stopped for good, even once spend comes in under the estimate.
    spent = 0.1;
    t.settle();
    expect(t.admit()).toBe(false);
    expect(t.stopped).toBe(true);
    expect(t.notAnalysed).toBe(2);
  });

  it("uses the pass's own average once an issue has finished", () => {
    let spent = 0;
    const t = new AnalysisBudgetTracker({ remainingUsd: 1 }, () => spent);
    expect(t.admit()).toBe(true); // no estimate yet
    spent = 0.4;
    t.settle(); // average 0.4
    expect(t.admit()).toBe(true); // 0.4 + 1 x 0.4 = 0.8
    expect(t.admit()).toBe(false); // 0.4 + 2 x 0.4 = 1.2
  });

  it('refuses everything when nothing is left', () => {
    const t = new AnalysisBudgetTracker({ remainingUsd: 0 }, () => 0);
    expect(t.admit()).toBe(false);
    expect(t.notAnalysed).toBe(1);
  });

  it('reports the spend each time an issue finishes', () => {
    const onSpend = vi.fn();
    const t = new AnalysisBudgetTracker({ remainingUsd: 5, onSpend }, () => 0.25);
    t.admit();
    t.settle();
    expect(onSpend).toHaveBeenCalledWith(0.25);
  });
});

describe('LiveSpendRecorder', () => {
  beforeEach(() => vi.mocked(writeJobOutputKey).mockClear());

  const written = () => vi.mocked(writeJobOutputKey).mock.calls.map((c) => (c[2] as { roundUsd: number } | null)?.roundUsd ?? null);

  it('writes once the spend has grown by the step, or the interval has passed', async () => {
    let now = 0;
    const r = new LiveSpendRecorder('job-1', 7, () => now);
    r.record(0.06); // +0.06: written
    r.record(0.08); // +0.02 soon after: skipped
    now = LIVE_SPEND_MIN_INTERVAL_MS;
    r.record(0.09); // +0.03 after the interval: written
    r.record(0.09); // unchanged: skipped
    await r.flush(0.2); // the final value, whatever the step
    expect(written()).toEqual([0.06, 0.09, 0.2]);
    expect(vi.mocked(writeJobOutputKey).mock.calls[0]).toEqual(['job-1', 'autoModeLiveSpend', expect.objectContaining({ cycleNumber: 7 })]);
  });

  it('writes only its own key, and clears it with null', async () => {
    await clearLiveSpend('job-1');
    expect(writeJobOutputKey).toHaveBeenCalledWith('job-1', 'autoModeLiveSpend', null);
  });
});

describe('liveSpendUsd', () => {
  it('adds the live value only while the run is running', () => {
    const output = { autoModeLiveSpend: { roundUsd: 1.25, cycleNumber: 1, at: 'x' } };
    expect(liveSpendUsd(output, true)).toBe(1.25);
    expect(liveSpendUsd(output, false)).toBe(0);
    expect(liveSpendUsd({ autoModeLiveSpend: null }, true)).toBe(0);
    expect(liveSpendUsd(null, true)).toBe(0);
  });
});
