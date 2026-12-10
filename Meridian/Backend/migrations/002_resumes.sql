-- 002_resumes.sql
-- SRS 6.1: Resumes table + "The database shall allow only one active resume per user."
-- REQ-4.2: status is one of pending, processed, failed.
-- extracted_skills is JSON-serialised TEXT, per SRS 6.1 ("saved as JSON text").
--
-- Like 003, this must survive running against a database where `resumes`
-- already exists with real rows in it. Unlike OTPs, resume rows are the user's
-- actual data, so nothing here deletes a row.

CREATE TABLE IF NOT EXISTS resumes (
    resume_id        SERIAL PRIMARY KEY,
    user_id          INTEGER     NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    file_path        TEXT        NOT NULL,
    original_name    VARCHAR(255) NOT NULL,
    raw_text         TEXT,
    extracted_skills TEXT,
    manual_skills    TEXT,
    status           VARCHAR(20) NOT NULL DEFAULT 'pending',
    is_active        BOOLEAN     NOT NULL DEFAULT FALSE,
    uploaded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- REQ-4.7: "The system shall let the user list, view, download, activate,
-- ADD A SKILL TO, and delete their resumes."
-- Manual skills are kept in their own column rather than merged into
-- extracted_skills, so re-parsing a resume never wipes what the user typed,
-- and the UI can show which skills came from the CV and which did not.
ALTER TABLE resumes ADD COLUMN IF NOT EXISTS manual_skills TEXT;

CREATE INDEX IF NOT EXISTS idx_resumes_user ON resumes (user_id, uploaded_at DESC);

-- ─────────────────────────────────────────────────────────────────────
-- REQ-4.2: constrain status to the three documented values.
--
-- Added only if no existing row would violate it. A pre-existing row with an
-- unexpected status must not abort the migration run — on the first version of
-- this file, exactly that pattern in 003 rolled back an ADD COLUMN and left
-- the server failing on a missing column.
-- ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE
    offenders TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_resumes_status') THEN
        RETURN;
    END IF;

    SELECT string_agg(DISTINCT status, ', ')
      INTO offenders
      FROM resumes
     WHERE status NOT IN ('pending', 'processed', 'failed');

    IF offenders IS NULL THEN
        ALTER TABLE resumes
            ADD CONSTRAINT chk_resumes_status
            CHECK (status IN ('pending', 'processed', 'failed'));
    ELSE
        RAISE NOTICE 'Skipped chk_resumes_status: existing rows use status value(s): %. Fix those rows, then re-run this migration.', offenders;
    END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────
-- REQ-4.8 / SRS 6.1: ONE active resume per user, enforced by the database.
--
-- Application code alone cannot guarantee this: deactivateAllForUser()
-- followed by createResume() is two statements, so two concurrent uploads
-- could both end up active. A partial unique index closes that race.
--
-- Existing duplicates would make CREATE UNIQUE INDEX fail, so they are
-- resolved first: for any user with more than one active resume, the most
-- recently uploaded one stays active and the rest are deactivated. No resume
-- is deleted, and the user can re-activate a different one from the UI.
-- ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE
    fixed INTEGER;
BEGIN
    WITH keep AS (
        SELECT DISTINCT ON (user_id) resume_id
          FROM resumes
         WHERE is_active = TRUE
         ORDER BY user_id, uploaded_at DESC, resume_id DESC
    )
    UPDATE resumes
       SET is_active = FALSE
     WHERE is_active = TRUE
       AND resume_id NOT IN (SELECT resume_id FROM keep);

    GET DIAGNOSTICS fixed = ROW_COUNT;

    IF fixed > 0 THEN
        RAISE NOTICE 'Deactivated % duplicate active resume(s); the newest per user stayed active.', fixed;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_resumes_one_active
    ON resumes (user_id)
    WHERE is_active = TRUE;
