import { describe, it, expect } from 'vitest';
import { carriedPendingTableReview, staleSuggestionPruneWhere, resolveSuggestionStatus, buildIssueFingerprint, resolveCarriedFailedAttempts, resolveCarriedLastErrorReason, resolveCarriedAppliedAt, resolveCarriedManualReviewCompletedAt, resolveCarriedReviewFields, isIssueCodeOutsideAiCoverage, canReviewIssue, NOT_APPLICABLE_STATUS, linkAutoSwitchOffReason, isLinkAutoSwitchOffDecline } from '../../../../src/services/pdf/ai-analysis.service';

const FP = 'MATTERHORN-13-001:img_p150_0_Im0';

describe('resolveSuggestionStatus', () => {
  it('preserves "applied" when fingerprint, suggestionType, and value are all unchanged', () => {
    const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf');
    expect(result.status).toBe('applied');
    expect(result.appliedButUnresolved).toBe(false);
    expect(result.findingUnchanged).toBe(true);
  });

  it('resets to the default status when suggestionType changed', () => {
    const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text-decorative', value: undefined };

    const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf');
    expect(result.status).toBe('pending');
    expect(result.findingUnchanged).toBe(false);
  });

  it('resets to the default status when value changed', () => {
    const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A green pear' };

    expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('pending');
  });

  it('resets to the default status when the issue fingerprint changed, even with the same type and value', () => {
    // The exact collision CodeRabbit flagged: two genuinely different issues (here,
    // different images) can coincidentally compute the same suggestionType + value.
    // Without the fingerprint check this would wrongly stay 'applied'.
    const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };
    const differentFingerprint = 'MATTERHORN-13-001:img_p151_0_Im0';

    expect(resolveSuggestionStatus(existing, suggestion, differentFingerprint, 'apply-to-pdf').status).toBe('pending');
  });

  it('resets to the default status when the existing row has no fingerprint (pre-migration row)', () => {
    // A null issueFingerprint never equals a freshly computed one, so pre-migration
    // rows safely fall through exactly once — identical to the prior unconditional
    // reset behavior, not a regression — then self-heal once repopulated.
    const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: null };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('pending');
  });

  it.each(['pending', 'rejected', 'approved'])(
    'falls through to the default status when the existing status is %s (not applied)',
    (existingStatus) => {
      const existing = { status: existingStatus, suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
      const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

      expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('pending');
    }
  );

  it('uses the default status when there is no existing row (first analysis)', () => {
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };
    expect(resolveSuggestionStatus(null, suggestion, FP, 'apply-to-pdf').status).toBe('pending');
  });

  it('defaults to "approved" (not "pending") for auto-resolve suggestions', () => {
    const suggestion = { suggestionType: 'pdfua-identifier', value: undefined };
    expect(resolveSuggestionStatus(null, suggestion, 'PDFUA-IDENTIFIER-MISSING', 'auto-resolve').status).toBe('approved');
  });

  it('never preserves "applied" for a value-less suggestion, even when fingerprint and suggestionType match', () => {
    // Value-less, rule-based suggestions (table-header-fix, heading-fix,
    // alt-text-decorative, ...) compute identically regardless of which element
    // they're about, and doc-level codes share one fingerprint for the whole
    // document — so requiring a genuine value stays a second, independent guard.
    const existing = { status: 'applied', suggestionType: 'heading-fix', value: null, issueFingerprint: 'HEADING-SKIP' };
    const suggestion = { suggestionType: 'heading-fix', value: undefined };

    expect(resolveSuggestionStatus(existing, suggestion, 'HEADING-SKIP', 'apply-to-pdf').status).toBe('pending');
  });

  it('preserves "applied" for a genuine, matching non-null value with a matching fingerprint', () => {
    const cfp = 'COLOR-CONTRAST:3:100:450';
    const existing = { status: 'applied', suggestionType: 'color-contrast-fix', value: '#1a1a1a', issueFingerprint: cfp };
    const suggestion = { suggestionType: 'color-contrast-fix', value: '#1a1a1a' };

    expect(resolveSuggestionStatus(existing, suggestion, cfp, 'apply-to-pdf').status).toBe('applied');
  });

  /**
   * Real incident (X1.pdf, 2026-10-20): 'failed' (set by
   * applyApprovedSuggestions once a suggestion has failed MAX_APPLY_ATTEMPTS
   * times) must be preserved the same way 'applied' is -- without this, the
   * very next re-analysis pass would silently overwrite 'failed' back to
   * 'approved'/'pending' (since 'failed' !== 'applied' fell straight through
   * to defaultStatus), completely undoing the retry cap and reproducing the
   * exact bug it exists to prevent.
   */
  it('preserves "failed" when fingerprint, suggestionType, and value are all unchanged -- a permanently-broken suggestion must not be silently resurrected', () => {
    const existing = { status: 'failed', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('failed');
  });

  it('resets a "failed" suggestion to the default status when the underlying finding genuinely changed -- a different finding deserves a fresh attempt', () => {
    const existing = { status: 'failed', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A green pear' };

    expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('pending');
  });

  // QC Theme E, item 7: an already-tagged image's suggestion goes terminal
  // 'not-applicable'. The next analysis pass must not hand it back to
  // 'pending', or Auto Mode would count it as outstanding work again.
  it('preserves "not-applicable" across a re-analysis while the finding is unchanged', () => {
    const existing = { status: NOT_APPLICABLE_STATUS, suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    expect(resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf').status).toBe('not-applicable');
  });

  it('resets "not-applicable" to the default status when the finding genuinely changed', () => {
    const existing = { status: NOT_APPLICABLE_STATUS, suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    expect(resolveSuggestionStatus(existing, suggestion, 'MATTERHORN-13-001:img_p151_0_Im0', 'apply-to-pdf').status).toBe('pending');
  });

  // QC brief Theme B (internal 2026-11-23 QC brief):
  // appliedButUnresolved -- a row marked 'applied' whose identical finding a
  // genuinely FRESH, post-apply audit still detects.
  describe('appliedButUnresolved', () => {
    const appliedAt = new Date('2026-11-20T00:00:00Z');

    it('(d) flags appliedButUnresolved and resets status when a fresh post-apply audit still finds the identical finding', () => {
      const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP, appliedAt };
      const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };
      const reportAuditedAt = new Date('2026-11-21T00:00:00Z'); // after appliedAt

      const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf', reportAuditedAt);
      expect(result.status).toBe('pending');
      expect(result.appliedButUnresolved).toBe(true);
      expect(result.findingUnchanged).toBe(true);
    });

    it('(f) does not flag when the audit report predates the apply (a bare Re-run AI Analysis re-processing a stale, pre-apply report)', () => {
      const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP, appliedAt };
      const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };
      const reportAuditedAt = new Date('2026-11-19T00:00:00Z'); // before appliedAt

      const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf', reportAuditedAt);
      expect(result.status).toBe('applied');
      expect(result.appliedButUnresolved).toBe(false);
    });

    it('(h) a manual Apply, followed by a Re-audit, followed by Re-run AI Analysis, sets the flag when the finding persists', () => {
      // Step 1 -- manual Apply: the single-apply controller sets
      // status: 'applied' and stamps appliedAt at that exact moment.
      const stepOneAppliedAt = new Date('2026-11-20T10:00:00Z');
      const existingRowAfterApply = {
        status: 'applied',
        suggestionType: 'alt-text',
        value: 'A red apple',
        issueFingerprint: FP,
        appliedAt: stepOneAppliedAt,
      };

      // Step 2 -- Re-audit: a genuinely fresh audit runs AFTER the apply and
      // persists a new job.output.auditReport with its own, later auditedAt
      // -- confirmed real (not assumed) by tracing both reauditAndCompare
      // caller sites (auto-remediation-loop.service.ts and
      // pdf-remediation.controller.ts's manual Re-audit endpoint), which
      // both write `auditReport: comparisonResult.reauditReport` into
      // job.output on success. The finding PERSISTS in that fresh report
      // (same fingerprint, same suggestion), which is exactly what
      // resolveSuggestionStatus's `suggestion` argument below represents.
      const stepTwoReportAuditedAt = new Date('2026-11-20T11:00:00Z'); // after stepOneAppliedAt
      const sameSuggestionStillFound = { suggestionType: 'alt-text', value: 'A red apple' };

      // Step 3 -- Re-run AI Analysis: analyzeJob reads this now-fresh
      // auditReport.auditedAt and passes it through to resolveSuggestionStatus.
      const result = resolveSuggestionStatus(
        existingRowAfterApply, sameSuggestionStillFound, FP, 'apply-to-pdf', stepTwoReportAuditedAt
      );

      expect(result.status).toBe('pending');
      expect(result.appliedButUnresolved).toBe(true);
    });

    it('does not flag when reportAuditedAt is missing entirely', () => {
      const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP, appliedAt };
      const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

      const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf', null);
      expect(result.status).toBe('applied');
      expect(result.appliedButUnresolved).toBe(false);
    });

    it('does not flag when the existing row has no appliedAt (pre-migration row) -- declines rather than guesses', () => {
      const existing = { status: 'applied', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: FP, appliedAt: null };
      const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };
      const reportAuditedAt = new Date('2026-11-21T00:00:00Z');

      const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf', reportAuditedAt);
      expect(result.status).toBe('applied');
      expect(result.appliedButUnresolved).toBe(false);
    });

    // (i) Real bug caught in review, 2026-11-23: a flagged row's own status
    // is reset to defaultStatus ('pending'), which is neither 'applied' nor
    // 'failed' -- without the dedicated appliedButUnresolved carry-forward
    // branch, THIS row would fall into the function's first early-exit
    // branch on the very next analysis pass and silently lose the flag. In
    // Auto Mode, which re-analyzes every round, that re-enables the exact
    // re-apply loop this flag exists to stop, on alternate rounds.
    it('(i) a SECOND analysis run on an already-flagged row, with the same finding still present, keeps the flag -- the bug this guards against would otherwise clear it and re-enable the auto-loop', () => {
      // The row as it sits after round N's analysis already flagged it:
      // status was reset away from 'applied' to the default, and the flag
      // is set. appliedAt is still the ORIGINAL apply timestamp (carried
      // forward by resolveCarriedAppliedAt, per findingUnchanged).
      const alreadyFlaggedRow = {
        status: 'pending',
        suggestionType: 'alt-text',
        value: 'A red apple',
        issueFingerprint: FP,
        appliedAt,
        appliedButUnresolved: true,
      };
      // Round N+1's analysis: same finding, same fingerprint -- the auto
      // loop must have skipped applying this row in between (it's excluded
      // while flagged), so nothing about the underlying finding changed.
      const sameSuggestionStillFound = { suggestionType: 'alt-text', value: 'A red apple' };

      const result = resolveSuggestionStatus(
        alreadyFlaggedRow, sameSuggestionStillFound, FP, 'apply-to-pdf', new Date('2026-11-22T00:00:00Z')
      );

      expect(result.appliedButUnresolved).toBe(true);
      expect(result.findingUnchanged).toBe(true);
      expect(result.status).toBe('pending');
    });

    it('(i) clears the flag when the fingerprint changes -- a genuinely new finding landed at this id/fingerprint-driven lookup', () => {
      const alreadyFlaggedRow = {
        status: 'pending',
        suggestionType: 'alt-text',
        value: 'A red apple',
        issueFingerprint: FP,
        appliedAt,
        appliedButUnresolved: true,
      };
      const differentFinding = { suggestionType: 'alt-text', value: 'A blue banana' };

      const result = resolveSuggestionStatus(alreadyFlaggedRow, differentFinding, 'A-DIFFERENT-FINGERPRINT', 'apply-to-pdf', null);

      expect(result.appliedButUnresolved).toBe(false);
      expect(result.findingUnchanged).toBe(false);
      expect(result.status).toBe('pending');
    });

    it('(i) keeps the flag even when the AI suggestion\'s own wording changes for the same fingerprint -- only a fingerprint change (a new finding) or a reject clears it, not a reworded suggestion', () => {
      const alreadyFlaggedRow = {
        status: 'pending',
        suggestionType: 'alt-text',
        value: 'A red apple',
        issueFingerprint: FP,
        appliedAt,
        appliedButUnresolved: true,
      };
      const rewordedSameFinding = { suggestionType: 'alt-text', value: 'A shiny red apple on a table' };

      const result = resolveSuggestionStatus(alreadyFlaggedRow, rewordedSameFinding, FP, 'apply-to-pdf', null);

      expect(result.appliedButUnresolved).toBe(true);
      expect(result.findingUnchanged).toBe(true);
    });
  });
});

