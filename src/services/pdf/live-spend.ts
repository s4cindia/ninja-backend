/**
 * The Auto Mode round's AI spend while its analysis runs (2027-01-02).
 *
 * The run's billed total (PdfAutoRemediationRun.autoCostSpentUsd) only grows
 * once a round ends, so a long first round showed $0.00 the whole time.
 * While the analysis runs, its spend so far is written to
 * Job.output.autoModeLiveSpend (that key alone, writeJobOutputKey), and the
 * status endpoint adds it to the billed total while the run is running. It
 * is display only: billing, resume and interruption never read it. The loop
 * clears it once the round's spend is billed, and when a run starts or ends.
 */
import { writeJobOutputKey } from './job-output-key';

/** Write again once the spend has grown by this much... */
export const LIVE_SPEND_MIN_STEP_USD = 0.05;
/** ...or once this long has passed since the last write (and it has grown). */
export const LIVE_SPEND_MIN_INTERVAL_MS = 15_000;

/** Job.output.autoModeLiveSpend. */
export interface AutoModeLiveSpend {
  /** This round's AI analysis spend so far, not yet in the billed total. */
  roundUsd: number;
  cycleNumber: number;
  at: string;
}

const roundUsd = (usd: number): number => Math.round(usd * 1_000_000) / 1_000_000;

export class LiveSpendRecorder {
  private lastUsd = 0;
  private lastAt = 0;
  /** Writes in order, so an older value never lands after a newer one. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly jobId: string,
    private readonly cycleNumber: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The pass's spend so far: written when it has grown enough, or enough time has passed. */
  readonly record = (spentUsd: number): void => {
    if (spentUsd <= this.lastUsd) return;
    const at = this.now();
    if (spentUsd - this.lastUsd < LIVE_SPEND_MIN_STEP_USD && at - this.lastAt < LIVE_SPEND_MIN_INTERVAL_MS) return;
    this.write(spentUsd, at);
  };

  /** The pass's final spend, written whatever the step, once earlier writes have landed. */
  async flush(spentUsd: number): Promise<void> {
    if (spentUsd > this.lastUsd) this.write(spentUsd, this.now());
    await this.chain;
  }

  private write(spentUsd: number, at: number): void {
    this.lastUsd = spentUsd;
    this.lastAt = at;
    const value: AutoModeLiveSpend = { roundUsd: roundUsd(spentUsd), cycleNumber: this.cycleNumber, at: new Date(at).toISOString() };
    this.chain = this.chain.then(async () => { await writeJobOutputKey(this.jobId, 'autoModeLiveSpend', value); });
  }
}

/** Clears the live value (the round's spend is billed, or no round is running). */
export async function clearLiveSpend(jobId: string): Promise<void> {
  await writeJobOutputKey(jobId, 'autoModeLiveSpend', null);
}

/** The live value to add to the billed total: only while the run is running. */
export function liveSpendUsd(output: unknown, running: boolean): number {
  if (!running) return 0;
  const live = (output as { autoModeLiveSpend?: Partial<AutoModeLiveSpend> | null } | null)?.autoModeLiveSpend;
  return typeof live?.roundUsd === 'number' && live.roundUsd > 0 ? live.roundUsd : 0;
}
