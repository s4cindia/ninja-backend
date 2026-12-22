-- FigureImageClassification: whether a figure still needs a long
-- description. Set when its short alt was applied without the long
-- description its type called for; the alt-text audit then keeps a
-- guidance-only issue open for it until one is written, or a reviewer marks
-- the issue reviewed. Null means nothing was recorded.
--
-- Migration-only in this PR -- not yet declared in schema.prisma or read/
-- written by any code; see the follow-up PR for the schema.prisma change
-- and the code that uses this column.
--
-- Idempotent (ADD COLUMN IF NOT EXISTS), matching this repo's current
-- convention (see 20261222010000_add_figure_alt_drafts). Nullable. Reverse with:
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "longDescriptionNeeded";

ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "longDescriptionNeeded" BOOLEAN;
