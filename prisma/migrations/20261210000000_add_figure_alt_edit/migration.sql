-- Figure alt-text review, 2026-12-10: FigureAltEdit.
--
-- Audit trail for PUT /pdf/:jobId/figures/:ref/alt (the certification
-- reviewer's Figures panel). AiAnalysis rows for an already-applied,
-- already-confirmed suggestion are pruned on re-audit, so this is the
-- only durable record of a human correcting an alt text post-apply.
-- Append-only -- history is kept, never deleted.
--
-- Idempotent (CREATE ... IF NOT EXISTS, guarded ADD CONSTRAINT), matching
-- this repo's hand-baselined-database convention.
-- Reverse with: DROP TABLE "FigureAltEdit";

CREATE TABLE IF NOT EXISTS "FigureAltEdit" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "elementRef" TEXT NOT NULL,
    "pageNumber" INTEGER NOT NULL,
    "oldAlt" TEXT,
    "newAlt" TEXT NOT NULL,
    "longDescription" TEXT,
    "editedById" TEXT NOT NULL,
    "editedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FigureAltEdit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "FigureAltEdit_jobId_idx"
    ON "FigureAltEdit"("jobId");

CREATE INDEX IF NOT EXISTS "FigureAltEdit_jobId_elementRef_idx"
    ON "FigureAltEdit"("jobId", "elementRef");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = current_schema()
      AND table_name = 'FigureAltEdit'
      AND constraint_name = 'FigureAltEdit_jobId_fkey'
  ) THEN
    ALTER TABLE "FigureAltEdit"
      ADD CONSTRAINT "FigureAltEdit_jobId_fkey"
      FOREIGN KEY ("jobId") REFERENCES "Job"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
