DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'regressionDetailsJson'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "regressionDetailsJson" JSONB;
  END IF;
END $$;
