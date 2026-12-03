-- Document-level heading plan (QC Theme C2): built once per job from the
-- original upload, applied identically in every remediation round.
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "headingPlan" JSONB;
