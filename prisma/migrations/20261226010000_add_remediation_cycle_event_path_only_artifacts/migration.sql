-- Per-job QC count of path-only content turned into Artifacts, by kind,
-- 2026-12-26. Per apply_fixes round: how many path-only Figures (and
-- /PlacedPDF blocks) the path-only classifier called decorative and the
-- fixes marked as Artifacts, keyed by kind (rule, banner, frame-image,
-- backdrop-text, icon).
--
-- Idempotent (guarded column add), matching this repo's
-- hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "RemediationCycleEvent" DROP COLUMN "pathOnlyArtifactsByKind";

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'pathOnlyArtifactsByKind'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "pathOnlyArtifactsByKind" JSONB;
  END IF;
END $$;
