-- 011_proposals_generation_meta.sql
--
-- Adds two columns to proposals that the SRS 6.1 table definition does not
-- list. Both are additive and nullable, so existing rows are unaffected.
-- Recorded as a deviation in CHANGELOG_FIXES.md.
--
-- WHY model_used
--
-- REQ-7.3 requires "one OpenRouter-based function with automatic fallback to
-- other models". A requirement about fallback is only demonstrable if the
-- system records which model actually answered. Without this column the claim
-- can be made in the report but not evidenced from the database, and in a
-- viva "show me the fallback working" is an obvious question.
--
-- It also has a practical use: when output quality drops, the first question
-- is which model produced it. A free chain rotates models without notice.
--
-- WHY is_mock
--
-- LLM_MODE=mock produces placeholder text so the Application Studio can be
-- built before an API key exists. Earlier in this project, sample jobs were
-- stored indistinguishably from live ones and the user clicked Apply on a
-- link to example.com. The lesson applied here: fake content is labelled at
-- every layer it passes through, including storage, so a mock draft can never
-- be mistaken for real output later.

ALTER TABLE proposals ADD COLUMN IF NOT EXISTS model_used VARCHAR(120);
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS is_mock BOOLEAN NOT NULL DEFAULT FALSE;

-- REQ-9.4 filters saved items by type and status, and REQ-9.2 orders them by
-- recency. This index covers the common list query.
CREATE INDEX IF NOT EXISTS idx_proposals_user_type_status
    ON proposals (user_id, proposal_type, status, created_at DESC);
