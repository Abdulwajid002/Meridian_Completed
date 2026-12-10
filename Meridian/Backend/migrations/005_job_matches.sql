-- 005_job_matches.sql
-- SRS 6.1: Job_Matches table. "A job match shall be unique for each user,
-- resume, and job." REQ-6.6: save each match per user, resume and job.
--
-- IMPORTANT — the uniqueness key is THREE columns, not two.
-- The Nexus report documents this exact bug: its constraint was originally
-- (user_id, job_id) and had to be migrated to (user_id, resume_id, job_id),
-- because with only two columns, switching your active resume overwrote the
-- previous resume's scores. Build it correctly the first time.

CREATE TABLE IF NOT EXISTS job_matches (
    match_id       SERIAL PRIMARY KEY,
    user_id        INTEGER      NOT NULL REFERENCES users(user_id)   ON DELETE CASCADE,
    resume_id      INTEGER      NOT NULL REFERENCES resumes(resume_id) ON DELETE CASCADE,
    job_id         INTEGER      NOT NULL REFERENCES jobs(job_id)     ON DELETE CASCADE,
    match_score    NUMERIC(5,2) NOT NULL,
    skill_overlap  NUMERIC(5,2),
    tfidf_score    NUMERIC(5,2),
    matched_skills TEXT         NOT NULL DEFAULT '[]',
    missing_skills TEXT         NOT NULL DEFAULT '[]',
    matched_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- REQ-6.1: score is 0–100.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_job_matches_score'
    ) THEN
        ALTER TABLE job_matches
            ADD CONSTRAINT chk_job_matches_score
            CHECK (match_score >= 0 AND match_score <= 100);
    END IF;
END $$;

-- REQ-6.6: lets the service UPSERT on repeat matching.
CREATE UNIQUE INDEX IF NOT EXISTS idx_job_matches_unique
    ON job_matches (user_id, resume_id, job_id);

-- REQ-6.7: list the active resume's matches in descending score order.
CREATE INDEX IF NOT EXISTS idx_job_matches_rank
    ON job_matches (user_id, resume_id, match_score DESC);

-- Stores the 70/30 components separately so the Explainability requirement
-- in SRS 5.4 can show WHY a score came out as it did, not just the total.
ALTER TABLE job_matches ADD COLUMN IF NOT EXISTS skill_overlap NUMERIC(5,2);
ALTER TABLE job_matches ADD COLUMN IF NOT EXISTS tfidf_score   NUMERIC(5,2);
