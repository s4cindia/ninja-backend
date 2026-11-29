-- EPUB-from-certified-PDF, Phase 0 (B5): Team Leader release of the EPUB.
--
-- Job.epubReleasedById           who released it (owner's Team Leader or
--                                an ADMIN; never the PDF's certifier)
-- Job.epubReleasedAt             when
-- Job.epubReleaseCertificationId the certification it was released against
-- Job.epubReleasedIsbn           the EPUB ISBN at release
-- Job.epubReleaseChecklist       the confirmed release checklist (JSON)
--
-- A release is valid only while that certification is still the active
-- one and the ISBN is unchanged; the service checks this on every read.
--
-- Idempotent, matching this repo's hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "Job" DROP COLUMN "epubReleasedById", DROP COLUMN "epubReleasedAt",
--     DROP COLUMN "epubReleaseCertificationId", DROP COLUMN "epubReleasedIsbn",
--     DROP COLUMN "epubReleaseChecklist";

ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "epubReleasedById" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleasedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "epubReleaseCertificationId" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleasedIsbn" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleaseChecklist" JSONB;
