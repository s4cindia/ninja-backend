-- PAC report counts read from the uploaded file.
--
-- JobExternalPacReport (the PDF/UA report, certification evidence) gains
-- the read status, its reason when unreadable, the report's Standard field
-- and the WARNED total. JobExternalPacWcagReport is the optional WCAG
-- report, stored in its own row.
--
-- Idempotent (ADD COLUMN / CREATE TABLE / INDEX IF NOT EXISTS + guarded
-- ADD CONSTRAINT), matching this repo's hand-baselined-database convention.
-- Reverse with:
--   DROP TABLE "JobExternalPacWcagReport";
--   ALTER TABLE "JobExternalPacReport" DROP COLUMN "warned", DROP COLUMN "countsStatus",
--     DROP COLUMN "countsError", DROP COLUMN "reportStandard";

ALTER TABLE "JobExternalPacReport" ADD COLUMN IF NOT EXISTS "warned" INTEGER;
ALTER TABLE "JobExternalPacReport" ADD COLUMN IF NOT EXISTS "countsStatus" TEXT;
ALTER TABLE "JobExternalPacReport" ADD COLUMN IF NOT EXISTS "countsError" TEXT;
ALTER TABLE "JobExternalPacReport" ADD COLUMN IF NOT EXISTS "reportStandard" TEXT;

CREATE TABLE IF NOT EXISTS "JobExternalPacWcagReport" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "originalFileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "guidelines" JSONB,
    "pass" INTEGER,
    "warned" INTEGER,
    "fail" INTEGER,
    "countsStatus" TEXT NOT NULL,
    "countsError" TEXT,
    "reportStandard" TEXT,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "remediatedSha256" TEXT,

    CONSTRAINT "JobExternalPacWcagReport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "JobExternalPacWcagReport_jobId_key"
    ON "JobExternalPacWcagReport"("jobId");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = current_schema()
      AND table_name = 'JobExternalPacWcagReport'
      AND constraint_name = 'JobExternalPacWcagReport_jobId_fkey'
  ) THEN
    ALTER TABLE "JobExternalPacWcagReport"
      ADD CONSTRAINT "JobExternalPacWcagReport_jobId_fkey"
      FOREIGN KEY ("jobId") REFERENCES "Job"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
