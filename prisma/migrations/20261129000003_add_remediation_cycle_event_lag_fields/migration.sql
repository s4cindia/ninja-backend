DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'maxEventLoopLagMs'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "maxEventLoopLagMs" INTEGER;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'longestBlock'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "longestBlock" JSONB;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'staleSkippedByType'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "staleSkippedByType" JSONB;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'concurrentSuggestionTypes'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "concurrentSuggestionTypes" JSONB;
  END IF;
END $$;
