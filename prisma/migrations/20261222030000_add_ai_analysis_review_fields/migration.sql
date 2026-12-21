-- "Mark reviewed" for guidance-only / manual-review PDF issues: lets an
-- operator record a human review decision directly on the AiAnalysis row,
-- independent of whether the issue has an AI-generated suggestion to apply.
-- All four columns are nullable; issueFingerprint-based carry-forward on
-- re-audit clears them back to null when the underlying finding changes.
--
-- Migration-only in this PR -- not yet declared in schema.prisma or read/
-- written by any code; see the follow-up PR for the schema.prisma change
-- and the code that uses these columns.
--
-- Idempotent (ADD COLUMN IF NOT EXISTS), matching this repo's current
-- convention (see 20261222010000_add_figure_alt_drafts). Reverse with:
--   ALTER TABLE "AiAnalysis" DROP COLUMN "reviewedAt";
--   ALTER TABLE "AiAnalysis" DROP COLUMN "reviewedBy";
--   ALTER TABLE "AiAnalysis" DROP COLUMN "reviewReason";
--   ALTER TABLE "AiAnalysis" DROP COLUMN "reviewDecision";

ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "reviewedAt" TIMESTAMP(3);
ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "reviewedBy" TEXT;
ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "reviewReason" TEXT;
ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "reviewDecision" TEXT;
