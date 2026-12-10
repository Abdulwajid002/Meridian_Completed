-- 006_proposals.sql
-- SRS 6.1: Proposals table.
-- BR-4: "A saved item has one of four statuses: draft, sent, interviewing,
-- or archived."

CREATE TABLE IF NOT EXISTS proposals (
    proposal_id   SERIAL PRIMARY KEY,
    user_id       INTEGER     NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    job_id        INTEGER     REFERENCES jobs(job_id) ON DELETE SET NULL,
    proposal_type VARCHAR(40) NOT NULL,
    proposal_text TEXT        NOT NULL,
    status        VARCHAR(20) NOT NULL DEFAULT 'draft',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    offenders TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_proposals_status') THEN
        RETURN;
    END IF;

    SELECT string_agg(DISTINCT status, ', ')
      INTO offenders
      FROM proposals
     WHERE status NOT IN ('draft', 'sent', 'interviewing', 'archived');

    IF offenders IS NULL THEN
        ALTER TABLE proposals
            ADD CONSTRAINT chk_proposals_status
            CHECK (status IN ('draft', 'sent', 'interviewing', 'archived'));
    ELSE
        RAISE NOTICE 'Skipped chk_proposals_status: existing rows use status value(s): %. Fix those rows, then re-run this migration.', offenders;
    END IF;
END $$;

DO $$
DECLARE
    offenders TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_proposals_type') THEN
        RETURN;
    END IF;

    SELECT string_agg(DISTINCT proposal_type, ', ')
      INTO offenders
      FROM proposals
     WHERE proposal_type NOT IN ('cover_letter', 'proposal', 'tailored_resume', 'application_kit');

    IF offenders IS NULL THEN
        ALTER TABLE proposals
            ADD CONSTRAINT chk_proposals_type
            CHECK (proposal_type IN ('cover_letter', 'proposal', 'tailored_resume', 'application_kit'));
    ELSE
        RAISE NOTICE 'Skipped chk_proposals_type: existing rows use proposal_type value(s): %. Fix those rows, then re-run this migration.', offenders;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_proposals_user ON proposals (user_id, created_at DESC);
