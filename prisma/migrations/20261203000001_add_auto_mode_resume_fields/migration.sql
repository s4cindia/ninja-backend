DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'PdfAutoRemediationRun'
      AND column_name = 'autoResumeCount'
  ) THEN
    ALTER TABLE "PdfAutoRemediationRun" ADD COLUMN "autoResumeCount" INTEGER NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'PdfAutoRemediationRun'
      AND column_name = 'autoInterruptedAt'
  ) THEN
    ALTER TABLE "PdfAutoRemediationRun" ADD COLUMN "autoInterruptedAt" TIMESTAMP(3);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'PdfAutoRemediationRun'
      AND column_name = 'autoInterruptedStage'
  ) THEN
    ALTER TABLE "PdfAutoRemediationRun" ADD COLUMN "autoInterruptedStage" TEXT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'PdfAutoRemediationRun'
      AND column_name = 'autoApplyStartedAt'
  ) THEN
    ALTER TABLE "PdfAutoRemediationRun" ADD COLUMN "autoApplyStartedAt" TIMESTAMP(3);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'ComparisonTrial'
      AND column_name = 'autoResumeCount'
  ) THEN
    ALTER TABLE "ComparisonTrial" ADD COLUMN "autoResumeCount" INTEGER NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'ComparisonTrial'
      AND column_name = 'autoInterruptedAt'
  ) THEN
    ALTER TABLE "ComparisonTrial" ADD COLUMN "autoInterruptedAt" TIMESTAMP(3);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'ComparisonTrial'
      AND column_name = 'autoInterruptedStage'
  ) THEN
    ALTER TABLE "ComparisonTrial" ADD COLUMN "autoInterruptedStage" TEXT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'ComparisonTrial'
      AND column_name = 'autoApplyStartedAt'
  ) THEN
    ALTER TABLE "ComparisonTrial" ADD COLUMN "autoApplyStartedAt" TIMESTAMP(3);
  END IF;
END $$;