describe('resolveCarriedAppliedAt', () => {
  it('(g) carries the existing appliedAt forward when the finding is unchanged -- a re-apply alone must not clear it, only the next audit can', () => {
    const appliedAt = new Date('2026-11-20T00:00:00Z');
    expect(resolveCarriedAppliedAt({ appliedAt }, true)).toBe(appliedAt);
  });

  it('resets to null when the finding genuinely changed', () => {
    const appliedAt = new Date('2026-11-20T00:00:00Z');
    expect(resolveCarriedAppliedAt({ appliedAt }, false)).toBeNull();
  });

  it('starts a genuinely new row (no existing match) at null', () => {
    expect(resolveCarriedAppliedAt(null, true)).toBeNull();
  });
});

// QC brief Theme B3 (internal 2026-11-23 QC brief): same
// bug class as PR #876's appliedButUnresolved carry-forward fix -- a
// completed-review row's own status is already back to a normal terminal
// value by the time a human finishes reviewing it, so without this it
// would fall into resolveSuggestionStatus's first early-exit branch on the
// very next analysis pass and silently lose the flag (and, worse, let a
// fresh AI guess overwrite the human-reviewed value).
describe('resolveSuggestionStatus: manualReviewCompletedAt (Theme B3)', () => {
  const FP = 'MATTERHORN-13-001:img_p10_0_Im0';
  const manualReviewCompletedAt = new Date('2026-11-20T10:00:00Z');

  it('a completed-review row survives a second analysis pass with the same fingerprint, status AND reviewCompleted both preserved', () => {
    const existing = {
      status: 'applied',
      suggestionType: 'alt-text',
      value: 'Quadrant diagram comparing cost and value',
      issueFingerprint: FP,
      manualReviewCompletedAt,
      extendedAlt: 'A fuller structural description...',
      requiresManualReview: true,
    };
    // A fresh analysis pass computes a DIFFERENT-worded short alt --
    // draftComplexImageBaseline runs again every time -- which must not
    // be treated as "the finding changed".
    const freshGuess = { suggestionType: 'alt-text', value: 'A diagram showing cost vs value' };

    const result = resolveSuggestionStatus(existing, freshGuess, FP, 'apply-to-pdf', null);

    expect(result.status).toBe('applied');
    expect(result.reviewCompleted).toBe(true);
    expect(result.findingUnchanged).toBe(true);
  });

  it('clears reviewCompleted when the fingerprint changes (a genuinely different finding landed at this id)', () => {
    const existing = {
      status: 'applied',
      suggestionType: 'alt-text',
      value: 'Quadrant diagram comparing cost and value',
      issueFingerprint: FP,
      manualReviewCompletedAt,
    };
    const differentFinding = { suggestionType: 'alt-text', value: 'A red apple' };

    const result = resolveSuggestionStatus(existing, differentFinding, 'A-DIFFERENT-FINGERPRINT', 'apply-to-pdf', null);

    expect(result.reviewCompleted).toBe(false);
    expect(result.findingUnchanged).toBe(false);
    expect(result.status).toBe('pending');
  });

  it('reviewCompleted survives even when the AI\'s own wording differs AND requiresManualReview differs from the fresh suggestion\'s own guess', () => {
    const existing = {
      status: 'applied',
      suggestionType: 'alt-text',
      value: 'The human-reviewed final description',
      issueFingerprint: FP,
      manualReviewCompletedAt,
      requiresManualReview: true,
    };
    const freshGuess = { suggestionType: 'alt-text', value: 'A completely different-sounding guess', requiresManualReview: false } as never;

    const result = resolveSuggestionStatus(existing, freshGuess, FP, 'apply-to-pdf', null);

    expect(result.reviewCompleted).toBe(true);
  });

  it('a row with no manualReviewCompletedAt at all is unaffected (falls through to the existing applied/failed logic)', () => {
    const existing = {
      status: 'applied',
      suggestionType: 'alt-text',
      value: 'A red apple',
      issueFingerprint: FP,
      manualReviewCompletedAt: null,
    };
    const suggestion = { suggestionType: 'alt-text', value: 'A red apple' };

    const result = resolveSuggestionStatus(existing, suggestion, FP, 'apply-to-pdf', null);

    expect(result.reviewCompleted).toBe(false);
    expect(result.status).toBe('applied');
  });
});

