-- AiAnalysis "confidenceSignals": for an AI alt-text draft, how its
-- confidence was worked out from signals the code can check (grounding in
-- the page text, caption agreement, label coverage, the figure-type
-- classifier, quality and length checks, the model's own score), which caps
-- applied, the resulting score and band, and the scoring version. Null on
-- every other row. No index.
--
-- Declared in schema.prisma in this same PR. No code reads or writes this
-- column yet; the follow-up PR adds the code that uses it.
--
-- Idempotent, matching this repo's current convention (see
-- 20261228010000_add_alt_review_cause_and_figure_review_state). Nullable.
-- Reverse with:
--   ALTER TABLE "AiAnalysis" DROP COLUMN "confidenceSignals";

ALTER TABLE "AiAnalysis" ADD COLUMN IF NOT EXISTS "confidenceSignals" JSONB;
