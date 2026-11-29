DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'declinedExistingContentByType'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "declinedExistingContentByType" JSONB;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'RemediationCycleEvent'
      AND column_name = 'alreadyTaggedSkippedByType'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "alreadyTaggedSkippedByType" JSONB;
  END IF;
END $$;
