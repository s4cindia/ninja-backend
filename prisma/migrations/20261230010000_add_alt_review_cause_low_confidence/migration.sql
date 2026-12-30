-- AltTextReviewCause: add LOW_CONFIDENCE, for an AI-drafted alt held
-- because its confidence is below the tenant's alt-text auto-apply
-- threshold (altTextAutoApplyThreshold, added by the follow-up PR).
--
-- Declared in schema.prisma in this same PR. No code writes this value
-- yet; the follow-up PR adds the code that uses it.
--
-- Idempotent, matching 20260218150000_add_citation_detection_job_type.
-- Postgres cannot drop an enum value; to reverse, recreate the type
-- without it.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_enum
        WHERE enumlabel = 'LOW_CONFIDENCE'
        AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'AltTextReviewCause')
    ) THEN
        ALTER TYPE "AltTextReviewCause" ADD VALUE 'LOW_CONFIDENCE';
    END IF;
END
$$;
