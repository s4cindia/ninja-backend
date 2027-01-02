/**
 * The Auto Mode budget, checked during an analysis pass (2027-01-02).
 *
 * The loop used to check its cost limit only before each round, so one
 * round's analysis could spend any amount past it (a whole-book analysis is
 * several dollars against a default limit of two). analyzeJob now asks this
 * tracker before it sends each issue to the AI: once the spend so far, plus
 * the expected cost of the issues already in flight, plus the next issue,
 * would go past what is left of the budget, nothing more is sent. Issues
 * already sent finish and their results are kept, so the run can only go
 * past the limit by what is in flight (at most the analysis concurrency).
 */

export interface AnalysisCostGuard {
  /** USD this pass may spend: the run's limit less what it has spent. */
  remainingUsd: number;
  /** Expected cost of one issue before this pass has finished any (e.g. the
   *  upload-time analysis's own average). Without one, the first issues are
   *  sent and the average of those that finish is used from then on. */
  fallbackPerIssueUsd?: number;
  /** Told this pass's spend so far each time an issue finishes. */
  onSpend?: (spentUsd: number) => void;
}

export class AnalysisBudgetTracker {
  private inFlight = 0;
  private finished = 0;
  private stoppedFlag = false;
  private notAnalysedCount = 0;

  constructor(
    private readonly guard: AnalysisCostGuard,
    /** This pass's spend so far, in USD. */
    private readonly spentUsd: () => number,
  ) {}

  /** Whether one more issue may be sent now. Once refused, every later issue is refused too. */
  admit(): boolean {
    if (!this.stoppedFlag) {
      const spent = this.spentUsd();
      const perIssue = this.finished > 0 ? spent / this.finished : (this.guard.fallbackPerIssueUsd ?? 0);
      if (spent >= this.guard.remainingUsd || spent + (this.inFlight + 1) * perIssue > this.guard.remainingUsd) {
        this.stoppedFlag = true;
      }
    }
    if (this.stoppedFlag) {
      this.notAnalysedCount++;
      return false;
    }
    this.inFlight++;
    return true;
  }

  /** An admitted issue has finished (its tokens are counted). */
  settle(): void {
    this.inFlight--;
    this.finished++;
    this.guard.onSpend?.(this.spentUsd());
  }

  get stopped(): boolean {
    return this.stoppedFlag;
  }

  /** Issues refused because of the budget. */
  get notAnalysed(): number {
    return this.notAnalysedCount;
  }
}
