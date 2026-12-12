-- EPUB-from-certified-PDF Phase 2, PR J: the short alt an operator typed
-- next to a long description on FigureAltEdit.
--
-- Additive and nullable only: one new column, no default, no data change.
-- Existing rows read as "no short alt stored" (the EPUB keeps today's
-- behaviour for them: the PDF's /Alt as the image's alt).
--
-- Idempotent (ADD COLUMN IF NOT EXISTS), matching this repo's convention.
-- Reverse with: ALTER TABLE "FigureAltEdit" DROP COLUMN IF EXISTS "shortAlt";

ALTER TABLE "FigureAltEdit" ADD COLUMN IF NOT EXISTS "shortAlt" TEXT;
