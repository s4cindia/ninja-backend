-- FigureImageClassification: the AI-drafted short alt and long description
-- for each figure, kept after the AiAnalysis suggestion row is pruned (once
-- the issue resolves) so the Figures panel can still show them for review.
--
-- Idempotent (ADD COLUMN IF NOT EXISTS), matching this repo's
-- hand-baselined-database convention. Both columns are nullable.
-- Reverse with:
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "draftShortAlt";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "draftLongDescription";

ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "draftShortAlt" TEXT;
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "draftLongDescription" TEXT;
