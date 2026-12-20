-- FigureImageClassification: Ninja's image-type classification of each
-- figure, stored when alt-text drafting classifies it, so the alt-text
-- audit can allow a diagram or chart a longer alt without an AI call.
--
-- Idempotent (CREATE ... IF NOT EXISTS, guarded ADD CONSTRAINT), matching
-- this repo's hand-baselined-database convention.
-- Reverse with: DROP TABLE "FigureImageClassification";

CREATE TABLE IF NOT EXISTS "FigureImageClassification" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "imageId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "complexity" TEXT NOT NULL,
    "classifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FigureImageClassification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "FigureImageClassification_jobId_imageId_key"
    ON "FigureImageClassification"("jobId", "imageId");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = current_schema()
      AND table_name = 'FigureImageClassification'
      AND constraint_name = 'FigureImageClassification_jobId_fkey'
  ) THEN
    ALTER TABLE "FigureImageClassification"
      ADD CONSTRAINT "FigureImageClassification_jobId_fkey"
      FOREIGN KEY ("jobId") REFERENCES "Job"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
