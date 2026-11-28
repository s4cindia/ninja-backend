-- Re-audit timing diagnostics, 2026-11-29.
--
-- Real production incident: T2's own re-audit stage (cycle1_reaudit) saw
-- max event-loop lag up to 81.5s -- higher than apply_fixes' own 60.4s
-- (already diagnosed/fixed via timingBySuggestionTypeMs/saveMs, migration
-- 20261128000002) -- with no visibility into which part was responsible:
-- the parse (pdf-lib + pdfjs, both run concurrently) or which validator
-- lane (Structure & Tags, Alt Text, Color Contrast, etc). These two
-- columns capture per-round timing for both, to identify which actually
-- dominates before committing to a bigger architectural fix (e.g. moving
-- re-audit's CPU-bound work into a worker_thread).
--
-- Idempotent (guarded column adds), matching this repo's
-- hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "RemediationCycleEvent" DROP COLUMN "parseMs", DROP COLUMN "timingByValidatorLaneMs";

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'parseMs'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "parseMs" INTEGER;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'timingByValidatorLaneMs'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "timingByValidatorLaneMs" JSONB;
  END IF;
END $$;
