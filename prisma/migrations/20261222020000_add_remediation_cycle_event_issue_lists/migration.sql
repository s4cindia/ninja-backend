DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'declinedIssuesJson'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "declinedIssuesJson" JSONB;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'RemediationCycleEvent' AND column_name = 'appliedIssuesJson'
  ) THEN
    ALTER TABLE "RemediationCycleEvent" ADD COLUMN "appliedIssuesJson" JSONB;
  END IF;
END $$;