describe('resolveCarriedManualReviewCompletedAt', () => {
  it('carries the existing manualReviewCompletedAt forward when reviewCompleted is true', () => {
    const manualReviewCompletedAt = new Date('2026-11-20T10:00:00Z');
    expect(resolveCarriedManualReviewCompletedAt({ manualReviewCompletedAt }, true)).toBe(manualReviewCompletedAt);
  });

  it('resets to null when reviewCompleted is false (a genuinely new finding)', () => {
    const manualReviewCompletedAt = new Date('2026-11-20T10:00:00Z');
    expect(resolveCarriedManualReviewCompletedAt({ manualReviewCompletedAt }, false)).toBeNull();
  });

  it('starts a genuinely new row (no existing match) at null', () => {
    expect(resolveCarriedManualReviewCompletedAt(null, true)).toBeNull();
  });
});

describe('resolveCarriedReviewFields', () => {
  it('carries all four review fields forward when the snapshot has this fingerprint', () => {
    const reviewedAt = new Date('2026-12-20T10:00:00Z');
    const snapshot = new Map([[FP, { reviewedAt, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat Pro', reviewDecision: 'resolved' }]]);
    expect(resolveCarriedReviewFields(snapshot, FP)).toEqual({
      reviewedAt, reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat Pro', reviewDecision: 'resolved',
    });
  });

  it('stays at null when the snapshot has no entry for this fingerprint (a genuinely different finding, or never reviewed)', () => {
    const snapshot = new Map([[FP, { reviewedAt: new Date(), reviewedBy: 'user-1', reviewReason: 'Fixed in Acrobat Pro', reviewDecision: 'resolved' }]]);
    expect(resolveCarriedReviewFields(snapshot, 'DIFFERENT-CODE:img_p9_0_Im0')).toEqual({
      reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null,
    });
  });

  it('starts a genuinely new row (empty snapshot) at null', () => {
    expect(resolveCarriedReviewFields(new Map(), FP)).toEqual({
      reviewedAt: null, reviewedBy: null, reviewReason: null, reviewDecision: null,
    });
  });
});

describe('isIssueCodeOutsideAiCoverage / canReviewIssue', () => {
  it('reports HEADING-STYLE-MISMATCH as covered (dispatches to heading-promote-fix)', () => {
    expect(isIssueCodeOutsideAiCoverage('HEADING-STYLE-MISMATCH')).toBe(false);
  });

  it('reports the deliberately-undispatched -MANUAL siblings as outside coverage', () => {
    expect(isIssueCodeOutsideAiCoverage('HEADING-IN-PARAGRAPH-MANUAL')).toBe(true);
    expect(isIssueCodeOutsideAiCoverage('TABLE-IN-PARAGRAPH-MANUAL')).toBe(true);
  });

  it('reports an ordinary covered code (e.g. a made-up one) as not outside coverage', () => {
    expect(isIssueCodeOutsideAiCoverage('ALT-TEXT-MISSING')).toBe(false);
  });

  it('reports both missing-name optional-content codes as outside coverage (CodeRabbit finding on PR #1109)', () => {
    expect(isIssueCodeOutsideAiCoverage('MATTERHORN-20-001')).toBe(true);
    expect(isIssueCodeOutsideAiCoverage('MATTERHORN-20-002')).toBe(true);
  });

  it('canReviewIssue allows a materialized row that is guidance-only', () => {
    expect(canReviewIssue({ applyMode: 'guidance-only', requiresManualReview: false }, 'ALT-TEXT-MISSING')).toBe(true);
  });

  // Frontend-reported bug on PR #1109 before merge (2026-12-22): this used
  // to return true, which let Mark Reviewed record reviewedAt/
  // reviewDecision:'resolved' on a Figure whose apply-to-pdf fix never
  // actually ran -- a short-alt/long-description complex-image baseline
  // row flagged requiresManualReview already has its own purpose-built
  // completion path (keepShortAlt / applySuggestion's manualReviewCompleted
  // flag / reject), all gated on real alt text existing first; Mark
  // Reviewed had no such gate. canReviewIssue's own doc comment has the
  // full reasoning.
  it('canReviewIssue disallows a materialized row flagged requiresManualReview when it is apply-to-pdf', () => {
    expect(canReviewIssue({ applyMode: 'apply-to-pdf', requiresManualReview: true }, 'ALT-TEXT-MISSING')).toBe(false);
  });

  it('canReviewIssue disallows a materialized row that is neither guidance-only nor requiresManualReview', () => {
    expect(canReviewIssue({ applyMode: 'apply-to-pdf', requiresManualReview: false }, 'ALT-TEXT-MISSING')).toBe(false);
  });

  it('canReviewIssue falls back to the code-level classification when there is no row at all', () => {
    expect(canReviewIssue(null, 'HEADING-IN-PARAGRAPH-MANUAL')).toBe(true);
    expect(canReviewIssue(null, 'ALT-TEXT-MISSING')).toBe(false);
  });
});

// Real, live-confirmed incident, 2026-11-05 (T4.pdf):
// 18-20 suggestions failed to apply EVERY single Auto Mode round, never
// shrinking, across 10+ rounds -- MAX_APPLY_ATTEMPTS (2) never actually
// engaged for any of them, because issue.id regenerates every round (a
// per-audit sequential counter, not a stable identity) and the upsert's
// `create` branch silently reset failedAttempts to 0 every time it fired.
describe('resolveCarriedFailedAttempts', () => {
  it('carries the fingerprint-matched OLD row\'s failedAttempts forward when this round\'s issue.id has changed (the real bug)', () => {
    // The exact shape analyzeJob hits every round once issue ids start
    // churning: `existing` was found via the fingerprint fallback (a
    // DIFFERENT physical row than the one this round's upsert `where`
    // targets), already carrying 1 real failed attempt from last round.
    const existing = { failedAttempts: 1 };
    expect(resolveCarriedFailedAttempts(existing, false)).toBe(1);
  });

  it('starts a genuinely new row (no existing match at all) at 0', () => {
    expect(resolveCarriedFailedAttempts(null, false)).toBe(0);
  });

  it('resets to 0 when the finding genuinely changed out from under a previously-failed row', () => {
    const existing = { failedAttempts: 2 }; // already at the cap, under the OLD finding
    expect(resolveCarriedFailedAttempts(existing, true)).toBe(0);
  });

  it('keeps counting across repeated real failures once the carry-forward is in place (reaches the cap)', () => {
    // Simulates 3 consecutive rounds of the same real failure, each under a
    // DIFFERENT issue.id (the actual production shape) -- confirms the
    // count genuinely climbs to and past MAX_APPLY_ATTEMPTS instead of
    // forever resetting to 1.
    let row: { failedAttempts: number } | null = null;
    for (let round = 0; round < 3; round++) {
      const carried = resolveCarriedFailedAttempts(row, false);
      row = { failedAttempts: carried + 1 }; // what recordApplyFailure does after this round's own failure
    }
    expect(row!.failedAttempts).toBe(3);
  });
});

// Real, confirmed gap found on the SAME class of bug resolveCarriedFailedAttempts
// above fixes, for a different field (X6.pdf,
// contrast-10/contrast-11, 2026-11-10): a 'failed' status preserved onto a
// reassigned issue.id used to create a brand-new row with lastErrorReason
// stuck at null, because the upsert's `create` branch never carried it
// forward -- the Apply Failure Report then had nothing but its legacy-row
// fallback text to show, even though a real reason existed under the old id.
describe('resolveCarriedLastErrorReason', () => {
  it('carries the fingerprint-matched OLD row\'s lastErrorReason forward when this round\'s issue.id has changed (the real bug)', () => {
    const existing = { lastErrorReason: 'Fix did not verify even after escalating to #000000 (measured 3.02:1, required 4.5:1)' };
    expect(resolveCarriedLastErrorReason(existing, false)).toBe(
      'Fix did not verify even after escalating to #000000 (measured 3.02:1, required 4.5:1)'
    );
  });

  it('starts a genuinely new row (no existing match at all) at null', () => {
    expect(resolveCarriedLastErrorReason(null, false)).toBeNull();
  });

  it('resets to null when the finding genuinely changed out from under a previously-failed row', () => {
    const existing = { lastErrorReason: 'Some stale reason from the old, now-unrelated finding' };
    expect(resolveCarriedLastErrorReason(existing, true)).toBeNull();
  });
});

describe('buildIssueFingerprint', () => {
  it('keys a document-level code by the code alone', () => {
    const fp = buildIssueFingerprint({ code: 'HEADING-SKIP', element: undefined, pageNumber: undefined, boundingBox: undefined });
    expect(fp).toBe('HEADING-SKIP');
  });

  it('keys an element-bearing issue by code + element', () => {
    const fp = buildIssueFingerprint({
      code: 'MATTERHORN-13-001',
      element: 'img_p150_0_Im0',
      pageNumber: 150,
      boundingBox: undefined,
    });
    expect(fp).toBe('MATTERHORN-13-001:img_p150_0_Im0');
  });

  it('falls back to code + pageNumber when there is no element', () => {
    const fp = buildIssueFingerprint({ code: 'READING-ORDER-SUSPECT', element: undefined, pageNumber: 5, boundingBox: undefined });
    expect(fp).toBe('READING-ORDER-SUSPECT:5');
  });

  const box = (x: number, y: number) => ({ x, y, width: 100, height: 14, pageWidth: 400, pageHeight: 600 });

  it('keys a contrast issue by code + page + rounded position', () => {
    const fp = buildIssueFingerprint({ code: 'COLOR-CONTRAST', element: undefined, pageNumber: 3, boundingBox: box(100.4, 449.6) });
    expect(fp).toBe('COLOR-CONTRAST:3:100:450');
  });

  it('gives two contrast issues on the same page at different positions distinct fingerprints', () => {
    const a = buildIssueFingerprint({ code: 'COLOR-CONTRAST', element: undefined, pageNumber: 3, boundingBox: box(100, 450) });
    const b = buildIssueFingerprint({ code: 'COLOR-CONTRAST', element: undefined, pageNumber: 3, boundingBox: box(300, 50) });
    expect(a).not.toBe(b);
  });

  it('gives the same contrast issue the same fingerprint on repeat calls', () => {
    const issue = { code: 'COLOR-CONTRAST', element: undefined, pageNumber: 3, boundingBox: box(100, 450) };
    expect(buildIssueFingerprint(issue)).toBe(buildIssueFingerprint({ ...issue }));
  });

  it('gives two /Configs entries missing a /Name distinct fingerprints via the element the validator now sets (CodeRabbit finding on PR #1109: both lack a pageNumber, so without this they collided)', () => {
    const a = buildIssueFingerprint({ code: 'MATTERHORN-20-001', element: '/Configs[1]', pageNumber: undefined, boundingBox: undefined });
    const b = buildIssueFingerprint({ code: 'MATTERHORN-20-001', element: '/Configs[2]', pageNumber: undefined, boundingBox: undefined });
    expect(a).not.toBe(b);
  });

  it('gives two LINK-URI-DIFFERS-FROM-TEXT findings on the same page distinct fingerprints by position (claude-review finding on PR #1109: this code has no element, only a real per-instance boundingBox)', () => {
    const a = buildIssueFingerprint({ code: 'LINK-URI-DIFFERS-FROM-TEXT', element: undefined, pageNumber: 4, boundingBox: box(50, 100) });
    const b = buildIssueFingerprint({ code: 'LINK-URI-DIFFERS-FROM-TEXT', element: undefined, pageNumber: 4, boundingBox: box(50, 400) });
    expect(a).not.toBe(b);
  });
});

describe('pending table rebuild review across re-analysis (QC D-24)', () => {
  const row = {
    suggestionType: 'table-from-layout-fix', issueFingerprint: 'fp-t', requiresManualReview: true,
    manualReviewCompletedAt: null, guidance: 'Manual review: ... Runs: "kg" (page 1, row 1, column 2).',
  };
  it('carries the flag and the run guidance forward while the review is pending and the finding is unchanged', () => {
    expect(carriedPendingTableReview(row, { suggestionType: 'table-from-layout-fix' }, 'fp-t')).toEqual({ guidance: row.guidance });
  });
  it('carries nothing once reviewed, for another finding or type, or without a pending flag', () => {
    const s = { suggestionType: 'table-from-layout-fix' };
    expect(carriedPendingTableReview({ ...row, manualReviewCompletedAt: new Date() }, s, 'fp-t')).toBeNull();
    expect(carriedPendingTableReview(row, s, 'fp-other')).toBeNull();
    expect(carriedPendingTableReview({ ...row, requiresManualReview: false }, s, 'fp-t')).toBeNull();
    expect(carriedPendingTableReview({ ...row, suggestionType: 'alt-text' }, { suggestionType: 'alt-text' }, 'fp-t')).toBeNull();
    expect(carriedPendingTableReview(null, s, 'fp-t')).toBeNull();
  });
  it('carries a contrast issue held for a visual check forward until it is reviewed', () => {
    const held = {
      suggestionType: 'color-contrast-fix', issueFingerprint: 'fp-c', requiresManualReview: true, manualReviewCompletedAt: null,
      guidance: "Ninja's colour computation says this passes; audit disagrees. Check visually. Text #111111 on solid fill #d0d0d0 is 12.10:1",
    };
    const s = { suggestionType: 'color-contrast-fix' };
    expect(carriedPendingTableReview(held, s, 'fp-c')).toEqual({ guidance: held.guidance });
    expect(carriedPendingTableReview({ ...held, manualReviewCompletedAt: new Date() }, s, 'fp-c')).toBeNull();
  });
  it('the stale-row prune spares a pending table review, and a pending content-order Figure review, whose issue resolved', () => {
    expect(staleSuggestionPruneWhere('job-1', new Set(['i-1', 'i-2']))).toEqual({
      jobId: 'job-1',
      issueId: { notIn: ['i-1', 'i-2'] },
      NOT: { suggestionType: { in: ['table-from-layout-fix', 'inline-figure-reattach-fix'] }, requiresManualReview: true, manualReviewCompletedAt: null },
    });
  });
});

describe('deterministic link fixes (no value)', () => {
  const FP_L = 'fp-link';
  it('keeps a decline terminal while the finding is unchanged, though neither side has a value', () => {
    const existing = { status: NOT_APPLICABLE_STATUS, suggestionType: 'link-annot-placement-fix', value: null, issueFingerprint: FP_L };
    const r = resolveSuggestionStatus(existing, { suggestionType: 'link-annot-placement-fix', value: undefined }, FP_L, 'apply-to-pdf');
    expect(r.status).toBe(NOT_APPLICABLE_STATUS);
    expect(r.findingUnchanged).toBe(true);
  });

  it('a decline recorded without its fingerprint (switch turned off) is re-derived', () => {
    const existing = { status: NOT_APPLICABLE_STATUS, suggestionType: 'link-annot-placement-fix', value: null, issueFingerprint: null };
    expect(resolveSuggestionStatus(existing, { suggestionType: 'link-annot-placement-fix', value: undefined }, FP_L, 'apply-to-pdf').status).toBe('pending');
  });

  it.each(['table-from-layout-fix', 'table-struct-grid-fix'])('keeps a %s manual decline terminal on re-analysis while the finding is unchanged (QC D-24)', (type) => {
    const existing = { status: NOT_APPLICABLE_STATUS, suggestionType: type, value: null, issueFingerprint: FP_L };
    const r = resolveSuggestionStatus(existing, { suggestionType: type, value: undefined }, FP_L, 'apply-to-pdf');
    expect(r.status).toBe(NOT_APPLICABLE_STATUS);
    // A changed finding is actionable again; a failed attempt still resets.
    expect(resolveSuggestionStatus(existing, { suggestionType: type, value: undefined }, 'fp-other', 'apply-to-pdf').status).toBe('pending');
    expect(resolveSuggestionStatus({ ...existing, status: 'failed' }, { suggestionType: type, value: undefined }, FP_L, 'apply-to-pdf').status).toBe('pending');
  });

  it('other value-less types still reset', () => {
    const existing = { status: 'failed', suggestionType: 'heading-fix', value: null, issueFingerprint: FP_L };
    expect(resolveSuggestionStatus(existing, { suggestionType: 'heading-fix', value: undefined }, FP_L, 'apply-to-pdf').status).toBe('pending');
  });
});

describe('linkAutoSwitchOffReason', () => {
  it('declines a stored link fix whose tenant switch is off now, each type on its own switch', () => {
    const off = linkAutoSwitchOffReason({ linkAutoUri: true, linkAutoPlacement: false }, 'link-annot-placement-fix');
    expect(isLinkAutoSwitchOffDecline(off)).toBe(true);
    expect(linkAutoSwitchOffReason({ linkAutoUri: true, linkAutoPlacement: false }, 'link-missing-annotation-fix')).toBeNull();
    expect(isLinkAutoSwitchOffDecline(linkAutoSwitchOffReason({}, 'link-missing-annotation-fix'))).toBe(true);
    expect(linkAutoSwitchOffReason({}, 'heading-fix')).toBeNull();
    expect(isLinkAutoSwitchOffDecline('Link fix declined, left as guidance: text moved')).toBe(false);
  });
});
