-- Alt-text review state that outlives the AiAnalysis row.
--
-- 1. "AltTextReviewCause": why an alt-text suggestion was held for a person
--    instead of applied (a partial-region crop, an unchecked trait, a label
--    that disagrees with the alt, a long description built from the
--    Figure's own labels, ...). Recorded on the suggestion (AiAnalysis) and
--    on the Figure (FigureImageClassification).
-- 2. FigureImageClassification review state: the cause, when the review
--    opened, and the person's decision, kept per Figure (jobId + imageId) so
--    it survives the AiAnalysis prune when the issue clears, and carries
--    forward to later runs once decided.
-- 3. FigureImageClassification "draftLongDescriptionSource": 'model' or
--    'labels' -- whether the stored long description came from the vision
--    model or was built from the Figure's own label text.
-- 4. RemediationCycleEvent "reviewItemsJson": the capped list of alt-text
--    items an AI-analysis cycle held for review.
-- 5. AiAnalysis "visionVerdicts": ARTIFACT-SWALLOWS-CONTENT-COMPLEX Tier 2
--    vision verdicts, one entry per judged span, carried across a job's
--    rounds so a span already judged decorative isn't sent to vision again.
--    Null on every other row. No index.
--
-- Declared in schema.prisma in this same PR. No code reads or writes these
-- columns yet; the follow-up PRs add the code that uses them.
--
-- Idempotent, matching this repo's current convention (see
-- 20261014060000_add_team_rbac for the enum, 20261223020000 for columns).
-- Every column is nullable. Reverse with:
--   ALTER TABLE "AiAnalysis" DROP COLUMN "visionVerdicts";
--   ALTER TABLE "RemediationCycleEvent" DROP COLUMN "reviewItemsJson";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "draftLongDescriptionSource";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "reviewDecidedBy";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "reviewDecidedAt";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "reviewDecision";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "reviewOpenedAt";
--   ALTER TABLE "FigureImageClassification" DROP COLUMN "reviewCause";
--   ALTER TABLE "AiAnalysis" DROP COLUMN "altReviewCause";
--   DROP TYPE "AltTextReviewCause";

-- CreateEnum: AltTextReviewCause
DO $$ BEGIN
    CREATE TYPE "AltTextReviewCause" AS ENUM (
        'PARTIAL_REGION',
        'PARTIAL_FIGURE',
        'TRAIT_UNCHECKED',
        'TRAIT_REWRITE',
        'DECORATIVE_REDRAFT',
        'LONG_DESCRIPTION_CUT',
        'LONG_DESCRIPTION_MISSING',
        'LONG_DESCRIPTION_FROM_LABELS',
        'LABEL_MISMATCH',
        'SIBLING_LABEL',
        'CREDIT_ONLY',
        'PATH_ONLY',
        'NESTED_ARTIFACT_DRAWING',
        'OTHER'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AiAnalysis: why this alt-text suggestion was held for review.
ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "altReviewCause" "AltTextReviewCause";

-- FigureImageClassification: durable review state.
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "reviewCause" "AltTextReviewCause";
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "reviewOpenedAt" TIMESTAMP(3);
-- 'kept' | 'applied' | 'edited' | 'dismissed'
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "reviewDecision" TEXT;
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "reviewDecidedAt" TIMESTAMP(3);
-- The user id who decided; resolved to a name at read time, never stored.
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "reviewDecidedBy" TEXT;
-- 'model' | 'labels'
ALTER TABLE "FigureImageClassification" ADD COLUMN IF NOT EXISTS "draftLongDescriptionSource" TEXT;

-- AiAnalysis: Tier 2 vision verdicts per judged span (EPUB session's column).
ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "visionVerdicts" JSONB;

-- RemediationCycleEvent: capped review items, same cap/shape convention as
-- declinedIssuesJson.
ALTER TABLE "RemediationCycleEvent" ADD COLUMN IF NOT EXISTS "reviewItemsJson" JSONB;
