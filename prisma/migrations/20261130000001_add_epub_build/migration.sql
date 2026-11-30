-- EPUB-from-certified-PDF, Phase 1 (5b-1): EPUB builds.
--
-- EpubBuild: one row per build of an EPUB from a PDF job's certified
-- remediated file (status QUEUED -> RUNNING -> SUCCEEDED | FAILED, the stage
-- reached, issues, per-stage stats, and the EPUB file and EPUB_ACCESSIBILITY
-- job it produced). A retry is a new row.
--
-- Idempotent, matching this repo's hand-baselined-database convention.
-- Reverse with:
--   DROP TABLE "EpubBuild";

CREATE TABLE IF NOT EXISTS "EpubBuild" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "pdfJobId" TEXT NOT NULL,
    "certificationId" TEXT NOT NULL,
    "pdfSha256" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "requestedById" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "stage" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "issues" JSONB,
    "stats" JSONB,
    "epubFileId" TEXT,
    "epubSha256" TEXT,
    "epubJobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "EpubBuild_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "EpubBuild_pdfJobId_createdAt_idx"
    ON "EpubBuild"("pdfJobId", "createdAt");

CREATE INDEX IF NOT EXISTS "EpubBuild_status_idx"
    ON "EpubBuild"("status");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = current_schema()
      AND table_name = 'EpubBuild'
      AND constraint_name = 'EpubBuild_pdfJobId_fkey'
  ) THEN
    ALTER TABLE "EpubBuild"
      ADD CONSTRAINT "EpubBuild_pdfJobId_fkey"
      FOREIGN KEY ("pdfJobId") REFERENCES "Job"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
