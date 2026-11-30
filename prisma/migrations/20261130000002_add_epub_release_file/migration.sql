-- EPUB-from-certified-PDF, Phase 1 (5b-3): the released EPUB file.
--
-- At release the conformance claim (dcterms:conformsTo, a11y:certifiedBy,
-- optional a11y:certifierCredential) is stamped into the audited EPUB's OPF
-- and the result is stored as a new File. Recorded on the PDF job (current
-- release) and on the release event (history):
--   Job.epubReleasedFileId / epubReleasedSha256
--   JobEpubReleaseEvent.releasedFileId / releasedSha256
--
-- Idempotent, matching this repo's hand-baselined-database convention.
-- Reverse with:
--   ALTER TABLE "Job" DROP COLUMN "epubReleasedFileId", DROP COLUMN "epubReleasedSha256";
--   ALTER TABLE "JobEpubReleaseEvent" DROP COLUMN "releasedFileId", DROP COLUMN "releasedSha256";

ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "epubReleasedFileId" TEXT,
  ADD COLUMN IF NOT EXISTS "epubReleasedSha256" TEXT;

ALTER TABLE "JobEpubReleaseEvent"
  ADD COLUMN IF NOT EXISTS "releasedFileId" TEXT,
  ADD COLUMN IF NOT EXISTS "releasedSha256" TEXT;
