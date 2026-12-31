-- Two additive changes, declared in schema.prisma in this same PR. No code
-- reads or writes either yet; the follow-up PRs add the code that uses them.
--
-- 1. Job "altTextAutoApplyThreshold": a per-job override of the tenant's
--    aiRemediation.altTextAutoApplyThreshold. Null means the job inherits
--    the tenant's setting. Otherwise one of OFF, HIGH, HIGH_MEDIUM or NEVER,
--    checked by the API, not the database. Nullable, no default, no index.
--    Reverse with:
--      ALTER TABLE "Job" DROP COLUMN "altTextAutoApplyThreshold";
--
-- 2. AltTextReviewCause: seven more causes, so a held alt-text draft that is
--    now recorded as OTHER gets a real one:
--      GROUP_REVIEW    a multi-panel draft, held for approval
--      NEEDS_EXPERT    a complex chart or diagram that needs a subject expert
--      NOT_GROUNDED    a draft rejected for sharing no words with its figure's text
--      OVER_LENGTH     a draft over the alt-text length limits
--      SAFETY_BLOCKED  a draft blocked by the model's content filter
--      DRAFT_FAILED    no usable draft (no draft, an error, a generic fallback)
--      LONG_DESCRIPTION_REVIEW  a long description drafted in an earlier
--                      round, waiting in the Figures panel to be accepted
--    Postgres cannot drop an enum value; to reverse, recreate the type
--    without them.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS and ADD VALUE IF NOT EXISTS.

ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "altTextAutoApplyThreshold" TEXT;

ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'GROUP_REVIEW';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'NEEDS_EXPERT';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'NOT_GROUNDED';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'OVER_LENGTH';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'SAFETY_BLOCKED';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'DRAFT_FAILED';
ALTER TYPE "AltTextReviewCause" ADD VALUE IF NOT EXISTS 'LONG_DESCRIPTION_REVIEW';
