-- 004_jobs.sql
-- SRS 6.1: Jobs table.
-- REQ-5.2: "The system shall avoid duplicate jobs by checking the job URL
-- before saving." The UNIQUE constraint lets the repository use
-- ON CONFLICT (job_url) DO NOTHING, which is race-free — an application-level
-- SELECT-then-INSERT is not.

CREATE TABLE IF NOT EXISTS jobs (
    job_id          SERIAL PRIMARY KEY,
    title           VARCHAR(300) NOT NULL,
    company         VARCHAR(200),
    location        VARCHAR(200),
    description     TEXT,
    job_url         TEXT         NOT NULL,
    source          VARCHAR(50)  NOT NULL DEFAULT 'jsearch',
    company_logo    TEXT,
    employment_type VARCHAR(50),
    salary          VARCHAR(120),
    is_remote       BOOLEAN,
    posted_at       TIMESTAMPTZ,
    fetched_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_url ON jobs (job_url);

-- REQ-5.3 / REQ-5.4: paginated browsing, newest first, 7-day default window.
CREATE INDEX IF NOT EXISTS idx_jobs_fetched  ON jobs (fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_location ON jobs (LOWER(location));
