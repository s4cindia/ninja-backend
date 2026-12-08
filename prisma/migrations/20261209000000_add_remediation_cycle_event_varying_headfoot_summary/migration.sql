-- Chapter-varying running-head auto-fix report summary, 2026-12-09.
--
-- Ambai's decision, 2026-12-08: HEADER-FOOTER-VARYING-TAGGED-AS-CONTENT may
-- now auto-apply (skip the human click) under strict conditions -- see
-- pdf-header-footer-content.validator.ts's own autoFixEligible comment.
-- This column records, per apply_fixes round, a QC spot-check summary of
-- what actually auto-applied: { chapters: [{ pageRangeStart, pageRangeEnd
-- }], wordingCount }, page ranges and a wording COUNT only -- never the
-- recurring text itself.
--
-- Idempotent (guarded column add), matching this repo's
-- hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "RemediationCycleEvent" DROP COLUMN "headerFooterVaryingAutoFixSummary";

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'headerFooterVaryingAutoFixSummary'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "headerFooterVaryingAutoFixSummary" JSONB;
  END IF;
END $$;
