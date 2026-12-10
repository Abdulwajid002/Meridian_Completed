-- 014_whatsapp_leads_fields.sql
--
-- Adds the lead fields REQ-12.5 names but migration 009 did not define, and a
-- link from a lead to the job row it was promoted into.
--
-- WHY THE EXTRA COLUMNS
--
-- REQ-12.5 is explicit about what extraction must produce:
--     "...turn job posts into structured data and save them"
-- and SRS 4.12.2 step 4 lists exactly which fields:
--     "title, company, recruiter email and phone, location, and skills"
--
-- Migration 009, written in Module 0 before this feature existed, gave the
-- table title, company, contact_email and budget. Three of the six named
-- fields had nowhere to go:
--
--   * contact_phone — and on WhatsApp this is the MOST important one. An
--     informal job post in a WhatsApp group usually says "send CV to 0300…"
--     rather than giving an email. Dropping it would throw away the only way
--     to reply to most leads.
--   * location — needed to tell a Karachi contract from a remote one.
--   * skills — without it a lead cannot be scored against a resume at all,
--     which REQ-12.6 requires.
--
-- WHY job_id
--
-- REQ-12.6: "list WhatsApp job leads ranked by match quality and let the user
-- match a lead against the active resume". Matching is built on job_matches,
-- which references jobs(job_id) — so a lead has to exist as a job row before
-- any of the Module 5 machinery can touch it.
--
-- SRS 4.12.2's post-condition says the same thing in plain words: "Job leads
-- are stored and shown with the formal jobs." So a lead that extraction
-- confirms is a real post is promoted into `jobs` with source='whatsapp', and
-- job_id records which row it became. Everything built in Modules 4, 5 and 6 —
-- scoring, skill gaps, cover letters, the application kit — then works on
-- WhatsApp leads with no new code.
--
-- ON DELETE SET NULL, so pruning the job cache never deletes the original
-- lead and its raw message.

ALTER TABLE whatsapp_jobs ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(40);
ALTER TABLE whatsapp_jobs ADD COLUMN IF NOT EXISTS location      VARCHAR(200);
ALTER TABLE whatsapp_jobs ADD COLUMN IF NOT EXISTS skills        TEXT;
ALTER TABLE whatsapp_jobs ADD COLUMN IF NOT EXISTS job_id        INTEGER;

-- Added separately and guarded: re-running must not fail on an existing
-- constraint, and a failure here must not abort the migration and block 015.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints
         WHERE constraint_name = 'fk_whatsapp_jobs_job'
           AND table_name = 'whatsapp_jobs'
    ) THEN
        ALTER TABLE whatsapp_jobs
            ADD CONSTRAINT fk_whatsapp_jobs_job
            FOREIGN KEY (job_id) REFERENCES jobs(job_id) ON DELETE SET NULL;
    END IF;
END $$;

-- is_extracted already exists; this covers the list query, which reads
-- extracted leads newest first.
CREATE INDEX IF NOT EXISTS idx_whatsapp_jobs_extracted
    ON whatsapp_jobs (is_extracted, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_whatsapp_jobs_job
    ON whatsapp_jobs (job_id) WHERE job_id IS NOT NULL;

COMMENT ON COLUMN whatsapp_jobs.contact_phone IS
    'REQ-12.5. On WhatsApp most posts give a number rather than an email, so this '
    'is usually the only way to reply to a lead.';
COMMENT ON COLUMN whatsapp_jobs.skills IS
    'JSON array of skill strings, so REQ-12.6 can score the lead against a resume.';
COMMENT ON COLUMN whatsapp_jobs.job_id IS
    'The jobs row this lead was promoted into, so the Module 5 matching and Module 6 '
    'generation machinery works on WhatsApp leads unchanged (SRS 4.12.2 post-condition).';
