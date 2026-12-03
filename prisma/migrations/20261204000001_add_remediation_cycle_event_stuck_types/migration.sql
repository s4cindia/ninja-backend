-- Stuck-suggestion-type diagnostic, 2026-12-04.
--
-- QC-regression evidence (T4, the stalled-at-8-vs-round_limit-at-10
-- run pair): placedpdf-retag-fix applied the exact same count every round
-- from round 4 onward through the end of both runs, never resolving,
-- masked from the existing round-level stall check (resolvedCount -
-- regressionCount <= 0) by color-contrast-fix's own real, diminishing-but-
-- nonzero net progress each round. This column records, per apply_fixes
-- round, which suggestionTypes have shown an identical non-zero applied
-- count for STUCK_SUGGESTION_TYPE_ROUND_LIMIT (3) consecutive rounds -- see
-- remediation-cycle-history.service.ts's computeStuckSuggestionTypes.
--
-- Idempotent (guarded column add), matching this repo's
-- hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "RemediationCycleEvent" DROP COLUMN "stuckSuggestionTypes";

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'stuckSuggestionTypes'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "stuckSuggestionTypes" JSONB;
  END IF;
END $$;
