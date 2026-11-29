-- EPUB-from-certified-PDF, Phase 0 (B5): Team Leader release of the EPUB.
--
-- Current release, on the PDF job:
--   Job.epubReleasedById           who released it (owner's Team Leader or
--                                  an ADMIN; never the PDF's certifier)
--   Job.epubReleasedAt             when
--   Job.epubReleaseCertificationId the certification it was released against
--   Job.epubReleasedIsbn           the EPUB ISBN at release
--   Job.epubReleaseChecklist       the confirmed release checklist (JSON)
-- A release is valid only while that certification is still the active
-- one and the ISBN is unchanged; the service checks this on every read.
--
-- History: JobEpubReleaseEvent, one row per release ('released') and
-- withdrawal ('withdrawn', with its reason). Append-only.
--
-- Idempotent, matching this repo's hand-baselined-database convention.
-- Reverse with:
--   DROP TABLE "JobEpubReleaseEvent";
--   ALTER TABLE "Job" DROP COLUMN "epubReleasedById", DROP COLUMN "epubReleasedAt",
--     DROP COLUMN "epubReleaseCertificationId", DROP COLUMN "epubReleasedIsbn",
--     DROP COLUMN "epubReleaseChecklist";

ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "epubReleasedById" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleasedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "epubReleaseCertificationId" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleasedIsbn" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleaseChecklist" JSONB;

CREATE TABLE IF NOT EXISTS "JobEpubReleaseEvent" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "certificationId" TEXT,
    "isbn" TEXT,
    "checklist" JSONB,
    "reason" TEXT,

    CONSTRAINT "JobEpubReleaseEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "JobEpubReleaseEvent_jobId_at_idx"
    ON "JobEpubReleaseEvent"("jobId", "at");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = current_schema()
      AND table_name = 'JobEpubReleaseEvent'
      AND constraint_name = 'JobEpubReleaseEvent_jobId_fkey'
  ) THEN
    ALTER TABLE "JobEpubReleaseEvent"
      ADD CONSTRAINT "JobEpubReleaseEvent_jobId_fkey"
      FOREIGN KEY ("jobId") REFERENCES "Job"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
