-- Per-category PAC counts (passed / warned / failed for each of PAC's 11
-- report categories) on both external PAC report tables. Nullable, no
-- backfill: reports uploaded before this keep only their flat totals.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'JobExternalPacReport' AND column_name = 'categories'
  ) THEN
    ALTER TABLE "JobExternalPacReport" ADD COLUMN "categories" JSONB;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'ExternalPacReport' AND column_name = 'categories'
  ) THEN
    ALTER TABLE "ExternalPacReport" ADD COLUMN "categories" JSONB;
  END IF;
END $$;
