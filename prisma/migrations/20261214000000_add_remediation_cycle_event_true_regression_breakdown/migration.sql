DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'trueRegressionCount'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "trueRegressionCount" INTEGER;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'newlyRevealedCount'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "newlyRevealedCount" INTEGER;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'trueRegressionsByCode'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "trueRegressionsByCode" JSONB;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'newlyRevealedByCode'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "newlyRevealedByCode" JSONB;
  END IF;
END $$;
