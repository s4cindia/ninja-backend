-- EPUB-from-certified-PDF Phase 2, PR E: EPUB publication settings on Job.
--
-- Additive and nullable only: new columns, no defaults, no data changes,
-- no constraints. Existing rows read as "not set" (the build falls back to
-- its Phase 1 behaviour until someone fills them in).
--
-- Idempotent (ADD COLUMN IF NOT EXISTS), matching this repo's convention.
-- Reverse with: ALTER TABLE "Job" DROP COLUMN IF EXISTS "<each column>";

ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "printIsbn" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubCreators" JSONB;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubPublisher" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubPublicationConfirmedById" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubPublicationConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubCoverFileId" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubCoverSource" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubCoverConfirmedById" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubCoverConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubAccessibilityHazards" JSONB;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubHazardsConfirmedById" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubHazardsConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "epubAccessibilitySummary" TEXT;
